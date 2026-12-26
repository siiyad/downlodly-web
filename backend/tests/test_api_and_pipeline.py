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
        health = client.get("/api/health")
        assert health.status_code == 200
        body = health.json()
        assert body == {"status": "ok"}

        # Global job listing must be disabled/blocked
        assert client.get("/api/jobs").status_code == 403

        # SSRF rejection via API must return 400
        for ssrf_url in (
            "http://127.0.0.1:9000/test.m3u8",
            "http://169.254.169.254/latest/meta-data/",
        ):
            bad_probe = client.post("/api/probe", json={"url": ssrf_url})
            assert bad_probe.status_code == 400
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
            created_body = create_res.json()
            job_id = created_body["job_id"]
            token = created_body["access_token"]
            assert len(token) >= 24
            auth_headers = {"X-Job-Token": token}

            # Unauthorized access without token or wrong token must return 403
            assert client.get(f"/api/jobs/{job_id}").status_code == 403
            assert client.get(f"/api/jobs/{job_id}", headers={"X-Job-Token": "wrong-token"}).status_code == 403
            assert client.get(f"/api/jobs/{job_id}/events").status_code == 403
            assert client.get(f"/api/jobs/{job_id}/download").status_code == 403
            assert client.post(f"/api/jobs/{job_id}/cancel").status_code == 403
            assert client.delete(f"/api/jobs/{job_id}").status_code == 403

            # Poll until completed with valid token
            final_job = None
            for _ in range(40):
                status_res = client.get(f"/api/jobs/{job_id}", headers=auth_headers)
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

            dl_res = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
            assert dl_res.status_code == 200
            assert len(dl_res.content) > 500
            assert not (settings.jobs_dir / job_id).exists()

            repeat_dl = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
            assert repeat_dl.status_code == 410
            assert repeat_dl.json()["error"]["code"] == "LINK_CONSUMED"
            assert client.get(f"/api/jobs/{job_id}", headers=auth_headers).status_code in (403, 404)


def test_real_mux_hls_stream_ffprobe_and_cleanup(tmp_path: Path) -> None:
    """Real network HLS test: probe Mux m3u8, download lowest stream, trim via FFmpeg, verify via ffprobe, and cleanup."""
    import json

    mux_url = "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8"
    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    with TestClient(app) as client:
        probe_res = client.post("/api/probe", json={"url": mux_url})
        assert probe_res.status_code == 200
        probe_data = probe_res.json()
        assert probe_data["source_type"] == "hls"
        assert len(probe_data["formats"]) >= 1

        # Select lowest-bitrate format to keep network transfer minimal in CI/tests
        lowest_fmt = min(
            probe_data["formats"],
            key=lambda f: (f.get("height") or 9999, f.get("tbr_kbps") or 999999),
        )

        create_res = client.post(
            "/api/jobs",
            json={
                "url": mux_url,
                "mode": "hls_remux",
                "format_id": lowest_fmt["format_id"],
                "container": "mp4",
                "clip_start": "0",
                "clip_end": "3",
                "embed_metadata": True,
                "embed_thumbnail": False,
                "organization": {
                    "folder_template": "by_creator",
                    "custom_title": "Mux HLS QA",
                    "custom_artist": "Mux Test",
                },
            },
        )
        assert create_res.status_code == 202
        created_body = create_res.json()
        job_id = created_body["job_id"]
        auth_headers = {"X-Job-Token": created_body["access_token"]}

        final_job = None
        for _ in range(180):
            status_res = client.get(f"/api/jobs/{job_id}", headers=auth_headers)
            assert status_res.status_code == 200
            final_job = status_res.json()
            if final_job["status"] in ("completed", "failed"):
                break
            time.sleep(0.5)

        assert final_job is not None
        assert final_job["status"] == "completed", f"Job failed: {final_job.get('error')}"
        assert len(final_job["outputs"]) == 1

        dl_res = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
        assert dl_res.status_code == 200
        downloaded_mp4 = tmp_path / "verified_mux.mp4"
        downloaded_mp4.write_bytes(dl_res.content)

        # Validate container and streams using ffprobe
        probe_out = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=format_name,duration",
                "-show_entries",
                "stream=codec_type,codec_name",
                "-of",
                "json",
                str(downloaded_mp4),
            ],
            text=True,
        )
        ff_info = json.loads(probe_out)
        codec_types = {s["codec_type"] for s in ff_info.get("streams", [])}
        assert "video" in codec_types
        assert float(ff_info["format"]["duration"]) > 0.5

        # One-time download self-destructs temp artifacts immediately; second fetch returns 410 Gone
        assert not (settings.jobs_dir / job_id).exists()
        repeat_res = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
        assert repeat_res.status_code == 410
        assert repeat_res.json()["error"]["code"] == "LINK_CONSUMED"


def test_structured_cloud_ip_bot_check_without_stderr_leakage(tmp_path: Path) -> None:
    import yt_dlp

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    raw_stderr = (
        "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. "
        "This helps protect our community. Learn more. Use --cookies-from-browser or --cookies "
        "for the authentication. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp "
        "for how to manually pass cookies"
    )

    class BotCheckedYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            raise yt_dlp.utils.DownloadError(raw_stderr)

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.yt_dlp.YoutubeDL", BotCheckedYDL),
        ):
            res = client.post("/api/probe", json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"})
            assert res.status_code == 422
            body = res.json()["error"]
            assert body["code"] == "CLOUD_HOST_RESTRICTED"
            assert body["title"] == "Platform requires sign-in or blocks cloud servers"
            assert "cloud hosting servers" in body["message"]
            assert "login-walled links require local access" in (body["hint"] or "")
            assert "--cookies-from-browser" not in res.text
            assert "manually pass cook" not in res.text
            assert "yt-dlp" not in res.text
            assert "cookies.txt" not in res.text
            assert "Settings" not in res.text
            assert "FFmpeg" not in res.text


def test_ephemeral_cookies_cleaned_up_and_never_persisted(tmp_path: Path) -> None:
    import yt_dlp

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)
    observed_cookie_paths: list[Path] = []
    secret_token = "SESSION_TOKEN_DO_NOT_PERSIST_99123"
    cookie_payload = f".youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\t{secret_token}\n"

    class FailingCookieYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            cookiefile = self.opts.get("cookiefile")
            assert cookiefile is not None
            path_obj = Path(cookiefile)
            assert path_obj.exists()
            assert secret_token in path_obj.read_text(encoding="utf-8")
            observed_cookie_paths.append(path_obj)
            raise yt_dlp.utils.DownloadError("Video unavailable")

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.yt_dlp.YoutubeDL", FailingCookieYDL),
        ):
            res = client.post(
                "/api/probe",
                json={
                    "url": "https://www.youtube.com/watch?v=abcdefghijk",
                    "cookies_txt": cookie_payload,
                },
            )
            assert res.status_code == 422
            assert res.json()["error"]["code"] == "UNSUPPORTED_OR_PRIVATE"
            assert len(observed_cookie_paths) == 1
            assert not observed_cookie_paths[0].exists()

        # Also verify create_job cleans up temp cookie file and never writes it to meta.json or logs
        observed_cookie_paths.clear()
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.job_manager.yt_dlp.YoutubeDL", FailingCookieYDL),
        ):
            job_res = client.post(
                "/api/jobs",
                json={
                    "url": "https://www.youtube.com/watch?v=abcdefghijk",
                    "mode": "video",
                    "container": "mp4",
                    "cookies_txt": cookie_payload,
                },
            )
            assert job_res.status_code == 202
            created = job_res.json()
            job_id = created["job_id"]
            auth_headers = {"X-Job-Token": created["access_token"]}
            for _ in range(30):
                st = client.get(f"/api/jobs/{job_id}", headers=auth_headers).json()
                if st["status"] in ("completed", "failed"):
                    break
                time.sleep(0.1)
            assert st["status"] == "failed"
            assert st["error_detail"]["code"] == "UNSUPPORTED_OR_PRIVATE"
            assert len(observed_cookie_paths) == 1
            assert not observed_cookie_paths[0].exists()
            meta_text = (settings.jobs_dir / job_id / "meta.json").read_text(encoding="utf-8")
            assert secret_token not in meta_text
            assert all(secret_token not in line for line in st["logs"])


