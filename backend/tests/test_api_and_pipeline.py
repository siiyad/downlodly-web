"""Unit and integration tests for Downlodly backend security, FFmpeg, mutagen, and FastAPI."""

from __future__ import annotations

import subprocess
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from mutagen.id3 import ID3
from mutagen.mp4 import MP4

from app.config import Settings
from app.job_manager import _run_ffmpeg_convert
from app.main import create_app
from app.models import ContainerFormat
from app.prober import ProbeError, _sync_probe
from app.security import (
    UnsafePathError,
    UnsafeURLError,
    build_organized_relpath,
    safe_resolve_under,
    sanitize_segment,
    validate_external_url,
)
from app.tagger import embed_media_metadata, parse_timestamp_seconds


def test_ssrf_blocks_private_and_invalid_urls() -> None:
    bad_urls = [
        "http://127.0.0.1:8000/secret",
        "http://localhost/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal",
        "http://192.168.1.1/",
        "http://[::1]/",
        "file:///etc/passwd",
        "ftp://example.com/file.mp4",
        "https://user:pass@example.com/video.mp4",
        "http://metadata.internal/computeMetadata",
    ]
    for url in bad_urls:
        with pytest.raises(UnsafeURLError):
            validate_external_url(url)


def test_ssrf_allows_public_ip_resolution() -> None:
    with patch("app.security.socket.getaddrinfo") as mock_dns:
        mock_dns.return_value = [
            (2, 1, 6, "", ("93.184.216.34", 443)),
        ]
        result = validate_external_url("https://example.com/open-stream.m3u8")
        assert result == "https://example.com/open-stream.m3u8"


def test_path_sanitization_and_traversal_containment(tmp_path: Path) -> None:
    assert sanitize_segment("../../etc/passwd") == "etc passwd"
    assert sanitize_segment("CON") == "_CON"

    rel = build_organized_relpath(
        "by_collection",
        {
            "uploader": "Creator / Studio",
            "album": "..\\Series: 2026",
            "index": "03",
            "title": "Sample: Episode? *1*",
        },
        "mp3",
    )
    assert rel.as_posix() == "Creator Studio/Series 2026/03 - Sample Episode 1.mp3"

    out_root = tmp_path / "output"
    out_root.mkdir()
    safe_target = safe_resolve_under(out_root, rel.as_posix())
    assert safe_target.is_relative_to(out_root.resolve())

    with pytest.raises(UnsafePathError):
        safe_resolve_under(out_root, "../meta.json")


def test_timestamp_parsing() -> None:
    assert parse_timestamp_seconds(None) is None
    assert parse_timestamp_seconds("") is None
    assert parse_timestamp_seconds("15.5") == 15.5
    assert parse_timestamp_seconds("01:30") == 90.0
    assert parse_timestamp_seconds("01:02:03.5") == 3723.5
    with pytest.raises(ValueError):
        parse_timestamp_seconds("bad-time")


def test_drm_stream_is_rejected(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path)

    class FakeYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            return {"title": "Encrypted Stream", "has_drm": True, "formats": []}

    with patch("app.prober.yt_dlp.YoutubeDL", FakeYDL):
        with pytest.raises(ProbeError) as exc_info:
            _sync_probe("https://example.com/drm.mpd", True, settings)
        assert exc_info.value.code == "DRM_PROTECTED"


def test_ffmpeg_conversion_and_mutagen_tagging(tmp_path: Path) -> None:
    import threading

    src_mp4 = tmp_path / "synthetic.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            str(src_mp4),
        ],
        check=True,
    )

    # Convert to trimmed MP3 and embed ID3 tags
    out_mp3 = tmp_path / "out.mp3"
    tags = {
        "title": "Test Sine Tone",
        "artist": "Downlodly Lab",
        "album": "QA Suite",
        "year": "2026",
        "genre": "Test",
        "track": "1",
    }
    _run_ffmpeg_convert(
        source_path=src_mp4,
        dest_path=out_mp3,
        container=ContainerFormat.MP3,
        audio_bitrate="192k",
        clip_start=0.0,
        clip_end=1.2,
        tags=tags,
        cancel_event=threading.Event(),
    )
    assert out_mp3.exists() and out_mp3.stat().st_size > 1000
    applied = embed_media_metadata(out_mp3, tags)
    assert applied["title"] == "Test Sine Tone"
    id3 = ID3(out_mp3)
    assert str(id3["TIT2"]) == "Test Sine Tone"
    assert str(id3["TPE1"]) == "Downlodly Lab"

    # Remux to MP4 and embed MP4 atoms
    out_mp4 = tmp_path / "out.mp4"
    _run_ffmpeg_convert(
        source_path=src_mp4,
        dest_path=out_mp4,
        container=ContainerFormat.MP4,
        audio_bitrate="192k",
        clip_start=None,
        clip_end=None,
        tags=tags,
        cancel_event=threading.Event(),
    )
    embed_media_metadata(out_mp4, tags)
    mp4 = MP4(out_mp4)
    assert mp4["\xa9nam"] == ["Test Sine Tone"]


