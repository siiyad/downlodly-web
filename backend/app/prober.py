"""Media stream probing and format extraction via direct ffprobe fast-path and yt-dlp."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import unquote, urljoin, urlparse

import httpx
import yt_dlp

from app.config import Settings
from app.errors import ClassifiedMediaError, classify_media_error
from app.models import (
    MediaFormatOption,
    PlaylistEntryItem,
    ProbeResponse,
    SuggestedMetadata,
)
from app.security import UnsafeURLError, temporary_cookies_file, validate_external_url

_DIRECT_MEDIA_EXTENSIONS = (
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
            if fps and fps > 30:
                res += f"{int(round(fps))}"
            parts.append(res)
        elif fmt.get("resolution") and fmt.get("resolution") != "audio only":
            parts.append(str(fmt["resolution"]))
        else:
            parts.append("Video")
        parts.append(ext)
        if kind == "video_only":
            parts.append("auto-mux audio")
        elif kind == "hls":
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


def _has_direct_extension(url: str) -> bool:
    path = urlparse(url).path.lower()
    return any(path.endswith(ext) for ext in _DIRECT_MEDIA_EXTENSIONS)


def _is_direct_content_type(content_type: str) -> bool:
    ctype = content_type.split(";", 1)[0].strip().lower()
    return ctype.startswith(("video/", "audio/")) or ctype in _HLS_CONTENT_TYPES


def _inspect_direct_url_headers(
    url: str, settings: Settings
) -> tuple[str, str, int | None, bool]:
    """Perform an SSRF-safe HEAD (or fallback header GET) to detect direct media streams."""
    current = url
    proxy = settings.clean_upstream_proxy
    headers = {"User-Agent": "Downlodly/1.0"}

    try:
        with httpx.Client(timeout=5.0, follow_redirects=False, proxy=proxy) as client:
            for _ in range(4):
                resp = client.head(current, headers=headers)
                if resp.status_code in (405, 501):
                    with client.stream("GET", current, headers=headers) as stream_resp:
                        resp = stream_resp
                        if resp.status_code in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("location")
                            if not loc:
                                break
                            current = validate_external_url(urljoin(current, loc))
                            continue
                        ctype = resp.headers.get("content-type", "")
                        clen_raw = resp.headers.get("content-length")
                        clen = int(clen_raw) if clen_raw and clen_raw.isdigit() else None
                        return current, ctype, clen, _has_direct_extension(current) or _is_direct_content_type(ctype)

                if resp.status_code in (301, 302, 303, 307, 308):
                    loc = resp.headers.get("location")
                    if not loc:
                        break
                    current = validate_external_url(urljoin(current, loc))
                    continue

                ctype = resp.headers.get("content-type", "")
                clen_raw = resp.headers.get("content-length")
                clen = int(clen_raw) if clen_raw and clen_raw.isdigit() else None
                is_direct = _has_direct_extension(current) or _is_direct_content_type(ctype)
                return current, ctype, clen, is_direct
    except UnsafeURLError:
        raise
    except Exception:
        pass

    return current, "", None, _has_direct_extension(current)


def _check_hls_manifest_drm(url: str, settings: Settings) -> None:
    """Inspect HLS playlist headers for DRM signaling before invoking ffprobe."""
    proxy = settings.clean_upstream_proxy
    try:
        with httpx.Client(timeout=6.0, follow_redirects=False, proxy=proxy) as client:
            resp = client.get(url, headers={"User-Agent": "Downlodly/1.0"})
            if resp.status_code != 200:
                return
            snippet = resp.text[:131072].lower()
            if any(marker in snippet for marker in _HLS_DRM_MARKERS):
                raise ProbeError.from_classified(
                    classify_media_error("drm protected stream", context="inspect")
                )
    except ProbeError:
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
) -> ProbeResponse | None:
    """Fast-path probe for direct media files and open HLS playlists via ffprobe."""
    ctype_lower = content_type.split(";", 1)[0].strip().lower()
    is_hls_hint = urlparse(url).path.lower().endswith(".m3u8") or ctype_lower in _HLS_CONTENT_TYPES
    if is_hls_hint:
        _check_hls_manifest_drm(url, settings)

    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-rw_timeout",
        "12000000",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_programs",
        url,
    ]
    env = None
    proxy = settings.clean_upstream_proxy
    if proxy and proxy.startswith(("http://", "https://")):
        env = {**os.environ, "http_proxy": proxy, "https_proxy": proxy}

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=15,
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

    if programs:
        by_height: dict[int, MediaFormatOption] = {}
        for prog in programs:
            prog_streams = prog.get("streams") or []
            vid = next((s for s in prog_streams if s.get("codec_type") == "video"), None)
            aud = next((s for s in prog_streams if s.get("codec_type") == "audio"), None)
            if not vid and not aud:
                continue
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
                option = MediaFormatOption(
                    format_id=f"ffprobe-h{height}",
                    ext="mp4",
                    label=f"{height}p / MP4 / HLS",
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
            label_res = f"{height}p" if height else "Video"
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
                    acodec=str(aud.get("codec_name")) if aud.get("codec_name") else None,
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

    return ProbeResponse(
        source_type="hls" if is_hls else "single",
        url=url,
        webpage_url=url,
        extractor="Direct",
        title=title,
        uploader=uploader,
        duration_seconds=duration_sec,
        thumbnail_url=None,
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


def _sync_probe(
    url: str,
    include_playlist: bool,
    settings: Settings,
    cookies_txt: str | None = None,
) -> ProbeResponse:
    # 1. Direct media & HLS fast-path via ffprobe (avoids yt-dlp overhead on direct streams)
    if not cookies_txt:
        final_url, content_type, content_length, is_direct = _inspect_direct_url_headers(url, settings)
        if is_direct:
            direct_res = _probe_direct_via_ffprobe(final_url, content_type, content_length, settings)
            if direct_res is not None:
                return direct_res

    # 2. Fallback to yt-dlp for supported public webpage links
    ydl_opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "extract_flat": "in_playlist" if include_playlist else False,
        "noplaylist": not include_playlist,
        "socket_timeout": 20,
        "retries": 1,
        "extractor_retries": 0,
        "playlistend": settings.max_playlist_items,
        "ignoreerrors": False,
    }
    if settings.clean_upstream_proxy:
        ydl_opts["proxy"] = settings.clean_upstream_proxy

    try:
        with temporary_cookies_file(cookies_txt) as cookie_path:
            if cookie_path is not None:
                ydl_opts["cookiefile"] = str(cookie_path)
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=False)
    except yt_dlp.utils.DownloadError as exc:
        classified = classify_media_error(exc, context="inspect")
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

    return ProbeResponse(
        source_type=source_type,
        url=url,
        webpage_url=str(info.get("webpage_url") or url),
        extractor=str(info.get("extractor_key") or info.get("extractor") or "Generic"),
        title=title,
        uploader=uploader,
        duration_seconds=float(info["duration"]) if info.get("duration") else None,
        thumbnail_url=_pick_thumbnail(info),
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
    return await asyncio.wait_for(
        asyncio.to_thread(_sync_probe, safe_url, include_playlist, settings, cookies_txt),
        timeout=settings.probe_timeout_seconds,
    )
