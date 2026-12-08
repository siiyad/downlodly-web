"""Shared yt-dlp configuration, client fallback helpers, and sanitized stdout logging."""

from __future__ import annotations

import re
import shutil
from typing import Any, Sequence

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

HIGH_SPEED_CONCURRENT_FRAGMENTS = 12
HIGH_SPEED_CHUNK_SIZE_BYTES = 10 * 1024 * 1024  # 10 MB


def detect_aria2c() -> str | None:
    """Detect aria2c binary locally on Linux/Docker or Windows."""
    return shutil.which("aria2c")


def build_speed_ydl_opts(*, use_aria2c: bool = True, is_hls: bool = False, has_clip: bool = False) -> dict[str, Any]:
    """Build parallel-fragment and multi-connection transfer options for yt-dlp downloads."""
    opts: dict[str, Any] = {
        "concurrent_fragment_downloads": HIGH_SPEED_CONCURRENT_FRAGMENTS,
        "http_chunk_size": HIGH_SPEED_CHUNK_SIZE_BYTES,
    }
    if use_aria2c and not is_hls and not has_clip:
        aria2c_path = detect_aria2c()
        if aria2c_path:
            opts["external_downloader"] = {
                "http": aria2c_path,
                "https": aria2c_path,
            }
            opts["external_downloader_args"] = {
                "aria2c": list(ARIA2C_ARGS),
            }
    return opts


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
    """Build hardened IPv4-only yt-dlp options with PO token provider, JS runtime, and optional proxy."""
    extractor_args: dict[str, dict[str, list[str]]] = {
        "youtubepot-bgutilhttp": {"base_url": ["http://127.0.0.1:4416"]},
    }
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
        "source_address": "0.0.0.0",
        "extractor_args": extractor_args,
        "logger": logger or SanitizedYtdlpLogger(scrub_targets),
    }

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
