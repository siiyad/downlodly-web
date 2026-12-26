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


def classify_media_error(
    raw_error: Exception | str,
    context: str = "inspect",
    *,
    local_mode: bool = False,
) -> ClassifiedMediaError:
    """Map raw extractor errors into clean, structured consumer-friendly errors.

    Never returns raw CLI flags, truncated stderr fragments, or internal paths.
    """
    raw_text = str(raw_error or "").strip()
    lowered = raw_text.lower()

    # 1. Cloud datacenter IP block / bot-check / login wall (e.g. YouTube, Instagram)
    cloud_block_markers = (
        "failed to extract any player response",
        "unable to extract initial player response",
        "confirm you're not a bot",
        "confirm you\u2019re not a bot",
        "confirm you are not a bot",
        "not a bot",
        "sign in to confirm",
        "http error 429",
        "too many requests",
        "rate limit",
        "rate-limit",
        "captcha",
        "detected unusual traffic",
        "http error 403",
        "403 forbidden",
        "login required",
        "sign in to view",
        "sign in if you've been granted access",
        "following this account",
        "cookies are needed",
        "empty media response",
        "redirected to login",
        "checkpoint_required",
        "not granting access",
        "restricted profile",
    )
    if any(marker in lowered for marker in cloud_block_markers):
        if local_mode:
            return ClassifiedMediaError(
                code="CLOUD_HOST_RESTRICTED",
                title="Platform requires sign-in or rate-limited this connection",
                message=(
                    "This platform requires an authenticated session or temporarily rate-limited automated requests "
                    "from your current connection. Your link is valid, and nothing was downloaded."
                ),
                hint="Wait briefly and retry, or provide domain-scoped cookies.txt in your local helper.",
                status_code=422,
            )
        return ClassifiedMediaError(
            code="CLOUD_HOST_RESTRICTED",
            title="Platform requires sign-in or blocks cloud servers",
            message=(
                "This platform requires an authenticated session or blocks automated requests from cloud hosting servers. "
                "Your link is valid, and nothing was downloaded."
            ),
            hint="Open direct links (.m3u8, .mp4, audio, images) work online, while login-walled links require local access.",
            status_code=422,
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
            hint="Choose an unencrypted public video or open HLS (.m3u8) feed.",
            status_code=422,
        )

    # 3. Private / members-only / age-restricted content
    auth_markers = (
        "private video",
        "members-only",
        "members only",
        "age-restricted",
        "confirm your age",
    )
    if any(marker in lowered for marker in auth_markers):
        return ClassifiedMediaError(
            code="UNSUPPORTED_OR_PRIVATE",
            title="Sign-in or access permission required",
            message=(
                "This media item is restricted, private, or requires authentication before the source will serve stream formats."
            ),
            hint="Downlodly only processes publicly accessible, non-DRM media links.",
            status_code=422,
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
            hint="Confirm the link opens publicly in a browser, or use a direct .mp4 / .m3u8 media URL.",
            status_code=422,
        )

    action_word = "download" if context == "download" else "inspect"
    return ClassifiedMediaError(
        code="UNSUPPORTED_OR_PRIVATE",
        title=f"Unable to {action_word} media link",
        message=(
            "The upstream host declined or failed to return valid stream metadata for this URL."
        ),
        hint="Double-check that the link is complete and publicly accessible.",
        status_code=422,
    )
