"""Structured error classification for upstream media probing and downloads."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ClassifiedMediaError:
    """User-safe, actionable error metadata mapped from upstream extractor failures."""

    code: str
    title: str
    message: str
    hint: str | None = None
    status_code: int = 422
    can_retry_with_cookies: bool = False
    can_retry_locally: bool = False


def classify_media_error(raw_error: Exception | str, context: str = "inspect") -> ClassifiedMediaError:
    """Map raw yt-dlp / extractor errors into clean, structured consumer-friendly errors.

    Never returns raw CLI flags, truncated stderr fragments, or internal paths.
    """
    raw_text = str(raw_error or "").strip()
    lowered = raw_text.lower()

    # 1. Cloud IP bot-check / rate-limiting (e.g. YouTube "Sign in to confirm you're not a bot")
    bot_markers = (
        "confirm you're not a bot",
        "confirm you\u2019re not a bot",
        "confirm you are not a bot",
        "not a bot",
        "http error 429",
        "too many requests",
        "rate limit",
        "rate-limit",
        "captcha",
        "detected unusual traffic",
    )
    if any(marker in lowered for marker in bot_markers):
        return ClassifiedMediaError(
            code="CLOUD_IP_BOT_CHECK",
            title="Cloud server IP flagged for bot verification",
            message=(
                "The media host temporarily challenged this shared cloud server IP with an anti-bot verification prompt. "
                "Your URL is valid, and nothing was downloaded."
            ),
            hint=(
                "Attach a temporary session cookies.txt file for this single request, or switch to a local worker in Settings."
            ),
            status_code=429,
            can_retry_with_cookies=True,
            can_retry_locally=True,
        )

    # 2. DRM / encrypted licensing
    drm_markers = (
        "drm",
        "widevine",
        "fairplay",
        "playready",
        "encrypted licensing",
        "this video is protected",
    )
    if any(marker in lowered for marker in drm_markers):
        return ClassifiedMediaError(
            code="DRM_PROTECTED",
            title="DRM-protected stream is not supported",
            message=(
                "This stream uses encrypted Digital Rights Management (DRM). "
                "Downlodly only processes open, non-DRM media streams."
            ),
            hint="Choose an unencrypted public video, open HLS (.m3u8) feed, or Creative Commons source.",
            status_code=422,
            can_retry_with_cookies=False,
            can_retry_locally=False,
        )

    # 3. Private / login-gated / age-restricted content where cookies may help
    auth_markers = (
        "private video",
        "members-only",
        "members only",
        "login required",
        "sign in to view",
        "sign in if you've been granted access",
        "following this account",
        "age-restricted",
        "confirm your age",
        "cookies are needed",
        "http error 403",
        "403 forbidden",
    )
    if any(marker in lowered for marker in auth_markers):
        return ClassifiedMediaError(
            code="UNSUPPORTED_OR_PRIVATE",
            title="Sign-in or access permission required",
            message=(
                "This media item is restricted, private, or requires an authenticated session before the source will serve stream formats."
            ),
            hint=(
                "If you have lawful access to this item, attach a temporary Netscape cookies.txt or run via a local worker in Settings."
            ),
            status_code=422,
            can_retry_with_cookies=True,
            can_retry_locally=True,
        )

    # 4. Upstream timeouts / network resets
    timeout_markers = (
        "timed out",
        "timeout",
        "read operation timed out",
        "connection reset",
        "connection refused",
        "temporary failure in name resolution",
        "ssl:",
    )
    if any(marker in lowered for marker in timeout_markers):
        return ClassifiedMediaError(
            code="UPSTREAM_TIMEOUT",
            title="Source timed out while responding",
            message=(
                "The upstream media host did not respond in time while inspecting stream metadata."
            ),
            hint="Verify the stream URL is reachable and retry in a few seconds.",
            status_code=504,
            can_retry_with_cookies=False,
            can_retry_locally=True,
        )

    # 5. Geo-blocked, broken, removed, or unsupported URL
    unavailable_markers = (
        "unsupported url",
        "video unavailable",
        "unavailable",
        "not available in your country",
        "geo",
        "has been removed",
        "no video formats found",
        "requested format is not available",
        "http error 404",
        "404 not found",
        "unable to extract",
        "no media metadata",
        "truncated",
    )
    if any(marker in lowered for marker in unavailable_markers):
        return ClassifiedMediaError(
            code="UNSUPPORTED_OR_PRIVATE",
            title="Media unavailable or unsupported link",
            message=(
                "Downlodly could not find a playable public stream at this link. "
                "The item may be removed, geo-restricted, private, or use an unsupported page format."
            ),
            hint="Confirm the link opens publicly in a browser, or try a direct .mp4 / .m3u8 media URL.",
            status_code=422,
            can_retry_with_cookies=False,
            can_retry_locally=True,
        )

    action_word = "download" if context == "download" else "inspect"
    return ClassifiedMediaError(
        code="UNSUPPORTED_OR_PRIVATE",
        title=f"Unable to {action_word} media link",
        message=(
            "The upstream host declined or failed to return valid stream metadata for this URL."
        ),
        hint="Double-check the URL, attach temporary session cookies if required, or test with one of the sample streams.",
        status_code=422,
        can_retry_with_cookies=True,
        can_retry_locally=True,
    )
