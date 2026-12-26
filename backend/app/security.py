"""SSRF URL validation, filename sanitization, and path containment helpers."""

from __future__ import annotations

from contextlib import contextmanager
import ipaddress
import os
import re
import socket
import tempfile
from pathlib import Path, PurePosixPath
from typing import Iterator
from urllib.parse import urljoin, urlparse

import httpx


class UnsafeURLError(ValueError):
    """Raised when a URL fails scheme, hostname, or SSRF IP validation."""


class UnsafePathError(ValueError):
    """Raised when a resolved path escapes its allowed root directory."""


STREAM_CHUNK_BYTES = 262_144  # 256 KB high-throughput streaming chunk size


_WINDOWS_RESERVED = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}

_BLOCKED_HOST_SUFFIXES = (
    ".local",
    ".internal",
    ".localhost",
    ".home.arpa",
    ".lan",
)

_PRESET_TEMPLATES: dict[str, str] = {
    "flat": "{title}",
    "by_creator": "{uploader}/{title}",
    "by_collection": "{uploader}/{album}/{index} - {title}",
    "music_album": "{artist}/{album}/{track} - {title}",
    "podcast_episodes": "{uploader}/Episodes/{year} - {title}",
}


def _is_disallowed_ip(ip_str: str) -> bool:
    ip = ipaddress.ip_address(ip_str)
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_external_url(url: str) -> str:
    """Validate that *url* uses http/https and resolves only to public IP addresses."""
    cleaned = url.strip()
    if not cleaned or len(cleaned) > 2048:
        raise UnsafeURLError("URL must be between 1 and 2048 characters.")

    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https"):
        raise UnsafeURLError("Only http:// and https:// URLs are supported.")

    if parsed.username or parsed.password:
        raise UnsafeURLError("URLs with embedded credentials are not allowed.")

    hostname = (parsed.hostname or "").strip().lower()
    if not hostname:
        raise UnsafeURLError("URL is missing a valid hostname.")

    if hostname == "localhost" or any(hostname.endswith(s) for s in _BLOCKED_HOST_SUFFIXES):
        raise UnsafeURLError("Local or internal hostnames are blocked.")

    # Direct IP literal check first
    try:
        ip_literal = ipaddress.ip_address(hostname)
    except ValueError:
        ip_literal = None

    if ip_literal is not None:
        if _is_disallowed_ip(str(ip_literal)):
            raise UnsafeURLError("Private, loopback, or link-local IP addresses are blocked.")
        return cleaned

    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    try:
        addr_info = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeURLError(f"Could not resolve hostname '{hostname}'.") from exc

    if not addr_info:
        raise UnsafeURLError(f"No network addresses resolved for '{hostname}'.")

    for entry in addr_info:
        sockaddr = entry[4]
        ip_str = sockaddr[0]
        # Strip IPv6 scope id if present
        ip_clean = ip_str.split("%", 1)[0]
        if _is_disallowed_ip(ip_clean):
            raise UnsafeURLError("Target host resolves to a restricted network address.")

    return cleaned


def sanitize_segment(value: str | None, fallback: str = "untitled", max_len: int = 80) -> str:
    """Sanitize a single path segment or filename stem safely across OSes."""
    raw = (value or "").strip()
    # Replace path separators and control/invalid chars
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", raw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned or cleaned in (".", ".."):
        cleaned = fallback
    if cleaned.upper() in _WINDOWS_RESERVED:
        cleaned = f"_{cleaned}"
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip(" .")
    return cleaned or fallback


def resolve_template_string(template_or_preset: str) -> str:
    """Resolve a named preset or return the custom template string."""
    key = (template_or_preset or "by_creator").strip()
    return _PRESET_TEMPLATES.get(key, key)


def build_organized_relpath(
    template_or_preset: str,
    metadata: dict[str, str],
    ext: str,
) -> PurePosixPath:
    """Render a safe relative POSIX path inside the job output folder."""
    raw_template = resolve_template_string(template_or_preset)

    safe_tokens = {
        "title": sanitize_segment(metadata.get("title"), "untitled", 90),
        "uploader": sanitize_segment(metadata.get("uploader"), "Unknown Creator", 60),
        "artist": sanitize_segment(metadata.get("artist") or metadata.get("uploader"), "Unknown Artist", 60),
        "album": sanitize_segment(metadata.get("album"), "Singles", 60),
        "index": sanitize_segment(metadata.get("index"), "01", 12),
        "track": sanitize_segment(metadata.get("track") or metadata.get("index"), "01", 12),
        "year": sanitize_segment(metadata.get("year"), "Unknown Year", 8),
        "genre": sanitize_segment(metadata.get("genre"), "Media", 32),
    }

    rendered = raw_template
    for key, val in safe_tokens.items():
        rendered = rendered.replace(f"{{{key}}}", val)

    # Remove any unrecognized placeholders cleanly
    rendered = re.sub(r"\{[a-zA-Z0-9_]+\}", "", rendered)

    parts = [
        sanitize_segment(part, "item", 90)
        for part in rendered.replace("\\", "/").split("/")
        if part.strip() and part.strip() not in (".", "..")
    ]
    if not parts:
        parts = [safe_tokens["title"]]

    clean_ext = re.sub(r"[^a-zA-Z0-9]", "", ext.lower()) or "mp4"
    parts[-1] = f"{parts[-1]}.{clean_ext}"
    return PurePosixPath(*parts)