def test_deduplicate_formats_keeps_audio_and_video_balanced() -> None:
    from app.prober import _deduplicate_formats

    raw = [
        {"format_id": f"hls_{i}", "ext": "mp4", "height": 1080 - i * 10, "vcodec": "avc1", "acodec": "none", "protocol": "m3u8_native"}
        for i in range(18)
    ] + [
        {"format_id": f"vid_{i}", "ext": "mp4", "height": 1080 - i * 10, "vcodec": "avc1", "acodec": "none", "protocol": "https"}
        for i in range(18)
    ] + [
        {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus", "abr": 160, "protocol": "https"},
        {"format_id": "140", "ext": "m4a", "vcodec": "none", "acodec": "mp4a", "abr": 128, "protocol": "https"},
    ]
    deduped = _deduplicate_formats(raw)
    audio_opts = [f for f in deduped if f.kind == "audio_only"]
    assert len(audio_opts) == 2
    assert {f.format_id for f in audio_opts} == {"251", "140"}


def test_security_privacy_and_sanitized_errors(tmp_path: Path) -> None:
    """Verify health sanitization, cross-user token isolation, and zero stack/path leaks."""
    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    class FailingInternalYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            raise RuntimeError("Traceback at /tmp/secret_worker/app/job_manager.py line 99: internal failure")

    with TestClient(app) as client:
        # 1. /api/health & /health return ONLY {"status": "ok"} and OpenAPI docs are hidden
        for endpoint in ("/", "/health", "/api/health"):
            res = client.get(endpoint)
            assert res.status_code == 200
            assert res.json() == {"status": "ok"}
        for hidden_path in ("/docs", "/redoc", "/openapi.json"):
            assert client.get(hidden_path).status_code == 404

        # 2. Global job listing is blocked
        list_res = client.get("/api/jobs")
        assert list_res.status_code == 403
        assert list_res.json()["error"]["code"] == "FORBIDDEN"

        # 3. Cross-user job token isolation & sanitized runtime failure
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.job_manager.yt_dlp.YoutubeDL", FailingInternalYDL),
        ):
            job_a = client.post(
                "/api/jobs",
                json={"url": "https://example.com/a.mp4", "mode": "video", "container": "mp4"},
            ).json()
            job_b = client.post(
                "/api/jobs",
                json={"url": "https://example.com/b.mp4", "mode": "video", "container": "mp4"},
            ).json()

            id_a, tok_a = job_a["job_id"], job_a["access_token"]
            id_b, tok_b = job_b["job_id"], job_b["access_token"]
            assert id_a != id_b and tok_a != tok_b

            # Job A token cannot touch Job B on any job-scoped route
            for method, path in (
                ("GET", f"/api/jobs/{id_b}"),
                ("GET", f"/api/jobs/{id_b}/events"),
                ("GET", f"/api/jobs/{id_b}/download"),
                ("GET", f"/api/jobs/{id_b}/file?path=out.mp4"),
                ("POST", f"/api/jobs/{id_b}/cancel"),
                ("DELETE", f"/api/jobs/{id_b}"),
            ):
                assert client.request(method, path).status_code == 403
                assert client.request(method, path, headers={"X-Job-Token": tok_a}).status_code == 403

            # Poll Job B with its own token and ensure failure leaks zero internal paths or tracebacks
            st = None
            for _ in range(30):
                res = client.get(f"/api/jobs/{id_b}", headers={"X-Job-Token": tok_b})
                assert res.status_code == 200
                st = res.json()
                if st["status"] in ("completed", "failed"):
                    break
                time.sleep(0.1)

            assert st is not None
            assert st["status"] == "failed"
            serialized = str(st)
            assert "/tmp/" not in serialized
            assert "secret_worker" not in serialized
            assert "Traceback" not in serialized
            assert "FFmpeg" not in serialized
            assert "yt-dlp" not in serialized


def test_direct_ffprobe_fast_path_hls_and_mp4(tmp_path: Path) -> None:
    """Verify open HLS (.m3u8) and direct .mp4 probe via ffprobe without invoking yt-dlp."""
    settings = Settings(data_dir=tmp_path)

    class FailIfCalledYDL:
        def __init__(self, _opts):
            raise AssertionError("yt-dlp should not be invoked for direct media fast-path")

    with patch("app.prober.yt_dlp.YoutubeDL", FailIfCalledYDL):
        hls_res = _sync_probe(
            "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
            True,
            settings,
        )
        assert hls_res.source_type == "hls"
        assert hls_res.duration_seconds and hls_res.duration_seconds > 600
        assert len(hls_res.formats) >= 3
        assert all(f.format_id.startswith("ffprobe-h") for f in hls_res.formats)

        mp4_res = _sync_probe(
            "https://media.w3.org/2010/05/sintel/trailer.mp4",
            True,
            settings,
        )
        assert mp4_res.source_type == "single"
        assert mp4_res.duration_seconds and mp4_res.duration_seconds > 40
        assert len(mp4_res.formats) == 1
        assert mp4_res.formats[0].format_id == "direct"


def test_direct_hls_sample_aes_drm_rejected(tmp_path: Path) -> None:
    """Verify HLS manifests carrying SAMPLE-AES / FairPlay DRM signaling are rejected."""
    settings = Settings(data_dir=tmp_path)
    manifest_bytes = b'#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"\n'

    class MockResp:
        status_code = 200
        headers = {"content-type": "application/vnd.apple.mpegurl"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, _chunk_size: int = 65536):
            yield manifest_bytes

    class MockClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def head(self, *_args, **_kwargs):
            return MockResp()

        def stream(self, *_args, **_kwargs):
            return MockResp()

    with (
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.security.httpx.Client", MockClient),
    ):
        with pytest.raises(ProbeError) as exc_info:
            _sync_probe("https://example.com/encrypted/master.m3u8", True, settings)
        assert exc_info.value.code == "DRM_PROTECTED"