def test_fastapi_health_probe_and_job_lifecycle(tmp_path: Path) -> None:
    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    # Generate a real source media file for mocked yt_dlp download
    synthetic_src = tmp_path / "fixture.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=1.5:size=320x240:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=520:duration=1.5",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            str(synthetic_src),
        ],
        check=True,
    )

    class MockYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=False):
            if download:
                out_tmpl = self.opts["outtmpl"]
                target = Path(out_tmpl.replace("%(ext)s", "mp4"))
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(synthetic_src.read_bytes())
                for hook in self.opts.get("progress_hooks", []):
                    hook({"status": "downloading", "downloaded_bytes": 500, "total_bytes": 1000, "speed": 5000, "eta": 1})
                    hook({"status": "finished"})
            return {
                "id": "demo123",
                "title": "Open Stream Demo",
                "uploader": "Blender Foundation",
                "extractor_key": "Generic",
                "duration": 1.5,
                "upload_date": "20260115",
                "formats": [
                    {
                        "format_id": "1080p",
                        "ext": "mp4",
                        "height": 1080,
                        "vcodec": "avc1",
                        "acodec": "mp4a",
                        "tbr": 2400,
                    }
                ],
            }

    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        body = health.json()
        assert body["status"] == "ok"
        assert body["ffmpeg_version"] != "unavailable"

        # SSRF rejection via API
        bad_probe = client.post("/api/probe", json={"url": "http://127.0.0.1:9000/test.m3u8"})
        assert bad_probe.status_code == 422
        assert bad_probe.json()["error"]["code"] == "UNSAFE_URL"

        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.yt_dlp.YoutubeDL", MockYDL),
            patch("app.job_manager.yt_dlp.YoutubeDL", MockYDL),
        ):
            probe_res = client.post("/api/probe", json={"url": "https://example.com/demo.mp4"})
            assert probe_res.status_code == 200
            probe_data = probe_res.json()
            assert probe_data["title"] == "Open Stream Demo"
            assert len(probe_data["formats"]) == 1

            create_res = client.post(
                "/api/jobs",
                json={
                    "url": "https://example.com/demo.mp4",
                    "mode": "audio",
                    "container": "mp3",
                    "audio_bitrate": "192k",
                    "embed_metadata": True,
                    "embed_thumbnail": False,
                    "organization": {
                        "folder_template": "by_creator",
                        "custom_artist": "Blender Open",
                    },
                },
            )
            assert create_res.status_code == 202
            job_id = create_res.json()["job_id"]

            # Poll until completed
            final_job = None
            for _ in range(40):
                status_res = client.get(f"/api/jobs/{job_id}")
                assert status_res.status_code == 200
                final_job = status_res.json()
                if final_job["status"] in ("completed", "failed"):
                    break
                time.sleep(0.15)

            assert final_job is not None
            assert final_job["status"] == "completed"
            assert final_job["zip_ready"] is True
            assert len(final_job["outputs"]) == 1
            assert final_job["outputs"][0]["relative_path"] == "Blender Open/Open Stream Demo.mp3"

            dl_res = client.get(f"/api/jobs/{job_id}/download")
            assert dl_res.status_code == 200
            assert len(dl_res.content) > 500

            zip_res = client.get(f"/api/jobs/{job_id}/download?bundle=zip")
            assert zip_res.status_code == 200
            assert zip_res.headers["content-type"] == "application/zip"

            del_res = client.delete(f"/api/jobs/{job_id}")
            assert del_res.status_code == 200
            assert client.get(f"/api/jobs/{job_id}").status_code == 404
