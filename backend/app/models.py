"""Pydantic schemas defining the Downlodly API contract."""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any
from pydantic import BaseModel, Field, field_validator


def _validate_optional_format_id(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > 128:
        raise ValueError("format_id exceeds maximum supported length (128).")
    if cleaned.startswith("-"):
        raise ValueError("format_id cannot start with '-'.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("format_id contains invalid control characters.")
    return cleaned


class ErrorBody(BaseModel):
    code: str
    title: str = "Request error"
    message: str
    hint: str | None = None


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


class ImageInfo(BaseModel):
    width: int | None = None
    height: int | None = None
    original_format: str
    filesize_bytes: int | None = None
    preview_url: str
    output_formats: list[str] = Field(
        default_factory=lambda: ["original", "png", "jpg", "webp"]
    )
    resize_presets: list[str] = Field(
        default_factory=lambda: ["original", "1920", "1080"]
    )


class SpotifyCandidate(BaseModel):
    id: str
    url: str
    title: str
    uploader: str
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    score: int = Field(ge=0, le=100)
    match_label: str
    duration_diff_seconds: float | None = None
    reasons: list[str] = Field(default_factory=list)


class SpotifyTrackInfo(BaseModel):
    index: int
    id: str
    title: str
    artist: str
    album: str
    year: str
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    spotify_url: str
    preview_url: str | None = None
    is_explicit: bool = False
    candidates: list[SpotifyCandidate] = Field(default_factory=list)


class SpotifyProbeInfo(BaseModel):
    kind: str  # "track" | "album" | "playlist"
    id: str
    title: str
    subtitle: str
    year: str
    thumbnail_url: str | None = None
    spotify_url: str
    total_tracks: int
    tracks: list[SpotifyTrackInfo] = Field(default_factory=list)
    source_note: str


class SpotifyMatchRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=240)
    artist: str = Field(default="", max_length=240)
    duration_seconds: float | None = Field(default=None, ge=0, le=86400)
    custom_query: str | None = Field(default=None, max_length=240)
    limit: int = Field(default=5, ge=1, le=8)


class SpotifyMatchResponse(BaseModel):
    query: str
    candidates: list[SpotifyCandidate] = Field(default_factory=list)


class ProbeResponse(BaseModel):
    source_type: str  # "single" | "hls" | "playlist" | "audio" | "image" | "spotify_track" | "spotify_collection"
    url: str
    webpage_url: str
    direct_url: str | None = None
    extractor: str
    title: str
    uploader: str
    duration_seconds: float | None = None
    thumbnail_url: str | None = None
    image_info: ImageInfo | None = None
    is_live: bool = False
    has_subtitles: bool = False
    formats: list[MediaFormatOption] = Field(default_factory=list)
    entries: list[PlaylistEntryItem] = Field(default_factory=list)
    suggested_metadata: SuggestedMetadata
    spotify_info: SpotifyProbeInfo | None = None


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
    custom_thumbnail_url: str | None = Field(default=None, max_length=2048)


class BatchItemInput(BaseModel):
    url: str = Field(..., min_length=4, max_length=2048)
    title: str | None = None
    index: int = 1
    artist: str | None = Field(default=None, max_length=120)
    album: str | None = Field(default=None, max_length=120)
    year: str | None = Field(default=None, max_length=12)
    genre: str | None = Field(default=None, max_length=60)
    thumbnail_url: str | None = Field(default=None, max_length=2048)


class CreateJobRequest(BaseModel):
    url: str | None = Field(default=None, max_length=2048)
    items: list[BatchItemInput] = Field(default_factory=list, max_length=50)
    mode: JobMode = JobMode.VIDEO
    format_id: str | None = Field(default=None, max_length=128)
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

    @field_validator("format_id")
    @classmethod
    def _check_format_id(cls, value: str | None) -> str | None:
        return _validate_optional_format_id(value)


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
    stage_label: str | None = None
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
    access_token: str
    status: JobStage
    created_at: datetime
    events_url: str
    download_url: str


class StreamDownloadKind(str, Enum):
    IMAGE = "image"
    DIRECT = "direct"
    AUDIO = "audio"
    VIDEO = "video"


class StreamDownloadRequest(BaseModel):
    url: str = Field(..., min_length=4, max_length=2048)
    kind: StreamDownloadKind
    image_format: str = Field(default="original", pattern=r"^(original|png|jpg|jpeg|webp)$")
    image_quality: int = Field(default=85, ge=10, le=100)
    image_max_width: int | None = Field(default=None, ge=64, le=8192)
    container: ContainerFormat = ContainerFormat.MP4
    audio_bitrate: str = Field(default="320k", pattern=r"^(320k|256k|192k|128k)$")
    format_id: str | None = Field(default=None, max_length=128)
    quality_preset: str = Field(default="best", max_length=24)
    title: str | None = Field(default=None, max_length=150)
    artist: str | None = Field(default=None, max_length=120)
    album: str | None = Field(default=None, max_length=120)
    year: str | None = Field(default=None, max_length=12)
    genre: str | None = Field(default=None, max_length=60)

    @field_validator("format_id")
    @classmethod
    def _check_format_id(cls, value: str | None) -> str | None:
        return _validate_optional_format_id(value)


class HealthResponse(BaseModel):
    status: str = "ok"
    protocol: int | None = None


class HelperInfoResponse(BaseModel):
    status: str = "ok"
    protocol: int = 1
    helper_version: str
    ytdlp_version: str
    ffmpeg_available: bool
    ffprobe_available: bool
    deno_available: bool
    node_available: bool
    aria2c_available: bool
    pot_configured: bool
    local_mode: bool
    save_dir_name: str | None = None
    active_jobs: int = 0


class DownloadTicketResponse(BaseModel):
    ticket: str
    expires_at: datetime
    download_url: str
    file_url_base: str


class SaveLocalResponse(BaseModel):
    saved_count: int
    directory_name: str
    relative_paths: list[str]


class AppUpdateCheckResponse(BaseModel):
    current_version: str
    latest_version: str | None = None
    update_available: bool = False
    release_url: str | None = None
    notes: str | None = None
    pub_date: str | None = None
    in_app_updater: bool = False
    error: str | None = None


class AppUpdateTriggerResponse(BaseModel):
    triggered: bool
    message: str