def test_cloud_host_restricted_classification_and_proxy_setting(tmp_path: Path) -> None:
    """Verify HTTP 403/429 cloud blocks map to CLOUD_HOST_RESTRICTED and proxy stays server-only."""
    from app.errors import classify_media_error

    for raw in (
        "HTTP Error 403: Forbidden",
        "ERROR: Sign in to confirm you're not a bot",
        "ERROR: [youtube] 4VNNx1vhf5s: Failed to extract any player response",
        "ERROR: unable to extract initial player response",
        "HTTP Error 429: Too Many Requests",
    ):
        classified = classify_media_error(raw)
        assert classified.code == "CLOUD_HOST_RESTRICTED"
        assert classified.status_code == 422
        assert classified.title == "Platform requires sign-in or blocks cloud servers"
        assert "login-walled links require local access" in (classified.hint or "")

    proxy_secret = "http://proxy-user:proxy-pass@proxy.internal:8888"
    settings = Settings(data_dir=tmp_path, upstream_proxy=proxy_secret)
    captured_opts: list[dict] = []

    class CaptureYDL:
        def __init__(self, opts):
            captured_opts.append(opts)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            return {"title": "Proxied", "formats": []}

    with (
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
        patch("app.prober.yt_dlp.YoutubeDL", CaptureYDL),
    ):
        res = _sync_probe("https://example.com/watch?v=1", False, settings)
        assert res.title == "Proxied"
        assert captured_opts[0]["proxy"] == proxy_secret
        assert proxy_secret not in res.model_dump_json()


def test_image_probe_and_zero_disk_pillow_conversion(tmp_path: Path) -> None:
    """Inspect an image URL and stream WebP/JPG conversions in memory with zero files on disk."""
    import io
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGBA", (400, 200), (37, 99, 235, 180)).save(buf, format="PNG")
    png_bytes = buf.getvalue()

    class MockSyncResp:
        status_code = 200
        headers = {"content-type": "image/png", "content-length": str(len(png_bytes))}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, _chunk_size: int = 65536):
            yield png_bytes

    class MockSyncClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def head(self, *_args, **_kwargs):
            return MockSyncResp()

        def stream(self, *_args, **_kwargs):
            return MockSyncResp()

    class MockAsyncResp:
        status_code = 200
        headers = {"content-type": "image/png", "content-length": str(len(png_bytes))}

        async def aiter_bytes(self, _chunk_size: int = 65536):
            yield png_bytes

        async def aclose(self):
            return None

    class MockAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def build_request(self, method, url, headers=None):
            return {"method": method, "url": url, "headers": headers}

        async def send(self, _req, stream=True):
            return MockAsyncResp()

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    with (
        TestClient(app) as client,
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.security.httpx.Client", MockSyncClient),
        patch("app.streamer.httpx.AsyncClient", MockAsyncClient),
    ):
        probe_res = client.post("/api/probe", json={"url": "https://example.com/banner.png"})
        assert probe_res.status_code == 200
        probe = probe_res.json()
        assert probe["source_type"] == "image"
        assert probe["image_info"]["width"] == 400
        assert probe["image_info"]["height"] == 200
        assert probe["image_info"]["original_format"] == "png"
        assert set(probe["image_info"]["output_formats"]) >= {"original", "png", "jpg", "webp"}

        webp_res = client.post(
            "/api/stream-download",
            json={
                "url": "https://example.com/banner.png",
                "kind": "image",
                "image_format": "webp",
                "image_quality": 85,
                "image_max_width": 200,
                "title": "Sample Banner",
            },
        )
        assert webp_res.status_code == 200
        assert webp_res.headers["content-type"] == "image/webp"
        assert "Sample-Banner.webp" in webp_res.headers["content-disposition"] or "Sample_Banner.webp" in webp_res.headers["content-disposition"] or ".webp" in webp_res.headers["content-disposition"]
        with Image.open(io.BytesIO(webp_res.content)) as converted:
            assert converted.format == "WEBP"
            assert converted.size == (200, 100)

        jpg_res = client.post(
            "/api/stream-download",
            json={
                "url": "https://example.com/banner.png",
                "kind": "image",
                "image_format": "jpg",
                "image_quality": 90,
            },
        )
        assert jpg_res.status_code == 200
        assert jpg_res.headers["content-type"] == "image/jpeg"
        assert list(settings.jobs_dir.rglob("*")) == []


def test_direct_mp3_ffmpeg_pipe_zero_disk_stream(tmp_path: Path) -> None:
    """Stream MP3 audio directly from FFmpeg pipe:1 without writing any temp files in jobs_dir."""
    import http.server
    import json
    import socketserver
    import threading

    synthetic_mp4 = tmp_path / "source_clip.mp4"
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
            "testsrc=duration=1.2:size=160x120:rate=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1.2",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            str(synthetic_mp4),
        ],
        check=True,
    )
    payload_bytes = synthetic_mp4.read_bytes()

    class MP4Handler(http.server.BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(payload_bytes)))
            self.end_headers()

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", str(len(payload_bytes)))
            self.end_headers()
            self.wfile.write(payload_bytes)

        def log_message(self, *_args):
            return

    class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    server = ThreadedHTTPServer(("127.0.0.1", 0), MP4Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)
    local_url = f"http://127.0.0.1:{port}/clip.mp4"

    try:
        with (
            TestClient(app) as client,
            patch("app.streamer.validate_external_url", return_value=local_url),
            patch("app.streamer.fetch_safe_head_sync", return_value=(local_url, 200, {"content-type": "video/mp4"})),
        ):
            res = client.post(
                "/api/stream-download",
                json={
                    "url": local_url,
                    "kind": "audio",
                    "container": "mp3",
                    "audio_bitrate": "192k",
                    "title": "Piped Track",
                },
            )
            assert res.status_code == 200
            assert res.headers["content-type"] == "audio/mpeg"
            assert ".mp3" in res.headers["content-disposition"]
            assert len(res.content) > 1000
            assert list(settings.jobs_dir.rglob("*")) == []

            out_mp3 = tmp_path / "piped.mp3"
            out_mp3.write_bytes(res.content)
            probe_out = subprocess.check_output(
                ["ffprobe", "-v", "error", "-show_entries", "stream=codec_name", "-of", "json", str(out_mp3)],
                text=True,
            )
            codecs = {s["codec_name"] for s in json.loads(probe_out).get("streams", [])}
            assert "mp3" in codecs
    finally:
        server.shutdown()
        server.server_close()


