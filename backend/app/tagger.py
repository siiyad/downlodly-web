"""Metadata embedding (mutagen) and time-range validation helpers."""

from __future__ import annotations

import re
from pathlib import Path

from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, TALB, TCON, TDRC, TIT2, TPE1, TRCK
from mutagen.mp3 import MP3
from mutagen.mp4 import MP4, MP4Cover
from mutagen.oggopus import OggOpus


_TIME_PATTERN = re.compile(r"^(?:(\d{1,2}):)?([0-5]?\d):([0-5]?\d)(?:\.(\d{1,3}))?$")


def parse_timestamp_seconds(raw: str | None) -> float | None:
    """Parse HH:MM:SS, MM:SS, or decimal seconds into float seconds."""
    if raw is None:
        return None
    val = raw.strip()
    if not val:
        return None
    if re.fullmatch(r"\d+(?:\.\d+)?", val):
        secs = float(val)
        if secs < 0 or secs > 86400:
            raise ValueError("Timestamp out of supported range (0-86400s).")
        return secs
    match = _TIME_PATTERN.fullmatch(val)
    if not match:
        raise ValueError("Invalid timestamp format. Use SS, MM:SS, or HH:MM:SS.")
    hours = int(match.group(1) or 0)
    minutes = int(match.group(2))
    seconds = int(match.group(3))
    millis = float(f"0.{match.group(4)}") if match.group(4) else 0.0
    return hours * 3600 + minutes * 60 + seconds + millis


def format_ffmpeg_time(seconds: float) -> str:
    """Format seconds cleanly for FFmpeg -ss / -to flags."""
    return f"{seconds:.3f}"


def embed_media_metadata(
    file_path: Path,
    tags: dict[str, str],
    cover_bytes: bytes | None = None,
    cover_mime: str = "image/jpeg",
) -> dict[str, str]:
    """Embed structured metadata and optional artwork into audio/video containers."""
    ext = file_path.suffix.lower().lstrip(".")
    applied: dict[str, str] = {}

    title = tags.get("title", "").strip()
    artist = tags.get("artist", "").strip()
    album = tags.get("album", "").strip()
    year = tags.get("year", "").strip()
    genre = tags.get("genre", "").strip()
    track = tags.get("track", "").strip()

    if ext == "mp3":
        audio = MP3(file_path, ID3=ID3)
        if audio.tags is None:
            audio.add_tags()
        if title:
            audio.tags.add(TIT2(encoding=3, text=title))
            applied["title"] = title
        if artist:
            audio.tags.add(TPE1(encoding=3, text=artist))
            applied["artist"] = artist
        if album:
            audio.tags.add(TALB(encoding=3, text=album))
            applied["album"] = album
        if year:
            audio.tags.add(TDRC(encoding=3, text=year))
            applied["year"] = year
        if genre:
            audio.tags.add(TCON(encoding=3, text=genre))
            applied["genre"] = genre
        if track:
            audio.tags.add(TRCK(encoding=3, text=track))
            applied["track"] = track
        if cover_bytes:
            audio.tags.add(
                APIC(
                    encoding=3,
                    mime=cover_mime,
                    type=3,
                    desc="Cover",
                    data=cover_bytes,
                )
            )
            applied["artwork"] = "embedded"
        audio.save(v2_version=3)
        return applied

    if ext in ("m4a", "mp4", "m4v"):
        mp4 = MP4(file_path)
        if title:
            mp4["\xa9nam"] = [title]
            applied["title"] = title
        if artist:
            mp4["\xa9ART"] = [artist]
            applied["artist"] = artist
        if album:
            mp4["\xa9alb"] = [album]
            applied["album"] = album
        if year:
            mp4["\xa9day"] = [year]
            applied["year"] = year
        if genre:
            mp4["\xa9gen"] = [genre]
            applied["genre"] = genre
        if track and track.isdigit():
            mp4["trkn"] = [(int(track), 0)]
            applied["track"] = track
        if cover_bytes:
            img_fmt = MP4Cover.FORMAT_PNG if "png" in cover_mime.lower() else MP4Cover.FORMAT_JPEG
            mp4["covr"] = [MP4Cover(cover_bytes, imageformat=img_fmt)]
            applied["artwork"] = "embedded"
        mp4.save()
        return applied

    if ext == "flac":
        flac = FLAC(file_path)
        if title:
            flac["title"] = title
            applied["title"] = title
        if artist:
            flac["artist"] = artist
            applied["artist"] = artist
        if album:
            flac["album"] = album
            applied["album"] = album
        if year:
            flac["date"] = year
            applied["year"] = year
        if genre:
            flac["genre"] = genre
            applied["genre"] = genre
        if track:
            flac["tracknumber"] = track
            applied["track"] = track
        if cover_bytes:
            pic = Picture()
            pic.type = 3
            pic.mime = cover_mime
            pic.desc = "Cover"
            pic.data = cover_bytes
            flac.add_picture(pic)
            applied["artwork"] = "embedded"
        flac.save()
        return applied

    if ext == "opus":
        opus = OggOpus(file_path)
        if title:
            opus["title"] = title
            applied["title"] = title
        if artist:
            opus["artist"] = artist
            applied["artist"] = artist
        if album:
            opus["album"] = album
            applied["album"] = album
        if year:
            opus["date"] = year
            applied["year"] = year
        if genre:
            opus["genre"] = genre
            applied["genre"] = genre
        if track:
            opus["tracknumber"] = track
            applied["track"] = track
        opus.save()
        return applied

    # For mkv / webm / wav we return applied metadata summary (ffmpeg writes stream tags during mux)
    for k, v in (("title", title), ("artist", artist), ("album", album), ("year", year), ("genre", genre)):
        if v:
            applied[k] = v
    return applied
