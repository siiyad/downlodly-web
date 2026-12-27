"""Async download, FFmpeg conversion, mutagen tagging, folder organization, and SSE manager."""

from __future__ import annotations

import asyncio
from collections import deque
import hashlib
import hmac
import io
import json
import mimetypes
import os
import random
import re
import secrets
import shutil
import signal
import subprocess
import threading
import time
import uuid
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import yt_dlp

from app.config import Settings
from app.errors import ClassifiedMediaError, classify_media_error
from app.models import (
    ContainerFormat,
    CreateJobRequest,
    ErrorBody,
    JobItemProgress,
    JobMode,
    JobRecord,
    JobStage,
    OutputFileInfo,
)
from app.prober import _is_pinterest_host, resolve_pinterest_canonical_url
from app.security import (
    UnsafeURLError,
    build_organized_relpath,
    fetch_safe_bytes_sync,
    safe_resolve_under,
    temporary_cookies_file,
    validate_external_url,
)
from app.tagger import embed_media_metadata, format_ffmpeg_time, parse_timestamp_seconds
from app.ytdlp_helpers import (
    SanitizedYtdlpLogger,
    build_base_ydl_opts,
    build_exact_format_selector,
    build_speed_ydl_opts,
    resolve_binary,
    should_retry_with_fallback_clients,
)

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class JobCancelledError(Exception):
    """Raised when a user cancels an active job."""


class LinkAlreadyConsumedError(RuntimeError):
    """Raised when a single-use download token has already been consumed."""


class ClassifiedJobError(RuntimeError):
    """Job failure carrying structured, user-safe error metadata."""

    def __init__(self, classified: ClassifiedMediaError) -> None:
        super().__init__(classified.message)
        self.classified = classified


class _CancellationHookError(yt_dlp.utils.DownloadError):
    """Internal yt-dlp hook exception used to abort transfer cleanly."""


_AUDIO_CONTAINERS = {
    ContainerFormat.MP3,
    ContainerFormat.M4A,
    ContainerFormat.FLAC,
    ContainerFormat.OPUS,
    ContainerFormat.WAV,
}

_MIME_OVERRIDES = {
    "mp4": "video/mp4",
    "mkv": "video/x-matroska",
    "webm": "video/webm",
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "flac": "audio/flac",
    "opus": "audio/opus",
    "wav": "audio/wav",
}

_SUBTITLE_CODEC_BY_CONTAINER: dict[ContainerFormat, str] = {
    ContainerFormat.MP4: "mov_text",
    ContainerFormat.MKV: "srt",
    ContainerFormat.WEBM: "webvtt",
}

_SUBTITLE_EXTENSIONS = (".srt", ".vtt")

_SUBTITLE_LANG_MAP: dict[str, str] = {
    "en": "eng",
    "es": "spa",
    "fr": "fra",
    "de": "deu",
    "pt": "por",
    "it": "ita",
    "ru": "rus",
    "ja": "jpn",
    "ko": "kor",
    "zh": "zho",
    "ar": "ara",
    "hi": "hin",
    "nl": "nld",
    "pl": "pol",
    "tr": "tur",
    "sv": "swe",
    "uk": "ukr",
    "vi": "vie",
    "id": "ind",
    "th": "tha",
}


def _normalize_subtitle_lang(raw_tag: str | None) -> str | None:
    if not raw_tag:
        return None
    primary = raw_tag.strip().lower().split("-", 1)[0].split("_", 1)[0]
    if not primary or not primary.isalpha():
        return None
    if primary in _SUBTITLE_LANG_MAP:
        return _SUBTITLE_LANG_MAP[primary]
    return primary if len(primary) == 3 else None


def _find_subtitle_files(item_stage_dir: Path, container: ContainerFormat) -> list[tuple[Path, str | None]]:
    """Discover downloaded subtitle files in *item_stage_dir*, deduplicated per language."""
    if not item_stage_dir.is_dir():
        return []

    prefer_ext = ".vtt" if container == ContainerFormat.WEBM else ".srt"
    by_lang: dict[str, tuple[Path, str | None]] = {}

    for path in sorted(item_stage_dir.iterdir(), key=lambda p: p.name.lower()):
        if not path.is_file() or not path.name.startswith("source."):
            continue
        ext = path.suffix.lower()
        if ext not in _SUBTITLE_EXTENSIONS:
            continue
        try:
            if path.stat().st_size <= 0:
                continue
        except OSError:
            continue

        stem_rest = path.stem.removeprefix("source").lstrip(".")
        lang = _normalize_subtitle_lang(stem_rest)
        key = lang or stem_rest.lower() or "und"
        existing = by_lang.get(key)
        if existing is None or (ext == prefer_ext and existing[0].suffix.lower() != prefer_ext):
            by_lang[key] = (path, lang)

    return list(by_lang.values())


def _embed_subtitles_best_effort(
    dest_file: Path,
    subtitle_files: list[tuple[Path, str | None]],
    container: ContainerFormat,
    cancel_event: threading.Event,
    timeout_seconds: float = 120.0,
) -> tuple[bool, str]:
    """Mux subtitle tracks into *dest_file* atomically without ever failing a completed video download."""
    codec = _SUBTITLE_CODEC_BY_CONTAINER.get(container)
    if codec is None:
        return False, "Subtitle embedding skipped for this container."
    if not subtitle_files:
        return False, "No subtitles were available to embed."

    tmp_dest = dest_file.with_name(f".{dest_file.stem}.subtmp{dest_file.suffix}")
    cmd: list[str] = [
        _resolve_binary("ffmpeg"),
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(dest_file),
    ]
    for sub_path, _lang in subtitle_files:
        cmd.extend(["-i", str(sub_path)])

    cmd.extend(["-map", "0"])
    for idx in range(1, len(subtitle_files) + 1):
        cmd.extend(["-map", f"{idx}:s:0"])

    cmd.extend(["-c", "copy", "-c:s", codec])
    for out_idx, (_sub_path, lang) in enumerate(subtitle_files):
        if lang:
            cmd.extend([f"-metadata:s:s:{out_idx}", f"language={lang}"])
    if container == ContainerFormat.MP4:
        cmd.extend(["-movflags", "+faststart"])
    cmd.append(str(tmp_dest))

    popen_kwargs: dict[str, Any] = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
    else:
        popen_kwargs["start_new_session"] = True

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            **popen_kwargs,
        )
    except OSError as exc:
        print(f"[ffmpeg subtitle WARN] could not launch ffmpeg: {exc}", flush=True)
        tmp_dest.unlink(missing_ok=True)
        return False, "Subtitle embedding skipped; kept downloaded video."

    stderr_lines: deque[str] = deque(maxlen=20)

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            for line in proc.stderr:
                stripped = line.rstrip()
                if stripped:
                    stderr_lines.append(stripped)
        except Exception:
            pass
        finally:
            try:
                proc.stderr.close()
            except Exception:
                pass

    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    stderr_thread.start()

    started_at = time.monotonic()
    try:
        while proc.poll() is None:
            if cancel_event.is_set():
                _terminate_process_tree(proc)
                stderr_thread.join(timeout=1.0)
                tmp_dest.unlink(missing_ok=True)
                raise JobCancelledError("Job cancelled during subtitle embedding.")
            if time.monotonic() - started_at > timeout_seconds:
                _terminate_process_tree(proc)
                stderr_thread.join(timeout=1.0)
                print(f"[ffmpeg subtitle WARN] timed out after {timeout_seconds:.0f}s", flush=True)
                tmp_dest.unlink(missing_ok=True)
                return False, "Subtitle embedding skipped; kept downloaded video."
            cancel_event.wait(0.2)

        stderr_thread.join(timeout=2.0)
        if proc.returncode != 0 or not tmp_dest.is_file() or tmp_dest.stat().st_size <= 0:
            stderr_text = "\n".join(stderr_lines).strip()
            if stderr_text:
                print(f"[ffmpeg subtitle WARN] rc={proc.returncode} {stderr_text[:400]}", flush=True)
            tmp_dest.unlink(missing_ok=True)
            return False, "Subtitle embedding skipped; kept downloaded video."

        os.replace(tmp_dest, dest_file)
        count = len(subtitle_files)
        label = "track" if count == 1 else "tracks"
        return True, f"Embedded {count} subtitle {label}."
    except JobCancelledError:
        raise
    except Exception as exc:
        print(f"[ffmpeg subtitle WARN] unexpected error: {exc}", flush=True)
        tmp_dest.unlink(missing_ok=True)
        return False, "Subtitle embedding skipped; kept downloaded video."


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