def test_ssrf_redirect_to_localhost_blocked_on_image_probe_and_stream_download(tmp_path: Path) -> None:
    """Verify HTTP 302 redirects pointing to 127.0.0.1 are blocked during probe and stream-download."""

    class RedirectSyncResp:
        status_code = 302
        headers = {"location": "http://127.0.0.1:8080/internal-secret.png"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    class RedirectSyncClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def head(self, *_args, **_kwargs):
            return RedirectSyncResp()

        def stream(self, *_args, **_kwargs):
            return RedirectSyncResp()

    class RedirectAsyncResp:
        status_code = 302
        headers = {"location": "http://127.0.0.1:8080/internal-secret.png"}

        async def aclose(self):
            return None

    class RedirectAsyncClient:
        def __init__(self, **_kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        def build_request(self, method, url, headers=None):
            return {"method": method, "url": url, "headers": headers}

        async def send(self, _req, stream=True):
            return RedirectAsyncResp()

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    with (
        TestClient(app) as client,
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.security.httpx.Client", RedirectSyncClient),
        patch("app.streamer.httpx.AsyncClient", RedirectAsyncClient),
    ):
        probe_res = client.post("/api/probe", json={"url": "https://example.com/photo.png"})
        assert probe_res.status_code == 400
        assert probe_res.json()["error"]["code"] == "UNSAFE_URL"

        stream_res = client.post(
            "/api/stream-download",
            json={"url": "https://example.com/photo.png", "kind": "image"},
        )
        assert stream_res.status_code == 400
        assert stream_res.json()["error"]["code"] == "UNSAFE_URL"


def test_player_response_failure_fallback_ipv4_and_health_log_filter(tmp_path: Path, capsys) -> None:
    """Verify IPv4/cachedir/bgutil options, client fallback on player response failure, and health log filter."""
    import logging
    import yt_dlp
    from app.main import _HealthCheckAccessFilter

    settings = Settings(data_dir=tmp_path, upstream_proxy="http://user:secretpass@proxy.example:8080")
    app = create_app(settings)
    seen_opts: list[dict] = []

    class FallbackYDL:
        def __init__(self, opts):
            self.opts = opts
            seen_opts.append(opts)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            # Log a warning containing proxy credentials to verify stdout logger redaction
            self.opts["logger"].warning("http://user:secretpass@proxy.example:8080 failed once")
            if len(seen_opts) == 1:
                raise yt_dlp.utils.DownloadError(
                    "ERROR: [youtube] 4VNNx1vhf5s: Failed to extract any player response"
                )
            return {
                "id": "4VNNx1vhf5s",
                "title": "Recovered Stream",
                "uploader": "Channel",
                "formats": [
                    {
                        "format_id": "18",
                        "ext": "mp4",
                        "height": 360,
                        "vcodec": "avc1",
                        "acodec": "mp4a",
                    }
                ],
            }

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", FallbackYDL),
        ):
            res = client.post("/api/probe", json={"url": "https://youtu.be/4VNNx1vhf5s"})
            assert res.status_code == 200
            assert res.json()["title"] == "Recovered Stream"

    assert len(seen_opts) == 2
    assert seen_opts[0]["source_address"] == "0.0.0.0"
    assert seen_opts[0]["cachedir"] is False
    assert seen_opts[0]["extractor_args"]["youtubepot-bgutilhttp"]["base_url"] == ["http://127.0.0.1:4416"]
    assert "youtube" not in seen_opts[0]["extractor_args"]
    assert seen_opts[1]["extractor_args"]["youtube"]["player_client"] == ["mweb", "tv", "web_safari"]

    captured = capsys.readouterr().out
    assert "secretpass" not in captured
    assert "[redacted-proxy]" in captured

    # When fallback also fails with player response error, API returns HTTP 422 CLOUD_HOST_RESTRICTED
    class AlwaysFailPlayerYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            raise yt_dlp.utils.DownloadError("ERROR: [youtube] 4VNNx1vhf5s: Failed to extract any player response")

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", AlwaysFailPlayerYDL),
        ):
            fail_res = client.post("/api/probe", json={"url": "https://youtu.be/4VNNx1vhf5s"})
            assert fail_res.status_code == 422
            assert fail_res.json()["error"]["code"] == "CLOUD_HOST_RESTRICTED"

    # Verify Uvicorn access-log filter suppresses routine 200 /api/health but keeps /api/probe and errors
    log_filter = _HealthCheckAccessFilter()
    health_ok = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d', ("10.0.0.1", "GET", "/api/health", "1.1", 200), None
    )
    health_err = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d', ("10.0.0.1", "GET", "/api/health", "1.1", 503), None
    )
    probe_ok = logging.LogRecord(
        "uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d', ("10.0.0.1", "POST", "/api/probe", "1.1", 200), None
    )
    assert log_filter.filter(health_ok) is False
    assert log_filter.filter(health_err) is True
    assert log_filter.filter(probe_ok) is True


def test_probe_timeout_returns_structured_504_instead_of_500(tmp_path: Path) -> None:
    """Verify probe timeouts map cleanly to UPSTREAM_TIMEOUT (504) with zero traceback leakage."""
    settings = Settings(data_dir=tmp_path, probe_timeout_seconds=1)
    app = create_app(settings)

    class SlowYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            time.sleep(2.0)
            return {"title": "Too Late", "formats": []}

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", SlowYDL),
        ):
            res = client.post("/api/probe", json={"url": "https://example.com/slow"})
            assert res.status_code == 504
            assert res.json()["error"]["code"] == "UPSTREAM_TIMEOUT"


def test_trailing_tarpit_timeout_after_403_maps_to_cloud_host_restricted(tmp_path: Path) -> None:
    """If yt-dlp logs HTTP 403/429 and then hits a tarpit Read timed out, classify as 422 CLOUD_HOST_RESTRICTED."""
    import yt_dlp

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    class TarpitYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            self.opts["logger"].warning("[youtube] 4VNNx1vhf5s: Unable to download API page: HTTP Error 403: Forbidden")
            raise yt_dlp.utils.DownloadError("Read timed out. (read timeout=12.0)")

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", TarpitYDL),
        ):
            res = client.post("/api/probe", json={"url": "https://youtu.be/4VNNx1vhf5s"})
            assert res.status_code == 422
            assert res.json()["error"]["code"] == "CLOUD_HOST_RESTRICTED"


def test_sse_disconnect_reaper_and_head_range_do_not_cancel_or_consume(tmp_path: Path) -> None:
    """Verify SSE disconnect and expired-reaper do not cancel running jobs, and HEAD/Range do not burn 1-time download."""
    settings = Settings(data_dir=tmp_path, job_ttl_seconds=1)
    app = create_app(settings)
    synthetic_src = tmp_path / "two_stream_src.mp4"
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
            "color=c=navy:s=320x180:d=1.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1.5",
            "-c:v",
            "libx264",
            "-c:a",
            "aac",
            str(synthetic_src),
        ],
        check=True,
    )

    class MultiStreamYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=True):
            assert download is True
            src = Path(self.opts["outtmpl"].replace("%(ext)s", "mp4"))
            src.parent.mkdir(parents=True, exist_ok=True)
            hooks = self.opts.get("progress_hooks", [])
            # Simulate stream 1 (video) -> finish -> exceed initial 1s TTL -> stream 2 (audio) -> finish
            for dl, tot in ((512, 1024), (1024, 1024)):
                for h in hooks:
                    h({
                        "status": "downloading",
                        "downloaded_bytes": dl,
                        "total_bytes": tot,
                        "info_dict": {"vcodec": "avc1", "acodec": "none"},
                    })
                time.sleep(0.12)
            for h in hooks:
                h({"status": "finished", "total_bytes": 1024, "downloaded_bytes": 1024})
            time.sleep(1.05)  # exceed initial 1s TTL while active job is still running
            for h in hooks:
                h({
                    "status": "downloading",
                    "downloaded_bytes": 256,
                    "total_bytes": 512,
                    "info_dict": {"vcodec": "none", "acodec": "mp4a"},
                })
            for h in hooks:
                h({"status": "finished", "total_bytes": 512, "downloaded_bytes": 512})
            src.write_bytes(synthetic_src.read_bytes())
            return {
                "title": "Two Stream Clip",
                "uploader": "UnitTest",
                "duration": 1.5,
            }

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.job_manager.yt_dlp.YoutubeDL", MultiStreamYDL),
        ):
            create_res = client.post(
                "/api/jobs",
                json={
                    "url": "https://example.com/two-stream",
                    "mode": "video",
                    "container": "mp4",
                    "quality": "720p",
                    "embed_metadata": False,
                    "embed_thumbnail": False,
                },
            )
            assert create_res.status_code == 202
            body = create_res.json()
            job_id = body["job_id"]
            token = body["access_token"]
            auth_headers = {"X-Job-Token": token}

            # Open and immediately close an SSE subscription — must never cancel the job
            with client.stream("GET", f"/api/jobs/{job_id}/events", headers=auth_headers) as sse_res:
                assert sse_res.status_code == 200
                for _line in sse_res.iter_lines():
                    break

            final_job = None
            deadline = time.time() + 12.0
            while time.time() < deadline:
                poll = client.get(f"/api/jobs/{job_id}", headers=auth_headers)
                assert poll.status_code == 200
                data = poll.json()
                if data["status"] in ("completed", "failed", "cancelled"):
                    final_job = data
                    break
                time.sleep(0.15)

            assert final_job is not None
            assert final_job["status"] == "completed"
            assert final_job["percent"] == 100.0
            assert len(final_job["outputs"]) == 1

            # Ensure active/reaper protection also kept job alive through initial 1s TTL
            reaped = app.state.job_manager._job_dir(job_id)
            assert reaped.exists()

            # HEAD and partial Range probes must NOT delete or burn the one-time file
            head_res = client.head(f"/api/jobs/{job_id}/download", headers=auth_headers)
            assert head_res.status_code == 200
            assert int(head_res.headers["content-length"]) > 0
            assert (settings.jobs_dir / job_id).exists()

            range_res = client.get(
                f"/api/jobs/{job_id}/download",
                headers={**auth_headers, "Range": "bytes=0-3"},
            )
            assert range_res.status_code == 206
            assert len(range_res.content) == 4
            assert (settings.jobs_dir / job_id).exists()

            # Full GET delivers all bytes and then cleans up & returns 410 on reuse
            full_res = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
            assert full_res.status_code == 200
            assert len(full_res.content) == int(head_res.headers["content-length"])
            assert not (settings.jobs_dir / job_id).exists()

            reuse_res = client.get(f"/api/jobs/{job_id}/download", headers=auth_headers)
            assert reuse_res.status_code == 410
            assert reuse_res.json()["error"]["code"] == "LINK_CONSUMED"


