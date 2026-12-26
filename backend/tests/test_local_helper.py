"""Unit and integration tests for Downlodly local-helper foundation (Step 1)."""

from __future__ import annotations

import io
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import httpx
import pytest
import yt_dlp
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError

from app.config import Settings
from app.errors import classify_media_error
from app.job_manager import _fetch_thumbnail_sync, _format_selector_for_request
from app.local_security import (
    PROTOCOL_VERSION,
    DownloadTicketStore,
    is_allowed_host_header,
    is_allowed_origin,
    load_or_create_pairing_token,
    rotate_pairing_token,
)
from app.main import create_app
from app.models import ContainerFormat, CreateJobRequest, JobMode, StreamDownloadKind, StreamDownloadRequest
from app.security import filter_cookies_for_url, temporary_cookies_file
from app.ytdlp_helpers import (
    ARIA2C_LOCAL_ARGS,
    build_base_ydl_opts,
    build_exact_format_selector,
    build_speed_ydl_opts,
)

_PAIRING_TOKEN = "local-test-pairing-token-0123456789abcdef"
_ALLOWED_ORIGIN = "https://downlodly.vercel.app"
_BASE_URL = "http://127.0.0.1:17860"


def _local_settings(tmp_path: Path, **overrides: object) -> Settings:
    defaults: dict[str, object] = {
        "data_dir": tmp_path / "data",
        "save_dir": tmp_path / "downloads",
        "local_mode": True,
        "helper_port": 17860,
        "pairing_token": _PAIRING_TOKEN,
        "cors_origins": _ALLOWED_ORIGIN,
    }
    defaults.update(overrides)
    return Settings(**defaults)


def _auth_headers(origin: str | None = _ALLOWED_ORIGIN, token: str = _PAIRING_TOKEN) -> dict[str, str]:
    headers = {"Authorization": f"Bearer {token}"}
    if origin:
        headers["Origin"] = origin
    return headers


def test_local_mode_safe_defaults(tmp_path: Path) -> None:
    cfg = Settings(local_mode=True, data_dir=tmp_path)
    assert cfg.helper_host == "127.0.0.1"
    assert cfg.helper_port == 17860
    assert cfg.effective_cors_origin_regex is None
    assert cfg.effective_pot_url is None
    assert cfg.effective_max_concurrent_jobs == 1
    assert cfg.effective_concurrent_fragments == 4
    assert cfg.effective_aria2c_enabled is False
    assert cfg.effective_playlist_sleep_range == (1.5, 3.0)
    assert cfg.effective_job_ttl_seconds == 300

    base_opts = build_base_ydl_opts(cfg)
    assert "extractor_args" not in base_opts

    pot_cfg = Settings(local_mode=True, data_dir=tmp_path, pot_url="http://127.0.0.1:4416")
    assert pot_cfg.effective_pot_url == "http://127.0.0.1:4416"
    assert build_base_ydl_opts(pot_cfg)["extractor_args"]["youtubepot-bgutilhttp"]["base_url"] == [
        "http://127.0.0.1:4416"
    ]

    with patch("app.ytdlp_helpers.shutil.which", return_value="/usr/bin/aria2c"):
        generic_opts = build_speed_ydl_opts(
            use_aria2c=True,
            is_hls=False,
            has_clip=False,
            local_mode=True,
            target_url="https://cdn.example.org/file.mp4",
        )
        assert generic_opts["concurrent_fragment_downloads"] == 4
        assert generic_opts["external_downloader_args"]["aria2c"] == ARIA2C_LOCAL_ARGS
        assert "-x" in ARIA2C_LOCAL_ARGS and "4" in ARIA2C_LOCAL_ARGS

        for guarded_url in (
            "https://www.youtube.com/watch?v=abc",
            "https://www.instagram.com/reel/xyz/",
            "https://www.tiktok.com/@user/video/123",
        ):
            skipped = build_speed_ydl_opts(
                use_aria2c=True,
                is_hls=False,
                has_clip=False,
                local_mode=True,
                target_url=guarded_url,
            )
            assert skipped["concurrent_fragment_downloads"] == 4
            assert "external_downloader" not in skipped

    err = classify_media_error("HTTP Error 429 Too Many Requests", local_mode=True)
    assert err.code == "CLOUD_HOST_RESTRICTED"
    assert "cloud hosting servers" not in err.message.lower()