def _format_selector_for_request(req: CreateJobRequest) -> Any:
    fmt_id = (req.format_id or "").strip()
    is_audio = req.mode == JobMode.AUDIO or req.container in _AUDIO_CONTAINERS
    prefer_mp4 = req.container == ContainerFormat.MP4

    if fmt_id and fmt_id != "direct" and not fmt_id.startswith("ffprobe-"):
        return build_exact_format_selector(
            fmt_id,
            is_audio=is_audio,
            prefer_mp4=prefer_mp4,
            single_stream_only=False,
        )

    if is_audio:
        return "bestaudio/best"

    if fmt_id.startswith("ffprobe-h"):
        height_part = fmt_id.removeprefix("ffprobe-h")
        if height_part.isdigit():
            h = int(height_part)
            if prefer_mp4:
                return (
                    f"bestvideo[height<={h}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
                    f"bestvideo[height<={h}][ext=mp4]+bestaudio[ext=m4a]/"
                    f"best[height<={h}][ext=mp4]/"
                    f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/bestvideo+bestaudio/best"
                )
            return f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/bestvideo+bestaudio/best"

    height_map = {
        "2160p": 2160,
        "1440p": 1440,
        "1080p": 1080,
        "720p": 720,
        "480p": 480,
    }
    max_h = height_map.get(req.quality_preset.lower())
    if max_h:
        if prefer_mp4:
            return (
                f"bestvideo[height<={max_h}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
                f"bestvideo[height<={max_h}][ext=mp4]+bestaudio[ext=m4a]/"
                f"best[height<={max_h}][ext=mp4]/"
                f"bestvideo[height<={max_h}]+bestaudio/best[height<={max_h}]/bestvideo+bestaudio/best"
            )
        return (
            f"bestvideo[height<={max_h}]+bestaudio/"
            f"best[height<={max_h}]/bestvideo+bestaudio/best"
        )
    if prefer_mp4:
        return (
            "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
            "bestvideo[ext=mp4]+bestaudio[ext=m4a]/"
            "best[ext=mp4]/bestvideo+bestaudio/best"
        )
    return "bestvideo+bestaudio/best"


def _origin_referer(url: str) -> str | None:
    parsed = urlparse(url)
    if parsed.scheme in ("http", "https") and parsed.hostname:
        return f"{parsed.scheme}://{parsed.netloc}/"
    return None


def _convert_webp_to_jpeg(raw_bytes: bytes) -> bytes:
    from PIL import Image, ImageOps

    with Image.open(io.BytesIO(raw_bytes)) as src:
        img = ImageOps.exif_transpose(src)
        if img.mode in ("RGBA", "LA", "P"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=90, optimize=True)
        return buf.getvalue()


def _fetch_thumbnail_sync(
    thumb_url: str | None,
    *,
    proxy: str | None = None,
    referer: str | None = None,
) -> tuple[bytes | None, str]:
    if not thumb_url:
        return None, "image/jpeg"
    req_headers = {"User-Agent": _BROWSER_UA}
    ref = referer or _origin_referer(thumb_url)
    if ref:
        req_headers["Referer"] = ref

    try:
        _final_url, status, headers, data = fetch_safe_bytes_sync(
            thumb_url,
            max_bytes=6 * 1024 * 1024,
            timeout=10.0,
            proxy=proxy,
            max_redirects=4,
            headers=req_headers,
        )
    except (UnsafeURLError, ValueError):
        return None, "image/jpeg"
    except Exception:
        return None, "image/jpeg"

    if status != 200 or not data:
        return None, "image/jpeg"
    lower_headers = {k.lower(): v for k, v in headers.items()}
    ctype = lower_headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if ctype not in ("image/jpeg", "image/jpg", "image/png", "image/webp"):
        return None, "image/jpeg"
    if ctype == "image/webp":
        try:
            return _convert_webp_to_jpeg(data), "image/jpeg"
        except Exception:
            return None, "image/jpeg"
    return data, "image/png" if ctype == "image/png" else "image/jpeg"


def _resolve_binary(name: str) -> str:
    """Resolve an executable from PATH, falling back to bundled imageio-ffmpeg if needed."""
    return resolve_binary(name)


def _terminate_process_tree(proc: subprocess.Popen[Any]) -> None:
    """Terminate a subprocess and any spawned children cleanly across Windows and POSIX."""
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            proc.terminate()
            proc.wait(timeout=3)
            return
        except subprocess.TimeoutExpired:
            pass
        except OSError:
            return
        try:
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
        except Exception:
            try:
                proc.kill()
            except OSError:
                pass
    else:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except OSError:
            proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
            except OSError:
                proc.kill()


def _probe_stream_codecs(source_path: Path) -> tuple[str | None, str | None]:
    """Inspect primary video and audio codec names via ffprobe."""
    try:
        out = subprocess.check_output(
            [
                _resolve_binary("ffprobe"),
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,codec_name",
                "-of",
                "json",
                str(source_path),
            ],
            stdin=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
        )
        data = json.loads(out)
        streams = data.get("streams") or []
        vcodec = next(
            (str(s.get("codec_name") or "").lower() for s in streams if s.get("codec_type") == "video" and s.get("codec_name")),
            None,
        )
        acodec = next(
            (str(s.get("codec_name") or "").lower() for s in streams if s.get("codec_type") == "audio" and s.get("codec_name")),
            None,
        )
        return vcodec, acodec
    except Exception:
        return None, None


