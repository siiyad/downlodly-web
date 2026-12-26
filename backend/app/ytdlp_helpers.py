"""Shared yt-dlp configuration, client fallback helpers, and sanitized stdout logging."""

from __future__ import annotations

from pathlib import Path
import re
import shutil
from typing import Any, Callable, Iterator, Sequence
from urllib.parse import urlparse

import yt_dlp

from app.config import Settings

_CREDENTIAL_URL_RE = re.compile(r"(https?|socks5h?)://[^/\s@]+@")

_PLAYER_FALLBACK_MARKERS = (
    "failed to extract any player response",
    "unable to extract initial player response",
)

_EXPLICIT_HTTP_BLOCK_MARKERS = (
    "http error 403",
    "403 forbidden",
    "http error 429",
    "too many requests",
    "confirm you're not a bot",
    "confirm you\u2019re not a bot",
    "sign in to confirm",
)

_CLOUD_BLOCK_LOG_MARKERS = (
    *_EXPLICIT_HTTP_BLOCK_MARKERS,
    *_PLAYER_FALLBACK_MARKERS,
)

ARIA2C_ARGS: list[str] = [
    "-x",
    "16",
    "-s",
    "16",
    "-k",
    "1M",
    "--file-allocation=none",
    "--max-connection-per-server=16",
]

ARIA2C_LOCAL_ARGS: list[str] = [
    "-x",
    "4",
    "-s",
    "4",
    "-k",
    "1M",
    "--file-allocation=none",
    "--max-connection-per-server=4",
]

_ARIA2C_SKIP_HOST_SUFFIXES = (
    "youtube.com",
    "youtu.be",
    "googlevideo.com",
    "instagram.com",
    "cdninstagram.com",
    "tiktok.com",
    "tiktokcdn.com",
    "tiktokv.com",
)

HIGH_SPEED_CONCURRENT_FRAGMENTS = 12
LOCAL_CONCURRENT_FRAGMENTS = 4
HIGH_SPEED_CHUNK_SIZE_BYTES = 10 * 1024 * 1024  # 10 MB


def resolve_binary(name: str) -> str:
    """Resolve an executable from PATH, falling back to imageio-ffmpeg when installed."""
    found = shutil.which(name)
    if found:
        return found
    if name == "ffmpeg":
        try:
            import imageio_ffmpeg

            exe = imageio_ffmpeg.get_ffmpeg_exe()
            if exe and Path(exe).is_file():
                return exe
        except Exception:
            pass
    return name


def detect_aria2c() -> str | None:
    """Detect aria2c binary locally on Linux/Docker or Windows."""
    return shutil.which("aria2c")


def _should_skip_aria2c_for_url(url: str | None) -> bool:
    if not url:
        return False
    host = (urlparse(url).hostname or "").strip().lower()
    if not host:
        return False
    return any(host == suffix or host.endswith(f".{suffix}") for suffix in _ARIA2C_SKIP_HOST_SUFFIXES)


def build_speed_ydl_opts(
    *,
    use_aria2c: bool = True,
    is_hls: bool = False,
    has_clip: bool = False,
    local_mode: bool = False,
    target_url: str | None = None,
) -> dict[str, Any]:
    """Build parallel-fragment and multi-connection transfer options for yt-dlp downloads."""
    opts: dict[str, Any] = {
        "concurrent_fragment_downloads": LOCAL_CONCURRENT_FRAGMENTS if local_mode else HIGH_SPEED_CONCURRENT_FRAGMENTS,
        "http_chunk_size": HIGH_SPEED_CHUNK_SIZE_BYTES,
    }
    skip_for_host = local_mode and _should_skip_aria2c_for_url(target_url)
    if use_aria2c and not is_hls and not has_clip and not skip_for_host:
        aria2c_path = detect_aria2c()
        if aria2c_path:
            opts["external_downloader"] = {
                "http": aria2c_path,
                "https": aria2c_path,
            }
            opts["external_downloader_args"] = {
                "aria2c": list(ARIA2C_LOCAL_ARGS if local_mode else ARIA2C_ARGS),
            }
    return opts


def _is_drm_format(fmt: dict[str, Any]) -> bool:
    return bool(fmt.get("has_drm") or fmt.get("drm"))


def _has_video(fmt: dict[str, Any]) -> bool:
    return (fmt.get("vcodec") or "none") != "none"


def _has_audio(fmt: dict[str, Any]) -> bool:
    return (fmt.get("acodec") or "none") != "none"


def _pick_best_audio(formats: list[dict[str, Any]], *, prefer_mp4: bool) -> dict[str, Any] | None:
    audio_candidates = [f for f in formats if _has_audio(f) and not _has_video(f)]
    if not audio_candidates:
        audio_candidates = [f for f in formats if _has_audio(f)]
    if not audio_candidates:
        return None

    def _score(fmt: dict[str, Any]) -> tuple[int, int, float]:
        acodec = str(fmt.get("acodec") or "").lower()
        ext = str(fmt.get("ext") or "").lower()
        mp4_codec_rank = 1 if (prefer_mp4 and acodec.startswith(("mp4a", "aac"))) else 0
        mp4_ext_rank = 1 if (prefer_mp4 and ext == "m4a") else 0
        bitrate = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
        return (mp4_codec_rank, mp4_ext_rank, bitrate)

    return max(audio_candidates, key=_score)


