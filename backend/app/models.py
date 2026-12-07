"""Pydantic schemas defining the Downlodly API contract."""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any
from pydantic import BaseModel, Field


class ErrorBody(BaseModel):
    code: str
    title: str = "Request error"
    message: str
    hint: str | None = None
    can_retry_with_cookies: bool = False
    can_retry_locally: bool = False
    details: Any | None = None


class APIErrorResponse(BaseModel):
    error: ErrorBody


class ProbeRequest(BaseModel):
    url: str = Field(..., min_length=4, max_length=2048)
    include_playlist: bool = True
    cookies_txt: str | None = Field(default=None, max_length=524288)


class MediaFormatOption(BaseModel):
    format_id: str
    ext: str
    label: str
    kind: str  # "video_audio" | "video_only" | "audio_only" | "hls"
    resolution: str | None = None
    height: int | None = None
    fps: float | None = None
    vcodec: str | None = None
    acodec: str | None = None
    tbr_kbps: float | None = None
    filesize_bytes: int | None = None
    protocol: str | None = None


class PlaylistEntryItem(BaseModel):
    index: int
    id: str
    title: str
    url: str
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    uploader: str | None = None


class SuggestedMetadata(BaseModel):
    title: str
    artist: str
    album: str
    year: str
    genre: str


class ProbeResponse(BaseModel):
    source_type: str  # "single" | "hls" | "playlist"
    url: str
    webpage_url: str
    extractor: str
    title: str
    uploader: str
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    is_live: bool = False
    has_subtitles: bool = False
    formats: list[MediaFormatOption] = Field(default_factory=list)
    entries: list[PlaylistEntryItem] = Field(default_factory=list)
    suggested_metadata: SuggestedMetadata


class JobMode(str, Enum):
    VIDEO = "video"
    AUDIO = "audio"
    HLS_REMUX = "hls_remux"


class ContainerFormat(str, Enum):
    MP4 = "mp4"
    MKV = "mkv"
    WEBM = "webm"
    MP3 = "mp3"
    M4A = "m4a"
    FLAC = "flac"
    OPUS = "opus"
    WAV = "wav"


class OrganizationConfig(BaseModel):
    folder_template: str = Field(default="by_creator", max_length=180)
    custom_title: str | None = Field(default=None, max_length=150)
    custom_artist: str | None = Field(default=None, max_length=120)
    custom_album: str | None = Field(default=None, max_length=120)
    custom_year: str | None = Field(default=None, max_length=12)
    custom_genre: str | None = Field(default=None, max_length=60)


class BatchItemInput(BaseModel):
    url: str = Field(..., min_length=4, max_length=2048)
    title: str | None = None
    index: int = 1


class CreateJobRequest(BaseModel):
    url: str | None = Field(default=None, max_length=2048)
    items: list[BatchItemInput] = Field(default_factory=list, max_length=50)
    mode: JobMode = JobMode.VIDEO
    format_id: str | None = Field(default=None, max_length=120)
    quality_preset: str = Field(default="best", max_length=24)  # best, 2160p, 1440p, 1080p, 720p, 480p
    container: ContainerFormat = ContainerFormat.MP4
    audio_bitrate: str = Field(default="320k", pattern=r"^(320k|256k|192k|128k)$")
    embed_metadata: bool = True
    embed_thumbnail: bool = True
    embed_subtitles: bool = False
    clip_start: str | None = Field(default=None, max_length=20)
    clip_end: str | None = Field(default=None, max_length=20)
    cookies_txt: str | None = Field(default=None, max_length=524288)
    organization: OrganizationConfig = Field(default_factory=OrganizationConfig)


class JobStage(str, Enum):
    QUEUED = "queued"
    PROBING = "probing"
    DOWNLOADING = "downloading"
    CONVERTING = "converting"
    TAGGING = "tagging"
    PACKAGING = "packaging"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class OutputFileInfo(BaseModel):
    relative_path: str
    filename: str
    size_bytes: int
    mime_type: str
    sha256: str
    embedded_tags: dict[str, str] = Field(default_factory=dict)


class JobItemProgress(BaseModel):
    index: int
    title: str
    url: str
    status: JobStage = JobStage.QUEUED
    percent: float = 0.0
    output_path: str | None = None
    error: str | None = None


class JobRecord(BaseModel):
    job_id: str
    status: JobStage = JobStage.QUEUED
    mode: JobMode
    container: ContainerFormat
    title: str
    source_url: str
    percent: float = 0.0
    speed_bps: float | None = None
    eta_seconds: int | None = None
    downloaded_bytes: int = 0
    total_bytes: int | None = None
    current_item_index: int = 1
    total_items: int = 1
    items: list[JobItemProgress] = Field(default_factory=list)
    outputs: list[OutputFileInfo] = Field(default_factory=list)
    zip_ready: bool = False
    zip_size_bytes: int | None = None
    logs: list[str] = Field(default_factory=list)
    error: str | None = None
    error_detail: ErrorBody | None = None
    created_at: datetime
    updated_at: datetime
    expires_at: datetime
    organization_template: str


class CreateJobResponse(BaseModel):
    job_id: str
    status: JobStage
    created_at: datetime
    events_url: str
    download_url: str


class HealthResponse(BaseModel):
    status: str
    app: str
    version: str
    ffmpeg: bool
    yt_dlp: bool
    yt_dlp_version: str
    ffmpeg_version: str
    active_jobs: int
    total_jobs: int
    disk_free_bytes: int
