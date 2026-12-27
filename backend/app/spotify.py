"""Public Spotify metadata extraction and open non-DRM audio matching.

Downlodly NEVER decrypts or bypasses Spotify DRM streams and does NOT scrape
third-party converter sites. For Spotify track, album, and playlist URLs, this
module reads publicly available embed metadata (title, artist, album, year,
duration, cover art, and optional 30s public preview URL) and searches open,
non-DRM audio sources via yt-dlp so users can confirm and tag a match.
"""

from __future__ import annotations

import asyncio
import html as html_lib
import json
import re
from typing import Any
from urllib.parse import urlparse

import yt_dlp

from app.config import Settings
from app.errors import ClassifiedMediaError
from app.models import (
    PlaylistEntryItem,
    ProbeResponse,
    SpotifyCandidate,
    SpotifyMatchResponse,
    SpotifyProbeInfo,
    SpotifyTrackInfo,
    SuggestedMetadata,
)
from app.security import UnsafeURLError, fetch_safe_bytes_sync, validate_external_url
from app.ytdlp_helpers import SanitizedYtdlpLogger, build_base_ydl_opts

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_SPOTIFY_HOSTS = ("open.spotify.com", "spotify.link", "spotify.app.link")
_SPOTIFY_SHORT_HOSTS = ("spotify.link", "spotify.app.link")
_SPOTIFY_PREVIEW_HOSTS = ("p.scdn.co",)

