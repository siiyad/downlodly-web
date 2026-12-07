"""Application configuration loaded from environment variables."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_data_dir() -> Path:
    env_dir = os.getenv("DOWNLODLY_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    if os.name == "nt":
        return Path(__file__).resolve().parent.parent / "data"
    return Path("/tmp/downlodly-data")


class Settings(BaseSettings):
    """Runtime settings for the Downlodly API."""

    model_config = SettingsConfigDict(
        env_prefix="DOWNLODLY_",
        env_file=".env",
        extra="ignore",
    )

    app_name: str = "Downlodly API"
    app_version: str = "1.0.0"
    data_dir: Path = _default_data_dir()
    cors_origins: str = os.getenv(
        "ALLOWED_ORIGINS",
        os.getenv("DOWNLODLY_CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"),
    )
    cors_origin_regex: str = r"^https://[a-zA-Z0-9-]+\.vercel\.app$"
    max_concurrent_jobs: int = 2
    job_ttl_seconds: int = 7200
    max_playlist_items: int = 50
    max_filesize_mb: int = 1800
    probe_timeout_seconds: int = 35
    job_timeout_seconds: int = 1800
    upstream_proxy: str | None = None

    @property
    def jobs_dir(self) -> Path:
        return self.data_dir / "jobs"

    @property
    def allowed_origins_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def clean_upstream_proxy(self) -> str | None:
        val = (self.upstream_proxy or "").strip()
        return val or None


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.jobs_dir.mkdir(parents=True, exist_ok=True)
    return settings
