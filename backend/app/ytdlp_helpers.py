"""Shared yt-dlp configuration, client fallback helpers, and sanitized stdout logging."""

from __future__ import annotations

import re
from typing import Any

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


class SanitizedYtdlpLogger:
    """Forward sanitized yt-dlp warnings/errors strictly to server stdout logs."""

    def __init__(self, proxy_url: str | None = None) -> None:
        self._proxy_url = proxy_url
        self.saw_cloud_block = False
        self.saw_explicit_block = False

    def _scrub(self, msg: str) -> str:
        text = str(msg or "").strip()
        if self._proxy_url:
            text = text.replace(self._proxy_url, "[redacted-proxy]")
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
) -> dict[str, Any]:
    """Build hardened IPv4-only yt-dlp options with PO token provider and optional proxy."""
    extractor_args: dict[str, dict[str, list[str]]] = {
        "youtubepot-bgutilhttp": {"base_url": ["http://127.0.0.1:4416"]},
    }
    if fallback_clients:
        extractor_args["youtube"] = {
            "player_client": ["mweb", "tv", "web_safari"],
        }

    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": False,
        "cachedir": False,
        "source_address": "0.0.0.0",
        "extractor_args": extractor_args,
        "logger": logger or SanitizedYtdlpLogger(settings.clean_upstream_proxy),
    }
    if settings.clean_upstream_proxy:
        opts["proxy"] = settings.clean_upstream_proxy
    return opts


def should_retry_with_fallback_clients(exc: Exception) -> bool:
    """Return True when YouTube failed to extract any player response without explicit 403/429 blocks."""
    lowered = str(exc or "").lower()
    if any(marker in lowered for marker in _EXPLICIT_HTTP_BLOCK_MARKERS):
        return False
    return any(marker in lowered for marker in _PLAYER_FALLBACK_MARKERS)