def test_host_origin_cors_pna_and_pairing_gates(tmp_path: Path) -> None:
    assert is_allowed_host_header("127.0.0.1:17860", expected_port=17860)
    assert is_allowed_host_header("localhost:17860", expected_port=17860)
    assert is_allowed_host_header("[::1]:17860", expected_port=17860)
    assert not is_allowed_host_header("evil.com:17860", expected_port=17860)
    assert not is_allowed_host_header("127.0.0.1.evil.com:17860", expected_port=17860)
    assert not is_allowed_host_header("127.0.0.1:9999", expected_port=17860)
    assert not is_allowed_host_header("127.0.0.1@evil.com", expected_port=17860)

    assert is_allowed_origin("https://downlodly.vercel.app:443", [_ALLOWED_ORIGIN])
    assert not is_allowed_origin("https://evil-app.vercel.app", [_ALLOWED_ORIGIN])

    settings = _local_settings(tmp_path)
    app = create_app(settings)
    with TestClient(app, base_url=_BASE_URL) as client:
        # 1. DNS-rebinding spoofed Host rejected
        bad_host = client.get("/api/health", headers={"Host": "evil.com:17860"})
        assert bad_host.status_code == 403
        assert bad_host.json()["error"]["code"] == "HOST_NOT_ALLOWED"

        # 2. Rogue *.vercel.app origin rejected (wildcard regex disabled locally)
        evil_get = client.get(
            "/api/health",
            headers={"Origin": "https://attacker-123.vercel.app"},
        )
        assert evil_get.status_code == 403
        assert evil_get.json()["error"]["code"] == "ORIGIN_NOT_ALLOWED"
        assert "access-control-allow-origin" not in {k.lower() for k in evil_get.headers}

        evil_opt = client.options(
            "/api/info",
            headers={
                "Origin": "https://attacker-123.vercel.app",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Private-Network": "true",
            },
        )
        assert evil_opt.status_code == 403
        assert "access-control-allow-private-network" not in {k.lower() for k in evil_opt.headers}

        # 3. Allowed origin PNA/LNA preflight returns strict CORS + PNA + Vary
        good_opt = client.options(
            "/api/info",
            headers={
                "Origin": _ALLOWED_ORIGIN,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Private-Network": "true",
            },
        )
        assert good_opt.status_code == 204
        assert good_opt.headers["access-control-allow-origin"] == _ALLOWED_ORIGIN
        assert good_opt.headers["access-control-allow-private-network"] == "true"
        assert good_opt.headers["access-control-max-age"] == "600"
        assert "Origin" in good_opt.headers["vary"]
        assert "Access-Control-Request-Private-Network" in good_opt.headers["vary"]

        # 4. Minimal unauthenticated /api/health (no version/path/OS leaks)
        health = client.get("/api/health", headers={"Origin": _ALLOWED_ORIGIN})
        assert health.status_code == 200
        assert health.json() == {"status": "ok", "protocol": PROTOCOL_VERSION}
        assert "x-helper-version" not in health.headers
        assert health.headers["access-control-allow-origin"] == _ALLOWED_ORIGIN

        # 5. Missing/invalid pairing token blocked on /api/info and /api/probe
        assert client.get("/api/info", headers={"Origin": _ALLOWED_ORIGIN}).status_code == 401
        bad_tok = client.post(
            "/api/probe",
            json={"url": "https://example.com/v.mp4"},
            headers=_auth_headers(token="wrong-token"),
        )
        assert bad_tok.status_code == 401
        assert bad_tok.json()["error"]["code"] == "PAIRING_REQUIRED"

        # 6. Valid pairing token unlocks /api/info
        info = client.get("/api/info", headers=_auth_headers())
        assert info.status_code == 200
        body = info.json()
        assert body["protocol"] == PROTOCOL_VERSION
        assert body["local_mode"] is True
        assert body["pot_configured"] is False
        assert isinstance(body["ytdlp_version"], str) and body["ytdlp_version"]
        assert body["save_dir_name"] == "downloads"
        assert body["active_jobs"] == 0

        # 7. Same-origin helper UI Origin accepted
        same_origin = client.get("/api/info", headers=_auth_headers(origin=_BASE_URL))
        assert same_origin.status_code == 200
        assert same_origin.headers["access-control-allow-origin"] == _BASE_URL

    # 8. Fail closed when local_mode=True has no pairing token configured
    no_tok_app = create_app(_local_settings(tmp_path / "notok", pairing_token=None))
    with TestClient(no_tok_app, base_url=_BASE_URL) as client:
        assert client.get("/api/info").status_code == 401


