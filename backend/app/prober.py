"""Universal media stream and image inspector via Pillow, ffprobe fast-path, and yt-dlp."""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import subprocess
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import quote, unquote, urlparse

import yt_dlp
from PIL import Image, ImageOps

from app.config import Settings
from app.errors import ClassifiedMediaError, classify_media_error
from app.models import (
    ImageInfo,
    MediaFormatOption,
    PlaylistEntryItem,
    ProbeResponse,
    SuggestedMetadata,
)
from app.security import (
    UnsafeURLError,
    fetch_safe_bytes_sync,
    fetch_safe_head_sync,
    temporary_cookies_file,
    validate_external_url,
)
from app.spotify import SpotifyResolveError, is_spotify_host, probe_spotify_url
from app.ytdlp_helpers import (
    SanitizedYtdlpLogger,
    build_base_ydl_opts,
    resolve_binary,
    should_retry_with_fallback_clients,
)

_IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".svg")

_IMAGE_MIME_MAP = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
}

_AUDIO_EXTENSIONS = (".mp3", ".m4a", ".wav", ".ogg", ".flac", ".opus", ".aac")

_VIDEO_HLS_EXTENSIONS = (".m3u8", ".mp4", ".webm", ".mkv", ".mov")

_DIRECT_MEDIA_EXTENSIONS = _VIDEO_HLS_EXTENSIONS + _AUDIO_EXTENSIONS

_HLS_CONTENT_TYPES = {
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "vnd.apple.mpegurl",
    "audio/mpegurl",
    "audio/x-mpegurl",
}

_HLS_DRM_MARKERS = (
    "sample-aes",
    "com.apple.streamingkeydelivery",
    "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",
    "com.widevine.alpha",
    "com.microsoft.playready",
)


