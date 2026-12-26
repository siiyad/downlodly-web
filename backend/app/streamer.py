"""Zero-disk direct streaming pipe for images, progressive media, and FFmpeg pipe:1."""

from __future__ import annotations

import asyncio
import io
import os
import re
import subprocess
from pathlib import PurePosixPath
from typing import Any, AsyncIterator
from urllib.parse import quote, unquote, urlparse

import httpx
import yt_dlp
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from PIL import Image, ImageOps

from app.config import Settings
from app.errors import classify_media_error
from app.models import ContainerFormat, StreamDownloadKind, StreamDownloadRequest
from app.prober import (
    ProbeError,
    _is_pinterest_host,
    _probe_pinterest_pin,
    resolve_pinterest_canonical_url,
)
from app.security import (
    STREAM_CHUNK_BYTES,
    UnsafeURLError,
    fetch_safe_head_sync,
    resolve_safe_redirect_async,
    sanitize_segment,
    validate_external_url,
)
from app.ytdlp_helpers import (
    SanitizedYtdlpLogger,
    build_base_ydl_opts,
    build_exact_format_selector,
    resolve_binary,
    should_retry_with_fallback_clients,
)

_MAX_IMAGE_BYTES = 25 * 1024 * 1024

_AUDIO_CONTAINERS = {
    ContainerFormat.MP3,
    ContainerFormat.M4A,
    ContainerFormat.FLAC,
    ContainerFormat.OPUS,
    ContainerFormat.WAV,
}

_MIME_TYPES = {
    "mp4": "video/mp4",
    "mkv": "video/x-matroska",
    "webm": "video/webm",
    "mov": "video/quicktime",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "flac": "audio/flac",
    "opus": "audio/opus",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
    "avif": "image/avif",
    "svg": "image/svg+xml",
}

_DIRECT_EXTENSIONS = (
    ".m3u8",
    ".mp4",
    ".webm",
    ".mkv",
    ".mov",
    ".mp3",
    ".m4a",
    ".wav",
    ".ogg",
    ".flac",
    ".opus",
    ".aac",
)


def _content_disposition(filename: str) -> str:
    pos = PurePosixPath(filename)
    stem_ascii = pos.stem.encode("ascii", "ignore").decode("ascii").strip()
    ext_ascii = pos.suffix.encode("ascii", "ignore").decode("ascii").strip()
    stem_clean = re.sub(r'["\\;\r\n]+', "", stem_ascii).strip(" .") or "download"
    ext_clean = re.sub(r'["\\;\r\n]+', "", ext_ascii)
    ascii_name = f"{stem_clean}{ext_clean}" if ext_clean else stem_clean
    utf8_name = quote(filename)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}"


build_content_disposition = _content_disposition


def _build_filename(title: str | None, url: str, ext: str) -> str:
    stem_fallback = unquote(PurePosixPath(urlparse(url).path).stem or "").strip() or "downlodly-media"
    clean_stem = sanitize_segment(title or stem_fallback, "downlodly-media", max_len=90)
    clean_ext = ext.lower().lstrip(".") or "bin"
    return f"{clean_stem}.{clean_ext}"


async def _fetch_safe_image_bytes(url: str, settings: Settings) -> tuple[str, str, bytes]:
    async with httpx.AsyncClient(
        timeout=15.0,
        follow_redirects=False,
        proxy=settings.pick_upstream_proxy(),
        http2=True,
        limits=httpx.Limits(max_connections=40, max_keepalive_connections=20),
    ) as client:
        final_url, resp = await resolve_safe_redirect_async(url, client, method="GET")
        try:
            if resp.status_code != 200:
                raise HTTPException(status_code=404, detail="Image source unavailable.")
            ctype = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            if ctype.startswith("text/html"):
                raise HTTPException(status_code=422, detail="URL did not return an image.")
            buf = bytearray()
            async for chunk in resp.aiter_bytes(STREAM_CHUNK_BYTES):
                buf.extend(chunk)
                if len(buf) > _MAX_IMAGE_BYTES:
                    raise HTTPException(status_code=413, detail="Image exceeds 25 MB limit.")
            return final_url, ctype, bytes(buf)
        finally:
            await resp.aclose()