def test_pairing_token_persistence_and_rotation(tmp_path: Path) -> None:
    cfg_file = tmp_path / "cfg" / "config.json"
    first = load_or_create_pairing_token(cfg_file)
    assert len(first) >= 32
    assert load_or_create_pairing_token(cfg_file) == first
    rotated = rotate_pairing_token(cfg_file)
    assert len(rotated) >= 32
    assert rotated != first
    assert load_or_create_pairing_token(cfg_file) == rotated


def test_download_ticket_store_ttl_and_revocation() -> None:
    store = DownloadTicketStore(default_ttl_seconds=300)
    ticket, expires_at = store.issue("abcdef123456")
    assert expires_at.timestamp() - time.time() > 290
    assert store.verify("abcdef123456", ticket) is True
    assert store.verify("abcdef123456", ticket) is True  # multi-request reusable within TTL
    assert store.verify("000000000000", ticket) is False
    assert store.verify("abcdef123456", "wrong") is False
    assert store.revoke_job("abcdef123456") == 1
    assert store.verify("abcdef123456", ticket) is False

    # Simulated expiry
    t2, _ = store.issue("abcdef123456", ttl_seconds=30)
    with patch("app.local_security.time.monotonic", return_value=time.monotonic() + 31):
        assert store.verify("abcdef123456", t2) is False