def _run_ffmpeg_convert(
    source_path: Path,
    dest_path: Path,
    container: ContainerFormat,
    audio_bitrate: str,
    clip_start: float | None,
    clip_end: float | None,
    tags: dict[str, str],
    cancel_event: threading.Event,
    timeout_seconds: float = 300.0,
) -> None:
    """Convert, remux, or trim *source_path* into *dest_path* via FFmpeg (shell=False)."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    cmd: list[str] = [_resolve_binary("ffmpeg"), "-y", "-nostdin", "-hide_banner", "-loglevel", "error"]

    if clip_start is not None:
        cmd.extend(["-ss", format_ffmpeg_time(clip_start)])
    if clip_end is not None:
        cmd.extend(["-to", format_ffmpeg_time(clip_end)])

    cmd.extend(["-i", str(source_path)])

    if container in _AUDIO_CONTAINERS:
        cmd.append("-vn")
        if container == ContainerFormat.MP3:
            cmd.extend(["-c:a", "libmp3lame", "-b:a", audio_bitrate, "-id3v2_version", "3"])
        elif container == ContainerFormat.M4A:
            cmd.extend(["-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart"])
        elif container == ContainerFormat.FLAC:
            cmd.extend(["-c:a", "flac"])
        elif container == ContainerFormat.OPUS:
            cmd.extend(["-c:a", "libopus", "-b:a", audio_bitrate])
        elif container == ContainerFormat.WAV:
            cmd.extend(["-c:a", "pcm_s16le"])
    else:
        ext_src = source_path.suffix.lower().lstrip(".")
        same_container = ext_src == container.value
        needs_reencode = clip_start is not None or clip_end is not None

        if container == ContainerFormat.MP4:
            if same_container and not needs_reencode:
                cmd.extend(["-c", "copy", "-movflags", "+faststart"])
            elif not needs_reencode:
                vcodec, acodec = _probe_stream_codecs(source_path)
                mp4_safe_video = vcodec in ("h264", "hevc", "mpeg4", "av1", "vp9")
                mp4_safe_audio = acodec in (None, "aac", "mp3", "alac", "ac3", "eac3")
                if mp4_safe_video and mp4_safe_audio:
                    cmd.extend(["-c", "copy", "-movflags", "+faststart"])
                elif mp4_safe_video or ext_src in ("mkv", "mov", "ts"):
                    cmd.extend(["-c:v", "copy", "-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart"])
                else:
                    cmd.extend([
                        "-c:v", "libx264", "-preset", "veryfast", "-threads", "0", "-crf", "22",
                        "-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart",
                    ])
            else:
                cmd.extend([
                    "-c:v", "libx264", "-preset", "veryfast", "-threads", "0", "-crf", "22",
                    "-c:a", "aac", "-b:a", audio_bitrate, "-movflags", "+faststart",
                ])
        elif container == ContainerFormat.MKV:
            if not needs_reencode:
                cmd.extend(["-c", "copy"])
            else:
                cmd.extend(["-c:v", "libx264", "-preset", "veryfast", "-threads", "0", "-crf", "22", "-c:a", "aac", "-b:a", audio_bitrate])
        elif container == ContainerFormat.WEBM:
            if same_container and not needs_reencode:
                cmd.extend(["-c", "copy"])
            else:
                cmd.extend(["-threads", "0", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "4", "-crf", "30", "-b:v", "0", "-c:a", "libopus", "-b:a", audio_bitrate])

    for key in ("title", "artist", "album", "genre"):
        val = tags.get(key)
        if val:
            cmd.extend(["-metadata", f"{key}={val}"])
    if tags.get("year"):
        cmd.extend(["-metadata", f"date={tags['year']}"])

    cmd.append(str(dest_path))

    popen_kwargs: dict[str, Any] = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        **popen_kwargs,
    )
    stderr_lines: deque[str] = deque(maxlen=40)

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            for line in proc.stderr:
                stripped = line.rstrip()
                if stripped:
                    stderr_lines.append(stripped)
        except Exception:
            pass
        finally:
            try:
                proc.stderr.close()
            except Exception:
                pass

    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    stderr_thread.start()

    started_at = time.monotonic()
    while proc.poll() is None:
        if cancel_event.is_set():
            _terminate_process_tree(proc)
            stderr_thread.join(timeout=1.0)
            raise JobCancelledError("Job cancelled during FFmpeg conversion.")
        if time.monotonic() - started_at > timeout_seconds:
            _terminate_process_tree(proc)
            stderr_thread.join(timeout=1.0)
            print(f"[ffmpeg TIMEOUT] exceeded {timeout_seconds:.0f}s", flush=True)
            raise ClassifiedJobError(
                ClassifiedMediaError(
                    code="UPSTREAM_TIMEOUT",
                    title="Processing timed out",
                    message="Media processing took too long and was stopped automatically.",
                    hint="Try choosing a lower quality preset or trimming a shorter clip.",
                    status_code=504,
                )
            )
        cancel_event.wait(0.2)

    stderr_thread.join(timeout=2.0)

    if proc.returncode != 0:
        stderr_text = "\n".join(stderr_lines).strip()
        if stderr_text:
            print(f"[ffmpeg ERROR] rc={proc.returncode} {stderr_text[:800]}", flush=True)
        raise ClassifiedJobError(
            ClassifiedMediaError(
                code="PROCESSING_ERROR",
                title="Media conversion failed",
                message="Could not convert this stream into the requested output format.",
                hint="Try selecting a different output format or quality option.",
            )
        )


_JOB_ID_PATTERN = re.compile(r"^[a-f0-9]{12,32}$")


class JobManager:
    """Coordinates job persistence, execution queue, SSE subscribers, and TTL cleanup."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.jobs: dict[str, JobRecord] = {}
        self._job_token_hashes: dict[str, str] = {}
        self._consumed_tokens: dict[str, tuple[str, float]] = {}
        self._consume_lock = threading.Lock()
        self._cancel_events: dict[str, threading.Event] = {}
        self._subscribers: dict[str, list[asyncio.Queue[dict[str, Any]]]] = {}
        self._semaphore = asyncio.Semaphore(settings.effective_max_concurrent_jobs)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._load_existing_jobs()

    def attach_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def _job_dir(self, job_id: str) -> Path:
        return self.settings.jobs_dir / job_id

    def _meta_path(self, job_id: str) -> Path:
        return self._job_dir(job_id) / "meta.json"

    def _token_path(self, job_id: str) -> Path:
        return self._job_dir(job_id) / "token.sha256"

    def _save_token_hash(self, job_id: str, token_hash: str) -> None:
        job_dir = self._job_dir(job_id)
        job_dir.mkdir(parents=True, exist_ok=True)
        tok_path = self._token_path(job_id)
        tok_path.write_text(token_hash, encoding="utf-8")
        try:
            os.chmod(tok_path, 0o600)
        except OSError:
            pass

    def verify_job_token(self, job_id: str, token: str | None) -> bool:
        """Constant-time verification of a per-job bearer/access token."""
        if not token or not _JOB_ID_PATTERN.fullmatch(job_id):
            return False
        expected_hash = self._job_token_hashes.get(job_id)
        if not expected_hash:
            return False
        provided_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        return hmac.compare_digest(expected_hash, provided_hash)

    def _save_job(self, job: JobRecord) -> None:
        job_dir = self._job_dir(job.job_id)
        job_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = job_dir / "meta.json.tmp"
        tmp_path.write_text(job.model_dump_json(indent=2), encoding="utf-8")
        os.replace(tmp_path, self._meta_path(job.job_id))

    def _load_existing_jobs(self) -> None:
        if not self.settings.jobs_dir.exists():
            return
        now = _utc_now()
        for child in self.settings.jobs_dir.iterdir():
            if not child.is_dir():
                continue
            if not _JOB_ID_PATTERN.fullmatch(child.name):
                shutil.rmtree(child, ignore_errors=True)
                continue
            meta = child / "meta.json"
            tok_file = child / "token.sha256"
            if not meta.exists() or not tok_file.exists():
                shutil.rmtree(child, ignore_errors=True)
                continue
            try:
                job = JobRecord.model_validate_json(meta.read_text(encoding="utf-8"))
                token_hash = tok_file.read_text(encoding="utf-8").strip()
                if not token_hash:
                    raise ValueError("Missing token hash")
            except Exception:
                shutil.rmtree(child, ignore_errors=True)
                continue
            if job.expires_at < now:
                shutil.rmtree(child, ignore_errors=True)
                continue
            if job.status in (
                JobStage.QUEUED,
                JobStage.PROBING,
                JobStage.DOWNLOADING,
                JobStage.CONVERTING,
                JobStage.TAGGING,
                JobStage.PACKAGING,
            ):
                job.status = JobStage.FAILED
                job.error = "Worker restarted before job finished."
                job.updated_at = now
                self._save_job(job)
            self._job_token_hashes[job.job_id] = token_hash
            self.jobs[job.job_id] = job

    def _emit_event(self, job: JobRecord) -> None:
        payload = json.loads(job.model_dump_json())
        queues = self._subscribers.get(job.job_id, [])
        for queue in list(queues):
            try:
                queue.put_nowait(payload)
            except asyncio.QueueFull:
                pass

    def _emit_from_thread(self, job: JobRecord) -> None:
        self._save_job(job)
        if self._loop and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._emit_event, job)

    def _append_log(self, job: JobRecord, message: str) -> None:
        stamp = _utc_now().strftime("%H:%M:%S")
        job.logs.append(f"[{stamp}] {message}")
        if len(job.logs) > 120:
            job.logs = job.logs[-120:]
        job.updated_at = _utc_now()

    async def subscribe(self, job_id: str) -> AsyncIterator[str]:
        job = self.jobs.get(job_id)
        if job is None:
            return
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=100)
        self._subscribers.setdefault(job_id, []).append(queue)
        try:
            # Send immediate snapshot
            initial = json.loads(job.model_dump_json())
            yield f"event: status\ndata: {json.dumps(initial)}\n\n"
            if job.status in (JobStage.COMPLETED, JobStage.FAILED, JobStage.CANCELLED):
                return

            while True:
                try:
                    data = await asyncio.wait_for(queue.get(), timeout=15.0)
                    yield f"event: status\ndata: {json.dumps(data)}\n\n"
                    if data.get("status") in (
                        JobStage.COMPLETED.value,
                        JobStage.FAILED.value,
                        JobStage.CANCELLED.value,
                    ):
                        break
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            subs = self._subscribers.get(job_id, [])
            if queue in subs:
                subs.remove(queue)

    def list_jobs(self) -> list[JobRecord]:
        return sorted(self.jobs.values(), key=lambda j: j.created_at, reverse=True)

    def get_job(self, job_id: str) -> JobRecord | None:
        return self.jobs.get(job_id)

    def active_count(self) -> int:
        return sum(
            1
            for j in self.jobs.values()
            if j.status
            in (
                JobStage.QUEUED,
                JobStage.PROBING,
                JobStage.DOWNLOADING,
                JobStage.CONVERTING,
                JobStage.TAGGING,
                JobStage.PACKAGING,
            )
        )

    async def create_job(self, req: CreateJobRequest) -> tuple[JobRecord, str]:
        # Validate clip timestamps upfront
        clip_start = parse_timestamp_seconds(req.clip_start)
        clip_end = parse_timestamp_seconds(req.clip_end)
        if clip_start is not None and clip_end is not None and clip_end <= clip_start:
            raise ValueError("clip_end must be greater than clip_start.")

        raw_items = list(req.items)
        if not raw_items:
            if not req.url:
                raise ValueError("Provide either 'url' or 'items'.")
            raw_items = [{"url": req.url, "title": req.organization.custom_title, "index": 1}]

        if req.organization.custom_thumbnail_url:
            validate_external_url(req.organization.custom_thumbnail_url)

        validated_items: list[JobItemProgress] = []
        for idx, item in enumerate(raw_items, start=1):
            item_url = item.url if hasattr(item, "url") else item["url"]
            item_title = item.title if hasattr(item, "title") else item.get("title")
            item_idx = item.index if hasattr(item, "index") else item.get("index", idx)
            item_thumb = getattr(item, "thumbnail_url", None)
            if item_thumb:
                validate_external_url(item_thumb)
            safe_url = validate_external_url(item_url)
            validated_items.append(
                JobItemProgress(
                    index=item_idx,
                    title=item_title or f"Stream {item_idx}",
                    url=safe_url,
                )
            )

        job_id = uuid.uuid4().hex[:12]
        access_token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(access_token.encode("utf-8")).hexdigest()
        now = _utc_now()
        job = JobRecord(
            job_id=job_id,
            status=JobStage.QUEUED,
            mode=req.mode,
            container=req.container,
            title=req.organization.custom_title or validated_items[0].title,
            source_url=validated_items[0].url,
            total_items=len(validated_items),
            items=validated_items,
            created_at=now,
            updated_at=now,
            expires_at=now + timedelta(seconds=self.settings.effective_job_ttl_seconds),
            organization_template=req.organization.folder_template,
        )
        self._append_log(job, f"Queued {len(validated_items)} item(s) for {req.container.value.upper()}.")
        self.jobs[job_id] = job
        self._job_token_hashes[job_id] = token_hash
        self._cancel_events[job_id] = threading.Event()
        self._save_token_hash(job_id, token_hash)
        self._save_job(job)

        # Keep cookies strictly in memory/ephemeral 0600 temp file; never persist to meta.json
        ephemeral_cookies = req.cookies_txt
        req_without_cookies = req.model_copy(update={"cookies_txt": None})

        asyncio.create_task(
            self._run_job_task(
                job_id,
                req_without_cookies,
                clip_start,
                clip_end,
                cookies_txt=ephemeral_cookies,
            )
        )
        return job, access_token

    def cancel_job(self, job_id: str) -> JobRecord | None:
        job = self.jobs.get(job_id)
        if job is None:
            return None
        ev = self._cancel_events.get(job_id)
        if ev:
            ev.set()
        if job.status in (
            JobStage.QUEUED,
            JobStage.PROBING,
            JobStage.DOWNLOADING,
            JobStage.CONVERTING,
            JobStage.TAGGING,
            JobStage.PACKAGING,
        ):
            job.status = JobStage.CANCELLED
            job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.effective_job_ttl_seconds, 180))
            self._append_log(job, "Cancellation requested by user.")
            self._save_job(job)
            self._emit_event(job)
        return job

    def delete_job(self, job_id: str) -> bool:
        job = self.jobs.get(job_id)
        if job is None:
            return False
        ev = self._cancel_events.pop(job_id, None)
        if ev:
            ev.set()
        self.jobs.pop(job_id, None)
        self._job_token_hashes.pop(job_id, None)
        shutil.rmtree(self._job_dir(job_id), ignore_errors=True)
        return True

    def ensure_zip_bundle(self, job_id: str) -> tuple[Path, str, str] | None:
        """Build bundle.zip lazily on demand (used in local mode for single-file zip requests)."""
        job = self.jobs.get(job_id)
        if job is None or job.status != JobStage.COMPLETED or not job.outputs:
            return None
        job_dir = self._job_dir(job_id)
        output_root = job_dir / "output"
        zip_path = job_dir / "bundle.zip"
        if not zip_path.exists():
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for out in job.outputs:
                    file_path = safe_resolve_under(output_root, out.relative_path)
                    if file_path.is_file():
                        zf.write(file_path, arcname=out.relative_path)
            job.zip_ready = True
            job.zip_size_bytes = zip_path.stat().st_size
            self._save_job(job)
        return zip_path, f"downlodly-{job_id}.zip", "application/zip"

    def save_job_to_save_dir(self, job_id: str) -> tuple[Path, list[str]]:
        """Copy completed job outputs strictly inside the user-configured local save directory."""
        job = self.jobs.get(job_id)
        if job is None or job.status != JobStage.COMPLETED or not job.outputs:
            raise FileNotFoundError("Completed output not available for this job.")
        output_root = self._job_dir(job_id) / "output"
        save_root = self.settings.effective_save_dir.resolve()
        save_root.mkdir(parents=True, exist_ok=True)
        saved_relpaths: list[str] = []

        for out in job.outputs:
            src_path = safe_resolve_under(output_root, out.relative_path)
            if not src_path.is_file():
                continue
            dest_path = safe_resolve_under(save_root, out.relative_path)
            if dest_path.exists():
                stem = dest_path.stem
                suffix = dest_path.suffix
                counter = 2
                while True:
                    candidate = dest_path.with_name(f"{stem} ({counter}){suffix}")
                    if not candidate.exists():
                        dest_path = candidate
                        break
                    counter += 1
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_path, dest_path)
            saved_relpaths.append(dest_path.relative_to(save_root).as_posix())

        if not saved_relpaths:
            raise FileNotFoundError("No completed files were found to save.")
        return save_root, saved_relpaths

    def get_download_target(self, job_id: str, force_zip: bool = False) -> tuple[Path, str, str] | None:
        job = self.jobs.get(job_id)
        if job is None or job.status != JobStage.COMPLETED or not job.outputs:
            return None
        job_dir = self._job_dir(job_id)
        output_root = job_dir / "output"
        zip_path = job_dir / "bundle.zip"
        if force_zip or len(job.outputs) > 1:
            if not zip_path.exists():
                return self.ensure_zip_bundle(job_id)
            return zip_path, f"downlodly-{job_id}.zip", "application/zip"
        first = job.outputs[0]
        target = safe_resolve_under(output_root, first.relative_path)
        return target, first.filename, first.mime_type

    def get_single_output_file(self, job_id: str, rel_path: str) -> tuple[Path, str, str] | None:
        job = self.jobs.get(job_id)
        if job is None or job.status != JobStage.COMPLETED:
            return None
        output_root = self._job_dir(job_id) / "output"
        target = safe_resolve_under(output_root, rel_path)
        if not target.is_file():
            return None
        ext = target.suffix.lower().lstrip(".")
        mime = _MIME_OVERRIDES.get(ext) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        return target, target.name, mime

    def prepare_download_target(
        self,
        job_id: str,
        token: str | None,
        force_zip: bool = False,
    ) -> tuple[Path, str, str, str]:
        """Validate access token and resolve download file without marking it consumed yet."""
        if not token or not _JOB_ID_PATTERN.fullmatch(job_id):
            raise PermissionError("Missing or invalid download token.")

        provided_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        with self._consume_lock:
            consumed = self._consumed_tokens.get(job_id)
            if consumed is not None:
                consumed_hash, _ = consumed
                if hmac.compare_digest(consumed_hash, provided_hash):
                    raise LinkAlreadyConsumedError(
                        "This one-time download link has already been used and deleted from the server."
                    )
                raise PermissionError("Missing or invalid download token.")

            expected_hash = self._job_token_hashes.get(job_id)
            if not expected_hash or not hmac.compare_digest(expected_hash, provided_hash):
                raise PermissionError("Missing or invalid download token.")

            target = self.get_download_target(job_id, force_zip=force_zip)
            if target is None or not target[0].is_file():
                raise FileNotFoundError("Job output file not found.")

            return target[0], target[1], target[2], expected_hash

    def mark_download_consumed(self, job_id: str, token_hash: str) -> None:
        """Mark one-time link as consumed and delete temporary job files from disk."""
        with self._consume_lock:
            self._consumed_tokens[job_id] = (
                token_hash,
                time.monotonic() + max(self.settings.job_ttl_seconds, 600),
            )
            self.delete_job(job_id)

    def consume_download_target(
        self,
        job_id: str,
        token: str | None,
        force_zip: bool = False,
    ) -> tuple[Path, str, str]:
        """Atomically claim a single-use download target, failing with 410-eligible error if already consumed."""
        path, filename, mime_type, token_hash = self.prepare_download_target(
            job_id,
            token,
            force_zip=force_zip,
        )
        with self._consume_lock:
            self._consumed_tokens[job_id] = (
                token_hash,
                time.monotonic() + max(self.settings.job_ttl_seconds, 600),
            )
        return path, filename, mime_type

    async def cleanup_expired_jobs(self) -> int:
        now = _utc_now()
        active_stages = (
            JobStage.QUEUED,
            JobStage.PROBING,
            JobStage.DOWNLOADING,
            JobStage.CONVERTING,
            JobStage.TAGGING,
            JobStage.PACKAGING,
        )
        expired_ids = [
            jid
            for jid, job in self.jobs.items()
            if job.status not in active_stages and job.expires_at < now
        ]
        for jid in expired_ids:
            self.delete_job(jid)
        mono_now = time.monotonic()
        with self._consume_lock:
            stale_tokens = [
                jid for jid, (_, exp) in self._consumed_tokens.items() if exp < mono_now
            ]
            for jid in stale_tokens:
                self._consumed_tokens.pop(jid, None)
        return len(expired_ids)

    async def _run_job_task(
        self,
        job_id: str,
        req: CreateJobRequest,
        clip_start: float | None,
        clip_end: float | None,
        cookies_txt: str | None = None,
    ) -> None:
        async with self._semaphore:
            job = self.jobs.get(job_id)
            cancel_event = self._cancel_events.get(job_id)
            if job is None or cancel_event is None or cancel_event.is_set():
                return
            try:
                await asyncio.wait_for(
                    asyncio.to_thread(
                        self._execute_job_sync,
                        job,
                        req,
                        clip_start,
                        clip_end,
                        cancel_event,
                        cookies_txt,
                    ),
                    timeout=self.settings.job_timeout_seconds,
                )
            except asyncio.TimeoutError:
                cancel_event.set()
                job.status = JobStage.FAILED
                job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.job_ttl_seconds, 180))
                job.error = "Job exceeded maximum runtime limit."
                job.error_detail = ErrorBody(
                    code="UPSTREAM_TIMEOUT",
                    title="Transfer timed out",
                    message=job.error,
                    hint="Try clipping a shorter time range or choosing a lower quality preset.",
                )
                self._append_log(job, job.error)
                self._save_job(job)
                self._emit_event(job)
            except JobCancelledError:
                job.status = JobStage.CANCELLED
                job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.job_ttl_seconds, 180))
                self._append_log(job, "Job cancelled.")
                self._save_job(job)
                self._emit_event(job)
            except ClassifiedJobError as exc:
                job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.job_ttl_seconds, 180))
                if cancel_event.is_set():
                    job.status = JobStage.CANCELLED
                else:
                    job.status = JobStage.FAILED
                    job.error = exc.classified.message
                    job.error_detail = ErrorBody(
                        code=exc.classified.code,
                        title=exc.classified.title,
                        message=exc.classified.message,
                        hint=exc.classified.hint,
                    )
                    self._append_log(job, f"Failed ({exc.classified.code}): {exc.classified.title}")
                self._save_job(job)
                self._emit_event(job)
            except Exception as exc:
                import traceback

                print(f"[job ERROR] job_id={job_id}: {exc}\n{traceback.format_exc()}", flush=True)
                job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.job_ttl_seconds, 180))
                if cancel_event.is_set():
                    job.status = JobStage.CANCELLED
                else:
                    job.status = JobStage.FAILED
                    job.error = "Could not complete media processing for this request."
                    job.error_detail = ErrorBody(
                        code="PROCESSING_ERROR",
                        title="Processing failed",
                        message=job.error,
                        hint="Verify the link is publicly accessible and try again.",
                    )
                    self._append_log(job, "Processing failed.")
                self._save_job(job)
                self._emit_event(job)

    def _execute_job_sync(
        self,
        job: JobRecord,
        req: CreateJobRequest,
        clip_start: float | None,
        clip_end: float | None,
        cancel_event: threading.Event,
        cookies_txt: str | None = None,
    ) -> None:
        job_dir = self._job_dir(job.job_id)
        staging_dir = job_dir / "staging"
        output_dir = job_dir / "output"
        staging_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)

        used_relpaths: set[str] = set()
        outputs: list[OutputFileInfo] = []
        total_items = len(job.items)
        format_selector = _format_selector_for_request(req)

        for item_pos, item in enumerate(job.items):
            if cancel_event.is_set():
                raise JobCancelledError()

            # Jittered residential-IP safety delay between batch/playlist items
            if item_pos > 0:
                sleep_min, sleep_max = self.settings.effective_playlist_sleep_range
                if sleep_max > 0:
                    delay = random.uniform(sleep_min, sleep_max)
                    if cancel_event.wait(delay):
                        raise JobCancelledError()

            job.current_item_index = item_pos + 1
            item.status = JobStage.PROBING
            job.status = JobStage.PROBING
            job.stage_label = "Preparing stream"
            self._append_log(job, f"[{item_pos + 1}/{total_items}] Preparing stream.")
            self._emit_from_thread(job)

            item_stage_dir = staging_dir / f"item_{item.index}"
            item_stage_dir.mkdir(parents=True, exist_ok=True)

            last_emit_ts = [0.0]
            stream_index = [0]
            stream_offset_pct = [0.0]
            completed_stream_bytes = [0]
            max_item_pct = [0.0]
            is_audio_job = req.mode == JobMode.AUDIO or req.container in _AUDIO_CONTAINERS
            expect_two_streams = not is_audio_job and (
                callable(format_selector) or (isinstance(format_selector, str) and "+" in format_selector)
            )

            def _progress_hook(d: dict[str, Any]) -> None:
                if cancel_event.is_set():
                    raise _CancellationHookError("Cancelled by user")
                status = d.get("status")
                now_ts = datetime.now().timestamp()
                if status == "downloading":
                    dl_bytes = int(d.get("downloaded_bytes") or 0)
                    tot_bytes = d.get("total_bytes") or d.get("total_bytes_estimate")
                    tot_int = int(tot_bytes) if tot_bytes else None
                    info_dict = d.get("info_dict") if isinstance(d.get("info_dict"), dict) else {}
                    is_video_only = (
                        expect_two_streams
                        and stream_index[0] == 0
                        and (info_dict.get("acodec") == "none" or info_dict.get("vcodec") not in (None, "none"))
                    )
                    if stream_index[0] == 0:
                        span = 62.0 if is_video_only else 80.0
                    else:
                        span = max(2.0, 80.0 - stream_offset_pct[0])
                    raw_pct = (dl_bytes / tot_int * 100.0) if tot_int and tot_int > 0 else 0.0
                    raw_pct = max(0.0, min(100.0, raw_pct))
                    item_pct = max(max_item_pct[0], stream_offset_pct[0] + (raw_pct / 100.0) * span)
                    max_item_pct[0] = min(80.0, item_pct)
                    item.status = JobStage.DOWNLOADING
                    item.percent = round(max_item_pct[0], 1)
                    job.status = JobStage.DOWNLOADING
                    if is_audio_job or (expect_two_streams and stream_index[0] >= 1) or (
                        info_dict.get("vcodec") == "none" and info_dict.get("acodec") not in (None, "none")
                    ):
                        job.stage_label = "Downloading audio"
                    else:
                        job.stage_label = "Downloading video"
                    job.downloaded_bytes = completed_stream_bytes[0] + dl_bytes
                    job.total_bytes = (completed_stream_bytes[0] + tot_int) if tot_int else None
                    job.speed_bps = float(d["speed"]) if d.get("speed") else None
                    job.eta_seconds = int(d["eta"]) if d.get("eta") is not None else None
                    overall = ((item_pos + (max_item_pct[0] / 100.0)) / total_items) * 95.0
                    job.percent = round(min(95.0, max(job.percent, overall)), 1)
                    if now_ts - last_emit_ts[0] >= 0.35:
                        last_emit_ts[0] = now_ts
                        self._emit_from_thread(job)
                elif status == "finished":
                    finished_bytes = int(d.get("total_bytes") or d.get("downloaded_bytes") or 0)
                    completed_stream_bytes[0] += max(0, finished_bytes)
                    if stream_index[0] == 0 and expect_two_streams and max_item_pct[0] < 62.0:
                        max_item_pct[0] = 62.0
                    elif stream_index[0] == 0 and expect_two_streams:
                        max_item_pct[0] = min(78.0, max(max_item_pct[0], 62.0))
                    else:
                        max_item_pct[0] = max(max_item_pct[0], 80.0)
                    stream_offset_pct[0] = max_item_pct[0]
                    stream_index[0] += 1
                    item.percent = round(max_item_pct[0], 1)
                    overall = ((item_pos + (max_item_pct[0] / 100.0)) / total_items) * 95.0
                    job.percent = round(min(95.0, max(job.percent, overall)), 1)
                    fetching_audio = stream_index[0] == 1 and expect_two_streams
                    job.stage_label = "Downloading audio" if fetching_audio else "Merging streams"
                    log_msg = (
                        f"[{item_pos + 1}/{total_items}] Downloading audio stream."
                        if fetching_audio
                        else f"[{item_pos + 1}/{total_items}] Merging streams."
                    )
                    self._append_log(job, log_msg)
                    self._emit_from_thread(job)

            has_clip = clip_start is not None or clip_end is not None
            shared_ydl_opts: dict[str, Any] = {
                "format": format_selector,
                "outtmpl": str(item_stage_dir / "source.%(ext)s"),
                "noplaylist": True,
                "progress_hooks": [_progress_hook],
                "socket_timeout": 25,
                "retries": 1,
                "fragment_retries": 2,
                "extractor_retries": 0,
                "max_filesize": self.settings.max_filesize_mb * 1024 * 1024,
                "writesubtitles": req.embed_subtitles and not is_audio_job,
                "writeautomaticsub": req.embed_subtitles and not is_audio_job,
                "subtitleslangs": ["en"],
                "subtitlesformat": "srt/vtt/best",
                "postprocessor_args": {"ffmpeg": ["-nostdin"]},
            }
            if not is_audio_job and req.container in (
                ContainerFormat.MP4,
                ContainerFormat.MKV,
                ContainerFormat.WEBM,
            ):
                shared_ydl_opts["merge_output_format"] = req.container.value
            if has_clip:
                start_sec = clip_start or 0.0
                end_sec = clip_end if clip_end is not None else float("inf")
                shared_ydl_opts["download_ranges"] = yt_dlp.utils.download_range_func(
                    None, [(start_sec, end_sec)]
                )
                shared_ydl_opts["force_keyframes_at_cuts"] = False

            dl_logger = SanitizedYtdlpLogger(self.settings.upstream_proxies_list)
            target_item_url = item.url
            if _is_pinterest_host(target_item_url):
                try:
                    target_item_url, _pin_id = resolve_pinterest_canonical_url(
                        target_item_url,
                        self.settings,
                    )
                except UnsafeURLError:
                    raise
                except Exception:
                    pass
            is_hls_job = req.mode == JobMode.HLS_REMUX or ".m3u8" in target_item_url.lower()

            def _run_download(fallback_clients: bool, *, use_aria2c: bool | None = None) -> Any:
                aria2c_enabled = self.settings.effective_aria2c_enabled if use_aria2c is None else use_aria2c
                speed_opts = build_speed_ydl_opts(
                    use_aria2c=aria2c_enabled,
                    is_hls=is_hls_job,
                    has_clip=has_clip,
                    local_mode=self.settings.local_mode,
                    target_url=target_item_url,
                )
                opts = {
                    **build_base_ydl_opts(
                        self.settings,
                        fallback_clients=fallback_clients,
                        logger=dl_logger,
                    ),
                    **shared_ydl_opts,
                    **speed_opts,
                }
                with temporary_cookies_file(cookies_txt, target_url=target_item_url) as cookie_path:
                    if cookie_path is not None:
                        opts["cookiefile"] = str(cookie_path)
                    elif self.settings.clean_cookies_from_browser:
                        opts["cookiesfrombrowser"] = (self.settings.clean_cookies_from_browser,)
                    with yt_dlp.YoutubeDL(opts) as ydl:
                        return ydl.extract_info(target_item_url, download=True)

            try:
                try:
                    info = _run_download(
                        fallback_clients=False,
                        use_aria2c=self.settings.effective_aria2c_enabled,
                    )
                except _CancellationHookError:
                    raise
                except yt_dlp.utils.DownloadError as first_exc:
                    speed_probe = build_speed_ydl_opts(
                        use_aria2c=self.settings.effective_aria2c_enabled,
                        is_hls=is_hls_job,
                        has_clip=has_clip,
                        local_mode=self.settings.local_mode,
                        target_url=target_item_url,
                    )
                    err_lower = str(first_exc or "").lower()
                    aria2_failed = (
                        "external_downloader" in speed_probe
                        and (
                            "aria2c" in err_lower
                            or "exited with code" in err_lower
                            or "external downloader" in err_lower
                        )
                    )
                    if aria2_failed:
                        print(
                            "[yt-dlp INFO] External downloader failed; falling back to native parallel transfer.",
                            flush=True,
                        )
                        try:
                            info = _run_download(fallback_clients=False, use_aria2c=False)
                        except _CancellationHookError:
                            raise
                        except yt_dlp.utils.DownloadError as native_exc:
                            if not should_retry_with_fallback_clients(native_exc, logger=dl_logger):
                                raise
                            print(
                                "[yt-dlp INFO] Retrying download with fallback YouTube player clients (mweb,tv,web_safari).",
                                flush=True,
                            )
                            info = _run_download(fallback_clients=True, use_aria2c=False)
                    else:
                        if not should_retry_with_fallback_clients(first_exc, logger=dl_logger):
                            raise
                        print(
                            "[yt-dlp INFO] Retrying download with fallback YouTube player clients (mweb,tv,web_safari).",
                            flush=True,
                        )
                        info = _run_download(fallback_clients=True, use_aria2c=False)
            except _CancellationHookError as exc:
                raise JobCancelledError() from exc
            except yt_dlp.utils.DownloadError as exc:
                classified = classify_media_error(
                    exc,
                    context="download",
                    local_mode=self.settings.local_mode,
                )
                raise ClassifiedJobError(classified) from exc

            if cancel_event.is_set():
                raise JobCancelledError()

            if info.get("has_drm") or info.get("drm"):
                raise ClassifiedJobError(classify_media_error("drm protected", context="download"))

            downloaded_candidates = [
                p for p in item_stage_dir.iterdir()
                if p.is_file() and p.name.startswith("source.") and p.suffix.lower() not in (".vtt", ".srt", ".part", ".ytdl")
            ]
            if not downloaded_candidates:
                raise RuntimeError("No media file was produced by stream extractor.")
            source_file = max(downloaded_candidates, key=lambda p: p.stat().st_size)

            # Resolve metadata for organization & tagging (per-item overrides win for Spotify matches)
            item_override = req.items[item_pos] if item_pos < len(req.items) else None
            override_title = item_override.title.strip() if item_override and item_override.title else ""
            override_artist = item_override.artist.strip() if item_override and item_override.artist else ""
            override_album = item_override.album.strip() if item_override and item_override.album else ""
            override_year = item_override.year.strip() if item_override and item_override.year else ""
            override_genre = item_override.genre.strip() if item_override and item_override.genre else ""
            override_thumb = (
                item_override.thumbnail_url.strip()
                if item_override and item_override.thumbnail_url
                else (req.organization.custom_thumbnail_url.strip() if req.organization.custom_thumbnail_url else "")
            )

            resolved_title = (
                override_title
                or (req.organization.custom_title if (total_items == 1 and req.organization.custom_title) else "")
                or str(info.get("title") or item.title or f"Stream {item.index}")
            )
            item.title = resolved_title
            if total_items == 1:
                job.title = resolved_title

            uploader = str(info.get("uploader") or info.get("channel") or info.get("extractor_key") or "Open Stream")
            artist = override_artist or req.organization.custom_artist or str(info.get("artist") or uploader)
            album = override_album or req.organization.custom_album or str(info.get("album") or info.get("playlist_title") or "Singles")
            upload_date = str(info.get("upload_date") or "")
            default_year = upload_date[:4] if len(upload_date) >= 4 and upload_date[:4].isdigit() else str(_utc_now().year)
            year = override_year or req.organization.custom_year or str(info.get("release_year") or default_year)
            genre = override_genre or req.organization.custom_genre or str(info.get("genre") or "Media")

            meta_dict = {
                "title": resolved_title,
                "uploader": artist if (override_artist or req.organization.custom_artist) else uploader,
                "artist": artist,
                "album": album,
                "index": f"{item.index:02d}",
                "track": str(item.index),
                "year": year,
                "genre": genre,
            }

            # Convert / Remux / Trim
            item.status = JobStage.CONVERTING
            item.percent = max(item.percent, 85.0)
            job.status = JobStage.CONVERTING
            job.stage_label = "Merging streams"
            job.percent = round(max(job.percent, ((item_pos + 0.85) / total_items) * 95.0), 1)
            self._append_log(job, f"[{item_pos + 1}/{total_items}] Merging streams into {req.container.value.upper()}.")
            self._emit_from_thread(job)

            rel_posix = build_organized_relpath(
                req.organization.folder_template,
                meta_dict,
                req.container.value,
            )
            rel_str = rel_posix.as_posix()
            if rel_str in used_relpaths:
                stem = rel_posix.stem
                suffix = rel_posix.suffix
                counter = 2
                while True:
                    candidate = rel_posix.with_name(f"{stem} ({counter}){suffix}").as_posix()
                    if candidate not in used_relpaths:
                        rel_str = candidate
                        break
                    counter += 1
            used_relpaths.add(rel_str)

            dest_file = safe_resolve_under(output_dir, rel_str)
            eff_start = clip_start
            eff_end = clip_end
            if has_clip and clip_end is not None:
                # If yt-dlp download_ranges already trimmed the downloaded segment, remux without re-encoding
                expected_len = max(0.5, clip_end - (clip_start or 0.0))
                try:
                    dur_out = subprocess.check_output(
                        [
                            _resolve_binary("ffprobe"),
                            "-v",
                            "error",
                            "-show_entries",
                            "format=duration",
                            "-of",
                            "default=noprint_wrappers=1:nokey=1",
                            str(source_file),
                        ],
                        stdin=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=5,
                    ).strip()
                    if dur_out and float(dur_out) <= expected_len + 8.0:
                        eff_start = None
                        eff_end = None
                except Exception:
                    pass

            _run_ffmpeg_convert(
                source_path=source_file,
                dest_path=dest_file,
                container=req.container,
                audio_bitrate=req.audio_bitrate,
                clip_start=eff_start,
                clip_end=eff_end,
                tags=meta_dict,
                cancel_event=cancel_event,
                timeout_seconds=float(self.settings.ffmpeg_timeout_seconds),
            )

            # Best-effort subtitle embedding for supported video containers (never fails the job).
            if req.embed_subtitles and not is_audio_job:
                if has_clip:
                    self._append_log(job, "Subtitle embedding skipped for clipped segments.")
                else:
                    sub_files = _find_subtitle_files(item_stage_dir, req.container)
                    _embedded_ok, sub_msg = _embed_subtitles_best_effort(
                        dest_file=dest_file,
                        subtitle_files=sub_files,
                        container=req.container,
                        cancel_event=cancel_event,
                        timeout_seconds=min(float(self.settings.ffmpeg_timeout_seconds), 120.0),
                    )
                    self._append_log(job, f"[{item_pos + 1}/{total_items}] {sub_msg}")
                    self._emit_from_thread(job)

            # Metadata & Cover Art Tagging
            embedded_tags: dict[str, str] = {}
            if req.embed_metadata:
                item.status = JobStage.TAGGING
                item.percent = max(item.percent, 92.0)
                job.status = JobStage.TAGGING
                job.stage_label = "Merging streams"
                job.percent = round(max(job.percent, ((item_pos + 0.92) / total_items) * 95.0), 1)
                self._append_log(job, f"[{item_pos + 1}/{total_items}] Embedding tags and artwork.")
                self._emit_from_thread(job)
                cover_bytes = None
                cover_mime = "image/jpeg"
                if req.embed_thumbnail:
                    thumb_candidate = override_thumb or info.get("thumbnail")
                    thumb_referer = None if override_thumb else _origin_referer(target_item_url)
                    cover_bytes, cover_mime = _fetch_thumbnail_sync(
                        thumb_candidate,
                        proxy=self.settings.pick_upstream_proxy(),
                        referer=thumb_referer,
                    )
                try:
                    embedded_tags = embed_media_metadata(dest_file, meta_dict, cover_bytes, cover_mime)
                except Exception:
                    self._append_log(job, "Metadata embedding skipped for this container.")

            size_bytes = dest_file.stat().st_size
            mime_type = _MIME_OVERRIDES.get(req.container.value, "application/octet-stream")
            out_info = OutputFileInfo(
                relative_path=rel_str,
                filename=dest_file.name,
                size_bytes=size_bytes,
                mime_type=mime_type,
                sha256=_sha256_file(dest_file),
                embedded_tags=embedded_tags,
            )
            outputs.append(out_info)
            item.status = JobStage.COMPLETED
            item.percent = 100.0
            item.output_path = rel_str
            job.outputs = outputs
            job.percent = round(((item_pos + 1) / total_items) * 95.0, 1)
            self._emit_from_thread(job)

        # Packaging ZIP archive: eager in cloud mode or multi-file jobs; lazy on-demand for single-file local jobs
        if not self.settings.local_mode or len(outputs) > 1:
            job.status = JobStage.PACKAGING
            job.stage_label = "Merging streams"
            job.percent = max(job.percent, 97.0)
            self._append_log(job, "Packaging organized output bundle.")
            self._emit_from_thread(job)

            zip_path = job_dir / "bundle.zip"
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for out in outputs:
                    file_path = safe_resolve_under(output_dir, out.relative_path)
                    zf.write(file_path, arcname=out.relative_path)

            job.zip_ready = True
            job.zip_size_bytes = zip_path.stat().st_size
        else:
            job.zip_ready = False
            job.zip_size_bytes = None

        job.percent = 100.0
        job.speed_bps = None
        job.eta_seconds = 0
        job.status = JobStage.COMPLETED
        job.stage_label = "Ready"
        job.expires_at = _utc_now() + timedelta(seconds=max(self.settings.effective_job_ttl_seconds, 180))
        self._append_log(job, f"Completed {len(outputs)} file(s). Ready to save.")

        # Clean up staging temp files to keep disk lean
        shutil.rmtree(staging_dir, ignore_errors=True)
        self._emit_from_thread(job)