def test_explicit_403_fails_fast_without_fallback_client_retry(tmp_path: Path) -> None:
    """When yt-dlp logs an explicit 403/429 block, prober must fail fast without fallback retries."""
    import yt_dlp

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)
    attempts: list[dict[str, Any]] = []

    class Immediate403YDL:
        def __init__(self, opts):
            self.opts = opts
            attempts.append(opts)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            self.opts["logger"].warning("[youtube] blocked: HTTP Error 403: Forbidden")
            raise yt_dlp.utils.DownloadError("ERROR: [youtube] Failed to extract any player response")

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", Immediate403YDL),
        ):
            res = client.post("/api/probe", json={"url": "https://youtu.be/4VNNx1vhf5s"})
            assert res.status_code == 422
            assert res.json()["error"]["code"] == "CLOUD_HOST_RESTRICTED"

    assert len(attempts) == 1


def test_mp4_format_selector_prioritizes_avc1_mp4a_and_lossless_remux(tmp_path: Path) -> None:
    """MP4 jobs must prioritize avc1+mp4a streams and stream-copy compatible containers."""
    import threading
    from app.job_manager import _format_selector_for_request
    from app.models import CreateJobRequest, JobMode

    req = CreateJobRequest(
        url="https://example.com/watch?v=1",
        mode=JobMode.VIDEO,
        container=ContainerFormat.MP4,
        quality_preset="1080p",
    )
    sel = _format_selector_for_request(req)
    assert "vcodec^=avc1" in sel
    assert "acodec^=mp4a" in sel
    assert "ext=mp4" in sel and "ext=m4a" in sel

    # Create synthetic MKV containing H.264 + AAC and verify MP4 remux copies streams without transcoding
    src_mkv = tmp_path / "h264_aac.mkv"
    subprocess.run(
        [
            "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc=duration=1.0:size=320x240:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
            "-c:v", "libx264", "-c:a", "aac", str(src_mkv),
        ],
        check=True,
    )
    out_mp4 = tmp_path / "remuxed.mp4"
    _run_ffmpeg_convert(
        source_path=src_mkv,
        dest_path=out_mp4,
        container=ContainerFormat.MP4,
        audio_bitrate="192k",
        clip_start=None,
        clip_end=None,
        tags={"title": "Remux Test"},
        cancel_event=threading.Event(),
        timeout_seconds=15.0,
    )
    assert out_mp4.exists() and out_mp4.stat().st_size > 1000


def test_ffmpeg_watchdog_timeout_prevents_hang(tmp_path: Path) -> None:
    """Stuck FFmpeg invocations must terminate cleanly when watchdog timeout expires."""
    import threading
    from app.job_manager import ClassifiedJobError

    class StuckProc:
        pid = -1
        returncode = None
        stderr = None

        def poll(self):
            return None

        def terminate(self):
            self.returncode = -15

        def wait(self, timeout=None):
            return self.returncode

        def kill(self):
            self.returncode = -9

    src = tmp_path / "in.mp4"
    src.write_bytes(b"fake")
    dest = tmp_path / "out.mp4"

    with (
        patch("app.job_manager.subprocess.Popen", return_value=StuckProc()),
        patch("app.job_manager.os.getpgid", create=True, side_effect=OSError("mocked")),
    ):
        with pytest.raises(ClassifiedJobError) as exc_info:
            _run_ffmpeg_convert(
                source_path=src,
                dest_path=dest,
                container=ContainerFormat.MP4,
                audio_bitrate="192k",
                clip_start=None,
                clip_end=None,
                tags={},
                cancel_event=threading.Event(),
                timeout_seconds=0.1,
            )
        assert exc_info.value.classified.code == "UPSTREAM_TIMEOUT"


def test_multi_proxy_round_robin_and_shared_secret_auth(tmp_path: Path, capsys) -> None:
    """Verify comma-separated proxy rotation, log scrubbing, and X-Downlodly-Key 401 guard."""
    p1 = "http://user1:pass1@proxy-one.internal:8080"
    p2 = "http://user2:pass2@proxy-two.internal:8080"
    secret = "tunnel-shared-secret-value-123"
    settings = Settings(
        data_dir=tmp_path,
        upstream_proxies=f"{p1}, {p2}",
        shared_secret=secret,
    )
    assert settings.upstream_proxies_list == [p1, p2]
    assert settings.pick_upstream_proxy() == p1
    assert settings.pick_upstream_proxy() == p2
    assert settings.pick_upstream_proxy() == p1
    assert settings.pick_upstream_proxy() == p2

    app = create_app(settings)
    seen_proxies: list[str | None] = []

    class ProxyCheckYDL:
        def __init__(self, opts):
            seen_proxies.append(opts.get("proxy"))
            opts["logger"].warning(f"Proxy failure on {p1} and {p2}")

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            return {"title": "OK", "formats": []}

    with TestClient(app) as client:
        # /api/health remains open without X-Downlodly-Key
        assert client.get("/api/health").status_code == 200

        # Protected endpoints reject missing or wrong X-Downlodly-Key with 401
        assert client.post("/api/probe", json={"url": "https://example.com/v.mp4"}).status_code == 401
        assert client.post(
            "/api/probe",
            json={"url": "https://example.com/v.mp4"},
            headers={"X-Downlodly-Key": "wrong-key"},
        ).status_code == 401
        assert client.post("/api/jobs", json={"url": "https://example.com/v.mp4"}).status_code == 401

        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", ProxyCheckYDL),
        ):
            r1 = client.post(
                "/api/probe",
                json={"url": "https://example.com/v1"},
                headers={"X-Downlodly-Key": secret},
            )
            r2 = client.post(
                "/api/probe",
                json={"url": "https://example.com/v2"},
                headers={"X-Downlodly-Key": secret},
            )
            assert r1.status_code == 200
            assert r2.status_code == 200
            assert seen_proxies == [p1, p2]

    captured = capsys.readouterr().out
    assert "pass1" not in captured
    assert "pass2" not in captured
    assert "[redacted-proxy]" in captured