async def stream_image_download(
    payload: StreamDownloadRequest,
    settings: Settings,
) -> StreamingResponse:
    """Fetch, optionally convert/resize in-memory via Pillow, and stream zero-disk image."""
    final_url, ctype, raw_bytes = await _fetch_safe_image_bytes(payload.url, settings)
    if not raw_bytes:
        raise HTTPException(status_code=422, detail="Image source returned empty data.")

    is_svg = ctype == "image/svg+xml" or urlparse(final_url).path.lower().endswith(".svg")
    req_fmt = payload.image_format.lower()

    if req_fmt == "original" and payload.image_max_width is None:
        ext = "svg" if is_svg else _MIME_TYPES_REVERSE.get(ctype) or PurePosixPath(urlparse(final_url).path).suffix.lower().lstrip(".") or "png"
        if ext == "jpeg":
            ext = "jpg"
        mime = ctype if ctype.startswith("image/") else _MIME_TYPES.get(ext, "application/octet-stream")
        out_bytes = raw_bytes
    else:
        if is_svg:
            raise HTTPException(
                status_code=422,
                detail="SVG vector images can only be downloaded in Original format.",
            )
        out_bytes, ext, mime = await asyncio.to_thread(
            _convert_image_in_memory,
            raw_bytes,
            req_fmt,
            payload.image_quality,
            payload.image_max_width,
        )

    filename = _build_filename(payload.title, payload.url, ext)

    async def _chunk_iter() -> AsyncIterator[bytes]:
        view = memoryview(out_bytes)
        for offset in range(0, len(view), STREAM_CHUNK_BYTES):
            yield bytes(view[offset : offset + STREAM_CHUNK_BYTES])

    return StreamingResponse(
        _chunk_iter(),
        media_type=mime,
        headers={
            "Content-Disposition": _content_disposition(filename),
            "Content-Length": str(len(out_bytes)),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


_MIME_TYPES_REVERSE = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
}


def _convert_image_in_memory(
    raw_bytes: bytes,
    target_fmt: str,
    quality: int,
    max_width: int | None,
) -> tuple[bytes, str, str]:
    with Image.open(io.BytesIO(raw_bytes)) as src:
        img = ImageOps.exif_transpose(src)
        orig_fmt = (src.format or "PNG").upper()

        if max_width is not None and img.width > max_width:
            ratio = max_width / float(img.width)
            new_h = max(1, int(round(img.height * ratio)))
            img = img.resize((max_width, new_h), Image.Resampling.LANCZOS)

        if target_fmt == "original":
            pil_fmt = orig_fmt
        elif target_fmt in ("jpg", "jpeg"):
            pil_fmt = "JPEG"
        elif target_fmt == "webp":
            pil_fmt = "WEBP"
        else:
            pil_fmt = "PNG"

        if pil_fmt == "JPEG" and img.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            img = bg
        elif pil_fmt == "JPEG" and img.mode != "RGB":
            img = img.convert("RGB")
        elif pil_fmt in ("PNG", "WEBP") and img.mode == "P":
            img = img.convert("RGBA")

        out = io.BytesIO()
        save_kwargs: dict[str, Any] = {}
        if pil_fmt in ("JPEG", "WEBP"):
            save_kwargs["quality"] = quality
            save_kwargs["optimize"] = True
        elif pil_fmt == "PNG":
            save_kwargs["optimize"] = True

        img.save(out, format=pil_fmt, **save_kwargs)
        ext = "jpg" if pil_fmt == "JPEG" else pil_fmt.lower()
        mime = _MIME_TYPES.get(ext, "image/png")
        return out.getvalue(), ext, mime


async def stream_direct_passthrough(
    payload: StreamDownloadRequest,
    settings: Settings,
) -> StreamingResponse:
    """Pass direct progressive media chunks from upstream straight to the client via HTTP/2."""
    selected_proxy = settings.pick_upstream_proxy()
    target_url = payload.url
    req_headers: dict[str, str] = {}

    client = httpx.AsyncClient(
        timeout=httpx.Timeout(connect=10.0, read=60.0, write=10.0, pool=10.0),
        follow_redirects=False,
        proxy=selected_proxy,
        http2=True,
        limits=httpx.Limits(max_connections=40, max_keepalive_connections=20),
    )
    try:
        final_url, resp = await resolve_safe_redirect_async(target_url, client, method="GET")
    except UnsafeURLError:
        await client.aclose()
        raise
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="Could not reach media source.") from exc

    ctype = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if resp.status_code in (200, 206) and ctype.startswith("text/html"):
        await resp.aclose()
        try:
            resolved_url, resolved_headers, _resolved_title = await asyncio.to_thread(
                lambda: _resolve_stream_target_sync(payload, settings, proxy=selected_proxy)
            )
            req_headers = {
                k: v for k, v in resolved_headers.items() if k.lower() in ("user-agent", "referer", "origin")
            }
            final_url, resp = await resolve_safe_redirect_async(
                resolved_url,
                client,
                method="GET",
                headers=req_headers,
            )
            ctype = resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        except Exception:
            await client.aclose()
            raise

    if resp.status_code not in (200, 206):
        status = resp.status_code
        await resp.aclose()
        await client.aclose()
        if status in (403, 429):
            classified = classify_media_error(
                f"HTTP Error {status}",
                context="download",
                local_mode=settings.local_mode,
            )
            raise ProbeError.from_classified(classified)
        raise HTTPException(status_code=502, detail="Media source unavailable.")

    if ctype.startswith("text/html"):
        await resp.aclose()
        await client.aclose()
        raise HTTPException(status_code=422, detail="URL returned a web page instead of a media stream.")

    ext = PurePosixPath(urlparse(final_url).path).suffix.lower().lstrip(".")
    if not ext:
        ext = payload.container.value
    mime = ctype if ctype.startswith(("video/", "audio/")) else _MIME_TYPES.get(ext, "application/octet-stream")
    filename = _build_filename(payload.title, final_url, ext)

    headers: dict[str, str] = {
        "Content-Disposition": _content_disposition(filename),
        "Accept-Ranges": resp.headers.get("accept-ranges") or "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    }
    clen = resp.headers.get("content-length")
    if clen and clen.isdigit():
        headers["Content-Length"] = clen

    async def _stream_chunks() -> AsyncIterator[bytes]:
        try:
            async for chunk in resp.aiter_bytes(STREAM_CHUNK_BYTES):
                if chunk:
                    yield chunk
        finally:
            await resp.aclose()
            await client.aclose()

    return StreamingResponse(_stream_chunks(), media_type=mime, headers=headers)


def _resolve_stream_target_sync(
    payload: StreamDownloadRequest,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> tuple[str, dict[str, str], str | None]:
    """Resolve a direct or extractor stream URL without downloading anything to disk."""
    safe_url = validate_external_url(payload.url)
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    if _is_pinterest_host(safe_url):
        pin_res, canonical_pin_url = _probe_pinterest_pin(
            safe_url,
            settings,
            proxy=selected_proxy,
        )
        if pin_res is not None and pin_res.direct_url:
            return pin_res.direct_url, {}, payload.title or pin_res.title
        safe_url = canonical_pin_url
    try:
        final_url, status, headers = fetch_safe_head_sync(
            safe_url,
            timeout=5.0,
            proxy=selected_proxy,
        )
        ctype = headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if status in (200, 206) and (
            urlparse(final_url).path.lower().endswith(_DIRECT_EXTENSIONS)
            or ctype.startswith(("video/", "audio/"))
            or ctype in ("application/vnd.apple.mpegurl", "application/x-mpegurl")
        ):
            return final_url, {}, payload.title
    except UnsafeURLError:
        raise
    except Exception:
        pass

    is_audio = payload.kind == StreamDownloadKind.AUDIO or payload.container in _AUDIO_CONTAINERS
    fmt_id = (payload.format_id or "").strip()
    fmt_sel: Any
    if fmt_id and fmt_id != "direct" and not fmt_id.startswith("ffprobe-"):
        fmt_sel = build_exact_format_selector(
            fmt_id,
            is_audio=is_audio,
            prefer_mp4=payload.container == ContainerFormat.MP4,
            single_stream_only=True,
        )
    elif is_audio:
        fmt_sel = "bestaudio/best"
    elif fmt_id.startswith("ffprobe-h") and fmt_id.removeprefix("ffprobe-h").isdigit():
        h = int(fmt_id.removeprefix("ffprobe-h"))
        fmt_sel = f"best[height<={h}]/best"
    else:
        fmt_sel = "best"

    shared_ydl_opts: dict[str, Any] = {
        "skip_download": True,
        "noplaylist": True,
        "format": fmt_sel,
        "socket_timeout": 8,
        "retries": 0,
        "extractor_retries": 0,
    }
    active_logger = SanitizedYtdlpLogger(
        settings.upstream_proxies_list,
        abort_on_explicit_block=True,
    )

    def _run_resolve(fallback_clients: bool) -> Any:
        opts = {
            **build_base_ydl_opts(
                settings,
                fallback_clients=fallback_clients,
                logger=active_logger,
                proxy_url=selected_proxy,
            ),
            **shared_ydl_opts,
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(safe_url, download=False)

    try:
        try:
            info = _run_resolve(fallback_clients=False)
        except yt_dlp.utils.DownloadError as first_exc:
            if active_logger.saw_explicit_block or not should_retry_with_fallback_clients(
                first_exc, logger=active_logger
            ):
                raise
            info = _run_resolve(fallback_clients=True)
    except yt_dlp.utils.DownloadError as exc:
        raise ProbeError.from_classified(
            classify_media_error(exc, context="download", local_mode=settings.local_mode)
        ) from exc

    if not isinstance(info, dict):
        raise HTTPException(status_code=422, detail="Could not resolve playable media stream.")
    if info.get("has_drm") or info.get("drm"):
        raise ProbeError.from_classified(classify_media_error("drm protected", context="download"))

    resolved_url = info.get("url")
    if not isinstance(resolved_url, str) or not resolved_url.startswith(("http://", "https://")):
        # Pick highest matching single format with url
        for fmt in reversed(info.get("formats") or []):
            cand = fmt.get("url")
            if isinstance(cand, str) and cand.startswith(("http://", "https://")):
                resolved_url = cand
                break

    if not isinstance(resolved_url, str):
        raise HTTPException(status_code=422, detail="No direct stream URL available for this item.")

    validate_external_url(resolved_url)
    http_headers = {
        str(k): str(v).replace("\r", "").replace("\n", "")
        for k, v in (info.get("http_headers") or {}).items()
        if isinstance(k, str) and isinstance(v, str)
    }
    title = payload.title or str(info.get("title") or "").strip() or None
    return resolved_url, http_headers, title


def _build_ffmpeg_pipe_cmd(
    stream_url: str,
    http_headers: dict[str, str],
    payload: StreamDownloadRequest,
) -> tuple[list[str], str, str]:
    cmd: list[str] = [resolve_binary("ffmpeg"), "-y", "-nostdin", "-hide_banner", "-loglevel", "error"]

    ua = http_headers.get("User-Agent")
    if ua:
        cmd.extend(["-user_agent", ua])
    extra_hdrs = "".join(
        f"{k}: {v}\r\n"
        for k, v in http_headers.items()
        if k.lower() in ("referer", "origin")
    )
    if extra_hdrs:
        cmd.extend(["-headers", extra_hdrs])

    cmd.extend(["-i", stream_url])

    c = payload.container
    if payload.kind == StreamDownloadKind.AUDIO or c in _AUDIO_CONTAINERS:
        cmd.append("-vn")
        if c == ContainerFormat.MP3:
            cmd.extend(["-c:a", "libmp3lame", "-b:a", payload.audio_bitrate, "-id3v2_version", "3", "-f", "mp3"])
            ext, mime = "mp3", "audio/mpeg"
        elif c == ContainerFormat.M4A:
            cmd.extend(["-c:a", "aac", "-b:a", payload.audio_bitrate, "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"])
            ext, mime = "m4a", "audio/mp4"
        elif c == ContainerFormat.FLAC:
            cmd.extend(["-c:a", "flac", "-f", "flac"])
            ext, mime = "flac", "audio/flac"
        elif c == ContainerFormat.OPUS:
            cmd.extend(["-c:a", "libopus", "-b:a", payload.audio_bitrate, "-f", "opus"])
            ext, mime = "opus", "audio/opus"
        else:
            cmd.extend(["-c:a", "pcm_s16le", "-f", "wav"])
            ext, mime = "wav", "audio/wav"
    else:
        if c == ContainerFormat.WEBM:
            cmd.extend(["-c", "copy", "-f", "webm"])
            ext, mime = "webm", "video/webm"
        elif c == ContainerFormat.MKV:
            cmd.extend(["-c", "copy", "-f", "matroska"])
            ext, mime = "mkv", "video/x-matroska"
        else:
            cmd.extend(["-c", "copy", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"])
            ext, mime = "mp4", "video/mp4"

    for key, val in (
        ("title", payload.title),
        ("artist", payload.artist),
        ("album", payload.album),
        ("genre", payload.genre),
        ("date", payload.year),
    ):
        if val and val.strip():
            cmd.extend(["-metadata", f"{key}={val.strip()}"])

    cmd.append("pipe:1")
    return cmd, ext, mime


async def stream_ffmpeg_pipe(
    payload: StreamDownloadRequest,
    settings: Settings,
) -> StreamingResponse:
    """Pipe FFmpeg output straight from stdout (pipe:1) to the client with zero disk storage."""
    selected_proxy = settings.pick_upstream_proxy()
    stream_url, http_headers, resolved_title = await asyncio.to_thread(
        lambda: _resolve_stream_target_sync(payload, settings, proxy=selected_proxy)
    )
    cmd, ext, mime = _build_ffmpeg_pipe_cmd(stream_url, http_headers, payload)
    filename = _build_filename(payload.title or resolved_title, payload.url, ext)

    env = None
    if selected_proxy and selected_proxy.startswith(("http://", "https://")):
        env = {**os.environ, "http_proxy": selected_proxy, "https_proxy": selected_proxy}

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=env,
    )
    assert proc.stdout is not None

    first_chunk = await asyncio.to_thread(proc.stdout.read, STREAM_CHUNK_BYTES)
    if not first_chunk:
        if proc.poll() is None:
            proc.terminate()
            try:
                await asyncio.to_thread(proc.wait, 3)
            except Exception:
                proc.kill()
        try:
            proc.stdout.close()
        except Exception:
            pass
        raise HTTPException(
            status_code=422,
            detail="Could not stream this media into the requested format.",
        )

    async def _pipe_iter() -> AsyncIterator[bytes]:
        try:
            yield first_chunk
            while True:
                chunk = await asyncio.to_thread(proc.stdout.read, STREAM_CHUNK_BYTES)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                proc.stdout.close()
            except Exception:
                pass
            if proc.poll() is None:
                proc.terminate()
                try:
                    await asyncio.to_thread(proc.wait, 3)
                except Exception:
                    proc.kill()

    return StreamingResponse(
        _pipe_iter(),
        media_type=mime,
        headers={
            "Content-Disposition": _content_disposition(filename),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def handle_stream_download(
    payload: StreamDownloadRequest,
    settings: Settings,
) -> StreamingResponse:
    """Dispatch Mode A zero-disk streaming download based on media kind."""
    validate_external_url(payload.url)
    if payload.kind == StreamDownloadKind.IMAGE:
        return await stream_image_download(payload, settings)
    if payload.kind == StreamDownloadKind.DIRECT:
        return await stream_direct_passthrough(payload, settings)
    return await stream_ffmpeg_pipe(payload, settings)