def _pick_fallback_format(
    formats: list[dict[str, Any]],
    *,
    is_audio: bool,
    prefer_mp4: bool,
    single_stream_only: bool,
) -> dict[str, Any] | None:
    if not formats:
        return None
    if is_audio:
        return _pick_best_audio(formats, prefer_mp4=prefer_mp4) or formats[-1]

    def _video_score(fmt: dict[str, Any]) -> tuple[int, int, int, float]:
        vcodec = str(fmt.get("vcodec") or "").lower()
        ext = str(fmt.get("ext") or "").lower()
        mp4_vcodec_rank = 1 if (prefer_mp4 and vcodec.startswith("avc1")) else 0
        mp4_ext_rank = 1 if (prefer_mp4 and ext == "mp4") else 0
        height = int(fmt.get("height") or 0)
        bitrate = float(fmt.get("tbr") or fmt.get("vbr") or 0.0)
        return (mp4_vcodec_rank, mp4_ext_rank, height, bitrate)

    combined = [f for f in formats if _has_video(f) and _has_audio(f)]
    if single_stream_only:
        if combined:
            return max(combined, key=_video_score)
        videos = [f for f in formats if _has_video(f)]
        return max(videos, key=_video_score) if videos else formats[-1]

    video_only = [f for f in formats if _has_video(f) and not _has_audio(f)]
    best_audio = _pick_best_audio(formats, prefer_mp4=prefer_mp4)
    if video_only and best_audio:
        best_video = max(video_only, key=_video_score)
        if combined:
            best_combined = max(combined, key=_video_score)
            if (best_combined.get("height") or 0) > (best_video.get("height") or 0):
                return best_combined
        return {
            "format_id": f"{best_video.get('format_id', 'video')}+{best_audio.get('format_id', 'audio')}",
            "ext": best_video.get("ext") or "mp4",
            "requested_formats": [best_video, best_audio],
            "protocol": f"{best_video.get('protocol') or ''}+{best_audio.get('protocol') or ''}",
        }
    if combined:
        return max(combined, key=_video_score)
    return formats[-1]


def build_exact_format_selector(
    target_format_id: str,
    *,
    is_audio: bool,
    prefer_mp4: bool,
    single_stream_only: bool = False,
) -> Callable[[dict[str, Any]], Iterator[dict[str, Any]]]:
    """Build a yt-dlp callable selector matching *target_format_id* by exact equality.

    Avoids interpolating untrusted format IDs into yt-dlp selector expressions so
    IDs containing ':', '+', '/', '@' or >64 chars work safely without injection.
    """
    cleaned_id = target_format_id.strip()
    if len(cleaned_id) > 128 or cleaned_id.startswith("-") or any(
        ord(ch) < 32 or ord(ch) == 127 for ch in cleaned_id
    ):
        raise ValueError("Invalid format_id.")

    def _selector(ctx: dict[str, Any]) -> Iterator[dict[str, Any]]:
        raw_formats = [f for f in (ctx.get("formats") or []) if isinstance(f, dict)]
        drm_match = any(
            str(f.get("format_id") or "") == cleaned_id and _is_drm_format(f)
            for f in raw_formats
        )
        if drm_match:
            raise yt_dlp.utils.DownloadError("DRM-protected stream is not supported.")

        safe_formats = [f for f in raw_formats if not _is_drm_format(f)]
        exact_matches = [f for f in safe_formats if str(f.get("format_id") or "") == cleaned_id]

        if exact_matches:
            chosen = exact_matches[0]
            if is_audio:
                if _has_audio(chosen):
                    yield chosen
                    return
                best_audio = _pick_best_audio(safe_formats, prefer_mp4=prefer_mp4)
                if best_audio is not None:
                    yield best_audio
                    return
                yield chosen
                return

            # Combined A+V format (e.g., progressive MP4, muxed HLS, Pinterest V_720P)
            if _has_video(chosen) and _has_audio(chosen):
                yield chosen
                return

            # Video-only format: pair with best compatible audio via requested_formats
            if _has_video(chosen) and not _has_audio(chosen):
                if single_stream_only:
                    yield chosen
                    return
                best_audio = _pick_best_audio(safe_formats, prefer_mp4=prefer_mp4)
                if best_audio is not None:
                    yield {
                        "format_id": f"{chosen.get('format_id', cleaned_id)}+{best_audio.get('format_id', 'audio')}",
                        "ext": chosen.get("ext") or "mp4",
                        "requested_formats": [chosen, best_audio],
                        "protocol": f"{chosen.get('protocol') or ''}+{best_audio.get('protocol') or ''}",
                    }
                    return
                yield chosen
                return

            # Audio-only format selected explicitly
            yield chosen
            return

        # Fallback if extractor formats changed (e.g. Pinterest raw video_list key -> yt-dlp IDs)
        fallback = _pick_fallback_format(
            safe_formats,
            is_audio=is_audio,
            prefer_mp4=prefer_mp4,
            single_stream_only=single_stream_only,
        )
        if fallback is not None:
            yield fallback

    return _selector


