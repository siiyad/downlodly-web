"""FastAPI entrypoint for the Downlodly backend service."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hmac
import logging
import os
from pathlib import Path
import re
import shutil
import time
from urllib.parse import urlparse

import httpx
import yt_dlp
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.config import Settings, get_settings
from app.job_manager import JobManager, LinkAlreadyConsumedError
from app.local_security import (
    PROTOCOL_VERSION,
    DownloadTicketStore,
    build_local_cors_headers,
    extract_pairing_token,
    is_allowed_host_header,
    is_allowed_origin,
    verify_pairing_token,
)
from app.models import (
    AppUpdateCheckResponse,
    AppUpdateTriggerResponse,
    CreateJobRequest,
    CreateJobResponse,
    DownloadTicketResponse,
    HealthResponse,
    HelperInfoResponse,
    JobRecord,
    ProbeRequest,
    ProbeResponse,
    SaveLocalResponse,
    SpotifyMatchRequest,
    SpotifyMatchResponse,
    StreamDownloadRequest,
)
from app.prober import ProbeError, probe_media_url
from app.security import STREAM_CHUNK_BYTES, UnsafePathError, UnsafeURLError, resolve_safe_redirect_async
from app.spotify import is_spotify_preview_url, search_audio_candidates
from app.streamer import build_content_disposition, handle_stream_download
from app.ytdlp_helpers import resolve_binary

_TICKET_DOWNLOAD_PATH_RE = re.compile(r"^/api/jobs/([a-f0-9]{12,32})/(download|file)$")
_SERVE_UI_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' blob: data:; "
    "media-src 'self' blob:; "
    "font-src 'self' data:; "
    "worker-src 'self' blob:; "
    "connect-src 'self' http://127.0.0.1:* http://localhost:*; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'; "
    "form-action 'self'"
)
_SERVE_UI_SECURITY_HEADERS: tuple[tuple[str, str], ...] = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "strict-origin-when-cross-origin"),
    ("Permissions-Policy", "camera=(), microphone=(), geolocation=()"),
    ("X-DNS-Prefetch-Control", "off"),
    ("Content-Security-Policy", _SERVE_UI_CSP),
)
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


_UPDATE_MANIFEST_URL = (
    "https://github.com/siiyad/downlodly-web/releases/latest/download/latest.json"
)
_UPDATE_CACHE_TTL_SECONDS = 600.0
_RELEASES_BASE_URL = "https://github.com/siiyad/downlodly-web/releases/tag/desktop-v"


def _parse_semver(raw: str | None) -> tuple[int, ...] | None:
    if not raw:
        return None
    cleaned = raw.strip().lstrip("vV").split("-", 1)[0].split("+", 1)[0]
    parts = cleaned.split(".")
    if not parts or not all(p.isdigit() for p in parts):
        return None
    nums = [int(p) for p in parts]
    while len(nums) < 3:
        nums.append(0)
    return tuple(nums)


def _read_file_chunk(path: "Path", offset: int, size: int) -> bytes:
    with path.open("rb") as fh:
        fh.seek(offset)
        return fh.read(size)


def _error_response(
    status_code: int,
    code: str,
    message: str,
    *,
    title: str = "Request error",
    hint: str | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {
                "code": code,
                "title": title,
                "message": message,
                "hint": hint,
            }
        },
    )


def _extract_job_token(request: Request, token: str | None) -> str | None:
    header_token = request.headers.get("x-job-token")
    if header_token and header_token.strip():
        return header_token.strip()
    auth_header = request.headers.get("authorization", "")
    if auth_header.lower().startswith("bearer "):
        bearer = auth_header[7:].strip()
        if bearer:
            return bearer
    if token and token.strip():
        return token.strip()
    return None


class _HealthCheckAccessFilter(logging.Filter):
    """Suppress routine 200 OK health-check access logs while keeping all other requests and errors."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 5:
            method = str(args[1]).upper()
            path = str(args[2]).split("?", 1)[0]
            status = str(args[4])
            if method == "GET" and path in ("/api/health", "/health") and status == "200":
                return False
        message = record.getMessage()
        if '"GET /api/health ' in message and '" 200' in message:
            return False
        if '"GET /health ' in message and '" 200' in message:
            return False
        return True