def safe_resolve_under(base_dir: Path, rel_path: str) -> Path:
    """Resolve *rel_path* strictly inside *base_dir*, preventing traversal."""
    root = base_dir.resolve()
    normalized = rel_path.replace("\\", "/").lstrip("/")
    if not normalized or ".." in PurePosixPath(normalized).parts:
        raise UnsafePathError("Invalid relative file path.")
    candidate = (root / normalized).resolve()
    if candidate == root or not candidate.is_relative_to(root):
        raise UnsafePathError("Path escapes job directory.")
    return candidate


_COOKIE_DOMAIN_FAMILIES: tuple[frozenset[str], ...] = (
    frozenset({"youtube.com", "youtu.be", "google.com", "googleusercontent.com", "googlevideo.com", "ytimg.com"}),
    frozenset({"x.com", "twitter.com", "twimg.com"}),
    frozenset({"instagram.com", "facebook.com", "fb.com", "fb.watch", "cdninstagram.com", "fbcdn.net", "meta.com"}),
    frozenset({"reddit.com", "redd.it", "redditmedia.com", "redditstatic.com"}),
    frozenset({"tiktok.com", "tiktokcdn.com", "tiktokv.com", "vm.tiktok.com"}),
    frozenset({"pinterest.com", "pin.it", "pinimg.com"}),
    frozenset({"vimeo.com", "vimeocdn.com"}),
    frozenset({"soundcloud.com", "sndcdn.com"}),
)

_SECOND_LEVEL_PUBLIC_SUFFIXES = frozenset({"co", "com", "net", "org", "gov", "edu", "ac"})


def _host_matches_domain(host: str, domain: str) -> bool:
    h = host.strip().lower().lstrip(".")
    d = domain.strip().lower().lstrip(".")
    return bool(h and d and (h == d or h.endswith(f".{d}")))


def _registrable_domain(hostname: str) -> str:
    parts = [p for p in hostname.strip().lower().strip(".").split(".") if p]
    if len(parts) <= 2:
        return ".".join(parts)
    if len(parts) >= 3 and len(parts[-1]) == 2 and parts[-2] in _SECOND_LEVEL_PUBLIC_SUFFIXES:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def allowed_cookie_domains_for_url(url: str) -> frozenset[str]:
    """Return allowed domain-family set so cross-domain auth cookies keep working safely."""
    hostname = (urlparse(url).hostname or "").strip().lower().rstrip(".")
    if not hostname:
        return frozenset()
    for family in _COOKIE_DOMAIN_FAMILIES:
        if any(_host_matches_domain(hostname, domain) for domain in family):
            return family
    base = _registrable_domain(hostname)
    return frozenset({base}) if base else frozenset({hostname})


def filter_cookies_for_url(cookies_txt: str | None, target_url: str | None) -> str | None:
    """Filter Netscape cookies.txt lines to the target URL's domain family.

    Preserves #HttpOnly_ entries (which Netscape format marks with a leading #).
    Returns None when no matching cookie lines remain.
    """
    cleaned = (cookies_txt or "").strip()
    if not cleaned:
        return None
    if not target_url:
        return cleaned

    allowed_domains = allowed_cookie_domains_for_url(target_url)
    if not allowed_domains:
        return None

    normalized = cleaned.replace("\r\n", "\n").replace("\r", "\n")
    kept_lines: list[str] = []
    matched_cookie_count = 0

    for line in normalized.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        is_http_only = stripped.startswith("#HttpOnly_")
        if stripped.startswith("#") and not is_http_only:
            continue
        inspect_line = stripped[len("#HttpOnly_") :] if is_http_only else stripped
        parts = inspect_line.split("\t")
        if len(parts) < 7:
            continue
        cookie_domain = parts[0].strip().lower().lstrip(".")
        if any(_host_matches_domain(cookie_domain, allowed) for allowed in allowed_domains):
            kept_lines.append(stripped)
            matched_cookie_count += 1

    if matched_cookie_count == 0:
        return None
    return "# Netscape HTTP Cookie File\n" + "\n".join(kept_lines) + "\n"