_SPOTIFY_PATH_RE = re.compile(
    r"^/(?:intl-[a-z]{2}(?:-[a-z]{2})?/)?(track|album|playlist|episode|show|artist|user)/([A-Za-z0-9]{10,32})/?$",
    re.IGNORECASE,
)
_NEXT_DATA_RE = re.compile(
    r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>',
    re.DOTALL | re.IGNORECASE,
)
_OG_TITLE_RE = re.compile(
    r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
_OG_IMAGE_RE = re.compile(
    r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']',
    re.IGNORECASE,
)
_OG_DESC_RE = re.compile(
    r'<meta[^>]+(?:property=["\']og:description["\'][^>]+content=["\']([^"\']+)["\']|'
    r'content=["\']([^"\']+)["\'][^>]+property=["\']og:description["\'])',
    re.IGNORECASE,
)

_NOISE_BRACKET_RE = re.compile(
    r"[\(\[\{]\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visualizer)|"
    r"lyric(?:s)?|audio|video|hd|4k|hq|mv|m/v|explicit|clean|remaster(?:ed)?(?:\s+\d{4})?|"
    r"feat\.?[^)\]\}]*|ft\.?[^)\]\}]*)\s*[\)\]\}]",
    re.IGNORECASE,
)
_TOKEN_RE = re.compile(r"[a-z0-9]+")

_STOPWORDS = frozenset({"the", "a", "an", "and", "of", "in", "on", "to", "for", "feat", "ft"})

_PENALTY_KEYWORDS: tuple[str, ...] = (
    "live",
    "concert",
    "karaoke",
    "cover",
    "nightcore",
    "slowed",
    "reverb",
    "sped up",
    "8d",
    "1 hour",
    "10 hour",
    "loop",
    "reaction",
    "tutorial",
    "piano",
    "instrumental",
    "acoustic",
    "remix",
    "mashup",
    "parody",
    "chipmunk",
)


class SpotifyResolveError(RuntimeError):
    """Structured error raised when resolving Spotify public metadata fails."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 422,
        title: str = "Spotify lookup failed",
        hint: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.title = title
        self.hint = hint

    def to_classified(self) -> ClassifiedMediaError:
        return ClassifiedMediaError(
            code=self.code,
            title=self.title,
            message=self.message,
            hint=self.hint,
            status_code=self.status_code,
        )


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(html_lib.unescape(value).replace("\xa0", " ").split()).strip()


def is_spotify_host(url: str) -> bool:
    """Return True if *url* points to a Spotify web or share host."""
    try:
        host = (urlparse(url).hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    return any(host == h or host.endswith(f".{h}") for h in _SPOTIFY_HOSTS)


def is_spotify_preview_url(url: str) -> bool:
    """Return True only for official public Spotify MP3 preview URLs."""
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    if parsed.scheme.lower() != "https":
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    if not any(host == h or host.endswith(f".{h}") for h in _SPOTIFY_PREVIEW_HOSTS):
        return False
    return parsed.path.startswith("/mp3-preview/")


def parse_spotify_url(url: str) -> tuple[str, str] | None:
    """Extract ``(kind, id)`` from a canonical ``open.spotify.com`` URL."""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    if not (host == "open.spotify.com" or host.endswith(".open.spotify.com")):
        return None
    match = _SPOTIFY_PATH_RE.match(parsed.path or "")
    if not match:
        return None
    kind = match.group(1).lower()
    entity_id = match.group(2)
    return kind, entity_id


def _pick_best_image(entity: dict[str, Any]) -> str | None:
    visual = entity.get("visualIdentity")
    best_url: str | None = None
    best_width = -1
    if isinstance(visual, dict):
        images = visual.get("image")
        if isinstance(images, list):
            for img in images:
                if not isinstance(img, dict):
                    continue
                raw_url = img.get("url")
                if not isinstance(raw_url, str) or not raw_url.startswith(("http://", "https://")):
                    continue
                width = int(img.get("maxWidth") or img.get("width") or 0)
                if width >= best_width:
                    best_width = width
                    best_url = raw_url
    if best_url:
        return best_url
    cover_art = entity.get("coverArt")
    if isinstance(cover_art, dict):
        sources = cover_art.get("sources")
        if isinstance(sources, list):
            for src in sources:
                if not isinstance(src, dict):
                    continue
                raw_url = src.get("url")
                if not isinstance(raw_url, str) or not raw_url.startswith(("http://", "https://")):
                    continue
                width = int(src.get("width") or 0)
                if width >= best_width:
                    best_width = width
                    best_url = raw_url
    return best_url


def _extract_year(entity: dict[str, Any]) -> str:
    rel = entity.get("releaseDate")
    if isinstance(rel, dict):
        iso = str(rel.get("isoString") or "")
        if len(iso) >= 4 and iso[:4].isdigit():
            return iso[:4]
    elif isinstance(rel, str) and len(rel) >= 4 and rel[:4].isdigit():
        return rel[:4]
    return ""


def _extract_preview_url(obj: dict[str, Any]) -> str | None:
    ap = obj.get("audioPreview")
    if isinstance(ap, dict):
        raw = ap.get("url")
        if isinstance(raw, str) and is_spotify_preview_url(raw):
            return raw
    return None


def _track_id_from_uri(uri: Any, fallback: str) -> str:
    if isinstance(uri, str) and ":" in uri:
        return uri.rsplit(":", 1)[-1] or fallback
    return fallback


def parse_embed_entity(
    page_html: str,
    kind: str,
    entity_id: str,
    canonical_url: str,
    *,
    max_tracks: int = 50,
) -> SpotifyProbeInfo:
    """Parse Spotify's public embed HTML ``__NEXT_DATA__`` payload into structured metadata."""
    match = _NEXT_DATA_RE.search(page_html)
    if not match:
        raise SpotifyResolveError(
            "SPOTIFY_METADATA_UNAVAILABLE",
            "Could not read public Spotify metadata for this link.",
            status_code=502,
            title="Spotify metadata unavailable",
            hint="Confirm the link is public (not a private playlist) and try again.",
        )

    try:
        payload = json.loads(match.group(1))
    except json.JSONDecodeError as exc:
        raise SpotifyResolveError(
            "SPOTIFY_METADATA_UNAVAILABLE",
            "Spotify returned unexpected metadata format.",
            status_code=502,
            title="Spotify metadata unavailable",
        ) from exc

    page_props = (payload.get("props") or {}).get("pageProps") or {}
    state = page_props.get("state")
    if not isinstance(state, dict):
        status = page_props.get("status")
        if status == 404:
            raise SpotifyResolveError(
                "SPOTIFY_NOT_FOUND",
                "This Spotify track, album, or playlist was not found or is private.",
                status_code=404,
                title="Spotify link not found",
                hint="Check that the link opens publicly in a browser without signing in.",
            )
        raise SpotifyResolveError(
            "SPOTIFY_METADATA_UNAVAILABLE",
            "Spotify did not return public metadata for this link.",
            status_code=502,
            title="Spotify metadata unavailable",
            hint="Private playlists and restricted regions cannot be read publicly.",
        )

    entity = ((state.get("data") or {}).get("entity")) or {}
    if not isinstance(entity, dict) or not entity:
        raise SpotifyResolveError(
            "SPOTIFY_METADATA_UNAVAILABLE",
            "Spotify returned an empty metadata payload.",
            status_code=502,
            title="Spotify metadata unavailable",
        )

    entity_title = _clean_text(entity.get("name") or entity.get("title")) or "Spotify Media"
    thumb_url = _pick_best_image(entity)
    year = _extract_year(entity)
    source_note = (
        "Reads public Spotify metadata only and matches an open, non-DRM audio source. "
        "Download only content you have rights to save."
    )

    if kind == "track":
        raw_artists = entity.get("artists")
        artist_names: list[str] = []
        if isinstance(raw_artists, list):
            for entry in raw_artists:
                if isinstance(entry, dict) and entry.get("name"):
                    cleaned_name = _clean_text(entry["name"])
                    if cleaned_name:
                        artist_names.append(cleaned_name)
        artist = ", ".join(artist_names) or _clean_text(entity.get("subtitle")) or "Unknown Artist"
        duration_ms = entity.get("duration")
        duration_seconds = round(float(duration_ms) / 1000.0, 2) if isinstance(duration_ms, (int, float)) and duration_ms > 0 else None
        preview_url = _extract_preview_url(entity)
        is_explicit = bool(entity.get("isExplicit"))

        track = SpotifyTrackInfo(
            index=1,
            id=entity_id,
            title=entity_title,
            artist=artist,
            album="Singles",
            year=year,
            duration_seconds=duration_seconds,
            thumbnail_url=thumb_url,
            spotify_url=canonical_url,
            preview_url=preview_url,
            is_explicit=is_explicit,
        )
        return SpotifyProbeInfo(
            kind="track",
            id=entity_id,
            title=entity_title,
            subtitle=artist,
            year=year,
            thumbnail_url=thumb_url,
            spotify_url=canonical_url,
            total_tracks=1,
            tracks=[track],
            source_note=source_note,
        )

    # Album or Playlist
    subtitle = _clean_text(entity.get("subtitle")) or ("Spotify Album" if kind == "album" else "Spotify Playlist")
    raw_tracks = entity.get("trackList") or []
    if not isinstance(raw_tracks, list) or not raw_tracks:
        raise SpotifyResolveError(
            "SPOTIFY_EMPTY_COLLECTION",
            "No public tracks were listed in this Spotify album or playlist.",
            status_code=422,
            title="No tracks found",
            hint="Confirm the playlist is public and contains playable tracks.",
        )

    total_tracks = len(raw_tracks)
    tracks: list[SpotifyTrackInfo] = []
    for idx, raw_track in enumerate(raw_tracks[:max_tracks], start=1):
        if not isinstance(raw_track, dict):
            continue
        t_title = _clean_text(raw_track.get("title") or raw_track.get("name"))
        if not t_title:
            continue
        t_artist = _clean_text(raw_track.get("subtitle")) or (subtitle if kind == "album" else "Unknown Artist")
        t_dur_ms = raw_track.get("duration")
        t_dur_sec = (
            round(float(t_dur_ms) / 1000.0, 2)
            if isinstance(t_dur_ms, (int, float)) and t_dur_ms > 0
            else None
        )
        t_id = _track_id_from_uri(raw_track.get("uri"), f"{entity_id}-{idx}")
        t_url = f"https://open.spotify.com/track/{t_id}" if ":" in str(raw_track.get("uri") or "") else canonical_url
        tracks.append(
            SpotifyTrackInfo(
                index=idx,
                id=t_id,
                title=t_title,
                artist=t_artist,
                album=entity_title,
                year=year,
                duration_seconds=t_dur_sec,
                thumbnail_url=thumb_url,
                spotify_url=t_url,
                preview_url=_extract_preview_url(raw_track),
                is_explicit=bool(raw_track.get("isExplicit")),
            )
        )

    if not tracks:
        raise SpotifyResolveError(
            "SPOTIFY_EMPTY_COLLECTION",
            "Could not extract any track entries from this Spotify link.",
            status_code=422,
            title="No tracks found",
        )

    return SpotifyProbeInfo(
        kind=kind,
        id=entity_id,
        title=entity_title,
        subtitle=subtitle,
        year=year,
        thumbnail_url=thumb_url,
        spotify_url=canonical_url,
        total_tracks=total_tracks,
        tracks=tracks,
        source_note=source_note,
    )


def _best_effort_og_metadata(page_html: str) -> tuple[str | None, str | None]:
    """Extract optional album/year hints from OpenGraph description on open.spotify.com pages."""
    desc_m = _OG_DESC_RE.search(page_html)
    if not desc_m:
        return None, None
    desc = _clean_text(desc_m.group(1) or desc_m.group(2))
    # Track format: "Artist · Album · Song · 2011"
    # Album format: "Artist · Album · 2012 · 18 songs"
    parts = [p.strip() for p in desc.split("·") if p.strip()]
    album: str | None = None
    year: str | None = None
    for part in parts:
        if re.fullmatch(r"\d{4}", part):
            year = part
            break
    if len(parts) >= 4 and parts[2].lower() == "song" and parts[1].lower() not in ("song", "album"):
        album = parts[1]
    return album, year


def _normalize_tokens(text: str) -> set[str]:
    stripped = _NOISE_BRACKET_RE.sub(" ", text.lower())
    tokens = set(_TOKEN_RE.findall(stripped))
    meaningful = {t for t in tokens if len(t) > 1 and t not in _STOPWORDS}
    return meaningful or tokens


def _normalize_phrase(text: str) -> str:
    stripped = _NOISE_BRACKET_RE.sub(" ", text.lower())
    return " ".join(_TOKEN_RE.findall(stripped))


def score_audio_candidate(
    *,
    target_title: str,
    target_artist: str,
    target_duration: float | None,
    candidate_title: str,
    candidate_uploader: str,
    candidate_duration: float | None,
) -> tuple[int, str, float | None, list[str]]:
    """Deterministically score a public audio candidate (0-100) against Spotify metadata."""
    score = 0.0
    reasons: list[str] = []

    target_title_tokens = _normalize_tokens(target_title)
    cand_title_tokens = _normalize_tokens(candidate_title)
    target_title_phrase = _normalize_phrase(target_title)
    cand_title_phrase = _normalize_phrase(candidate_title)

    # 1. Title similarity (up to 40 pts)
    if target_title_tokens and cand_title_tokens:
        overlap = len(target_title_tokens & cand_title_tokens) / len(target_title_tokens)
        score += overlap * 32.0
        if target_title_phrase and target_title_phrase in cand_title_phrase:
            score += 8.0
            reasons.append("Exact title")
        elif overlap >= 0.75:
            reasons.append("Title match")

    # 2. Artist similarity (up to 25 pts)
    artists = [a.strip() for a in target_artist.split(",") if a.strip()]
    primary_artist = artists[0] if artists else ""
    haystack = f"{candidate_uploader} {candidate_title}".lower()
    uploader_lower = candidate_uploader.lower()

    if primary_artist:
        primary_phrase = _normalize_phrase(primary_artist)
        primary_tokens = _normalize_tokens(primary_artist)
        if primary_phrase and (
            primary_phrase in _normalize_phrase(candidate_uploader)
            or primary_phrase in cand_title_phrase
        ):
            score += 25.0
            reasons.append("Artist match")
        elif primary_tokens:
            artist_overlap = len(primary_tokens & _normalize_tokens(haystack)) / len(primary_tokens)
            score += artist_overlap * 20.0
            if artist_overlap >= 0.75:
                reasons.append("Artist match")

    # 3. Duration accuracy (up to 25 pts, or penalty if wildly off)
    duration_diff: float | None = None
    if target_duration and target_duration > 0 and candidate_duration and candidate_duration > 0:
        duration_diff = round(candidate_duration - target_duration, 1)
        abs_diff = abs(duration_diff)
        if abs_diff <= 3.0:
            score += 25.0
            reasons.append("Exact duration")
        elif abs_diff <= 7.0:
            score += 18.0
            reasons.append("Close duration")
        elif abs_diff <= 15.0:
            score += 10.0
        elif abs_diff <= 30.0:
            score += 2.0
        elif abs_diff > 60.0:
            score -= 22.0
        elif abs_diff > 40.0:
            score -= 10.0

    # 4. Studio/official audio & artist channel bonuses
    cand_lower = candidate_title.lower()
    primary_artist_norm = _normalize_phrase(primary_artist) if primary_artist else ""
    uploader_norm = _normalize_phrase(candidate_uploader)
    if uploader_lower.endswith("- topic") or uploader_lower.endswith("– topic"):
        score += 14.0
        reasons.insert(0, "Studio Topic")
    elif primary_artist_norm and (
        uploader_norm == primary_artist_norm
        or uploader_norm == f"{primary_artist_norm} vevo"
        or uploader_norm.replace(" ", "") == f"{primary_artist_norm.replace(' ', '')}vevo"
    ):
        score += 11.0
        reasons.insert(0, "Artist channel")
    elif "official audio" in cand_lower:
        score += 9.0
        reasons.append("Official audio")
    elif "vevo" in uploader_lower:
        score += 6.0
        reasons.append("Official channel")
    elif "audio" in cand_lower and "video" not in cand_lower:
        score += 5.0
        reasons.append("Audio upload")
    elif "lyric" in cand_lower:
        score += 4.0
        reasons.append("Lyric audio")
    elif "official video" in cand_lower or "official music video" in cand_lower:
        score += 2.0

    # 5. Penalize non-studio variants unless the Spotify title explicitly asks for them
    target_lower = target_title.lower()
    penalty_hits = 0
    for kw in _PENALTY_KEYWORDS:
        if kw in cand_lower and kw not in target_lower:
            penalty_hits += 1
    if penalty_hits > 0:
        score -= min(36.0, penalty_hits * 18.0)

    final_score = int(max(0, min(100, round(score))))
    if final_score >= 75:
        label = "Best match"
    elif final_score >= 50:
        label = "Close match"
    else:
        label = "Alternate"

    # Keep top 3 concise, deduplicated reasons
    dedup_reasons: list[str] = []
    for r in reasons:
        if r not in dedup_reasons:
            dedup_reasons.append(r)
        if len(dedup_reasons) >= 3:
            break

    return final_score, label, duration_diff, dedup_reasons


def build_search_query(title: str, artist: str, custom_query: str | None = None) -> str:
    if custom_query and custom_query.strip():
        return custom_query.strip()
    primary_artist = artist.split(",", 1)[0].strip() if artist else ""
    parts = [p for p in (primary_artist, title.strip(), "official audio") if p]
    return " ".join(parts)


def _pick_entry_thumb(entry: dict[str, Any]) -> str | None:
    thumbs = entry.get("thumbnails")
    if isinstance(thumbs, list) and thumbs:
        for item in reversed(thumbs):
            if isinstance(item, dict) and isinstance(item.get("url"), str) and item["url"].startswith(("http://", "https://")):
                return item["url"]
    raw = entry.get("thumbnail")
    if isinstance(raw, str) and raw.startswith(("http://", "https://")):
        return raw
    return None


def _sync_search_candidates(
    *,
    title: str,
    artist: str,
    duration_seconds: float | None,
    settings: Settings,
    custom_query: str | None = None,
    limit: int = 5,
    proxy: str | None = None,
) -> SpotifyMatchResponse:
    query = build_search_query(title, artist, custom_query)
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    fetch_count = max(limit + 3, 7)

    active_logger = SanitizedYtdlpLogger(
        settings.upstream_proxies_list,
        abort_on_explicit_block=False,
    )
    opts: dict[str, Any] = {
        **build_base_ydl_opts(
            settings,
            fallback_clients=False,
            logger=active_logger,
            proxy_url=selected_proxy,
        ),
        "skip_download": True,
        "extract_flat": "in_playlist",
        "noplaylist": True,
        "socket_timeout": 8,
        "retries": 1,
        "extractor_retries": 0,
        "ignoreerrors": True,
        "quiet": True,
        "no_warnings": True,
    }

    with yt_dlp.YoutubeDL(opts) as ydl:
        result = ydl.extract_info(f"ytsearch{fetch_count}:{query}", download=False)

    raw_entries = (result or {}).get("entries") if isinstance(result, dict) else []
    if not isinstance(raw_entries, list):
        raw_entries = []

    scored: list[SpotifyCandidate] = []
    seen_ids: set[str] = set()
    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        if entry.get("has_drm") or entry.get("drm") or entry.get("is_live"):
            continue
        entry_id = str(entry.get("id") or "").strip()
        if not entry_id or entry_id in seen_ids:
            continue
        entry_url = str(entry.get("webpage_url") or entry.get("url") or "").strip()
        if not entry_url.startswith(("http://", "https://")):
            entry_url = f"https://www.youtube.com/watch?v={entry_id}"
        if not entry_url.startswith(("http://", "https://")):
            continue
        seen_ids.add(entry_id)

        cand_title = _clean_text(entry.get("title")) or "Untitled Audio"
        cand_uploader = _clean_text(entry.get("uploader") or entry.get("channel") or "YouTube")
        cand_dur_raw = entry.get("duration")
        cand_dur = float(cand_dur_raw) if isinstance(cand_dur_raw, (int, float)) and cand_dur_raw > 0 else None

        score, label, diff, reasons = score_audio_candidate(
            target_title=title,
            target_artist=artist,
            target_duration=duration_seconds,
            candidate_title=cand_title,
            candidate_uploader=cand_uploader,
            candidate_duration=cand_dur,
        )
        scored.append(
            SpotifyCandidate(
                id=entry_id,
                url=entry_url,
                title=cand_title,
                uploader=cand_uploader,
                duration_seconds=cand_dur,
                thumbnail_url=_pick_entry_thumb(entry),
                score=score,
                match_label=label,
                duration_diff_seconds=diff,
                reasons=reasons,
            )
        )

    scored.sort(
        key=lambda c: (
            -c.score,
            abs(c.duration_diff_seconds) if c.duration_diff_seconds is not None else 9999.0,
        )
    )
    return SpotifyMatchResponse(query=query, candidates=scored[:limit])


async def search_audio_candidates(
    *,
    title: str,
    artist: str,
    duration_seconds: float | None,
    settings: Settings,
    custom_query: str | None = None,
    limit: int = 5,
    proxy: str | None = None,
) -> SpotifyMatchResponse:
    """Asynchronously search and rank open non-DRM audio matches for a Spotify track."""
    return await asyncio.wait_for(
        asyncio.to_thread(
            _sync_search_candidates,
            title=title,
            artist=artist,
            duration_seconds=duration_seconds,
            settings=settings,
            custom_query=custom_query,
            limit=limit,
            proxy=proxy,
        ),
        timeout=22.0,
    )


def _resolve_spotify_target(
    url: str,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> tuple[str, str, str]:
    """Return ``(kind, entity_id, canonical_url)`` resolving short share links safely."""
    current_url = validate_external_url(url)
    host = (urlparse(current_url).hostname or "").lower().rstrip(".")
    if any(host == h or host.endswith(f".{h}") for h in _SPOTIFY_SHORT_HOSTS):
        try:
            final_url, _status, _headers, _data = fetch_safe_bytes_sync(
                current_url,
                max_bytes=64 * 1024,
                timeout=10.0,
                proxy=proxy,
                max_redirects=6,
                headers={"User-Agent": _BROWSER_UA},
            )
            current_url = final_url
        except UnsafeURLError:
            raise
        except Exception as exc:
            raise SpotifyResolveError(
                "SPOTIFY_SHORTLINK_FAILED",
                "Could not resolve this Spotify share link.",
                status_code=502,
                title="Could not resolve Spotify link",
                hint="Open the link in Spotify and copy the full open.spotify.com URL.",
            ) from exc

    parsed = parse_spotify_url(current_url)
    if parsed is None:
        raise SpotifyResolveError(
            "SPOTIFY_UNSUPPORTED_URL",
            "Only public Spotify track, album, and playlist links are supported.",
            status_code=422,
            title="Unsupported Spotify link",
            hint="Paste an open.spotify.com/track, /album, or /playlist URL.",
        )

    kind, entity_id = parsed
    if kind not in ("track", "album", "playlist"):
        raise SpotifyResolveError(
            "SPOTIFY_UNSUPPORTED_URL",
            f"Spotify {kind} links are not supported yet.",
            status_code=422,
            title="Unsupported Spotify link",
            hint="Paste a Spotify track, album, or playlist URL.",
        )

    canonical = f"https://open.spotify.com/{kind}/{entity_id}"
    return kind, entity_id, canonical


def probe_spotify_url(
    url: str,
    settings: Settings,
    *,
    proxy: str | None = None,
) -> ProbeResponse:
    """Resolve public Spotify metadata (and auto-search matches for single tracks)."""
    selected_proxy = proxy if proxy is not None else settings.pick_upstream_proxy()
    kind, entity_id, canonical_url = _resolve_spotify_target(
        url, settings, proxy=selected_proxy
    )

    embed_url = f"https://open.spotify.com/embed/{kind}/{entity_id}"
    try:
        _final, status, _headers, body = fetch_safe_bytes_sync(
            embed_url,
            max_bytes=2 * 1024 * 1024,
            timeout=12.0,
            proxy=selected_proxy,
            max_redirects=4,
            headers={
                "User-Agent": _BROWSER_UA,
                "Accept": "text/html,application/xhtml+xml",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
    except UnsafeURLError:
        raise
    except Exception as exc:
        raise SpotifyResolveError(
            "SPOTIFY_NETWORK_ERROR",
            "Could not reach Spotify to read public track metadata.",
            status_code=502,
            title="Spotify lookup failed",
            hint="Check your connection and try again in a moment.",
        ) from exc

    if status == 404:
        raise SpotifyResolveError(
            "SPOTIFY_NOT_FOUND",
            "This Spotify track, album, or playlist was not found or is private.",
            status_code=404,
            title="Spotify link not found",
            hint="Confirm the link opens publicly in a browser without signing in.",
        )
    if status != 200 or not body:
        raise SpotifyResolveError(
            "SPOTIFY_METADATA_UNAVAILABLE",
            f"Spotify returned HTTP {status} while loading public metadata.",
            status_code=502,
            title="Spotify metadata unavailable",
        )

    page_html = body.decode("utf-8", errors="replace")
    spotify_info = parse_embed_entity(
        page_html,
        kind,
        entity_id,
        canonical_url,
        max_tracks=settings.max_playlist_items,
    )

    # Best-effort album/year enrichment from public OpenGraph metadata (never fails the probe).
    if kind in ("track", "album") and spotify_info.tracks:
        try:
            _t_final, t_status, _t_headers, t_body = fetch_safe_bytes_sync(
                canonical_url,
                max_bytes=512 * 1024,
                timeout=6.0,
                proxy=selected_proxy,
                max_redirects=4,
                headers={
                    "User-Agent": "Mozilla/5.0 (compatible; DownlodlyBot/1.0)",
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            if t_status == 200 and t_body:
                og_album, og_year = _best_effort_og_metadata(
                    t_body.decode("utf-8", errors="replace")
                )
                if kind == "track" and og_album:
                    spotify_info.tracks[0].album = og_album
                if og_year and not spotify_info.year:
                    spotify_info.year = og_year
                    for t in spotify_info.tracks:
                        if not t.year:
                            t.year = og_year
        except Exception:
            pass

    if kind == "track" and spotify_info.tracks:
        # Automatically fetch top open non-DRM audio matches for single tracks!
        track = spotify_info.tracks[0]
        try:
            match_res = _sync_search_candidates(
                title=track.title,
                artist=track.artist,
                duration_seconds=track.duration_seconds,
                settings=settings,
                limit=5,
                proxy=selected_proxy,
            )
            track.candidates = match_res.candidates
        except Exception:
            # Leave candidates empty so the UI lets the user retry / enter a custom query
            track.candidates = []

        return ProbeResponse(
            source_type="spotify_track",
            url=canonical_url,
            webpage_url=canonical_url,
            extractor="SpotifyMetadata",
            title=track.title,
            uploader=track.artist,
            duration_seconds=track.duration_seconds,
            thumbnail_url=track.thumbnail_url,
            image_info=None,
            is_live=False,
            has_subtitles=False,
            formats=[],
            entries=[],
            suggested_metadata=SuggestedMetadata(
                title=track.title,
                artist=track.artist,
                album=track.album,
                year=track.year,
                genre="Music",
            ),
            spotify_info=spotify_info,
        )

    # Album / Playlist collection
    entries = [
        PlaylistEntryItem(
            index=t.index,
            id=t.id,
            title=t.title,
            url=t.spotify_url,
            duration_seconds=t.duration_seconds,
            thumbnail_url=t.thumbnail_url,
            uploader=t.artist,
        )
        for t in spotify_info.tracks
    ]
    return ProbeResponse(
        source_type="spotify_collection",
        url=canonical_url,
        webpage_url=canonical_url,
        extractor="SpotifyMetadata",
        title=spotify_info.title,
        uploader=spotify_info.subtitle,
        duration_seconds=None,
        thumbnail_url=spotify_info.thumbnail_url,
        image_info=None,
        is_live=False,
        has_subtitles=False,
        formats=[],
        entries=entries,
        suggested_metadata=SuggestedMetadata(
            title=spotify_info.title,
            artist=spotify_info.subtitle,
            album=spotify_info.title,
            year=spotify_info.year,
            genre="Music",
        ),
        spotify_info=spotify_info,
    )
