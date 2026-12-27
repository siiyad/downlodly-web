"""Application configuration loaded from environment variables."""

from __future__ import annotations

import os
import threading
from functools import lru_cache
from pathlib import Path
from pydantic import PrivateAttr
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_data_dir() -> Path:
    env_dir = os.getenv("DOWNLODLY_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    if os.name == "nt":
        return Path(__file__).resolve().parent.parent / "data"
    return Path("/tmp/downlodly-data")


def _default_local_data_dir() -> Path:
    env_dir = os.getenv("DOWNLODLY_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    if os.name == "nt":
        base = os.getenv("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        # Keep Windows path short to avoid MAX_PATH (260) issues during staging/remux.
        return Path(base) / "dl"
    xdg = os.getenv("XDG_DATA_HOME")
    base_dir = Path(xdg) if xdg else Path.home() / ".local" / "share"
    return base_dir / "downlodly"


def _default_save_dir() -> Path:
    return Path.home() / "Downloads" / "Downlodly"


class Settings(BaseSettings):
    """Runtime settings for the Downlodly API."""

    model_config = SettingsConfigDict(
        env_prefix="DOWNLODLY_",
        env_file=".env",
        extra="ignore",
    )

    app_name: str = "Downlodly API"
    app_version: str = "1.0.3"
    data_dir: Path = _default_data_dir()
    cors_origins: str = os.getenv(
        "ALLOWED_ORIGINS",
        os.getenv("DOWNLODLY_CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"),
    )
    cors_origin_regex: str = r"^https://[a-zA-Z0-9-]+\.vercel\.app$"
    max_concurrent_jobs: int = 2
    job_ttl_seconds: int = 180
    max_playlist_items: int = 50
    max_filesize_mb: int = 1800
    probe_timeout_seconds: int = 20
    job_timeout_seconds: int = 1800
    ffmpeg_timeout_seconds: int = 300
    upstream_proxy: str | None = None
    upstream_proxies: str | None = None
    shared_secret: str | None = None

    # Local helper mode (opt-in via DOWNLODLY_LOCAL_MODE=true or CLI helper).
    local_mode: bool = False
    helper_host: str = "127.0.0.1"
    helper_port: int = 17860
    pairing_token: str | None = None
    ticket_ttl_seconds: int = 300
    pot_url: str | None = None
    enable_aria2c: bool | None = None
    playlist_sleep_min_seconds: float | None = None
    playlist_sleep_max_seconds: float | None = None
    force_ipv4: bool = True
    cookies_from_browser: str | None = None
    save_dir: Path | None = None
    ui_dir: Path | None = None

    _proxy_lock: threading.Lock = PrivateAttr(default_factory=threading.Lock)
    _proxy_index: int = PrivateAttr(default=0)

    @property
    def effective_data_dir(self) -> Path:
        if self.local_mode and "data_dir" not in self.model_fields_set and not os.getenv("DOWNLODLY_DATA_DIR"):
            return _default_local_data_dir()
        return self.data_dir

    @property
    def jobs_dir(self) -> Path:
        return self.effective_data_dir / "jobs"

    @property
    def allowed_origins_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def effective_cors_origin_regex(self) -> str | None:
        # Never allow wildcard *.vercel.app regex in local helper mode.
        if self.local_mode:
            return None
        return self.cors_origin_regex or None

    @property
    def effective_local_allowed_origins(self) -> list[str]:
        origins = [o.rstrip("/") for o in self.allowed_origins_list if o and o != "*"]
        local_self = [
            f"http://127.0.0.1:{self.helper_port}",
            f"http://localhost:{self.helper_port}",
        ]
        seen: set[str] = set()
        merged: list[str] = []
        for entry in (*origins, *local_self):
            lowered = entry.lower()
            if lowered not in seen:
                seen.add(lowered)
                merged.append(entry)
        return merged

    @property
    def effective_max_concurrent_jobs(self) -> int:
        if "max_concurrent_jobs" in self.model_fields_set or os.getenv("DOWNLODLY_MAX_CONCURRENT_JOBS"):
            return max(1, self.max_concurrent_jobs)
        return 1 if self.local_mode else max(1, self.max_concurrent_jobs)

    @property
    def effective_concurrent_fragments(self) -> int:
        return 4 if self.local_mode else 12

    @property
    def effective_pot_url(self) -> str | None:
        cleaned = (self.pot_url or "").strip()
        if cleaned:
            return cleaned
        if self.local_mode:
            return None
        return "http://127.0.0.1:4416"

    @property
    def effective_aria2c_enabled(self) -> bool:
        if self.enable_aria2c is not None:
            return self.enable_aria2c
        return not self.local_mode

    @property
    def effective_playlist_sleep_range(self) -> tuple[float, float]:
        if self.playlist_sleep_min_seconds is not None or self.playlist_sleep_max_seconds is not None:
            low = max(0.0, float(self.playlist_sleep_min_seconds or 0.0))
            high = max(low, float(self.playlist_sleep_max_seconds if self.playlist_sleep_max_seconds is not None else low))
            return low, high
        if self.local_mode:
            return 1.5, 3.0
        return 0.0, 0.0

    @property
    def effective_job_ttl_seconds(self) -> int:
        if "job_ttl_seconds" in self.model_fields_set or os.getenv("DOWNLODLY_JOB_TTL_SECONDS"):
            return max(60, self.job_ttl_seconds)
        return max(self.ticket_ttl_seconds, 300) if self.local_mode else self.job_ttl_seconds

    @property
    def effective_save_dir(self) -> Path:
        return self.save_dir or _default_save_dir()

    @property
    def clean_pairing_token(self) -> str | None:
        val = (self.pairing_token or "").strip()
        return val or None

    @property
    def clean_cookies_from_browser(self) -> str | None:
        val = (self.cookies_from_browser or "").strip().lower()
        return val or None

    @property
    def clean_upstream_proxy(self) -> str | None:
        val = (self.upstream_proxy or "").strip()
        return val or None

    @property
    def upstream_proxies_list(self) -> list[str]:
        """Return deduplicated list of server-only upstream proxy URLs."""
        seen: set[str] = set()
        result: list[str] = []
        raw_items = [p.strip() for p in (self.upstream_proxies or "").split(",") if p.strip()]
        if self.clean_upstream_proxy:
            raw_items.append(self.clean_upstream_proxy)
        for item in raw_items:
            if item not in seen:
                seen.add(item)
                result.append(item)
        return result

    def pick_upstream_proxy(self) -> str | None:
        """Select the next configured upstream proxy using thread-safe round-robin."""
        proxies = self.upstream_proxies_list
        if not proxies:
            return None
        if len(proxies) == 1:
            return proxies[0]
        with self._proxy_lock:
            idx = self._proxy_index % len(proxies)
            self._proxy_index = (self._proxy_index + 1) % len(proxies)
        return proxies[idx]

    @property
    def clean_shared_secret(self) -> str | None:
        val = (self.shared_secret or "").strip()
        return val or None


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.jobs_dir.mkdir(parents=True, exist_ok=True)
    return settings