def test_local_mode_tickets_range_lazy_zip_and_save_local(tmp_path: Path) -> None:
    settings = _local_settings(tmp_path)
    app = create_app(settings)

    def _fake_extract(self, _url: str, download: bool = False):
        if download:
            raw_out = self.params["outtmpl"]
            outtmpl = Path(raw_out["default"] if isinstance(raw_out, dict) else raw_out)
            outtmpl.parent.mkdir(parents=True, exist_ok=True)
            target = outtmpl.parent / "source.mp3"
            target.write_bytes(b"ID3" + b"\x00" * 1600)
        return {
            "id": "demo1",
            "title": "Local Helper Clip",
            "uploader": "Creator",
            "ext": "mp3",
        }

    with (
        TestClient(app, base_url=_BASE_URL) as client,
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.job_manager.yt_dlp.YoutubeDL.extract_info", _fake_extract),
        patch("app.job_manager._run_ffmpeg_convert") as mock_conv,
    ):
        def _copy_file(source_path: Path, dest_path: Path, **_kwargs: object) -> None:
            dest_path.parent.mkdir(parents=True, exist_ok=True)
            dest_path.write_bytes(source_path.read_bytes())

        mock_conv.side_effect = _copy_file

        create_res = client.post(
            "/api/jobs",
            headers=_auth_headers(),
            json={
                "url": "https://example.com/audio.mp3",
                "mode": "audio",
                "container": "mp3",
                "embed_metadata": False,
                "embed_thumbnail": False,
                "organization": {"folder_template": "flat"},
            },
        )
        assert create_res.status_code == 202
        created = create_res.json()
        job_id = created["job_id"]
        job_token = created["access_token"]
        job_headers = {**_auth_headers(), "X-Job-Token": job_token}

        final_job = None
        for _ in range(40):
            st = client.get(f"/api/jobs/{job_id}", headers=job_headers)
            assert st.status_code == 200
            final_job = st.json()
            if final_job["status"] in ("completed", "failed"):
                break
            time.sleep(0.05)

        assert final_job is not None
        assert final_job["status"] == "completed"
        # Single-file local job skips eager ZIP packaging
        assert final_job["zip_ready"] is False
        assert not (settings.jobs_dir / job_id / "bundle.zip").exists()

        # Issue 5-minute ticket
        ticket_res = client.post(f"/api/jobs/{job_id}/download-ticket", headers=job_headers)
        assert ticket_res.status_code == 200
        ticket = ticket_res.json()["ticket"]

        # Browser-style HEAD and multiple 206 Range probes work with ONLY the ticket (no pairing token header)
        head_res = client.head(f"/api/jobs/{job_id}/download?ticket={ticket}")
        assert head_res.status_code == 200
        assert head_res.headers["accept-ranges"] == "bytes"

        r1 = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}", headers={"Range": "bytes=0-15"})
        assert r1.status_code == 206
        assert len(r1.content) == 16

        r2 = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}", headers={"Range": "bytes=16-63"})
        assert r2.status_code == 206
        assert len(r2.content) == 48

        # Repeated full GETs succeed within grace TTL (no premature 410)
        full1 = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}")
        full2 = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}")
        assert full1.status_code == 200
        assert full2.status_code == 200
        assert full1.content == full2.content

        # Lazy ZIP created only when requested
        zip_res = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}&bundle=zip")
        assert zip_res.status_code == 200
        assert zip_res.headers["content-type"].startswith("application/zip")
        assert (settings.jobs_dir / job_id / "bundle.zip").exists()

        # Single-file route works with ticket
        rel_path = final_job["outputs"][0]["relative_path"]
        file_res = client.get(f"/api/jobs/{job_id}/file?ticket={ticket}&path={rel_path}")
        assert file_res.status_code == 200

        # Direct save-local writes strictly inside save_dir and handles collisions safely
        save1 = client.post(f"/api/jobs/{job_id}/save-local", headers=job_headers)
        assert save1.status_code == 200
        assert save1.json()["saved_count"] == 1
        assert save1.json()["directory_name"] == "downloads"
        saved_first = settings.effective_save_dir / save1.json()["relative_paths"][0]
        assert saved_first.is_file()

        save2 = client.post(f"/api/jobs/{job_id}/save-local", headers=job_headers)
        assert save2.status_code == 200
        assert save2.json()["relative_paths"][0] != save1.json()["relative_paths"][0]

        # Delete revokes ticket
        del_res = client.delete(f"/api/jobs/{job_id}", headers=job_headers)
        assert del_res.status_code == 200
        after_del = client.get(f"/api/jobs/{job_id}/download?ticket={ticket}")
        assert after_del.status_code == 401


