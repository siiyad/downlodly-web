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

            zip_res = client.get(f"/api/jobs/{job_id}/download?bundle=zip", headers=auth_headers)
            assert zip_res.status_code == 200
            assert zip_res.headers["content-type"] == "application/zip"

            del_res = client.delete(f"/api/jobs/{job_id}", headers=auth_headers)
            assert del_res.status_code == 200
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

        # Cleanup temp artifacts and verify removal
        del_res = client.delete(f"/api/jobs/{job_id}", headers=auth_headers)
        assert del_res.status_code == 200
        assert not (settings.jobs_dir / job_id).exists()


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
            assert res.status_code == 429
            body = res.json()["error"]
            assert body["code"] == "CLOUD_HOST_RESTRICTED"
            assert body["title"] == "Host blocks cloud servers"
            assert "cloud hosting servers" in body["message"]
            assert "run Downlodly locally" in (body["hint"] or "")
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

    class MockResp:
        status_code = 200
        headers = {"content-type": "application/vnd.apple.mpegurl"}
        text = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"\n'

    class MockClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def head(self, *_args, **_kwargs):
            return MockResp()

        def get(self, *_args, **_kwargs):
            return MockResp()

    with patch("app.prober.httpx.Client", MockClient):
        with pytest.raises(ProbeError) as exc_info:
            _sync_probe("https://example.com/encrypted/master.m3u8", True, settings)
        assert exc_info.value.code == "DRM_PROTECTED"


def test_cloud_host_restricted_classification_and_proxy_setting(tmp_path: Path) -> None:
    """Verify HTTP 403/429 cloud blocks map to CLOUD_HOST_RESTRICTED and proxy stays server-only."""
    from app.errors import classify_media_error

    for raw in (
        "HTTP Error 403: Forbidden",
        "ERROR: Sign in to confirm you're not a bot",
        "HTTP Error 429: Too Many Requests",
    ):
        classified = classify_media_error(raw)
        assert classified.code == "CLOUD_HOST_RESTRICTED"
        assert classified.title == "Host blocks cloud servers"
        assert "run Downlodly locally" in (classified.hint or "")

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
        patch("app.prober.httpx.Client") as mock_http,
        patch("app.prober.yt_dlp.YoutubeDL", CaptureYDL),
    ):
        mock_http.return_value.__enter__.return_value.head.side_effect = RuntimeError("skip")
        res = _sync_probe("https://example.com/watch?v=1", False, settings)
        assert res.title == "Proxied"
        assert captured_opts[0]["proxy"] == proxy_secret
        assert proxy_secret not in res.model_dump_json()