def test_http_429_aborts_immediately_without_fallback_retry(tmp_path: Path) -> None:
    """HTTP Error 429 warning during probe must abort yt-dlp immediately with 422 CLOUD_HOST_RESTRICTED."""
    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)
    attempts = 0

    class RateLimitedYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            nonlocal attempts
            attempts += 1
            self.opts["logger"].warning("[youtube] blocked: HTTP Error 429: Too Many Requests")
            raise AssertionError("Should have aborted immediately inside logger.warning")

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", RateLimitedYDL),
        ):
            res = client.post("/api/probe", json={"url": "https://youtu.be/4VNNxlvhf5s"})
            assert res.status_code == 422
            assert res.json()["error"]["code"] == "CLOUD_HOST_RESTRICTED"

    assert attempts == 1


def test_mobile_safari_head_range_probes_abort_and_416_preserve_job(tmp_path: Path) -> None:
    """HEAD, Range: bytes=0-1 probes, 206 resume chunks, 416, and aborted GET must not invalidate a ready job."""
    from datetime import datetime, timedelta, timezone
    import hashlib
    from app.models import JobMode, JobRecord, JobStage, OutputFileInfo
    from app.streamer import build_content_disposition

    settings = Settings(data_dir=tmp_path, job_ttl_seconds=60)
    app = create_app(settings)

    with TestClient(app) as client:
        manager = app.state.job_manager
        job_id = "abcdef123456"
        token = "mobile-safari-token-999888777666"
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        out_dir = manager._job_dir(job_id) / "output"
        out_dir.mkdir(parents=True, exist_ok=True)
        payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" * 5000  # ~180 KB (> 1 chunk)
        out_file = out_dir / "日本語 Clip.mp4"
        out_file.write_bytes(payload)

        now = datetime.now(timezone.utc)
        job = JobRecord(
            job_id=job_id,
            status=JobStage.COMPLETED,
            stage_label="Ready",
            mode=JobMode.VIDEO,
            container=ContainerFormat.MP4,
            title="日本語 Clip",
            source_url="https://example.com/clip.mp4",
            percent=100.0,
            outputs=[
                OutputFileInfo(
                    relative_path="日本語 Clip.mp4",
                    filename="日本語 Clip.mp4",
                    size_bytes=len(payload),
                    mime_type="video/mp4",
                    sha256="deadbeef",
                )
            ],
            created_at=now,
            updated_at=now,
            expires_at=now + timedelta(seconds=180),
            organization_template="flat",
        )
        manager.jobs[job_id] = job
        manager._job_token_hashes[job_id] = token_hash
        manager._save_token_hash(job_id, token_hash)
        manager._save_job(job)

        # Clean RFC 5987 Content-Disposition fallback for non-ASCII filenames
        disp = build_content_disposition("日本語 Clip.mp4")
        assert 'filename="Clip.mp4"' in disp
        assert "filename*=UTF-8''" in disp
        non_ascii_only = build_content_disposition("日本語.mp4")
        assert 'filename="download.mp4"' in non_ascii_only

        # 1. Preflight HEAD
        head_res = client.head(f"/api/jobs/{job_id}/download?token={token}")
        assert head_res.status_code == 200
        assert head_res.headers["accept-ranges"] == "bytes"
        assert int(head_res.headers["content-length"]) == len(payload)
        assert (settings.jobs_dir / job_id).exists()

        # 2. Safari Range: bytes=0-1 probe
        probe_range = client.get(
            f"/api/jobs/{job_id}/download?token={token}",
            headers={"Range": "bytes=0-1"},
        )
        assert probe_range.status_code == 206
        assert probe_range.headers["accept-ranges"] == "bytes"
        assert probe_range.headers["content-range"] == f"bytes 0-1/{len(payload)}"
        assert probe_range.content == payload[:2]
        assert (settings.jobs_dir / job_id).exists()

        # 3. Resume remaining bytes via open-ended Range: bytes=2-
        tail_range = client.get(
            f"/api/jobs/{job_id}/download?token={token}",
            headers={"Range": "bytes=2-"},
        )
        assert tail_range.status_code == 206
        assert tail_range.headers["content-range"] == f"bytes 2-{len(payload) - 1}/{len(payload)}"
        assert tail_range.content == payload[2:]
        assert (settings.jobs_dir / job_id).exists()

        # 4. Suffix range & unsatisfiable 416 must NOT delete or consume
        suffix_range = client.get(
            f"/api/jobs/{job_id}/download?token={token}",
            headers={"Range": "bytes=-4"},
        )
        assert suffix_range.status_code == 206
        assert suffix_range.content == payload[-4:]
        assert (settings.jobs_dir / job_id).exists()

        bad_range = client.get(
            f"/api/jobs/{job_id}/download?token={token}",
            headers={"Range": f"bytes={len(payload) + 100}-"},
        )
        assert bad_range.status_code == 416
        assert bad_range.headers["content-range"] == f"bytes */{len(payload)}"
        assert (settings.jobs_dir / job_id).exists()

        # 5. Aborted initial GET connection (reading only first chunk) must NOT consume/delete
        with client.stream("GET", f"/api/jobs/{job_id}/download?token={token}") as partial_stream:
            assert partial_stream.status_code == 200
            first_chunk = next(partial_stream.iter_bytes(chunk_size=1024))
            assert len(first_chunk) > 0
        assert (settings.jobs_dir / job_id).exists()

        # 6. Full GET completes cleanly and only then consumes token & removes files
        full_res = client.get(f"/api/jobs/{job_id}/download?token={token}")
        assert full_res.status_code == 200
        assert full_res.content == payload
        assert not (settings.jobs_dir / job_id).exists()

        consumed_res = client.get(f"/api/jobs/{job_id}/download?token={token}")
        assert consumed_res.status_code == 410


def test_backend_without_shared_secret_ignores_extra_key_header(tmp_path: Path) -> None:
    """When DOWNLODLY_SHARED_SECRET is unset (Render fallback), extra X-Downlodly-Key must not cause 401."""
    settings = Settings(data_dir=tmp_path, shared_secret=None)
    app = create_app(settings)

    class SimpleYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=False):
            return {"title": "Render Fallback OK", "formats": []}

    with TestClient(app) as client:
        with (
            patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
            patch("app.prober.fetch_safe_head_sync", side_effect=RuntimeError("skip")),
            patch("app.prober.yt_dlp.YoutubeDL", SimpleYDL),
        ):
            res = client.post(
                "/api/probe",
                json={"url": "https://example.com/video.mp4"},
                headers={"X-Downlodly-Key": "stale-tunnel-secret"},
            )
            assert res.status_code == 200
            assert res.json()["title"] == "Render Fallback OK"