class ProbeError(Exception):
    """Base error raised during media stream probing."""

    def __init__(
        self,
        code: str,
        message: str,
        status_code: int = 422,
        *,
        title: str = "Could not inspect media",
        hint: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.title = title
        self.message = message
        self.hint = hint
        self.status_code = status_code

    @classmethod
    def from_classified(cls, classified: ClassifiedMediaError) -> ProbeError:
        return cls(
            code=classified.code,
            message=classified.message,
            status_code=classified.status_code,
            title=classified.title,
            hint=classified.hint,
        )


def _is_drm_protected(info: dict[str, Any]) -> bool:
    """Detect DRM markers reported by yt-dlp extractors or manifests."""
    if info.get("has_drm") or info.get("drm"):
        return True
    for fmt in info.get("formats") or []:
        if fmt.get("has_drm") or fmt.get("drm"):
            return True
    return False


def _pick_thumbnail(info: dict[str, Any]) -> str | None:
    thumb = info.get("thumbnail")
    if isinstance(thumb, str) and thumb.startswith(("http://", "https://")):
        return thumb
    thumbs = info.get("thumbnails") or []
    for item in reversed(thumbs):
        url = item.get("url")
        if isinstance(url, str) and url.startswith(("http://", "https://")):
            return url
    return None


def _extract_year(info: dict[str, Any]) -> str:
    release_year = info.get("release_year")
    if release_year:
        return str(release_year)
    upload_date = str(info.get("upload_date") or "")
    if len(upload_date) >= 4 and upload_date[:4].isdigit():
        return upload_date[:4]
    return str(datetime.now(timezone.utc).year)


def _classify_format(fmt: dict[str, Any]) -> str:
    vcodec = fmt.get("vcodec") or "none"
    acodec = fmt.get("acodec") or "none"
    proto = (fmt.get("protocol") or "").lower()
    if "m3u8" in proto:
        if vcodec != "none" or acodec != "none":
            return "hls"
    if vcodec != "none" and acodec != "none":
        return "video_audio"
    if vcodec != "none":
        return "video_only"
    return "audio_only"


def _build_format_label(fmt: dict[str, Any], kind: str) -> str:
    ext = (fmt.get("ext") or "bin").upper()
    height = fmt.get("height")
    fps = fmt.get("fps")
    tbr = fmt.get("tbr") or fmt.get("abr") or fmt.get("vbr")
    parts: list[str] = []
    if kind in ("video_audio", "video_only", "hls"):
        if height:
            res = f"{height}p"
            if height >= 2160:
                res += " 4K"
            elif height >= 720:
                res += " HD"
            if fps and fps > 30:
                res += f" {int(round(fps))}fps"
            parts.append(res)
        elif fmt.get("resolution") and fmt.get("resolution") != "audio only":
            parts.append(str(fmt["resolution"]))
        else:
            parts.append("Video")
        parts.append(ext)
        if kind == "hls":
            parts.append("HLS")
    else:
        abr = fmt.get("abr") or tbr
        parts.append("Audio")
        parts.append(ext)
        if abr:
            parts.append(f"{int(round(float(abr)))} kbps")
    return " / ".join(parts) if parts else ext


def _deduplicate_formats(raw_formats: list[dict[str, Any]]) -> list[MediaFormatOption]:
    """Filter out storyboards/broken formats and keep balanced video + audio choices."""
    seen: dict[tuple[str, str, int | None, str], MediaFormatOption] = {}
    for fmt in raw_formats:
        fmt_id = str(fmt.get("format_id") or "").strip()
        if not fmt_id:
            continue
        ext = str(fmt.get("ext") or "").lower()
        vcodec = fmt.get("vcodec")
        acodec = fmt.get("acodec")
        if ext == "mhtml" or vcodec == "images":
            continue
        if (vcodec in (None, "none")) and (acodec in (None, "none")) and "m3u8" not in (fmt.get("protocol") or ""):
            continue

        kind = _classify_format(fmt)
        height = fmt.get("height")
        if isinstance(height, float):
            height = int(height)
        tbr = fmt.get("tbr") or fmt.get("abr") or fmt.get("vbr")
        tbr_val = round(float(tbr), 1) if tbr else None
        filesize = fmt.get("filesize") or fmt.get("filesize_approx")
        size_val = int(filesize) if filesize else None

        option = MediaFormatOption(
            format_id=fmt_id,
            ext=ext or "mp4",
            label=_build_format_label(fmt, kind),
            kind=kind,
            resolution=fmt.get("resolution"),
            height=height,
            fps=float(fmt["fps"]) if fmt.get("fps") else None,
            vcodec=None if vcodec in (None, "none") else str(vcodec),
            acodec=None if acodec in (None, "none") else str(acodec),
            tbr_kbps=tbr_val,
            filesize_bytes=size_val,
            protocol=fmt.get("protocol"),
        )
        dedupe_key = (kind, ext, height, fmt_id)
        seen[dedupe_key] = option

    buckets: dict[str, list[MediaFormatOption]] = {
        "video_audio": [],
        "hls": [],
        "video_only": [],
        "audio_only": [],
    }
    for opt in seen.values():
        buckets.setdefault(opt.kind, []).append(opt)

    limits = {"video_audio": 10, "hls": 10, "video_only": 10, "audio_only": 8}
    ordered: list[MediaFormatOption] = []
    for kind in ("video_audio", "hls", "video_only", "audio_only"):
        group = buckets.get(kind, [])
        group.sort(key=lambda o: (-(o.height or 0), -(o.tbr_kbps or 0.0)))
        ordered.extend(group[: limits[kind]])

    return ordered


def _has_image_extension(url: str) -> bool:
    return urlparse(url).path.lower().endswith(_IMAGE_EXTENSIONS)


def _has_direct_media_extension(url: str) -> bool:
    return urlparse(url).path.lower().endswith(_DIRECT_MEDIA_EXTENSIONS)


def _has_audio_extension(url: str) -> bool:
    return urlparse(url).path.lower().endswith(_AUDIO_EXTENSIONS)


def _clean_content_type(raw_ct: str) -> str:
    return raw_ct.split(";", 1)[0].strip().lower()


def _is_direct_media_content_type(content_type: str) -> bool:
    ctype = _clean_content_type(content_type)
    return ctype.startswith(("video/", "audio/")) or ctype in _HLS_CONTENT_TYPES


def _inspect_url_headers(
    url: str, settings: Settings, *, proxy: str | None = None
) -> tuple[str, int, str, int | None]:
    """SSRF-safe HEAD/GET header check returning (final_url, status, content_type, content_length)."""
    try:
        final_url, status, headers = fetch_safe_head_sync(
            url,
            timeout=5.0,
            proxy=proxy if proxy is not None else settings.pick_upstream_proxy(),
        )
        lower_headers = {k.lower(): v for k, v in headers.items()}
        ctype = _clean_content_type(lower_headers.get("content-type", ""))
        clen_raw = lower_headers.get("content-length")
        clen = int(clen_raw) if clen_raw and clen_raw.isdigit() else None
        return final_url, status, ctype, clen
    except UnsafeURLError:
        raise
    except Exception:
        return url, 0, "", None


def _probe_image_in_memory(
    url: str,
    final_url: str,
    content_type: str,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> ProbeResponse | None:
    """Inspect a direct image URL in memory via Pillow without touching disk."""
    try:
        resolved_url, status, headers, raw_bytes = fetch_safe_bytes_sync(
            final_url,
            max_bytes=25 * 1024 * 1024,
            timeout=12.0,
            proxy=proxy if proxy is not None else settings.pick_upstream_proxy(),
        )
    except UnsafeURLError:
        raise
    except ValueError as exc:
        raise ProbeError("IMAGE_TOO_LARGE", str(exc), status_code=413, title="Image too large") from exc
    except Exception:
        return None

    if status != 200 or not raw_bytes:
        return None

    lower_headers = {k.lower(): v for k, v in headers.items()}
    ctype = _clean_content_type(lower_headers.get("content-type", "")) or content_type
    if ctype.startswith("text/html"):
        return None

    parsed = urlparse(url)
    stem = unquote(PurePosixPath(parsed.path).stem or "").strip() or (parsed.hostname or "image")
    domain_host = (parsed.hostname or "Open Image").replace("www.", "")
    width: int | None = None
    height: int | None = None
    orig_fmt = _IMAGE_MIME_MAP.get(ctype, "")

    if ctype == "image/svg+xml" or parsed.path.lower().endswith(".svg"):
        orig_fmt = "svg"
        text = raw_bytes[:16384].decode("utf-8", errors="ignore")
        vb_match = re.search(r'viewBox\s*=\s*["\']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)', text)
        if vb_match:
            width = int(float(vb_match.group(1)))
            height = int(float(vb_match.group(2)))
        output_formats = ["original"]
        resize_presets = ["original"]
    else:
        try:
            with Image.open(io.BytesIO(raw_bytes)) as img:
                transposed = ImageOps.exif_transpose(img)
                width, height = transposed.size
                raw_pil_fmt = (img.format or "").lower()
                if raw_pil_fmt == "jpeg":
                    orig_fmt = "jpg"
                elif raw_pil_fmt:
                    orig_fmt = raw_pil_fmt
        except Exception:
            if not ctype.startswith("image/"):
                return None

        if not orig_fmt:
            ext = PurePosixPath(parsed.path).suffix.lower().lstrip(".")
            orig_fmt = "jpg" if ext == "jpeg" else (ext or "png")
        output_formats = ["original", "png", "jpg", "webp"]
        resize_presets = ["original", "1920", "1080"]

    return ProbeResponse(
        source_type="image",
        url=url,
        webpage_url=url,
        direct_url=resolved_url,
        extractor="Image",
        title=stem,
        uploader=domain_host,
        duration_seconds=None,
        thumbnail_url=resolved_url,
        image_info=ImageInfo(
            width=width,
            height=height,
            original_format=orig_fmt,
            filesize_bytes=len(raw_bytes),
            preview_url=resolved_url,
            output_formats=output_formats,
            resize_presets=resize_presets,
        ),
        is_live=False,
        has_subtitles=False,
        formats=[],
        entries=[],
        suggested_metadata=SuggestedMetadata(
            title=stem,
            artist=domain_host,
            album="Images",
            year=str(datetime.now(timezone.utc).year),
            genre="Image",
        ),
    )


def _check_hls_manifest_drm(
    url: str, settings: Settings, *, proxy: str | None = None
) -> None:
    """Inspect HLS playlist headers for DRM signaling before invoking ffprobe."""
    try:
        _final, status, _headers, raw_bytes = fetch_safe_bytes_sync(
            url,
            max_bytes=512 * 1024,
            timeout=6.0,
            proxy=proxy if proxy is not None else settings.pick_upstream_proxy(),
        )
        if status != 200 or not raw_bytes:
            return
        snippet = raw_bytes[:131072].decode("utf-8", errors="ignore").lower()
        if any(marker in snippet for marker in _HLS_DRM_MARKERS):
            raise ProbeError.from_classified(
                classify_media_error("drm protected stream", context="inspect")
            )
    except ProbeError:
        raise
    except UnsafeURLError:
        raise
    except Exception:
        return


def _parse_fps(rate_str: str | None) -> float | None:
    if not rate_str or rate_str in ("0/0", "0"):
        return None
    if "/" in rate_str:
        num_s, den_s = rate_str.split("/", 1)
        try:
            num = float(num_s)
            den = float(den_s)
            return round(num / den, 2) if den > 0 and num > 0 else None
        except ValueError:
            return None
    try:
        val = float(rate_str)
        return round(val, 2) if val > 0 else None
    except ValueError:
        return None


def _ext_from_url_or_format(url: str, format_name: str, is_hls: bool, has_video: bool) -> str:
    if is_hls:
        return "mp4"
    suffix = PurePosixPath(urlparse(url).path).suffix.lower().lstrip(".")
    if suffix and suffix in {e.lstrip(".") for e in _DIRECT_MEDIA_EXTENSIONS}:
        return suffix
    lowered = format_name.lower()
    if "webm" in lowered or "matroska" in lowered:
        return "webm" if "webm" in lowered else "mkv"
    if "mp3" in lowered:
        return "mp3"
    if "wav" in lowered:
        return "wav"
    if "ogg" in lowered:
        return "ogg"
    if "flac" in lowered:
        return "flac"
    return "mp4" if has_video else "m4a"


def _probe_direct_via_ffprobe(
    url: str,
    content_type: str,
    content_length: int | None,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> ProbeResponse | None:
    """Fast-path probe for direct media files and open HLS playlists via ffprobe."""
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    ctype_lower = _clean_content_type(content_type)
    is_hls_hint = urlparse(url).path.lower().endswith(".m3u8") or ctype_lower in _HLS_CONTENT_TYPES
    if is_hls_hint:
        _check_hls_manifest_drm(url, settings, proxy=selected_proxy)

    cmd = [
        resolve_binary("ffprobe"),
        "-v",
        "error",
        "-rw_timeout",
        "15000000",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_programs",
        url,
    ]
    env = None
    if selected_proxy and selected_proxy.startswith(("http://", "https://")):
        env = {**os.environ, "http_proxy": selected_proxy, "https_proxy": selected_proxy}

    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
            env=env,
        )
    except (subprocess.SubprocessError, OSError):
        return None

    if proc.returncode != 0 or not proc.stdout.strip():
        return None

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return None

    fmt_info = data.get("format") or {}
    programs = data.get("programs") or []
    streams = data.get("streams") or []
    if not programs and not streams:
        return None

    format_name = str(fmt_info.get("format_name") or "").lower()
    is_hls = is_hls_hint or "hls" in format_name or "applehttp" in format_name

    duration_raw = fmt_info.get("duration")
    if not duration_raw:
        for st in streams:
            if st.get("duration"):
                duration_raw = st["duration"]
                break
    try:
        duration_sec = float(duration_raw) if duration_raw and float(duration_raw) > 0 else None
    except (TypeError, ValueError):
        duration_sec = None

    has_subtitles = any(s.get("codec_type") == "subtitle" for s in streams)
    formats: list[MediaFormatOption] = []
    has_video_anywhere = any(s.get("codec_type") == "video" for s in streams)

    if programs:
        by_height: dict[int, MediaFormatOption] = {}
        for prog in programs:
            prog_streams = prog.get("streams") or []
            vid = next((s for s in prog_streams if s.get("codec_type") == "video"), None)
            aud = next((s for s in prog_streams if s.get("codec_type") == "audio"), None)
            if not vid and not aud:
                continue
            if vid:
                has_video_anywhere = True
            tags = prog.get("tags") or {}
            bitrate_raw = tags.get("variant_bitrate") or (vid or aud or {}).get("bit_rate")
            try:
                tbr_kbps = round(float(bitrate_raw) / 1000.0, 1) if bitrate_raw else None
            except (TypeError, ValueError):
                tbr_kbps = None

            if vid and vid.get("height"):
                height = int(vid["height"])
                width = vid.get("width")
                fps = _parse_fps(vid.get("avg_frame_rate") or vid.get("r_frame_rate"))
                vcodec = str(vid.get("codec_name")) if vid.get("codec_name") else None
                acodec = str(aud.get("codec_name")) if aud and aud.get("codec_name") else None
                quality_tag = f"{height}p 4K" if height >= 2160 else (f"{height}p HD" if height >= 720 else f"{height}p")
                option = MediaFormatOption(
                    format_id=f"ffprobe-h{height}",
                    ext="mp4",
                    label=f"{quality_tag} / MP4 / HLS",
                    kind="hls" if is_hls else "video_audio",
                    resolution=f"{width}x{height}" if width else f"{height}p",
                    height=height,
                    fps=fps,
                    vcodec=vcodec,
                    acodec=acodec,
                    tbr_kbps=tbr_kbps,
                    filesize_bytes=None,
                    protocol="m3u8_native" if is_hls else "https",
                )
                prev = by_height.get(height)
                if not prev or (option.tbr_kbps or 0) > (prev.tbr_kbps or 0):
                    by_height[height] = option

        formats.extend(
            sorted(by_height.values(), key=lambda o: (-(o.height or 0), -(o.tbr_kbps or 0.0)))
        )

    if not formats:
        vid = next((s for s in streams if s.get("codec_type") == "video"), None)
        aud = next((s for s in streams if s.get("codec_type") == "audio"), None)
        if not vid and not aud:
            return None

        has_video = vid is not None
        ext = _ext_from_url_or_format(url, format_name, is_hls, has_video)
        bitrate_raw = fmt_info.get("bit_rate") or (vid or aud or {}).get("bit_rate")
        try:
            tbr_kbps = round(float(bitrate_raw) / 1000.0, 1) if bitrate_raw else None
        except (TypeError, ValueError):
            tbr_kbps = None

        size_raw = fmt_info.get("size") or content_length
        try:
            filesize_bytes = int(size_raw) if size_raw and int(size_raw) > 2048 and not is_hls else None
        except (TypeError, ValueError):
            filesize_bytes = None

        if vid:
            height = int(vid["height"]) if vid.get("height") else None
            width = vid.get("width")
            fps = _parse_fps(vid.get("avg_frame_rate") or vid.get("r_frame_rate"))
            kind = "hls" if is_hls else ("video_audio" if aud else "video_only")
            res_str = f"{width}x{height}" if width and height else (f"{height}p" if height else None)
            label_res = (
                f"{height}p 4K" if height and height >= 2160
                else f"{height}p HD" if height and height >= 720
                else f"{height}p" if height
                else "Video"
            )
            formats.append(
                MediaFormatOption(
                    format_id="direct",
                    ext=ext,
                    label=f"{label_res} / {ext.upper()}",
                    kind=kind,
                    resolution=res_str,
                    height=height,
                    fps=fps,
                    vcodec=str(vid.get("codec_name")) if vid.get("codec_name") else None,
                    acodec=str(aud.get("codec_name")) if aud and aud.get("codec_name") else None,
                    tbr_kbps=tbr_kbps,
                    filesize_bytes=filesize_bytes,
                    protocol="m3u8_native" if is_hls else "https",
                )
            )
        elif aud:
            formats.append(
                MediaFormatOption(
                    format_id="direct",
                    ext=ext,
                    label=f"Audio / {ext.upper()}",
                    kind="audio_only",
                    resolution="audio only",
                    height=None,
                    fps=None,
                    vcodec=None,
                    acodec=str(aud.get("codec_name")) if aud and aud.get("codec_name") else None,
                    tbr_kbps=tbr_kbps,
                    filesize_bytes=filesize_bytes,
                    protocol="m3u8_native" if is_hls else "https",
                )
            )

    tags = fmt_info.get("tags") or {}
    parsed = urlparse(url)
    stem = unquote(PurePosixPath(parsed.path).stem or "").strip()
    fallback_title = stem or (parsed.hostname or "Media Stream")
    title = str(tags.get("title") or fallback_title).strip() or fallback_title
    domain_host = (parsed.hostname or "Open Stream").replace("www.", "")
    uploader = str(tags.get("artist") or tags.get("album_artist") or domain_host).strip() or domain_host
    album = str(tags.get("album") or "Singles").strip() or "Singles"
    raw_date = str(tags.get("date") or tags.get("year") or "")
    year = raw_date[:4] if len(raw_date) >= 4 and raw_date[:4].isdigit() else str(datetime.now(timezone.utc).year)
    genre = str(tags.get("genre") or "Media").strip() or "Media"

    is_audio_only = (
        not is_hls
        and not has_video_anywhere
        and (_has_audio_extension(url) or ctype_lower.startswith("audio/"))
    )
    source_type = "hls" if is_hls else ("audio" if is_audio_only else "single")

    return ProbeResponse(
        source_type=source_type,
        url=url,
        webpage_url=url,
        direct_url=None if is_hls else url,
        extractor="Direct",
        title=title,
        uploader=uploader,
        duration_seconds=duration_sec,
        thumbnail_url=None,
        image_info=None,
        is_live=is_hls and duration_sec is None,
        has_subtitles=has_subtitles,
        formats=formats,
        entries=[],
        suggested_metadata=SuggestedMetadata(
            title=title,
            artist=uploader,
            album=album,
            year=year,
            genre=genre,
        ),
    )


_PINTEREST_PIN_ID_RE = re.compile(r"/pin/(?:[^/?#]+--)?(\d+)")
_PINTEREST_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)?(?:pinterest\.[a-z.]+|pin\.it)$")
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _is_pinterest_host(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower()
    return bool(_PINTEREST_HOST_RE.fullmatch(host))


def resolve_pinterest_canonical_url(
    url: str,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> tuple[str, str | None]:
    """Resolve pin.it short links and regional Pinterest pin URLs safely with SSRF checks."""
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    current = validate_external_url(url)
    match = _PINTEREST_PIN_ID_RE.search(urlparse(current).path)
    if match:
        pin_id = match.group(1)
        return f"https://www.pinterest.com/pin/{pin_id}/", pin_id

    host = (urlparse(current).hostname or "").lower()
    if host == "pin.it" or host.endswith(".pin.it") or "/pin/" not in urlparse(current).path:
        try:
            final_url, _status, _hdrs = fetch_safe_head_sync(
                current,
                timeout=6.0,
                proxy=selected_proxy,
                max_redirects=6,
                headers={"User-Agent": _BROWSER_UA},
            )
            current = final_url
        except UnsafeURLError:
            raise
        except Exception:
            pass

        match = _PINTEREST_PIN_ID_RE.search(urlparse(current).path)
        if match:
            pin_id = match.group(1)
            return f"https://www.pinterest.com/pin/{pin_id}/", pin_id

        # Some pin.it links return a 200 HTML page containing a canonical/meta refresh target
        try:
            resolved_url, status, _hdrs, raw = fetch_safe_bytes_sync(
                current,
                max_bytes=512 * 1024,
                timeout=8.0,
                proxy=selected_proxy,
                max_redirects=6,
                headers={"User-Agent": _BROWSER_UA},
            )
            current = resolved_url
            match = _PINTEREST_PIN_ID_RE.search(urlparse(current).path)
            if match:
                pin_id = match.group(1)
                return f"https://www.pinterest.com/pin/{pin_id}/", pin_id
            if status == 200 and raw:
                snippet = raw[:131072].decode("utf-8", errors="ignore")
                pin_match = re.search(
                    r"https?://(?:[a-z0-9-]+\.)?pinterest\.[a-z.]+/pin/(?:[^\"'\s<>]+--)?(\d+)",
                    snippet,
                )
                if pin_match:
                    pin_id = pin_match.group(1)
                    return f"https://www.pinterest.com/pin/{pin_id}/", pin_id
        except UnsafeURLError:
            raise
        except Exception:
            pass

    return current, None


def _pick_best_pinterest_image(images: dict[str, Any] | None) -> str | None:
    if not isinstance(images, dict):
        return None
    orig = images.get("orig")
    if isinstance(orig, dict) and isinstance(orig.get("url"), str):
        return orig["url"]
    best_url: str | None = None
    best_area = -1
    for item in images.values():
        if not isinstance(item, dict):
            continue
        cand = item.get("url")
        if not isinstance(cand, str) or not cand.startswith(("http://", "https://")):
            continue
        w = int(item.get("width") or 0)
        h = int(item.get("height") or 0)
        area = w * h
        if area > best_area:
            best_area = area
            best_url = cand
    return best_url


def _collect_pinterest_video_list(data: dict[str, Any]) -> dict[str, Any]:
    videos = data.get("videos")
    if isinstance(videos, dict) and isinstance(videos.get("video_list"), dict):
        return videos["video_list"]
    story = data.get("story_pin_data")
    if isinstance(story, dict):
        for page in story.get("pages") or []:
            if not isinstance(page, dict):
                continue
            for block in page.get("blocks") or []:
                if not isinstance(block, dict):
                    continue
                vid = block.get("video")
                if isinstance(vid, dict) and isinstance(vid.get("video_list"), dict):
                    return vid["video_list"]
    return {}


def _probe_pinterest_pin(
    url: str,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> tuple[ProbeResponse | None, str]:
    """Extract Pinterest video or original HD image pins cleanly with SSRF protection."""
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    canonical_url, pin_id = resolve_pinterest_canonical_url(url, settings, proxy=selected_proxy)
    if not pin_id:
        return None, canonical_url

    pin_data: dict[str, Any] | None = None
    api_query = quote(
        json.dumps(
            {"options": {"field_set_key": "unauth_react_main_pin", "id": pin_id}},
            separators=(",", ":"),
        )
    )
    api_url = f"https://www.pinterest.com/resource/PinResource/get/?data={api_query}"
    try:
        _u, status, _hdrs, raw = fetch_safe_bytes_sync(
            api_url,
            max_bytes=4 * 1024 * 1024,
            timeout=10.0,
            proxy=selected_proxy,
            headers={
                "User-Agent": _BROWSER_UA,
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "Referer": canonical_url,
                "X-Pinterest-PWS-Handler": "www/[username].js",
            },
        )
        if status == 200 and raw:
            parsed_json = json.loads(raw.decode("utf-8", errors="ignore"))
            cand = (parsed_json.get("resource_response") or {}).get("data")
            if isinstance(cand, dict):
                pin_data = cand
    except UnsafeURLError:
        raise
    except Exception:
        pin_data = None

    if pin_data:
        domain = str(pin_data.get("domain") or "").lower()
        embed = pin_data.get("embed")
        if domain != "uploaded by user" and isinstance(embed, dict) and embed.get("src"):
            return None, canonical_url

        raw_title = (
            pin_data.get("title")
            or pin_data.get("grid_title")
            or pin_data.get("seo_title")
            or pin_data.get("description")
            or f"Pinterest Pin {pin_id}"
        )
        title = str(raw_title).strip().splitlines()[0][:120].strip() or f"Pinterest Pin {pin_id}"
        attrib = pin_data.get("closeup_attribution") or pin_data.get("pinner") or {}
        uploader = (
            str(
                (attrib.get("full_name") if isinstance(attrib, dict) else None)
                or (attrib.get("username") if isinstance(attrib, dict) else None)
                or "Pinterest"
            ).strip()
            or "Pinterest"
        )
        images = pin_data.get("images")
        if not isinstance(images, dict):
            story = pin_data.get("story_pin_data")
            if isinstance(story, dict):
                for page in story.get("pages") or []:
                    if not isinstance(page, dict):
                        continue
                    if isinstance(page.get("image"), dict) and isinstance(page["image"].get("images"), dict):
                        images = page["image"]["images"]
                        break
                    for block in page.get("blocks") or []:
                        if isinstance(block, dict) and isinstance(block.get("image"), dict):
                            blk_imgs = block["image"].get("images")
                            if isinstance(blk_imgs, dict):
                                images = blk_imgs
                                break
                    if isinstance(images, dict):
                        break

        thumb_url = _pick_best_pinterest_image(images if isinstance(images, dict) else None)
        if thumb_url:
            try:
                thumb_url = validate_external_url(thumb_url)
            except UnsafeURLError:
                thumb_url = None

        video_list = _collect_pinterest_video_list(pin_data)
        if video_list:
            raw_formats: list[dict[str, Any]] = []
            best_direct_mp4: str | None = None
            best_mp4_area = -1
            duration_sec: float | None = None

            for fmt_id, fmt_dict in video_list.items():
                if not isinstance(fmt_dict, dict):
                    continue
                fmt_url = fmt_dict.get("url")
                if not isinstance(fmt_url, str) or not fmt_url.startswith(("http://", "https://")):
                    continue
                try:
                    fmt_url = validate_external_url(fmt_url)
                except UnsafeURLError:
                    continue

                dur_ms = fmt_dict.get("duration")
                if dur_ms and not duration_sec:
                    try:
                        duration_sec = round(float(dur_ms) / 1000.0, 2)
                    except (TypeError, ValueError):
                        pass

                width = fmt_dict.get("width")
                height = fmt_dict.get("height")
                ext = PurePosixPath(urlparse(fmt_url).path).suffix.lower().lstrip(".") or "mp4"
                is_hls_fmt = "hls" in str(fmt_id).lower() or ext == "m3u8"
                raw_formats.append(
                    {
                        "format_id": str(fmt_id),
                        "ext": "mp4" if is_hls_fmt else ext,
                        "height": int(height) if height else None,
                        "resolution": f"{width}x{height}" if width and height else None,
                        "vcodec": "h264",
                        "acodec": "aac",
                        "protocol": "m3u8_native" if is_hls_fmt else "https",
                        "url": fmt_url,
                    }
                )
                if not is_hls_fmt and ext == "mp4":
                    area = int(width or 0) * int(height or 0)
                    if area >= best_mp4_area:
                        best_mp4_area = area
                        best_direct_mp4 = fmt_url

            formats = _deduplicate_formats(raw_formats)
            if formats:
                only_hls = all(f.kind == "hls" for f in formats)
                return (
                    ProbeResponse(
                        source_type="hls" if only_hls else "single",
                        url=canonical_url,
                        webpage_url=canonical_url,
                        direct_url=best_direct_mp4,
                        extractor="Pinterest",
                        title=title,
                        uploader=uploader,
                        duration_seconds=duration_sec,
                        thumbnail_url=thumb_url,
                        image_info=None,
                        is_live=False,
                        has_subtitles=False,
                        formats=formats,
                        entries=[],
                        suggested_metadata=SuggestedMetadata(
                            title=title,
                            artist=uploader,
                            album="Pinterest",
                            year=str(datetime.now(timezone.utc).year),
                            genre="Video",
                        ),
                    ),
                    canonical_url,
                )

        if thumb_url:
            image_res = _probe_image_in_memory(
                thumb_url,
                thumb_url,
                "",
                settings,
                proxy=selected_proxy,
            )
            if image_res is not None:
                image_res.webpage_url = canonical_url
                image_res.extractor = "Pinterest"
                image_res.title = title
                image_res.uploader = uploader
                image_res.direct_url = thumb_url
                image_res.suggested_metadata = SuggestedMetadata(
                    title=title,
                    artist=uploader,
                    album="Pinterest",
                    year=str(datetime.now(timezone.utc).year),
                    genre="Image",
                )
                return image_res, canonical_url

    # HTML meta-tag fallback for public Pinterest pins when API JSON is unavailable
    try:
        _final, html_status, _hdrs, raw_html = fetch_safe_bytes_sync(
            canonical_url,
            max_bytes=2 * 1024 * 1024,
            timeout=10.0,
            proxy=selected_proxy,
            headers={"User-Agent": _BROWSER_UA, "Accept": "text/html,application/xhtml+xml"},
        )
        if html_status == 200 and raw_html:
            html_text = raw_html.decode("utf-8", errors="ignore")

            def _meta_content(prop: str) -> str | None:
                m = re.search(
                    rf'<meta[^>]+(?:property|name)=["\']{re.escape(prop)}["\'][^>]+content=["\']([^"\']+)["\']',
                    html_text,
                    re.IGNORECASE,
                )
                if not m:
                    m = re.search(
                        rf'<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']{re.escape(prop)}["\']',
                        html_text,
                        re.IGNORECASE,
                    )
                return m.group(1).strip() if m else None

            og_title = _meta_content("og:title") or _meta_content("twitter:title") or f"Pinterest Pin {pin_id}"
            og_video = _meta_content("og:video:url") or _meta_content("og:video:secure_url") or _meta_content("og:video")
            og_image = _meta_content("og:image") or _meta_content("twitter:image:src")

            if og_video and og_video.startswith(("http://", "https://")):
                safe_vid = validate_external_url(og_video)
                direct_vid = _probe_direct_via_ffprobe(safe_vid, "", None, settings, proxy=selected_proxy)
                if direct_vid is not None:
                    direct_vid.webpage_url = canonical_url
                    direct_vid.extractor = "Pinterest"
                    direct_vid.title = og_title[:120]
                    direct_vid.uploader = "Pinterest"
                    if og_image and og_image.startswith(("http://", "https://")):
                        try:
                            direct_vid.thumbnail_url = validate_external_url(og_image)
                        except UnsafeURLError:
                            pass
                    return direct_vid, canonical_url

            if og_image and og_image.startswith(("http://", "https://")):
                safe_img = validate_external_url(og_image)
                # Upgrade standard Pinterest thumbnail size path (/236x/, /474x/, /736x/) to /originals/ when available
                upgraded = re.sub(r"/(?:236x|474x|564x|736x)/", "/originals/", safe_img)
                if upgraded != safe_img:
                    try:
                        _u, up_status, _uh, _ub = _inspect_url_headers(upgraded, settings, proxy=selected_proxy)
                        if up_status == 200:
                            safe_img = upgraded
                    except Exception:
                        pass
                image_res = _probe_image_in_memory(safe_img, safe_img, "", settings, proxy=selected_proxy)
                if image_res is not None:
                    image_res.webpage_url = canonical_url
                    image_res.extractor = "Pinterest"
                    image_res.title = og_title[:120]
                    image_res.uploader = "Pinterest"
                    image_res.direct_url = safe_img
                    image_res.suggested_metadata.title = og_title[:120]
                    image_res.suggested_metadata.artist = "Pinterest"
                    image_res.suggested_metadata.album = "Pinterest"
                    return image_res, canonical_url
    except UnsafeURLError:
        raise
    except Exception:
        pass

    return None, canonical_url


def _sync_probe(
    url: str,
    include_playlist: bool,
    settings: Settings,
    cookies_txt: str | None = None,
    ydl_logger: SanitizedYtdlpLogger | None = None,
) -> ProbeResponse:
    selected_proxy = settings.pick_upstream_proxy()
    probe_url = url

    # 0. Spotify public metadata lookup + open non-DRM audio matching (never touches DRM streams).
    if is_spotify_host(url):
        try:
            return probe_spotify_url(url, settings, proxy=selected_proxy)
        except SpotifyResolveError as exc:
            raise ProbeError.from_classified(exc.to_classified()) from exc

    # 1. Inspect URL headers safely (resolves redirects with SSRF validation on every hop)
    if not cookies_txt:
        final_url, status, content_type, content_length = _inspect_url_headers(
            url, settings, proxy=selected_proxy
        )

        # 1a. Image fast-path (Pillow in-memory)
        if status in (0, 200) and (content_type in _IMAGE_MIME_MAP or content_type.startswith("image/") or _has_image_extension(final_url)):
            image_res = _probe_image_in_memory(
                url, final_url, content_type, settings, proxy=selected_proxy
            )
            if image_res is not None:
                return image_res

        # 1b. Direct media & HLS fast-path via ffprobe
        if status in (0, 200, 206) and (_has_direct_media_extension(final_url) or _is_direct_media_content_type(content_type)):
            direct_res = _probe_direct_via_ffprobe(
                final_url, content_type, content_length, settings, proxy=selected_proxy
            )
            if direct_res is not None:
                return direct_res

        # 1c. Dedicated Pinterest video & HD image pin support (including pin.it short links)
        if _is_pinterest_host(url) or _is_pinterest_host(final_url):
            pin_res, canonical_pin_url = _probe_pinterest_pin(
                final_url if _is_pinterest_host(final_url) else url,
                settings,
                proxy=selected_proxy,
            )
            if pin_res is not None:
                return pin_res
            probe_url = canonical_pin_url

    # 2. Fallback to yt-dlp for supported public webpage video / social / Reel links
    active_logger = ydl_logger or SanitizedYtdlpLogger(
        settings.upstream_proxies_list,
        abort_on_explicit_block=True,
    )
    shared_ydl_opts: dict[str, Any] = {
        "skip_download": True,
        "extract_flat": "in_playlist" if include_playlist else False,
        "noplaylist": not include_playlist,
        "socket_timeout": 8,
        "retries": 0,
        "extractor_retries": 0,
        "playlistend": settings.max_playlist_items,
        "ignoreerrors": False,
    }

    def _run_extract(fallback_clients: bool) -> Any:
        opts = {
            **build_base_ydl_opts(
                settings,
                fallback_clients=fallback_clients,
                logger=active_logger,
                proxy_url=selected_proxy,
            ),
            **shared_ydl_opts,
        }
        with temporary_cookies_file(cookies_txt, target_url=probe_url) as cookie_path:
            if cookie_path is not None:
                opts["cookiefile"] = str(cookie_path)
            elif settings.clean_cookies_from_browser:
                opts["cookiesfrombrowser"] = (settings.clean_cookies_from_browser,)
            with yt_dlp.YoutubeDL(opts) as ydl:
                return ydl.extract_info(probe_url, download=False)

    try:
        try:
            info = _run_extract(fallback_clients=False)
        except yt_dlp.utils.DownloadError as first_exc:
            if active_logger.saw_explicit_block or not should_retry_with_fallback_clients(
                first_exc, logger=active_logger
            ):
                raise
            print(
                "[yt-dlp INFO] Retrying probe with fallback YouTube player clients (mweb,tv,web_safari).",
                flush=True,
            )
            info = _run_extract(fallback_clients=True)
    except yt_dlp.utils.DownloadError as exc:
        classified = classify_media_error(exc, context="inspect", local_mode=settings.local_mode)
        if classified.code == "UPSTREAM_TIMEOUT" and active_logger.saw_cloud_block:
            classified = classify_media_error(
                "failed to extract any player response",
                context="inspect",
                local_mode=settings.local_mode,
            )
        elif active_logger.saw_explicit_block and classified.code != "CLOUD_HOST_RESTRICTED":
            classified = classify_media_error("http error 403", context="inspect", local_mode=settings.local_mode)
        raise ProbeError.from_classified(classified) from exc
    except ValueError as exc:
        raise ProbeError(
            "INVALID_INPUT",
            "Invalid request parameters.",
            status_code=400,
            title="Invalid request",
            hint="Verify your URL and try again.",
        ) from exc
    except Exception as exc:
        classified = classify_media_error(exc, context="inspect")
        raise ProbeError.from_classified(classified) from exc

    if not isinstance(info, dict):
        raise ProbeError(
            "UNSUPPORTED_OR_PRIVATE",
            "No playable stream metadata was returned for this URL.",
            status_code=422,
            title="No stream metadata returned",
            hint="Confirm the link opens publicly in a browser, or use a direct .mp4 / .m3u8 URL.",
        )

    if _is_drm_protected(info):
        classified_drm = classify_media_error("drm protected stream", context="inspect")
        raise ProbeError.from_classified(classified_drm)

    is_playlist = info.get("_type") in ("playlist", "multi_video") or bool(info.get("entries"))
    parsed_path = urlparse(url).path.lower()

    entries: list[PlaylistEntryItem] = []
    if is_playlist:
        raw_entries = list(info.get("entries") or [])[: settings.max_playlist_items]
        for idx, entry in enumerate(raw_entries, start=1):
            if not isinstance(entry, dict):
                continue
            entry_url = entry.get("webpage_url") or entry.get("url") or ""
            if not isinstance(entry_url, str) or not entry_url.startswith(("http://", "https://")):
                continue
            entries.append(
                PlaylistEntryItem(
                    index=idx,
                    id=str(entry.get("id") or idx),
                    title=str(entry.get("title") or f"Track {idx}"),
                    url=entry_url,
                    duration_seconds=float(entry["duration"]) if entry.get("duration") else None,
                    thumbnail_url=_pick_thumbnail(entry),
                    uploader=entry.get("uploader") or entry.get("channel") or info.get("uploader"),
                )
            )
        source_type = "playlist"
    elif parsed_path.endswith(".m3u8") or any(
        "m3u8" in str(f.get("protocol") or "").lower() for f in (info.get("formats") or [])
    ):
        source_type = "hls"
    else:
        source_type = "single"

    title = str(info.get("title") or urlparse(url).path.rsplit("/", 1)[-1] or "Untitled Stream")
    uploader = str(info.get("uploader") or info.get("channel") or info.get("extractor_key") or "Open Stream")
    album = str(info.get("album") or info.get("playlist_title") or (title if is_playlist else "Singles"))
    year = _extract_year(info)
    genre = str(info.get("genre") or (info.get("categories") or ["Media"])[0] or "Media")

    formats = _deduplicate_formats(list(info.get("formats") or []))
    subtitles = info.get("subtitles") or info.get("automatic_captions") or {}
    if source_type == "single" and formats and all(f.kind == "audio_only" for f in formats):
        source_type = "audio"

    return ProbeResponse(
        source_type=source_type,
        url=url,
        webpage_url=str(info.get("webpage_url") or url),
        extractor=str(info.get("extractor_key") or info.get("extractor") or "Generic"),
        title=title,
        uploader=uploader,
        duration_seconds=float(info["duration"]) if info.get("duration") else None,
        thumbnail_url=_pick_thumbnail(info),
        image_info=None,
        is_live=bool(info.get("is_live")),
        has_subtitles=bool(subtitles),
        formats=formats,
        entries=entries,
        suggested_metadata=SuggestedMetadata(
            title=title,
            artist=str(info.get("artist") or uploader),
            album=album,
            year=year,
            genre=genre,
        ),
    )


async def probe_media_url(
    url: str,
    include_playlist: bool,
    settings: Settings,
    cookies_txt: str | None = None,
) -> ProbeResponse:
    """Validate URL for SSRF safety and probe media metadata asynchronously."""
    safe_url = validate_external_url(url)
    ydl_logger = SanitizedYtdlpLogger(
        settings.upstream_proxies_list,
        abort_on_explicit_block=True,
    )
    effective_timeout = (
        max(settings.probe_timeout_seconds, 32)
        if is_spotify_host(safe_url)
        else settings.probe_timeout_seconds
    )
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(
                _sync_probe,
                safe_url,
                include_playlist,
                settings,
                cookies_txt,
                ydl_logger,
            ),
            timeout=effective_timeout,
        )
    except (asyncio.TimeoutError, TimeoutError) as exc:
        raw_reason = (
            "failed to extract any player response"
            if ydl_logger.saw_cloud_block
            else "timed out"
        )
        raise ProbeError.from_classified(
            classify_media_error(raw_reason, context="inspect", local_mode=settings.local_mode)
        ) from exc