def _detect_js_runtimes() -> dict[str, dict[str, str]]:
    """Detect available JS runtimes (deno, node) for yt-dlp challenge solving."""
    runtimes: dict[str, dict[str, str]] = {}
    for runtime in ("deno", "node"):
        exe = shutil.which(runtime)
        if exe:
            runtimes[runtime] = {"path": exe}
    return runtimes


class SanitizedYtdlpLogger:
    """Forward sanitized yt-dlp warnings/errors strictly to server stdout logs."""

    def __init__(
        self,
        proxy_url: str | Sequence[str] | None = None,
        *,
        abort_on_explicit_block: bool = False,
    ) -> None:
        if isinstance(proxy_url, str):
            self._proxy_urls = [proxy_url] if proxy_url else []
        elif proxy_url:
            self._proxy_urls = [p for p in proxy_url if p]
        else:
            self._proxy_urls = []
        self._abort_on_explicit_block = abort_on_explicit_block
        self.saw_cloud_block = False
        self.saw_explicit_block = False

    def _scrub(self, msg: str) -> str:
        text = str(msg or "").strip()
        for proxy in self._proxy_urls:
            if proxy:
                text = text.replace(proxy, "[redacted-proxy]")
        return _CREDENTIAL_URL_RE.sub(r"\1://[redacted]@", text)

    def _track_markers(self, text: str) -> None:
        lowered = text.lower()
        if any(marker in lowered for marker in _EXPLICIT_HTTP_BLOCK_MARKERS):
            self.saw_explicit_block = True
            self.saw_cloud_block = True
        elif any(marker in lowered for marker in _CLOUD_BLOCK_LOG_MARKERS):
            self.saw_cloud_block = True

    def debug(self, msg: str) -> None:
        text = self._scrub(msg)
        if "[pot" in text or "js runtimes" in text.lower():
            print(f"[yt-dlp] {text}", flush=True)

    def warning(self, msg: str) -> None:
        text = self._scrub(msg)
        if text:
            self._track_markers(text)
            print(f"[yt-dlp WARN] {text}", flush=True)
            if self._abort_on_explicit_block and self.saw_explicit_block:
                raise yt_dlp.utils.DownloadError(text)

    def error(self, msg: str) -> None:
        text = self._scrub(msg)
        if text:
            self._track_markers(text)
            print(f"[yt-dlp ERROR] {text}", flush=True)


def build_base_ydl_opts(
    settings: Settings,
    *,
    fallback_clients: bool = False,
    logger: SanitizedYtdlpLogger | None = None,
    proxy_url: str | None = None,
) -> dict[str, Any]:
    """Build hardened yt-dlp options with optional PO token provider, JS runtime, and optional proxy."""
    extractor_args: dict[str, dict[str, list[str]]] = {}
    pot_url = settings.effective_pot_url
    if pot_url:
        extractor_args["youtubepot-bgutilhttp"] = {"base_url": [pot_url]}
    if fallback_clients:
        extractor_args["youtube"] = {
            "player_client": ["mweb", "tv", "web_safari"],
        }

    selected_proxy = proxy_url if proxy_url is not None else settings.pick_upstream_proxy()
    scrub_targets = list(settings.upstream_proxies_list)
    if selected_proxy and selected_proxy not in scrub_targets:
        scrub_targets.append(selected_proxy)

    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": False,
        "cachedir": False,
        "logger": logger or SanitizedYtdlpLogger(scrub_targets),
    }
    if settings.force_ipv4 or not settings.local_mode:
        opts["source_address"] = "0.0.0.0"
    if extractor_args:
        opts["extractor_args"] = extractor_args

    js_runtimes = _detect_js_runtimes()
    if js_runtimes:
        opts["js_runtimes"] = js_runtimes

    if selected_proxy:
        opts["proxy"] = selected_proxy
    return opts


def should_retry_with_fallback_clients(
    exc: Exception,
    logger: SanitizedYtdlpLogger | None = None,
) -> bool:
    """Return True when YouTube failed to extract any player response without explicit 403/429 blocks."""
    if logger is not None and logger.saw_explicit_block:
        return False
    lowered = str(exc or "").lower()
    if any(marker in lowered for marker in _EXPLICIT_HTTP_BLOCK_MARKERS):
        return False
    return any(marker in lowered for marker in _PLAYER_FALLBACK_MARKERS)