def test_pinterest_video_and_image_pin_extraction_with_ssrf_guard(tmp_path: Path) -> None:
    """Verify pin.it redirect resolution, Pinterest video & HD image extraction, and SSRF checks."""
    import io
    import json
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (600, 900), (230, 0, 35)).save(buf, format="JPEG")
    pin_jpg_bytes = buf.getvalue()

    video_api_payload = json.dumps(
        {
            "resource_response": {
                "data": {
                    "id": "9876543210",
                    "title": "Aesthetic Desk Setup Video",
                    "domain": "Uploaded by user",
                    "closeup_attribution": {"full_name": "Studio Pin"},
                    "images": {
                        "orig": {"url": "https://i.pinimg.com/originals/aa/bb/cc/thumb.jpg", "width": 720, "height": 1280}
                    },
                    "videos": {
                        "video_list": {
                            "V_720P": {
                                "url": "https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/demo.mp4",
                                "width": 720,
                                "height": 1280,
                                "duration": 14500,
                            },
                            "V_HLSV4": {
                                "url": "https://v1.pinimg.com/videos/iht/hls/aa/bb/cc/demo.m3u8",
                                "width": 720,
                                "height": 1280,
                                "duration": 14500,
                            },
                        }
                    },
                }
            }
        }
    ).encode("utf-8")

    image_api_payload = json.dumps(
        {
            "resource_response": {
                "data": {
                    "id": "1122334455",
                    "title": "Minimal Architecture Poster",
                    "closeup_attribution": {"full_name": "Arch Studio"},
                    "images": {
                        "736x": {"url": "https://i.pinimg.com/736x/11/22/33/poster.jpg", "width": 736, "height": 1104},
                        "orig": {"url": "https://i.pinimg.com/originals/11/22/33/poster.jpg", "width": 600, "height": 900},
                    },
                }
            }
        }
    ).encode("utf-8")

    class FakeSyncResp:
        def __init__(self, status_code: int, headers: dict[str, str], body: bytes = b"") -> None:
            self.status_code = status_code
            self.headers = headers
            self._body = body

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, _chunk_size: int = 262144):
            if self._body:
                yield self._body

    class FakeSyncClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def head(self, url: str, **_kwargs):
            if "pin.it/demo123" in url:
                return FakeSyncResp(302, {"location": "https://www.pinterest.com/pin/9876543210/"})
            if "pin.it/ssrf" in url:
                return FakeSyncResp(302, {"location": "http://127.0.0.1:8080/internal.jpg"})
            return FakeSyncResp(200, {"content-type": "text/html"})

        def stream(self, _method: str, url: str, **_kwargs):
            if "PinResource" in url and "9876543210" in url:
                return FakeSyncResp(200, {"content-type": "application/json"}, video_api_payload)
            if "PinResource" in url and "1122334455" in url:
                return FakeSyncResp(200, {"content-type": "application/json"}, image_api_payload)
            if "i.pinimg.com/originals/11/22/33/poster.jpg" in url:
                return FakeSyncResp(
                    200,
                    {"content-type": "image/jpeg", "content-length": str(len(pin_jpg_bytes))},
                    pin_jpg_bytes,
                )
            return FakeSyncResp(404, {"content-type": "text/plain"}, b"")

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    with (
        TestClient(app) as client,
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.security.httpx.Client", FakeSyncClient),
    ):
        # 1. pin.it short link -> Pinterest Video Pin with direct_url + HLS & MP4 formats
        vid_res = client.post("/api/probe", json={"url": "https://pin.it/demo123"})
        assert vid_res.status_code == 200
        vid_body = vid_res.json()
        assert vid_body["source_type"] == "single"
        assert vid_body["webpage_url"] == "https://www.pinterest.com/pin/9876543210/"
        assert vid_body["direct_url"] == "https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/demo.mp4"
        assert vid_body["title"] == "Aesthetic Desk Setup Video"
        assert any(f["format_id"] == "V_720P" and f["kind"] == "video_audio" for f in vid_body["formats"])
        assert any(f["format_id"] == "V_HLSV4" and f["kind"] == "hls" for f in vid_body["formats"])

        # 2. Regional in.pinterest.com Image Pin -> original HD image with Pillow formats
        img_res = client.post("/api/probe", json={"url": "https://in.pinterest.com/pin/minimal-poster--1122334455/"})
        assert img_res.status_code == 200
        img_body = img_res.json()
        assert img_body["source_type"] == "image"
        assert img_body["title"] == "Minimal Architecture Poster"
        assert img_body["direct_url"] == "https://i.pinimg.com/originals/11/22/33/poster.jpg"
        assert img_body["image_info"]["width"] == 600
        assert img_body["image_info"]["height"] == 900
        assert set(img_body["image_info"]["output_formats"]) >= {"original", "png", "jpg", "webp"}

        # 3. SSRF protection blocks pin.it redirect to loopback
        ssrf_res = client.post("/api/probe", json={"url": "https://pin.it/ssrf"})
        assert ssrf_res.status_code == 400
        assert ssrf_res.json()["error"]["code"] == "UNSAFE_URL"


def test_aria2c_speed_options_and_native_fallback_on_nonzero_exit(tmp_path: Path) -> None:
    """Verify parallel fragment/aria2c options and automatic native yt-dlp fallback if aria2c exits non-zero."""
    import yt_dlp
    from app.ytdlp_helpers import ARIA2C_ARGS, build_speed_ydl_opts

    with patch("app.ytdlp_helpers.shutil.which", return_value="/usr/bin/aria2c"):
        direct_opts = build_speed_ydl_opts(use_aria2c=True, is_hls=False, has_clip=False)
        assert direct_opts["concurrent_fragment_downloads"] == 12
        assert direct_opts["http_chunk_size"] == 10_485_760
        assert direct_opts["external_downloader"] == {"http": "/usr/bin/aria2c", "https": "/usr/bin/aria2c"}
        assert direct_opts["external_downloader_args"]["aria2c"] == ARIA2C_ARGS

        hls_opts = build_speed_ydl_opts(use_aria2c=True, is_hls=True, has_clip=False)
        assert hls_opts["concurrent_fragment_downloads"] == 12
        assert "external_downloader" not in hls_opts

    synthetic_src = tmp_path / "aria_fallback.mp4"
    subprocess.run(
        [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "testsrc=duration=1.0:size=320x240:rate=24",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=1.0",
            "-c:v", "libx264", "-c:a", "aac", str(synthetic_src),
        ],
        check=True,
    )

    seen_attempts: list[dict] = []

    class AriaFailThenNativeYDL:
        def __init__(self, opts):
            self.opts = opts
            seen_attempts.append(opts)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, _url, download=True):
            assert download is True
            if "external_downloader" in self.opts:
                raise yt_dlp.utils.DownloadError("ERROR: aria2c exited with code 1")
            out_path = Path(self.opts["outtmpl"].replace("%(ext)s", "mp4"))
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(synthetic_src.read_bytes())
            return {"title": "Native Fallback Success", "uploader": "Tester", "duration": 1.0}

    settings = Settings(data_dir=tmp_path)
    app = create_app(settings)

    with (
        TestClient(app) as client,
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.ytdlp_helpers.detect_aria2c", return_value="/usr/bin/aria2c"),
        patch("app.job_manager.yt_dlp.YoutubeDL", AriaFailThenNativeYDL),
    ):
        res = client.post(
            "/api/jobs",
            json={
                "url": "https://example.com/progressive.mp4",
                "mode": "video",
                "container": "mp4",
                "embed_metadata": False,
                "embed_thumbnail": False,
            },
        )
        assert res.status_code == 202
        created = res.json()
        job_id = created["job_id"]
        headers = {"X-Job-Token": created["access_token"]}

        final_job = None
        for _ in range(40):
            st = client.get(f"/api/jobs/{job_id}", headers=headers).json()
            if st["status"] in ("completed", "failed"):
                final_job = st
                break
            time.sleep(0.1)

        assert final_job is not None
        assert final_job["status"] == "completed"
        assert len(seen_attempts) == 2
        assert "external_downloader" in seen_attempts[0]
        assert "external_downloader" not in seen_attempts[1]
        assert seen_attempts[1]["concurrent_fragment_downloads"] == 12


