"""Tests for in-app update check and desktop updater trigger endpoints."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import _parse_semver, create_app


def test_parse_semver() -> None:
    assert _parse_semver("1.0.3") == (1, 0, 3)
    assert _parse_semver("v1.2") == (1, 2, 0)
    assert _parse_semver("1.10.0-beta.1") == (1, 10, 0)
    assert _parse_semver("invalid") is None


def test_update_check_detects_newer_release() -> None:
    settings = Settings(local_mode=False, app_version="1.0.3")
    app = create_app(settings)
    client = TestClient(app)

    fake_resp = AsyncMock()
    fake_resp.status_code = 200
    fake_resp.json = lambda: {
        "version": "1.0.4",
        "notes": "Theme toggle and in-app updates.",
        "pub_date": "2026-12-27T05:00:00Z",
    }

    with patch("app.main.httpx.AsyncClient.get", return_value=fake_resp):
        resp = client.get("/api/app/update-check?force=1")

    assert resp.status_code == 200
    body = resp.json()
    assert body["current_version"] == "1.0.3"
    assert body["latest_version"] == "1.0.4"
    assert body["update_available"] is True
    assert body["in_app_updater"] is False


def test_trigger_update_rejected_outside_desktop_mode() -> None:
    settings = Settings(local_mode=False)
    app = create_app(settings)
    client = TestClient(app)
    resp = client.post("/api/app/trigger-update")
    assert resp.status_code == 403


def test_trigger_update_emits_sentinel_in_desktop_mode(monkeypatch, capsys) -> None:
    monkeypatch.setenv("DOWNLODLY_DESKTOP_APP", "1")
    token = "a" * 43
    settings = Settings(local_mode=True, helper_port=17869, pairing_token=token)
    app = create_app(settings)
    client = TestClient(app, base_url="http://127.0.0.1:17869")
    resp = client.post(
        "/api/app/trigger-update",
        headers={"X-Helper-Token": token, "Origin": "http://127.0.0.1:17869"},
    )
    assert resp.status_code == 200
    assert resp.json()["triggered"] is True
    assert "[DOWNLODLY_ACTION] CHECK_UPDATES" in capsys.readouterr().out