def _install_health_access_log_filter() -> None:
    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, _HealthCheckAccessFilter) for f in access_logger.filters):
        access_logger.addFilter(_HealthCheckAccessFilter())


def create_app(settings: Settings | None = None) -> FastAPI:
    _install_health_access_log_filter()
    cfg = settings or get_settings()
    cfg.jobs_dir.mkdir(parents=True, exist_ok=True)
    manager = JobManager(cfg)
    ticket_store = DownloadTicketStore(cfg.ticket_ttl_seconds)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        _install_health_access_log_filter()
        manager.attach_loop(asyncio.get_running_loop())

        async def _reaper() -> None:
            while True:
                await asyncio.sleep(30)
                await manager.cleanup_expired_jobs()
                ticket_store.cleanup_expired()

        reaper_task = asyncio.create_task(_reaper())
        try:
            yield
        finally:
            reaper_task.cancel()

    app = FastAPI(
        title=cfg.app_name,
        version=cfg.app_version,
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    app.state.settings = cfg
    app.state.job_manager = manager
    app.state.ticket_store = ticket_store

    if cfg.local_mode:
        allowed_origins = cfg.effective_local_allowed_origins
        expected_pairing = cfg.clean_pairing_token

        @app.middleware("http")
        async def _local_helper_security_middleware(request: Request, call_next):
            host_header = request.headers.get("host")
            if not is_allowed_host_header(host_header, expected_port=cfg.helper_port):
                return _error_response(
                    403,
                    "HOST_NOT_ALLOWED",
                    "Request Host header is not permitted for the local helper.",
                    title="Host rejected",
                )

            origin_header = request.headers.get("origin")
            request_pna = request.headers.get("access-control-request-private-network")
            if origin_header and not is_allowed_origin(origin_header, allowed_origins):
                return _error_response(
                    403,
                    "ORIGIN_NOT_ALLOWED",
                    "This website is not authorized to access the local helper.",
                    title="Origin blocked",
                )

            if request.method == "OPTIONS":
                preflight_headers = build_local_cors_headers(
                    origin_header,
                    allowed_origins,
                    request_private_network=request_pna,
                    preflight=True,
                )
                return Response(status_code=204, headers=preflight_headers)

            path = request.url.path
            is_health = request.method == "GET" and path in ("/health", "/api/health")
            is_api = path.startswith("/api/")

            if is_api and not is_health:
                ticket_match = _TICKET_DOWNLOAD_PATH_RE.fullmatch(path)
                ticket_param = request.query_params.get("ticket")
                ticket_ok = bool(
                    ticket_match
                    and request.method in ("GET", "HEAD")
                    and ticket_param
                    and ticket_store.verify(ticket_match.group(1), ticket_param)
                )
                if not ticket_ok:
                    provided = extract_pairing_token(request)
                    if not verify_pairing_token(provided, expected_pairing):
                        err = _error_response(
                            401,
                            "PAIRING_REQUIRED",
                            "Local helper pairing token is missing or invalid.",
                            title="Pairing required",
                        )
                        for k, v in build_local_cors_headers(
                            origin_header,
                            allowed_origins,
                            request_private_network=request_pna,
                        ).items():
                            err.headers[k] = v
                        return err

            response = await call_next(request)
            include_version = is_api and not is_health
            for k, v in build_local_cors_headers(
                origin_header,
                allowed_origins,
                request_private_network=request_pna,
                helper_version=cfg.app_version if include_version else None,
            ).items():
                response.headers[k] = v
            if cfg.ui_dir and not is_api and not is_health:
                for k, v in _SERVE_UI_SECURITY_HEADERS:
                    response.headers.setdefault(k, v)
                if path.startswith("/media-engine/") or path.startswith("/_next/static/"):
                    response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                else:
                    # Never let WebView2/browsers cache index.html across desktop app updates.
                    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
                    response.headers["Pragma"] = "no-cache"
                    response.headers["Expires"] = "0"
            return response

    else:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cfg.allowed_origins_list,
            allow_origin_regex=cfg.effective_cors_origin_regex,
            allow_credentials=False,
            allow_methods=["GET", "HEAD", "POST", "DELETE", "OPTIONS"],
            allow_headers=["Content-Type", "Accept", "Range", "X-Job-Token", "X-Downlodly-Key", "Authorization"],
            expose_headers=["Content-Disposition", "Content-Length", "Accept-Ranges", "Content-Range"],
        )

        expected_shared_secret = cfg.clean_shared_secret
        if expected_shared_secret:

            @app.middleware("http")
            async def _require_shared_secret(request: Request, call_next):
                if request.method == "OPTIONS":
                    return await call_next(request)
                if request.method == "GET" and request.url.path == "/api/health":
                    return await call_next(request)
                provided_key = (request.headers.get("x-downlodly-key") or "").strip()
                if not provided_key or not hmac.compare_digest(provided_key, expected_shared_secret):
                    return _error_response(
                        401,
                        "UNAUTHORIZED",
                        "Missing or invalid backend authorization key.",
                        title="Authentication required",
                    )
                return await call_next(request)

    @app.exception_handler(UnsafeURLError)
    async def _unsafe_url_handler(_request: Request, exc: UnsafeURLError) -> JSONResponse:
        return _error_response(
            400,
            "UNSAFE_URL",
            str(exc),
            title="Blocked unsafe or private URL",
            hint="Only public http:// and https:// addresses are allowed.",
        )

    @app.exception_handler(UnsafePathError)
    async def _unsafe_path_handler(_request: Request, _exc: UnsafePathError) -> JSONResponse:
        return _error_response(
            400,
            "UNSAFE_PATH",
            "Invalid file path.",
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
        )

    @app.exception_handler(RequestValidationError)
    async def _validation_exc_handler(
        _request: Request, _exc: RequestValidationError
    ) -> JSONResponse:
        return _error_response(
            422,
            "VALIDATION_ERROR",
            "Invalid request parameters.",
            title="Invalid request",
        )

    @app.exception_handler(HTTPException)
    async def _http_exc_handler(_request: Request, exc: HTTPException) -> JSONResponse:
        safe_message = (
            str(exc.detail)
            if exc.status_code < 500
            else "An unexpected server error occurred."
        )
        return _error_response(
            exc.status_code,
            "FORBIDDEN" if exc.status_code == 403 else "HTTP_ERROR",
            safe_message,
            title="Access denied"
            if exc.status_code == 403
            else "Request rejected"
            if exc.status_code < 500
            else "Server error",
        )

    @app.exception_handler(Exception)
    async def _unhandled_exc_handler(_request: Request, _exc: Exception) -> JSONResponse:
        return _error_response(
            500,
            "INTERNAL_ERROR",
            "An unexpected server error occurred.",
            title="Server error",
        )

    def _require_job_access(
        job_id: str,
        request: Request,
        token: str | None = Query(default=None),
    ) -> JobRecord:
        supplied = _extract_job_token(request, token)
        if not manager.verify_job_token(job_id, supplied):
            raise HTTPException(status_code=403, detail="Unauthorized job access.")
        job = manager.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        return job

    has_ui_mount = bool(cfg.ui_dir and cfg.ui_dir.is_dir())
    if not has_ui_mount:

        @app.get("/", include_in_schema=False)
        async def root() -> dict[str, str]:
            return {"status": "ok"}

    @app.get("/health", response_model=HealthResponse, response_model_exclude_none=True)
    @app.get("/api/health", response_model=HealthResponse, response_model_exclude_none=True)
    async def health() -> HealthResponse:
        if cfg.local_mode:
            return HealthResponse(status="ok", protocol=PROTOCOL_VERSION)
        return HealthResponse(status="ok")

    @app.get("/api/info", response_model=HelperInfoResponse)
    async def helper_info() -> HelperInfoResponse:
        ffmpeg_exe = resolve_binary("ffmpeg")
        ffprobe_exe = resolve_binary("ffprobe")
        ffmpeg_ok = bool(shutil.which("ffmpeg") or (ffmpeg_exe != "ffmpeg" and Path(ffmpeg_exe).is_file()))
        ffprobe_ok = bool(shutil.which("ffprobe") or (ffprobe_exe != "ffprobe" and Path(ffprobe_exe).is_file()))
        return HelperInfoResponse(
            status="ok",
            protocol=PROTOCOL_VERSION,
            helper_version=cfg.app_version,
            ytdlp_version=str(getattr(yt_dlp.version, "__version__", "unknown")),
            ffmpeg_available=ffmpeg_ok,
            ffprobe_available=ffprobe_ok,
            deno_available=bool(shutil.which("deno")),
            node_available=bool(shutil.which("node")),
            aria2c_available=bool(shutil.which("aria2c")),
            pot_configured=bool(cfg.effective_pot_url),
            local_mode=cfg.local_mode,
            save_dir_name=cfg.effective_save_dir.name if cfg.local_mode else None,
            active_jobs=manager.active_count(),
        )

    update_cache: dict[str, object] = {"at": 0.0, "data": None}

    @app.get("/api/app/update-check", response_model=AppUpdateCheckResponse)
    async def check_app_update(force: bool = Query(default=False)) -> AppUpdateCheckResponse:
        in_app_updater = cfg.local_mode and os.getenv("DOWNLODLY_DESKTOP_APP") == "1"
        now = time.monotonic()
        cached = update_cache.get("data")
        cached_at = float(update_cache.get("at") or 0.0)
        if not force and isinstance(cached, AppUpdateCheckResponse) and (now - cached_at) < _UPDATE_CACHE_TTL_SECONDS:
            return cached.model_copy(update={"in_app_updater": in_app_updater})

        try:
            async with httpx.AsyncClient(
                timeout=8.0,
                follow_redirects=True,
                proxy=cfg.pick_upstream_proxy(),
                headers={"User-Agent": f"Downlodly/{cfg.app_version}"},
            ) as client:
                resp = await client.get(_UPDATE_MANIFEST_URL)
                if resp.status_code != 200:
                    raise httpx.HTTPStatusError(
                        f"HTTP {resp.status_code}",
                        request=resp.request,
                        response=resp,
                    )
                payload = resp.json()
            latest_ver = str(payload.get("version") or "").strip() or None
            cur_tuple = _parse_semver(cfg.app_version)
            lat_tuple = _parse_semver(latest_ver)
            available = bool(cur_tuple and lat_tuple and lat_tuple > cur_tuple)
            notes_raw = payload.get("notes")
            notes = str(notes_raw).strip()[:400] if isinstance(notes_raw, str) and notes_raw.strip() else None
            pub_date_raw = payload.get("pub_date")
            pub_date = str(pub_date_raw).strip() if isinstance(pub_date_raw, str) and pub_date_raw.strip() else None
            result = AppUpdateCheckResponse(
                current_version=cfg.app_version,
                latest_version=latest_ver,
                update_available=available,
                release_url=f"{_RELEASES_BASE_URL}{latest_ver}" if latest_ver else "https://github.com/siiyad/downlodly-web/releases/latest",
                notes=notes,
                pub_date=pub_date,
                in_app_updater=in_app_updater,
            )
            update_cache["at"] = now
            update_cache["data"] = result
            return result
        except Exception:
            return AppUpdateCheckResponse(
                current_version=cfg.app_version,
                latest_version=None,
                update_available=False,
                release_url="https://github.com/siiyad/downlodly-web/releases/latest",
                in_app_updater=in_app_updater,
                error="Could not reach GitHub Releases right now.",
            )

    @app.post("/api/app/trigger-update", response_model=AppUpdateTriggerResponse)
    async def trigger_app_update() -> AppUpdateTriggerResponse:
        if not cfg.local_mode or os.getenv("DOWNLODLY_DESKTOP_APP") != "1":
            raise HTTPException(
                status_code=403,
                detail="In-app automatic update is only available inside Downlodly Desktop.",
            )
        print("[DOWNLODLY_ACTION] CHECK_UPDATES", flush=True)
        return AppUpdateTriggerResponse(
            triggered=True,
            message="Checking for updates...",
        )

    @app.post("/api/probe", response_model=ProbeResponse)
    async def probe_stream(payload: ProbeRequest) -> ProbeResponse:
        return await probe_media_url(
            payload.url,
            payload.include_playlist,
            cfg,
            cookies_txt=payload.cookies_txt,
        )

    @app.post("/api/spotify/match", response_model=SpotifyMatchResponse)
    async def spotify_match(payload: SpotifyMatchRequest) -> SpotifyMatchResponse:
        try:
            return await search_audio_candidates(
                title=payload.title,
                artist=payload.artist,
                duration_seconds=payload.duration_seconds,
                settings=cfg,
                custom_query=payload.custom_query,
                limit=payload.limit,
            )
        except (asyncio.TimeoutError, TimeoutError) as exc:
            raise ProbeError(
                "UPSTREAM_TIMEOUT",
                "Audio match search timed out before returning candidates.",
                status_code=504,
                title="Search timed out",
                hint="Try a shorter query or retry in a moment.",
            ) from exc
        except Exception as exc:
            raise ProbeError(
                "SPOTIFY_MATCH_FAILED",
                "Could not search open audio sources right now.",
                status_code=502,
                title="Match search unavailable",
                hint="Check your connection or try a custom search query.",
            ) from exc

    @app.get("/api/spotify/preview")
    async def spotify_preview(url: str = Query(..., min_length=16, max_length=512)) -> Response:
        if not is_spotify_preview_url(url):
            raise HTTPException(status_code=400, detail="Only official Spotify MP3 preview URLs are supported.")
        async with httpx.AsyncClient(
            timeout=10.0,
            follow_redirects=False,
            proxy=cfg.pick_upstream_proxy(),
            http2=True,
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        ) as client:
            try:
                _final_url, resp = await resolve_safe_redirect_async(
                    url,
                    client,
                    method="GET",
                    headers={"User-Agent": _BROWSER_UA, "Referer": "https://open.spotify.com/"},
                )
            except UnsafeURLError:
                raise
            except httpx.HTTPError as exc:
                raise HTTPException(status_code=502, detail="Could not fetch preview audio.") from exc

            try:
                if resp.status_code != 200:
                    raise HTTPException(status_code=404, detail="Preview audio unavailable.")
                ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                if not ctype.startswith("audio/"):
                    raise HTTPException(status_code=422, detail="Remote URL did not return audio.")
                buf = bytearray()
                async for chunk in resp.aiter_bytes(STREAM_CHUNK_BYTES):
                    buf.extend(chunk)
                    if len(buf) > 3 * 1024 * 1024:
                        raise HTTPException(status_code=413, detail="Preview audio exceeds size limit.")
                data = bytes(buf)
            finally:
                await resp.aclose()

        return Response(
            content=data,
            media_type="audio/mpeg",
            headers={
                "Cache-Control": "private, max-age=3600",
                "Accept-Ranges": "bytes",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.post("/api/stream-download")
    async def stream_download(payload: StreamDownloadRequest) -> StreamingResponse:
        return await handle_stream_download(payload, cfg)

    @app.post("/api/jobs", response_model=CreateJobResponse, status_code=202)
    async def create_job(payload: CreateJobRequest) -> CreateJobResponse:
        try:
            job, access_token = await manager.create_job(payload)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return CreateJobResponse(
            job_id=job.job_id,
            access_token=access_token,
            status=job.status,
            created_at=job.created_at,
            events_url=f"/api/jobs/{job.job_id}/events",
            download_url=f"/api/jobs/{job.job_id}/download",
        )

    @app.get("/api/jobs", include_in_schema=False)
    async def list_jobs() -> JSONResponse:
        return _error_response(
            403,
            "FORBIDDEN",
            "Job listing is disabled.",
            title="Access denied",
        )

    @app.get("/api/jobs/{job_id}", response_model=JobRecord)
    async def get_job(job: JobRecord = Depends(_require_job_access)) -> JobRecord:
        return job

    @app.get("/api/jobs/{job_id}/events")
    async def job_events(job: JobRecord = Depends(_require_job_access)) -> StreamingResponse:
        return StreamingResponse(
            manager.subscribe(job.job_id),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/jobs/{job_id}/cancel", response_model=JobRecord)
    async def cancel_job(job: JobRecord = Depends(_require_job_access)) -> JobRecord:
        cancelled = manager.cancel_job(job.job_id)
        if cancelled is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        return cancelled

    @app.delete("/api/jobs/{job_id}")
    async def delete_job(job: JobRecord = Depends(_require_job_access)) -> dict[str, bool]:
        removed = manager.delete_job(job.job_id)
        ticket_store.revoke_job(job.job_id)
        if not removed:
            raise HTTPException(status_code=404, detail="Job not found.")
        return {"deleted": True}

    @app.post("/api/jobs/{job_id}/download-ticket", response_model=DownloadTicketResponse)
    async def issue_download_ticket(job: JobRecord = Depends(_require_job_access)) -> DownloadTicketResponse:
        ticket, expires_at = ticket_store.issue(job.job_id, ttl_seconds=cfg.ticket_ttl_seconds)
        return DownloadTicketResponse(
            ticket=ticket,
            expires_at=expires_at,
            download_url=f"/api/jobs/{job.job_id}/download?ticket={ticket}",
            file_url_base=f"/api/jobs/{job.job_id}/file?ticket={ticket}",
        )

    @app.post("/api/jobs/{job_id}/save-local", response_model=SaveLocalResponse)
    async def save_job_local(job: JobRecord = Depends(_require_job_access)) -> SaveLocalResponse:
        if not cfg.local_mode and cfg.save_dir is None:
            raise HTTPException(status_code=403, detail="Direct local saving is only enabled in local helper mode.")
        try:
            save_root, relpaths = manager.save_job_to_save_dir(job.job_id)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="Completed output not available for this job.") from exc
        return SaveLocalResponse(
            saved_count=len(relpaths),
            directory_name=save_root.name,
            relative_paths=relpaths,
        )

    @app.api_route("/api/jobs/{job_id}/download", methods=["GET", "HEAD"])
    async def download_job_output(
        request: Request,
        job_id: str,
        token: str | None = Query(default=None),
        ticket: str | None = Query(default=None),
        bundle: str | None = Query(default=None),
    ) -> Response:
        force_zip = bundle == "zip"
        ticket_valid = bool(ticket and ticket_store.verify(job_id, ticket))
        token_hash: str | None = None

        if ticket_valid:
            target = manager.get_download_target(job_id, force_zip=force_zip)
            if target is None or not target[0].is_file():
                raise HTTPException(status_code=404, detail="Completed output not available for this job.")
            file_path, filename, mime_type = target
        else:
            supplied = _extract_job_token(request, token)
            try:
                file_path, filename, mime_type, token_hash = manager.prepare_download_target(
                    job_id,
                    supplied,
                    force_zip=force_zip,
                )
            except LinkAlreadyConsumedError:
                return _error_response(
                    410,
                    "LINK_CONSUMED",
                    "This one-time download link has already been used and deleted from the server.",
                    title="Download link expired",
                    hint="Start a new download if you need another copy.",
                )
            except PermissionError as exc:
                raise HTTPException(status_code=403, detail="Unauthorized job access.") from exc
            except FileNotFoundError as exc:
                raise HTTPException(status_code=404, detail="Completed output not available for this job.") from exc

        file_size = file_path.stat().st_size
        base_headers = {
            "Content-Disposition": build_content_disposition(filename),
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store, max-age=0",
            "X-Content-Type-Options": "nosniff",
        }

        if request.method == "HEAD":
            return Response(
                status_code=200,
                media_type=mime_type,
                headers={
                    **base_headers,
                    "Content-Length": str(file_size),
                },
            )

        range_header = request.headers.get("range")
        if range_header and range_header.lower().startswith("bytes="):
            range_spec = range_header[6:].split(",", 1)[0].strip()
            start_str, sep, end_str = range_spec.partition("-")
            if sep and (start_str.isdigit() or end_str.isdigit()):
                if not start_str and end_str.isdigit():
                    suffix_len = int(end_str)
                    if suffix_len <= 0 or file_size == 0:
                        return Response(
                            status_code=416,
                            headers={
                                **base_headers,
                                "Content-Range": f"bytes */{file_size}",
                            },
                        )
                    start = max(0, file_size - suffix_len)
                    end = file_size - 1
                else:
                    start = int(start_str) if start_str.isdigit() else 0
                    end = int(end_str) if end_str.isdigit() else file_size - 1
                    end = min(end, file_size - 1) if file_size > 0 else 0

                if file_size == 0 or start < 0 or start >= file_size or start > end:
                    return Response(
                        status_code=416,
                        headers={
                            **base_headers,
                            "Content-Range": f"bytes */{file_size}",
                        },
                    )

                length = end - start + 1

                async def _iter_range():
                    offset = start
                    remaining = length
                    while remaining > 0:
                        chunk = await asyncio.to_thread(
                            _read_file_chunk,
                            file_path,
                            offset,
                            min(STREAM_CHUNK_BYTES, remaining),
                        )
                        if not chunk:
                            break
                        offset += len(chunk)
                        remaining -= len(chunk)
                        yield chunk

                return StreamingResponse(
                    _iter_range(),
                    status_code=206,
                    media_type=mime_type,
                    headers={
                        **base_headers,
                        "Content-Range": f"bytes {start}-{end}/{file_size}",
                        "Content-Length": str(length),
                    },
                )

        async def _iter_and_cleanup():
            offset = 0
            completed_full_stream = False
            try:
                while True:
                    chunk = await asyncio.to_thread(
                        _read_file_chunk,
                        file_path,
                        offset,
                        STREAM_CHUNK_BYTES,
                    )
                    if not chunk:
                        break
                    offset += len(chunk)
                    yield chunk
                completed_full_stream = file_size > 0 and offset >= file_size
            finally:
                # In local mode, keep outputs available across HEAD/Range/retries for the full grace TTL.
                if completed_full_stream and not cfg.local_mode and token_hash is not None:
                    manager.mark_download_consumed(job_id, token_hash)

        return StreamingResponse(
            _iter_and_cleanup(),
            media_type=mime_type,
            headers={
                **base_headers,
                "Content-Length": str(file_size),
            },
        )

    @app.get("/api/jobs/{job_id}/file")
    async def download_single_file(
        request: Request,
        job_id: str,
        token: str | None = Query(default=None),
        ticket: str | None = Query(default=None),
        path: str = Query(..., min_length=1, max_length=400),
    ) -> FileResponse:
        ticket_valid = bool(ticket and ticket_store.verify(job_id, ticket))
        if not ticket_valid:
            supplied = _extract_job_token(request, token)
            if not manager.verify_job_token(job_id, supplied):
                raise HTTPException(status_code=403, detail="Unauthorized job access.")
        job = manager.get_job(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Job not found.")
        resolved = manager.get_single_output_file(job.job_id, path)
        if resolved is None:
            raise HTTPException(status_code=404, detail="Output file not found.")
        file_path, filename, mime_type = resolved
        return FileResponse(
            path=file_path,
            filename=filename,
            media_type=mime_type,
            headers={
                "Content-Disposition": build_content_disposition(filename),
                "Cache-Control": "no-store, max-age=0",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.get("/api/thumbnail")
    async def proxy_thumbnail(url: str = Query(..., min_length=8, max_length=2048)) -> Response:
        parsed_thumb = urlparse(url)
        thumb_headers = {"User-Agent": _BROWSER_UA}
        if parsed_thumb.scheme in ("http", "https") and parsed_thumb.netloc:
            thumb_headers["Referer"] = f"{parsed_thumb.scheme}://{parsed_thumb.netloc}/"
        async with httpx.AsyncClient(
            timeout=10.0,
            follow_redirects=False,
            proxy=cfg.pick_upstream_proxy(),
            http2=True,
            limits=httpx.Limits(max_connections=40, max_keepalive_connections=20),
        ) as client:
            try:
                _final_url, resp = await resolve_safe_redirect_async(
                    url,
                    client,
                    method="GET",
                    headers=thumb_headers,
                )
            except UnsafeURLError:
                raise
            except httpx.HTTPError as exc:
                raise HTTPException(status_code=502, detail="Could not fetch thumbnail.") from exc

            try:
                if resp.status_code != 200:
                    raise HTTPException(status_code=404, detail="Thumbnail unavailable.")
                ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                if not ctype.startswith("image/"):
                    raise HTTPException(status_code=422, detail="Remote URL did not return an image.")
                buf = bytearray()
                async for chunk in resp.aiter_bytes(STREAM_CHUNK_BYTES):
                    buf.extend(chunk)
                    if len(buf) > 6 * 1024 * 1024:
                        raise HTTPException(status_code=413, detail="Thumbnail exceeds size limit.")
                data = bytes(buf)
            finally:
                await resp.aclose()

        return Response(
            content=data,
            media_type=ctype,
            headers={
                "Cache-Control": "private, max-age=3600",
                "X-Content-Type-Options": "nosniff",
            },
        )

    if cfg.ui_dir and cfg.ui_dir.is_dir():
        app.mount("/", StaticFiles(directory=str(cfg.ui_dir), html=True), name="ui")

    return app


app = create_app()
