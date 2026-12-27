"""Unit and API tests for public Spotify metadata extraction and audio matching."""

from __future__ import annotations

import json
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.models import (
    BatchItemInput,
    CreateJobRequest,
    OrganizationConfig,
    SpotifyCandidate,
    SpotifyMatchResponse,
)
from app.spotify import (
    SpotifyResolveError,
    build_search_query,
    is_spotify_host,
    is_spotify_preview_url,
    parse_embed_entity,
    parse_spotify_url,
    probe_spotify_url,
    score_audio_candidate,
)


def _wrap_next_data(entity: dict) -> str:
    payload = {
        "props": {
            "pageProps": {
                "state": {
                    "data": {
                        "entity": entity,
                    }
                }
            }
        }
    }
    return f'<html><head></head><body><script id="__NEXT_DATA__" type="application/json">{json.dumps(payload)}</script></body></html>'


def test_spotify_url_and_host_detection() -> None:
    assert is_spotify_host("https://open.spotify.com/track/3C0nOe05EIt1390bVABLyN?si=abc")
    assert is_spotify_host("https://spotify.link/abc123")
    assert is_spotify_host("https://spotify.app.link/abc123")
    assert not is_spotify_host("https://evil-spotify.com/track/123")
    assert not is_spotify_host("https://youtube.com/watch?v=abc")

    assert parse_spotify_url("https://open.spotify.com/track/3C0nOe05EIt1390bVABLyN?si=d9a") == (
        "track",
        "3C0nOe05EIt1390bVABLyN",
    )
    assert parse_spotify_url("https://open.spotify.com/intl-en/album/4aawyAB9vmqN3uQ7FjRGTy") == (
        "album",
        "4aawyAB9vmqN3uQ7FjRGTy",
    )
    assert parse_spotify_url("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M/") == (
        "playlist",
        "37i9dQZF1DXcBWIGoYBM5M",
    )
    assert parse_spotify_url("https://open.spotify.com/about") is None

    assert is_spotify_preview_url("https://p.scdn.co/mp3-preview/a4069cd6bf3c81860e7e532efa344df07707e040")
    assert not is_spotify_preview_url("http://p.scdn.co/mp3-preview/abc")
    assert not is_spotify_preview_url("https://evil.example/mp3-preview/abc")
    assert not is_spotify_preview_url("https://p.scdn.co/other/abc")


def test_parse_embed_track_entity() -> None:
    html = _wrap_next_data(
        {
            "type": "track",
            "name": "On The Floor",
            "artists": [{"name": "Jennifer Lopez"}, {"name": "Pitbull"}],
            "duration": 284866,
            "isExplicit": False,
            "releaseDate": {"isoString": "2011-04-29T00:00:00Z"},
            "visualIdentity": {
                "image": [
                    {"url": "https://image-cdn-ak.spotifycdn.com/small", "maxWidth": 64},
                    {"url": "https://image-cdn-ak.spotifycdn.com/large", "maxWidth": 640},
                    {"url": "https://image-cdn-ak.spotifycdn.com/med", "maxWidth": 300},
                ]
            },
            "audioPreview": {"url": "https://p.scdn.co/mp3-preview/abc123"},
        }
    )
    info = parse_embed_entity(
        html,
        "track",
        "3C0nOe05EIt1390bVABLyN",
        "https://open.spotify.com/track/3C0nOe05EIt1390bVABLyN",
    )
    assert info.kind == "track"
    assert info.title == "On The Floor"
    assert info.subtitle == "Jennifer Lopez, Pitbull"
    assert info.year == "2011"
    assert info.thumbnail_url == "https://image-cdn-ak.spotifycdn.com/large"
    assert info.total_tracks == 1
    assert info.tracks[0].duration_seconds == 284.87
    assert info.tracks[0].preview_url == "https://p.scdn.co/mp3-preview/abc123"


def test_parse_embed_album_and_cap() -> None:
    html = _wrap_next_data(
        {
            "type": "album",
            "name": "Global Warming",
            "subtitle": "Pitbull",
            "releaseDate": {"isoString": "2012-11-16T00:00:00Z"},
            "visualIdentity": {
                "image": [{"url": "https://image-cdn-ak.spotifycdn.com/cover", "maxWidth": 640}]
            },
            "trackList": [
                {
                    "uri": "spotify:track:11111111111",
                    "title": "Track One",
                    "subtitle": "Pitbull,\u00a0Sensato",
                    "duration": 180000,
                    "isExplicit": True,
                },
                {
                    "uri": "spotify:track:22222222222",
                    "title": "Track Two",
                    "subtitle": "Pitbull",
                    "duration": 200000,
                    "isExplicit": False,
                },
            ],
        }
    )
    info = parse_embed_entity(
        html,
        "album",
        "4aawyAB9vmqN3uQ7FjRGTy",
        "https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy",
        max_tracks=1,
    )
    assert info.kind == "album"
    assert info.total_tracks == 2
    assert len(info.tracks) == 1
    assert info.tracks[0].artist == "Pitbull, Sensato"
    assert info.tracks[0].album == "Global Warming"
    assert info.tracks[0].is_explicit is True