@contextmanager
def temporary_cookies_file(
    cookies_txt: str | None,
    *,
    target_url: str | None = None,
) -> Iterator[Path | None]:
    """Write Netscape cookies.txt to an ephemeral 0600 temp file and delete it in finally.

    When *target_url* is supplied, only cookies matching that URL's domain family
    are written. Returns None when empty or when no cookies match. Never logs or
    persists contents.
    """
    raw = (cookies_txt or "").strip()
    if not raw:
        yield None
        return

    if len(raw) > 524_288:
        raise ValueError("cookies.txt exceeds the 512 KB single-request limit.")

    cleaned = filter_cookies_for_url(raw, target_url) if target_url else raw
    if not cleaned:
        yield None
        return

    # Normalize CRLF -> LF so Netscape cookie parser accepts Windows uploads cleanly
    normalized = cleaned.replace("\r\n", "\n").replace("\r", "\n") + "\n"
    if not normalized.startswith("# Netscape HTTP Cookie File") and not normalized.startswith("# HTTP Cookie File"):
        # Prepend standard header when user pastes raw tab-separated Netscape cookie lines
        first_line = normalized.splitlines()[0] if normalized.splitlines() else ""
        if "\t" in first_line:
            normalized = "# Netscape HTTP Cookie File\n" + normalized

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            prefix="dl_ck_",
            suffix=".txt",
            delete=False,
        ) as fh:
            tmp_path = Path(fh.name)
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
            fh.write(normalized)
        yield tmp_path
    finally:
        if tmp_path is not None:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass


def fetch_safe_head_sync(
    url: str,
    *,
    timeout: float = 6.0,
    proxy: str | None = None,
    max_redirects: int = 4,
    headers: dict[str, str] | None = None,
) -> tuple[str, int, dict[str, str]]:
    """Follow up to *max_redirects* hops while validating every target against SSRF."""
    current = validate_external_url(url)
    req_headers = {"User-Agent": "Downlodly/1.0", **(headers or {})}

    with httpx.Client(
        timeout=timeout,
        follow_redirects=False,
        proxy=proxy,
        http2=True,
        limits=httpx.Limits(max_connections=30, max_keepalive_connections=15),
    ) as client:
        for _ in range(max_redirects + 1):
            resp = client.head(current, headers=req_headers)
            if resp.status_code in (405, 501):
                with client.stream("GET", current, headers=req_headers) as stream_resp:
                    if stream_resp.status_code in (301, 302, 303, 307, 308):
                        loc = stream_resp.headers.get("location")
                        if not loc:
                            return current, stream_resp.status_code, dict(stream_resp.headers)
                        current = validate_external_url(urljoin(current, loc))
                        continue
                    return current, stream_resp.status_code, dict(stream_resp.headers)

            if resp.status_code in (301, 302, 303, 307, 308):
                loc = resp.headers.get("location")
                if not loc:
                    return current, resp.status_code, dict(resp.headers)
                current = validate_external_url(urljoin(current, loc))
                continue

            return current, resp.status_code, dict(resp.headers)

    raise UnsafeURLError("Too many HTTP redirects.")


def fetch_safe_bytes_sync(
    url: str,
    *,
    max_bytes: int = 25 * 1024 * 1024,
    timeout: float = 12.0,
    proxy: str | None = None,
    max_redirects: int = 4,
    headers: dict[str, str] | None = None,
) -> tuple[str, int, dict[str, str], bytes]:
    """Download up to *max_bytes* in memory while enforcing SSRF checks on every redirect."""
    current = validate_external_url(url)
    req_headers = {"User-Agent": "Downlodly/1.0", **(headers or {})}

    with httpx.Client(
        timeout=timeout,
        follow_redirects=False,
        proxy=proxy,
        http2=True,
        limits=httpx.Limits(max_connections=30, max_keepalive_connections=15),
    ) as client:
        for _ in range(max_redirects + 1):
            with client.stream("GET", current, headers=req_headers) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    loc = resp.headers.get("location")
                    if not loc:
                        return current, resp.status_code, dict(resp.headers), b""
                    current = validate_external_url(urljoin(current, loc))
                    continue

                buf = bytearray()
                for chunk in resp.iter_bytes(STREAM_CHUNK_BYTES):
                    buf.extend(chunk)
                    if len(buf) > max_bytes:
                        raise ValueError("Remote media exceeds the 25 MB limit.")
                return current, resp.status_code, dict(resp.headers), bytes(buf)

    raise UnsafeURLError("Too many HTTP redirects.")


async def resolve_safe_redirect_async(
    url: str,
    client: httpx.AsyncClient,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    max_redirects: int = 4,
) -> tuple[str, httpx.Response]:
    """Resolve redirects manually with an async client, validating every hop."""
    current = validate_external_url(url)
    req_headers = {"User-Agent": "Downlodly/1.0", **(headers or {})}

    for _ in range(max_redirects + 1):
        req = client.build_request(method, current, headers=req_headers)
        resp = await client.send(req, stream=True)
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get("location")
            await resp.aclose()
            if not loc:
                raise UnsafeURLError("Redirect target is missing.")
            current = validate_external_url(urljoin(current, loc))
            continue
        return current, resp

    raise UnsafeURLError("Too many HTTP redirects.")
