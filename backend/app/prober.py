"""Media stream probing and format extraction via yt-dlp."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

import yt_dlp

from app.config import Settings
from app.errors import ClassifiedMediaError, classify_media_error
from app.models import (
    MediaFormatOption,
    PlaylistEntryItem,
    ProbeResponse,
    SuggestedMetadata,
)
from app.security import temporary_cookies_file, validate_external_url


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
        can_retry_with_cookies: bool = False,
        can_retry_locally: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.title = title
        self.message = message
        self.hint = hint
        self.status_code = status_code
        self.can_retry_with_cookies = can_retry_with_cookies
        self.can_retry_locally = can_retry_locally

    @classmethod
    def from_classified(cls, classified: ClassifiedMediaError) -> ProbeError:
        return cls(
            code=classified.code,
            message=classified.message,
            status_code=classified.status_code,
            title=classified.title,
            hint=classified.hint,
            can_retry_with_cookies=classified.can_retry_with_cookies,
            can_retry_locally=classified.can_retry_locally,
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


def _sync_probe(
    url: str,
    include_playlist: bool,
    settings: Settings,
    cookies_txt: str | None = None,
) -> ProbeResponse:
    ydl_opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "extract_flat": "in_playlist" if include_playlist else False,
        "noplaylist": not include_playlist,
        "socket_timeout": 20,
        "playlistend": settings.max_playlist_items,
        "ignoreerrors": False,
    }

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
            "INVALID_COOKIES",
            str(exc),
            status_code=400,
            title="Invalid session cookies file",
            hint="Provide a standard Netscape cookies.txt under 512 KB.",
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
            hint="Confirm the link opens publicly in a browser, or test with a direct .mp4 / .m3u8 URL.",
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