def test_callable_format_id_selector_edge_cases() -> None:
    long_id = "dash_" + ("a" * 90)
    formats = [
        {"format_id": "18", "ext": "mp4", "vcodec": "avc1.42001E", "acodec": "mp4a.40.2", "height": 360, "tbr": 500, "protocol": "https"},
        {"format_id": "137", "ext": "mp4", "vcodec": "avc1.640028", "acodec": "none", "height": 1080, "tbr": 3200, "protocol": "https"},
        {"format_id": "140", "ext": "m4a", "vcodec": "none", "acodec": "mp4a.40.2", "abr": 128, "protocol": "https"},
        {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus", "abr": 160, "protocol": "https"},
        {"format_id": "V_720P", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 720, "tbr": 1800, "protocol": "https"},
        {"format_id": "V_HLSV3_MOBILE", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 480, "tbr": 900, "protocol": "m3u8_native"},
        {"format_id": "hls:4500", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 1080, "tbr": 4500, "protocol": "m3u8_native"},
        {"format_id": "video+audio/weird@1=2", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 720, "tbr": 1500, "protocol": "https"},
        {"format_id": long_id, "ext": "mp4", "vcodec": "avc1.4d401f", "acodec": "none", "height": 720, "tbr": 2000, "protocol": "https"},
        {"format_id": "drm99", "ext": "mp4", "vcodec": "avc1", "acodec": "aac", "height": 1080, "has_drm": True, "protocol": "https"},
    ]

    def _select(target_id: str, *, is_audio: bool = False, prefer_mp4: bool = True, single: bool = False):
        sel = build_exact_format_selector(
            target_id,
            is_audio=is_audio,
            prefer_mp4=prefer_mp4,
            single_stream_only=single,
        )
        with yt_dlp.YoutubeDL({"quiet": True}) as ydl:
            return ydl._select_formats(formats, sel)

    # Combined A+V
    picked = _select("18")
    assert len(picked) == 1 and picked[0]["format_id"] == "18"

    # Video-only paired with best compatible MP4 audio (140) or best overall audio (251)
    paired_mp4 = _select("137", prefer_mp4=True)
    assert len(paired_mp4) == 1
    assert [f["format_id"] for f in paired_mp4[0]["requested_formats"]] == ["137", "140"]

    paired_mkv = _select("137", prefer_mp4=False)
    assert [f["format_id"] for f in paired_mkv[0]["requested_formats"]] == ["137", "251"]

    # Video-only single-stream pipe mode
    single_vid = _select("137", single=True)
    assert single_vid[0]["format_id"] == "137" and "requested_formats" not in single_vid[0]

    # Audio-only request with audio ID and combined A+V ID
    assert _select("251", is_audio=True)[0]["format_id"] == "251"
    assert _select("18", is_audio=True)[0]["format_id"] == "18"

    # Special chars, Pinterest raw keys, and >64-char ID
    assert _select("V_720P")[0]["format_id"] == "V_720P"
    assert _select("V_HLSV3_MOBILE")[0]["format_id"] == "V_HLSV3_MOBILE"
    assert _select("hls:4500")[0]["format_id"] == "hls:4500"
    assert _select("video+audio/weird@1=2")[0]["format_id"] == "video+audio/weird@1=2"
    assert [f["format_id"] for f in _select(long_id)[0]["requested_formats"]] == [long_id, "140"]

    # Selector injection string is never parsed; safely falls back to best non-DRM
    injected = _select("18/bestvideo+worstaudio[ext=mp4]")
    assert len(injected) == 1
    assert injected[0].get("has_drm") is not True

    # DRM format explicitly rejected
    with pytest.raises(yt_dlp.utils.DownloadError):
        _select("drm99")

    # Control chars, leading '-', and >128 chars rejected upfront
    for bad_id in ("-o/tmp/pwn", "18\n--exec", "18\x00bad", "x" * 129):
        with pytest.raises(ValidationError):
            CreateJobRequest(url="https://example.com/v", format_id=bad_id)
        with pytest.raises(ValidationError):
            StreamDownloadRequest(url="https://example.com/v", kind=StreamDownloadKind.VIDEO, format_id=bad_id)
        with pytest.raises(ValueError):
            build_exact_format_selector(bad_id, is_audio=False, prefer_mp4=True)

    # Explicit "direct" and "ffprobe-h720" preserve string-selector paths
    direct_sel = _format_selector_for_request(
        CreateJobRequest(url="https://example.com/v.mp4", format_id="direct", container=ContainerFormat.MP4)
    )
    assert isinstance(direct_sel, str) and "avc1" in direct_sel
    ffp_sel = _format_selector_for_request(
        CreateJobRequest(url="https://example.com/v.m3u8", format_id="ffprobe-h720", mode=JobMode.HLS_REMUX)
    )
    assert isinstance(ffp_sel, str) and "height<=720" in ffp_sel


def test_cookie_domain_family_scoping() -> None:
    mixed_cookies = "\n".join(
        [
            "# Netscape HTTP Cookie File",
            "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t2147483647\tLOGIN_INFO\tyt_secret",
            ".google.com\tTRUE\t/\tTRUE\t2147483647\tSID\tgoogle_sid",
            ".googleusercontent.com\tTRUE\t/\tTRUE\t2147483647\tAUTH\tgoog_auth",
            ".x.com\tTRUE\t/\tTRUE\t2147483647\tauth_token\tx_tok",
            ".twitter.com\tTRUE\t/\tTRUE\t2147483647\tct0\ttw_csrf",
            ".instagram.com\tTRUE\t/\tTRUE\t2147483647\tsessionid\tig_sid",
            ".facebook.com\tTRUE\t/\tTRUE\t2147483647\tc_user\tfb_uid",
            ".cdninstagram.com\tTRUE\t/\tTRUE\t2147483647\tig_did\tig_cdn",
            ".reddit.com\tTRUE\t/\tTRUE\t2147483647\treddit_session\trd_sid",
            ".redd.it\tTRUE\t/\tTRUE\t2147483647\trd_tok\trd_short",
            ".example.co.uk\tTRUE\t/\tTRUE\t2147483647\tcustom\tgb_val",
        ]
    )

    yt_scoped = filter_cookies_for_url(mixed_cookies, "https://www.youtube.com/watch?v=123")
    assert yt_scoped is not None
    assert "yt_secret" in yt_scoped and "#HttpOnly_.youtube.com" in yt_scoped
    assert "google_sid" in yt_scoped and "goog_auth" in yt_scoped
    assert "ig_sid" not in yt_scoped and "x_tok" not in yt_scoped and "rd_sid" not in yt_scoped

    x_scoped = filter_cookies_for_url(mixed_cookies, "https://x.com/user/status/1")
    assert x_scoped is not None and "x_tok" in x_scoped and "tw_csrf" in x_scoped
    assert "yt_secret" not in x_scoped and "ig_sid" not in x_scoped

    ig_scoped = filter_cookies_for_url(mixed_cookies, "https://www.instagram.com/reel/abc/")
    assert ig_scoped is not None and "ig_sid" in ig_scoped and "fb_uid" in ig_scoped and "ig_cdn" in ig_scoped
    assert "yt_secret" not in ig_scoped and "rd_sid" not in ig_scoped

    rd_scoped = filter_cookies_for_url(mixed_cookies, "https://redd.it/xyz")
    assert rd_scoped is not None and "rd_sid" in rd_scoped and "rd_short" in rd_scoped
    assert "yt_secret" not in rd_scoped and "fb_uid" not in rd_scoped

    uk_scoped = filter_cookies_for_url(mixed_cookies, "https://media.example.co.uk/video.mp4")
    assert uk_scoped is not None and "gb_val" in uk_scoped and "yt_secret" not in uk_scoped

    assert filter_cookies_for_url(mixed_cookies, "https://unrelated.org/file.mp4") is None

    with temporary_cookies_file(mixed_cookies, target_url="https://unrelated.org/file.mp4") as path:
        assert path is None

    temp_ref: list[Path] = []
    with temporary_cookies_file(mixed_cookies, target_url="https://youtu.be/abc") as path:
        assert path is not None and path.is_file()
        temp_ref.append(path)
        content = path.read_text(encoding="utf-8")
        assert "yt_secret" in content and "google_sid" in content and "ig_sid" not in content
    assert not temp_ref[0].exists()


def test_thumbnail_redirect_ssrf_headers_webp_conversion_and_private_cache(tmp_path: Path) -> None:
    webp_buf = io.BytesIO()
    Image.new("RGBA", (32, 32), (255, 0, 0, 180)).save(webp_buf, format="WEBP")
    webp_bytes = webp_buf.getvalue()

    # 1. _fetch_thumbnail_sync sends browser UA + Referer and converts WebP -> JPEG
    seen_headers: list[dict[str, str]] = []

    def _fake_fetch(url: str, **kwargs: object):
        raw_hdrs = kwargs.get("headers")
        hdrs = dict(raw_hdrs) if isinstance(raw_hdrs, dict) else {}
        seen_headers.append(hdrs)
        return url, 200, {"content-type": "image/webp"}, webp_bytes

    with patch("app.job_manager.fetch_safe_bytes_sync", side_effect=_fake_fetch):
        jpeg_bytes, mime = _fetch_thumbnail_sync(
            "https://cdn.example.com/thumb.webp",
            referer="https://www.instagram.com/",
        )
    assert jpeg_bytes is not None and mime == "image/jpeg"
    assert jpeg_bytes[:2] == b"\xff\xd8"  # JPEG magic bytes
    assert "Mozilla/5.0" in seen_headers[0]["User-Agent"]
    assert seen_headers[0]["Referer"] == "https://www.instagram.com/"

    # 2. _fetch_thumbnail_sync blocks redirect to 127.0.0.1 / private LAN
    redirect_calls: list[str] = []

    class _FakeStreamResp:
        def __init__(self, status_code: int, headers: dict[str, str], body: bytes = b"") -> None:
            self.status_code = status_code
            self.headers = headers
            self._body = body

        def __enter__(self) -> _FakeStreamResp:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def iter_bytes(self, _chunk_size: int):
            if self._body:
                yield self._body

    fake_client = MagicMock()
    fake_client.__enter__.return_value = fake_client
    fake_client.__exit__.return_value = None

    def _stream(_method: str, url: str, **_kwargs: object) -> _FakeStreamResp:
        redirect_calls.append(url)
        return _FakeStreamResp(302, {"location": "http://127.0.0.1:8080/internal.png"})

    fake_client.stream.side_effect = _stream
    with (
        patch("app.security.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]),
        patch("app.security.httpx.Client", return_value=fake_client),
    ):
        blocked_bytes, _ = _fetch_thumbnail_sync("https://cdn.example.com/redirect.jpg")
    assert blocked_bytes is None
    assert redirect_calls == ["https://cdn.example.com/redirect.jpg"]

    # 3. GET /api/thumbnail sets Cache-Control: private and sends browser UA + Referer
    settings = _local_settings(tmp_path)
    app = create_app(settings)
    captured_req_headers: list[dict[str, str]] = []

    async def _fake_resolve(url: str, _client: httpx.AsyncClient, **kwargs: object):
        raw_hdrs = kwargs.get("headers")
        captured_req_headers.append(dict(raw_hdrs) if isinstance(raw_hdrs, dict) else {})
        resp = MagicMock()
        resp.status_code = 200
        resp.headers = {"content-type": "image/jpeg"}

        async def _aiter(_chunk: int):
            yield b"\xff\xd8\xff\xd9"

        resp.aiter_bytes = _aiter

        async def _aclose() -> None:
            return None

        resp.aclose = _aclose
        return url, resp

    with (
        TestClient(app, base_url=_BASE_URL) as client,
        patch("app.main.resolve_safe_redirect_async", side_effect=_fake_resolve),
    ):
        res = client.get(
            "/api/thumbnail?url=https://i.ytimg.com/vi/abc/hqdefault.jpg",
            headers=_auth_headers(),
        )
    assert res.status_code == 200
    assert res.headers["cache-control"] == "private, max-age=3600"
    assert "Mozilla/5.0" in captured_req_headers[0]["User-Agent"]
    assert captured_req_headers[0]["Referer"] == "https://i.ytimg.com/"


def test_helper_served_static_ui_mount(tmp_path: Path) -> None:
    ui_dir = tmp_path / "ui"
    ui_dir.mkdir()
    (ui_dir / "index.html").write_text("<html><body>Downlodly Local UI</body></html>", encoding="utf-8")

    app = create_app(_local_settings(tmp_path, ui_dir=ui_dir))
    with TestClient(app, base_url=_BASE_URL) as client:
        page = client.get("/")
        assert page.status_code == 200
        assert "Downlodly Local UI" in page.text
        assert "x-helper-version" not in page.headers
        assert page.headers["x-content-type-options"] == "nosniff"
        assert page.headers["x-frame-options"] == "DENY"
        assert page.headers["referrer-policy"] == "strict-origin-when-cross-origin"
        assert "default-src 'self'" in page.headers["content-security-policy"]
        assert "connect-src 'self' http://127.0.0.1:* http://localhost:*" in page.headers["content-security-policy"]
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json() == {"status": "ok", "protocol": PROTOCOL_VERSION}
        assert "x-helper-version" not in health.headers
