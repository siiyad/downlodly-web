"""FastAPI entrypoint for the Downlodly backend service."""

from __future__ import annotations

import asyncio
import shutil
import subprocess
from contextlib import asynccontextmanager
from typing import Any

import httpx
import yt_dlp
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse

from app.config import Settings, get_settings
from app.job_manager import JobManager
from app.models import (
    CreateJobRequest,
    CreateJobResponse,
    HealthResponse,
    JobRecord,
    ProbeRequest,
    ProbeResponse,
)
from app.prober import ProbeError, probe_media_url
from app.security import UnsafePathError, UnsafeURLError, validate_external_url


def _get_ffmpeg_version() -> str:
    try:
        out = subprocess.check_output(["ffmpeg", "-version"], text=True, timeout=5)
        first_line = out.splitlines()[0] if out else "unknown"
        return first_line.replace("ffmpeg version ", "").split(" ")[0]
    except Exception:
        return "unavailable"


def _error_response(
    status_code: int,
    code: str,
    message: str,
    *,
    title: str = "Request error",
    hint: str | None = None,
    can_retry_with_cookies: bool = False,
    can_retry_locally: bool = False,
    details: Any = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {
                "code": code,
                "title": title,
                "message": message,
                "hint": hint,
                "can_retry_with_cookies": can_retry_with_cookies,
                "can_retry_locally": can_retry_locally,
                "details": details,
            }
        },
    )


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or get_settings()
    manager = JobManager(cfg)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        manager.attach_loop(asyncio.get_running_loop())

        async def _reaper() -> None:
            while True:
                await asyncio.sleep(300)
                await manager.cleanup_expired_jobs()

        reaper_task = asyncio.create_task(_reaper())
        try:
            yield
        finally:
            reaper_task.cancel()

    app = FastAPI(
        title=cfg.app_name,
        version=cfg.app_version,
        lifespan=lifespan,
    )

    app.state.settings = cfg
    app.state.job_manager = manager

    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.allowed_origins_list,
        allow_origin_regex=cfg.cors_origin_regex,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "Accept"],
        expose_headers=["Content-Disposition", "Content-Length"],
    )

    @app.exception_handler(UnsafeURLError)
    async def _unsafe_url_handler(_request: Request, exc: UnsafeURLError) -> JSONResponse:
        return _error_response(
            400,
            "UNSAFE_URL",
            str(exc),
            title="Blocked unsafe or private URL",
            hint="Only public http:// and https:// addresses are allowed for security (SSRF protection).",
        )

    @app.exception_handler(UnsafePathError)
    async def _unsafe_path_handler(_request: Request, exc: UnsafePathError) -> JSONResponse:
        return _error_response(
            400,
            "UNSAFE_PATH",
            str(exc),
            title="Invalid file path",
        )

    @app.exception_handler(ProbeError)
    async def _probe_error_handler(_request: Request, exc: ProbeError) -> JSONResponse:
        return _error_response(
            exc.status_code,
            exc.code,
            exc.message,
            title=exc.title,
            hint=exc.hint,
            can_retry_with_cookies=exc.can_retry_with_cookies,
            can_retry_locally=exc.can_retry_locally,
        )

    @app.exception_handler(HTTPException)
    async def _http_exc_handler(_request: Request, exc: HTTPException) -> JSONResponse:
        return _error_response(
            exc.status_code,
            "HTTP_ERROR",
            str(exc.detail),
            title="Request rejected" if exc.status_code < 500 else "Server error",
        )

    @app.get("/", include_in_schema=False)
    async def root() -> dict[str, str]:
        return {"service": cfg.app_name, "version": cfg.app_version, "health": "/health"}

    @app.get("/health", response_model=HealthResponse)
    @app.get("/api/health", response_model=HealthResponse)
    async def health() -> HealthResponse:
        usage = shutil.disk_usage(cfg.data_dir)
        ffmpeg_ver = _get_ffmpeg_version()
        return HealthResponse(
            status="ok",
            app=cfg.app_name,
            version=cfg.app_version,
            ffmpeg=ffmpeg_ver != "unavailable",
            yt_dlp=True,
            yt_dlp_version=yt_dlp.version.__version__,
            ffmpeg_version=ffmpeg_ver,
            active_jobs=manager.active_count(),
            total_jobs=len(manager.jobs),
            disk_free_bytes=usage.free,
        )

    @app.post("/api/probe", response_model=ProbeResponse)
    async def probe_stream(payload: ProbeRequest) -> ProbeResponse:
        return await probe_media_url(
            payload.url,
            payload.include_playlist,
            cfg,
            cookies_txt=payload.cookies_txt,
        )

    @app.post("/api/jobs", response_model=CreateJobResponse, status_code=202)
    async def create_job(payload: CreateJobRequest) -> CreateJobResponse:
        try:
            job = await manager.create_job(payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return CreateJobResponse(
            job_id=job.job_id,
            status=job.status,
            created_at=job.created_at,
            events_url=f"/api/jobs/{job.job_id}/events",
            download_url=f"/api/jobs/{job.job_id}/download",
        )

    @app.get("/api/jobs", response_model=list[JobRecord])
    async def list_jobs() -> list[JobRecord]:
        return manager.list_jobs()

    @app.get("/api/jobs/{job_id}", response_model=JobRecord)
    async def get_job(job_id: str) -> JobRecord:
        job = manager.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        return job

    @app.get("/api/jobs/{job_id}/events")
    async def job_events(job_id: str) -> StreamingResponse:
        job = manager.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        return StreamingResponse(
            manager.subscribe(job_id),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/jobs/{job_id}/cancel", response_model=JobRecord)
    async def cancel_job(job_id: str) -> JobRecord:
        job = manager.cancel_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        return job

    @app.delete("/api/jobs/{job_id}")
    async def delete_job(job_id: str) -> dict[str, bool]:
        removed = manager.delete_job(job_id)
        if not removed:
            raise HTTPException(status_code=404, detail="Job not found.")
        return {"deleted": True}

    @app.get("/api/jobs/{job_id}/download")
    async def download_job_output(
        job_id: str,
        bundle: str | None = Query(default=None),
    ) -> FileResponse:
        force_zip = bundle == "zip"
        resolved = manager.get_download_target(job_id, force_zip=force_zip)
        if resolved is None:
            raise HTTPException(status_code=404, detail="Completed output not available for this job.")
        file_path, filename, mime_type = resolved
        return FileResponse(
            path=file_path,
            filename=filename,
            media_type=mime_type,
        )

    @app.get("/api/jobs/{job_id}/file")
    async def download_single_file(
        job_id: str,
        path: str = Query(..., min_length=1, max_length=400),
    ) -> FileResponse:
        resolved = manager.get_single_output_file(job_id, path)
        if resolved is None:
            raise HTTPException(status_code=404, detail="Output file not found.")
        file_path, filename, mime_type = resolved
        return FileResponse(
            path=file_path,
            filename=filename,
            media_type=mime_type,
        )

    @app.get("/api/thumbnail")
    async def proxy_thumbnail(url: str = Query(..., min_length=8, max_length=2048)) -> Response:
        safe_url = validate_external_url(url)
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=False) as client:
            try:
                resp = await client.get(safe_url, headers={"User-Agent": "Downlodly/1.0"})
            except httpx.HTTPError as exc:
                raise HTTPException(status_code=502, detail="Could not fetch thumbnail.") from exc

        if resp.status_code != 200:
            raise HTTPException(status_code=404, detail="Thumbnail unavailable.")
        ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
        if not ctype.startswith("image/"):
            raise HTTPException(status_code=422, detail="Remote URL did not return an image.")
        if len(resp.content) > 6 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Thumbnail exceeds size limit.")
        return Response(
            content=resp.content,
            media_type=ctype,
            headers={"Cache-Control": "public, max-age=3600"},
        )

    return app


app = create_app()
