"""Unit and smoke tests for the `downlodly-helper` CLI (Step 2)."""

from __future__ import annotations

import io
from pathlib import Path
from unittest.mock import patch

import pytest

from app import cli
from app.config import Settings
from app.local_security import load_or_create_pairing_token
from app.prober import _sync_probe


def test_help_and_abe_warning(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as root_exc:
        cli.build_parser().parse_args(["--help"])
    assert root_exc.value.code == 0
    root_out = capsys.readouterr().out
    assert "downlodly-helper" in root_out
    assert "App-Bound Encryption" in root_out

    with pytest.raises(SystemExit) as start_exc:
        cli.build_parser().parse_args(["start", "--help"])
    assert start_exc.value.code == 0
    start_out = capsys.readouterr().out
    for flag in (
        "--port",
        "--origin",
        "--dev",
        "--save-dir",
        "--pot-url",
        "--enable-aria2c",
        "--ipv4",
        "--cookies-from-browser",
        "--serve-ui",
        "--no-browser",
    ):
        assert flag in start_out
    assert "App-Bound Encryption" in start_out


def test_origin_flag_parsing_and_strict_bind_guard() -> None:
    # Default exact origin (wildcard *.vercel.app disabled)
    assert cli.resolve_allowed_origins(None, dev=False) == ["https://downlodly.vercel.app"]
    assert cli.resolve_allowed_origins(None, dev=True) == [
        "https://downlodly.vercel.app",
        "http://localhost:3000",
    ]
    custom = cli.resolve_allowed_origins(
        ["https://media.example.org/", "https://other.example.com:443"],
        dev=True,
    )
    assert custom == [
        "https://media.example.org",
        "https://other.example.com",
        "http://localhost:3000",
    ]

    for bad_origin in ("*", "https://*.vercel.app", "ftp://example.com", "not-a-url"):
        with pytest.raises(ValueError):
            cli.resolve_allowed_origins([bad_origin])

    # Strict 127.0.0.1 bind guard
    assert cli.validate_bind_host("127.0.0.1") == "127.0.0.1"
    for bad_host in ("0.0.0.0", "::", "localhost", "192.168.1.10"):
        with pytest.raises(ValueError):
            cli.validate_bind_host(bad_host)
        with pytest.raises(ValueError):
            cli.build_local_settings(bind_host=bad_host, pairing_token="t" * 32)

    cfg = cli.build_local_settings(
        port=17865,
        origins=["https://media.example.org"],
        dev=True,
        pairing_token="a" * 40,
        enable_aria2c=True,
        force_ipv4=False,
        cookies_from_browser="firefox",
    )
    assert cfg.local_mode is True
    assert cfg.helper_host == "127.0.0.1"
    assert cfg.helper_port == 17865
    assert cfg.effective_cors_origin_regex is None
    assert cfg.effective_aria2c_enabled is True
    assert cfg.force_ipv4 is False
    assert cfg.clean_cookies_from_browser == "firefox"
    assert "https://media.example.org" in cfg.effective_local_allowed_origins
    assert "http://localhost:3000" in cfg.effective_local_allowed_origins


def test_pair_and_rotate_token_commands(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    cfg_file = tmp_path / "helper" / "config.json"

    with patch("app.cli.webbrowser.open") as mock_open:
        rc = cli.main(
            ["pair", "--config", str(cfg_file), "--origin", "https://media.example.org", "--port", "17861"]
        )
    assert rc == 0
    mock_open.assert_not_called()
    pair_out = capsys.readouterr().out.strip()
    token1 = load_or_create_pairing_token(cfg_file)
    assert pair_out == f"https://media.example.org/#helper_token={token1}&port=17861"

    rc_ui = cli.main(["pair", "--config", str(cfg_file), "--serve-ui", "--port", "17861"])
    assert rc_ui == 0
    ui_url = capsys.readouterr().out.strip()
    assert ui_url == f"http://127.0.0.1:17861/#helper_token={token1}&port=17861"

    rc_rot = cli.main(["rotate-token", "--config", str(cfg_file), "--port", "17861"])
    assert rc_rot == 0
    rot_out = capsys.readouterr().out
    token2 = load_or_create_pairing_token(cfg_file)
    assert token2 != token1
    assert f"#helper_token={token2}&port=17861" in rot_out


def test_update_dry_run_and_doctor(tmp_path: Path) -> None:
    upd_buf = io.StringIO()
    rc_upd = cli.run_update(dry_run=True, stream=upd_buf)
    assert rc_upd == 0
    upd_text = upd_buf.getvalue()
    assert "yt-dlp[default]" in upd_text
    assert "yt-dlp-ejs" in upd_text
    assert "Dry run" in upd_text

    doc_buf = io.StringIO()
    rc_doc, report = cli.run_doctor(
        save_dir=tmp_path / "dl",
        stream=doc_buf,
        system_name="Windows",
        pot_probe_fn=lambda _url: False,
    )
    doc_text = doc_buf.getvalue()
    assert rc_doc == 0
    assert report["save_dir_writable"] is True
    assert report["pot_reachable"] is False
    assert "App-Bound Encryption" in doc_text
    assert "firefox" in doc_text.lower()
    assert "yt-dlp" in doc_text
    assert "ffmpeg" in doc_text

    # Simulate missing ffmpeg on Linux -> exit 1 with apt/dnf guidance
    miss_buf = io.StringIO()
    with patch("app.cli._binary_available", return_value=(False, None)):
        rc_miss, miss_report = cli.run_doctor(
            save_dir=tmp_path / "dl2",
            stream=miss_buf,
            system_name="Linux",
            pot_probe_fn=lambda _url: False,
        )
    assert rc_miss == 1
    assert "ffmpeg" in miss_report["missing_required_binaries"]
    assert "sudo apt install ffmpeg" in miss_buf.getvalue()


def test_cookies_from_browser_opt_in_does_not_override_cookies_txt(tmp_path: Path) -> None:
    cfg = Settings(
        data_dir=tmp_path,
        local_mode=True,
        cookies_from_browser="firefox",
    )
    seen_opts: list[dict[str, object]] = []

    class _FakeYDL:
        def __init__(self, opts: dict[str, object]) -> None:
            seen_opts.append(opts)

        def __enter__(self) -> _FakeYDL:
            return self

        def __exit__(self, *_args: object) -> None:
            return None

        def extract_info(self, _url: str, download: bool = False) -> dict[str, object]:
            return {
                "id": "x1",
                "title": "Sample",
                "uploader": "User",
                "formats": [{"format_id": "18", "ext": "mp4", "vcodec": "h264", "acodec": "aac"}],
            }

    with (
        patch("app.prober._inspect_url_headers", return_value=("https://example.com/v", 200, "text/html", None)),
        patch("app.prober.yt_dlp.YoutubeDL", _FakeYDL),
    ):
        _sync_probe("https://example.com/v", False, cfg, cookies_txt=None)
        _sync_probe(
            "https://example.com/v",
            False,
            cfg,
            cookies_txt="# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t2147483647\tsid\tabc\n",
        )

    assert seen_opts[0]["cookiesfrombrowser"] == ("firefox",)
    assert "cookiefile" not in seen_opts[0]
    assert "cookiefile" in seen_opts[1]
    assert "cookiesfrombrowser" not in seen_opts[1]