def test_parse_embed_404_raises_not_found() -> None:
    html = '<script id="__NEXT_DATA__">{"props":{"pageProps":{"status":404}}}</script>'
    try:
        parse_embed_entity(html, "track", "00000000000", "https://open.spotify.com/track/00000000000")
        assert False, "Expected SpotifyResolveError"
    except SpotifyResolveError as exc:
        assert exc.code == "SPOTIFY_NOT_FOUND"
        assert exc.status_code == 404


def test_score_audio_candidate_prefers_studio_over_live_remix() -> None:
    studio_score, studio_label, studio_diff, studio_reasons = score_audio_candidate(
        target_title="On The Floor",
        target_artist="Jennifer Lopez, Pitbull",
        target_duration=284.9,
        candidate_title="On The Floor (Official Audio)",
        candidate_uploader="Jennifer Lopez - Topic",
        candidate_duration=285.0,
    )
    live_score, _live_label, _live_diff, _live_reasons = score_audio_candidate(
        target_title="On The Floor",
        target_artist="Jennifer Lopez, Pitbull",
        target_duration=284.9,
        candidate_title="On The Floor Live Concert Slowed Reverb Cover",
        candidate_uploader="Random Fan",
        candidate_duration=390.0,
    )
    assert studio_score >= 85
    assert studio_label == "Best match"
    assert studio_diff == 0.1
    assert "Studio Topic" in studio_reasons
    assert live_score < studio_score - 50


def test_build_search_query_and_overrides_schema() -> None:
    assert build_search_query("On The Floor", "Jennifer Lopez, Pitbull") == "Jennifer Lopez On The Floor official audio"
    assert build_search_query("On The Floor", "Jennifer Lopez", "custom query") == "custom query"

    req = CreateJobRequest(
        items=[
            BatchItemInput(
                index=1,
                url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                title="Custom Track",
                artist="Custom Artist",
                album="Custom Album",
                year="2020",
                thumbnail_url="https://image-cdn-ak.spotifycdn.com/image/ab67616d0000b273",
            )
        ],
        organization=OrganizationConfig(
            folder_template="by_collection",
            custom_thumbnail_url="https://image-cdn-ak.spotifycdn.com/image/ab67616d0000b273",
        ),
    )
    assert req.items[0].artist == "Custom Artist"
    assert req.organization.custom_thumbnail_url is not None


def test_spotify_api_match_and_preview_validation() -> None:
    settings = Settings(local_mode=False)
    app = create_app(settings)
    client = TestClient(app)

    fake_res = SpotifyMatchResponse(
        query="Jennifer Lopez On The Floor official audio",
        candidates=[
            SpotifyCandidate(
                id="abc123",
                url="https://www.youtube.com/watch?v=abc123",
                title="On The Floor",
                uploader="Jennifer Lopez - Topic",
                duration_seconds=285.0,
                score=97,
                match_label="Best match",
                duration_diff_seconds=0.1,
                reasons=["Exact title", "Artist match", "Studio Topic"],
            )
        ],
    )
    with patch("app.main.search_audio_candidates", return_value=fake_res):
        resp = client.post(
            "/api/spotify/match",
            json={"title": "On The Floor", "artist": "Jennifer Lopez", "duration_seconds": 284.9},
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["candidates"][0]["score"] == 97

    bad_preview = client.get("/api/spotify/preview", params={"url": "https://evil.example/mp3-preview/123"})
    assert bad_preview.status_code == 400


def test_probe_spotify_url_mocked_track() -> None:
    embed_html = _wrap_next_data(
        {
            "type": "track",
            "name": "On The Floor",
            "artists": [{"name": "Jennifer Lopez"}, {"name": "Pitbull"}],
            "duration": 284866,
            "releaseDate": {"isoString": "2011-04-29T00:00:00Z"},
            "visualIdentity": {
                "image": [{"url": "https://image-cdn-ak.spotifycdn.com/cover640", "maxWidth": 640}]
            },
            "audioPreview": {"url": "https://p.scdn.co/mp3-preview/abc123"},
        }
    ).encode("utf-8")
    og_html = b'<meta property="og:description" content="Jennifer Lopez \xc2\xb7 Love? \xc2\xb7 Song \xc2\xb7 2011" />'

    def fake_fetch(url: str, **_kwargs):
        if "/embed/" in url:
            return url, 200, {}, embed_html
        return url, 200, {}, og_html

    fake_match = SpotifyMatchResponse(
        query="Jennifer Lopez On The Floor official audio",
        candidates=[
            SpotifyCandidate(
                id="xyz",
                url="https://www.youtube.com/watch?v=xyz",
                title="On The Floor (Official Audio)",
                uploader="Jennifer Lopez - Topic",
                duration_seconds=285.0,
                score=98,
                match_label="Best match",
                duration_diff_seconds=0.1,
                reasons=["Exact title", "Artist match", "Studio Topic"],
            )
        ],
    )

    with (
        patch("app.spotify.fetch_safe_bytes_sync", side_effect=fake_fetch),
        patch("app.spotify._sync_search_candidates", return_value=fake_match),
    ):
        probe = probe_spotify_url(
            "https://open.spotify.com/track/3C0nOe05EIt1390bVABLyN",
            Settings(local_mode=False),
        )

    assert probe.source_type == "spotify_track"
    assert probe.suggested_metadata.album == "Love?"
    assert probe.suggested_metadata.year == "2011"
    assert probe.spotify_info is not None
    assert probe.spotify_info.tracks[0].candidates[0].score == 98