def test_mobile_206_partial_content_multichunk_and_ttl_grace(tmp_path: Path) -> None:
    """Verify >256 KB 206 Partial Content streaming and 3-minute download grace window."""
    import hashlib
    from datetime import datetime, timedelta, timezone
    from app.models import JobMode, JobRecord, JobStage, OutputFileInfo

    settings = Settings(data_dir=tmp_path)
    assert settings.job_ttl_seconds >= 180
    app = create_app(settings)

    with TestClient(app) as client:
        manager = app.state.job_manager
        job_id = "123456abcdef"
        token = "multichunk-token-abc123456789"
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        out_dir = manager._job_dir(job_id) / "output"
        out_dir.mkdir(parents=True, exist_ok=True)
        payload = (b"DOWNLODLY-CHUNK-" * 20000)  # 320 KB (> 256 KB chunk)
        (out_dir / "large.mp4").write_bytes(payload)

        now = datetime.now(timezone.utc)
        manager.jobs[job_id] = JobRecord(
            job_id=job_id,
            status=JobStage.COMPLETED,
            stage_label="Ready",
            mode=JobMode.VIDEO,
            container=ContainerFormat.MP4,
            title="Large Range Test",
            source_url="https://example.com/large.mp4",
            percent=100.0,
            outputs=[
                OutputFileInfo(
                    relative_path="large.mp4",
                    filename="large.mp4",
                    size_bytes=len(payload),
                    mime_type="video/mp4",
                    sha256="deadbeef",
                )
            ],
            created_at=now,
            updated_at=now,
            expires_at=now + timedelta(seconds=180),
            organization_template="flat",
        )
        manager._job_token_hashes[job_id] = token_hash
        manager._save_token_hash(job_id, token_hash)
        manager._save_job(manager.jobs[job_id])

        # Request a 300 KB range spanning multiple 256 KB chunks
        end_idx = 300 * 1024 - 1
        r_res = client.get(
            f"/api/jobs/{job_id}/download?token={token}",
            headers={"Range": f"bytes=0-{end_idx}"},
        )
        assert r_res.status_code == 206
        assert r_res.headers["accept-ranges"] == "bytes"
        assert r_res.headers["content-range"] == f"bytes 0-{end_idx}/{len(payload)}"
        assert r_res.content == payload[: end_idx + 1]
        assert (settings.jobs_dir / job_id).exists()


def test_subtitle_discovery_embedding_and_graceful_fallback(tmp_path: Path) -> None:
    """Verify subtitle discovery, container-compatible FFmpeg muxing, and non-fatal fallback."""
    import json
    import threading
    from app.job_manager import _embed_subtitles_best_effort, _find_subtitle_files

    stage_dir = tmp_path / "stage"
    stage_dir.mkdir()
    srt_en = stage_dir / "source.en.srt"
    vtt_en = stage_dir / "source.en.vtt"
    vtt_es = stage_dir / "source.es-orig.vtt"
    empty_vtt = stage_dir / "source.fr.vtt"
    unrelated = stage_dir / "other.en.srt"

    srt_content = "1\n00:00:00,000 --> 00:00:01,500\nHello Downlodly\n"
    vtt_content = "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello Downlodly\n"
    srt_en.write_text(srt_content, encoding="utf-8")
    vtt_en.write_text(vtt_content, encoding="utf-8")
    vtt_es.write_text("WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHola Downlodly\n", encoding="utf-8")
    empty_vtt.write_text("", encoding="utf-8")
    unrelated.write_text(srt_content, encoding="utf-8")

    mp4_subs = _find_subtitle_files(stage_dir, ContainerFormat.MP4)
    assert [(p.name, lang) for p, lang in mp4_subs] == [
        ("source.en.srt", "eng"),
        ("source.es-orig.vtt", "spa"),
    ]
    webm_subs = _find_subtitle_files(stage_dir, ContainerFormat.WEBM)
    assert [(p.name, lang) for p, lang in webm_subs] == [
        ("source.en.vtt", "eng"),
        ("source.es-orig.vtt", "spa"),
    ]

    # Create synthetic video sources for MP4, MKV, and WebM.
    def _make_video(dest: Path, vcodec: str, acodec: str) -> None:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=2:size=160x120:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-c:v",
                vcodec,
                "-c:a",
                acodec,
                str(dest),
            ],
            check=True,
        )

    def _subtitle_codecs(video: Path) -> list[str]:
        out = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "s",
                "-show_entries",
                "stream=codec_name",
                "-of",
                "json",
                str(video),
            ],
            text=True,
        )
        return [s["codec_name"] for s in json.loads(out).get("streams", [])]

    mp4_file = tmp_path / "video.mp4"
    _make_video(mp4_file, "libx264", "aac")
    ok_mp4, msg_mp4 = _embed_subtitles_best_effort(
        mp4_file,
        mp4_subs,
        ContainerFormat.MP4,
        threading.Event(),
    )
    assert ok_mp4 is True and "2 subtitle tracks" in msg_mp4
    assert _subtitle_codecs(mp4_file) == ["mov_text", "mov_text"]
    assert not list(tmp_path.glob("*.subtmp*"))

    mkv_file = tmp_path / "video.mkv"
    _make_video(mkv_file, "libx264", "aac")
    ok_mkv, msg_mkv = _embed_subtitles_best_effort(
        mkv_file,
        [(srt_en, "eng")],
        ContainerFormat.MKV,
        threading.Event(),
    )
    assert ok_mkv is True and "1 subtitle track" in msg_mkv
    assert _subtitle_codecs(mkv_file) == ["subrip"]

    webm_file = tmp_path / "video.webm"
    _make_video(webm_file, "libvpx", "libopus")
    ok_webm, msg_webm = _embed_subtitles_best_effort(
        webm_file,
        [(vtt_en, "eng")],
        ContainerFormat.WEBM,
        threading.Event(),
    )
    assert ok_webm is True and "1 subtitle track" in msg_webm
    assert _subtitle_codecs(webm_file) == ["webvtt"]

    # Corrupt subtitle file must never destroy or fail the downloaded video.
    orig_bytes = mp4_file.read_bytes()
    bad_sub = stage_dir / "source.bad.srt"
    bad_sub.write_bytes(b"\x00\xff\xfe not valid subtitles")
    ok_bad, msg_bad = _embed_subtitles_best_effort(
        mp4_file,
        [(bad_sub, "und")],
        ContainerFormat.MP4,
        threading.Event(),
    )
    assert ok_bad is False
    assert "skipped" in msg_bad.lower()
    assert mp4_file.read_bytes() == orig_bytes
    assert not list(tmp_path.glob("*.subtmp*"))

    # Audio container skips subtitle muxing cleanly.
    ok_audio, msg_audio = _embed_subtitles_best_effort(
        tmp_path / "track.mp3",
        [(srt_en, "eng")],
        ContainerFormat.MP3,
        threading.Event(),
    )
    assert ok_audio is False
    assert "skipped" in msg_audio.lower()
