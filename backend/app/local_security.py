"""Loopback security gates, PNA/LNA CORS, pairing tokens, and download tickets."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import ipaddress
import json
import os
from pathlib import Path
import secrets
import threading
import time
from urllib.parse import urlparse

from fastapi import Request

PROTOCOL_VERSION = 1
DEFAULT_TICKET_TTL_SECONDS = 300
DEFAULT_ALLOWED_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
CORS_ALLOW_METHODS = "GET, HEAD, POST, DELETE, OPTIONS"
CORS_ALLOW_HEADERS = "Content-Type, Accept, Range, Authorization, X-Helper-Token, X-Job-Token"
CORS_EXPOSE_HEADERS = "Content-Disposition, Content-Length, Accept-Ranges, Content-Range, X-Helper-Version"


def normalize_origin(origin: str | None) -> str | None:
    """Normalize an HTTP(S) Origin header to scheme://host[:non-default-port]."""
    if not origin:
        return None
    raw = origin.strip()
    if not raw or raw.lower() == "null":
        return None
    parsed = urlparse(raw)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if not parsed.hostname or parsed.username or parsed.password:
        return None
    if parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment:
        return None
    host = parsed.hostname.lower()
    try:
        ip = ipaddress.ip_address(host)
        if ip.version == 6:
            host = f"[{host}]"
    except ValueError:
        pass
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


def is_allowed_origin(origin: str | None, allowed_origins: set[str] | frozenset[str] | list[str]) -> bool:
    """Return True strictly when *origin* exactly matches an entry in *allowed_origins*."""
    normalized = normalize_origin(origin)
    if not normalized:
        return False
    allowed_normalized = {
        norm for entry in allowed_origins if (norm := normalize_origin(entry)) is not None
    }
    return normalized in allowed_normalized


def _parse_host_header(host_header: str) -> tuple[str, int | None] | None:
    raw = host_header.strip()
    if not raw or any(ch.isspace() or ch in "/\\@?#%" for ch in raw):
        return None
    if raw.startswith("["):
        end = raw.find("]")
        if end == -1:
            return None
        hostname = raw[1:end].lower()
        remainder = raw[end + 1 :]
        if not remainder:
            return hostname, None
        if not remainder.startswith(":") or not remainder[1:].isdigit():
            return None
        port = int(remainder[1:])
        if not (1 <= port <= 65535):
            return None
        return hostname, port
    if raw.count(":") > 1:
        return None
    if ":" in raw:
        host_part, port_part = raw.split(":", 1)
        if not port_part.isdigit():
            return None
        port = int(port_part)
        if not (1 <= port <= 65535):
            return None
        hostname = host_part.lower()
    else:
        hostname = raw.lower()
        port = None
    if not hostname:
        return None
    return hostname, port


def is_allowed_host_header(
    host_header: str | None,
    *,
    allowed_hosts: frozenset[str] = DEFAULT_ALLOWED_LOCAL_HOSTS,
    expected_port: int | None = None,
) -> bool:
    """Validate HTTP Host header strictly to prevent DNS rebinding attacks."""
    if not host_header:
        return False
    parsed = _parse_host_header(host_header)
    if parsed is None:
        return False
    hostname, port = parsed
    if hostname not in allowed_hosts:
        return False
    if expected_port is not None and port is not None and port != expected_port:
        return False
    return True


def build_local_cors_headers(
    origin: str | None,
    allowed_origins: set[str] | frozenset[str] | list[str],
    *,
    request_private_network: str | None = None,
    preflight: bool = False,
    helper_version: str | None = None,
) -> dict[str, str]:
    """Build strict exact-origin CORS and Chrome PNA/LNA headers."""
    headers: dict[str, str] = {
        "Vary": "Origin, Access-Control-Request-Private-Network",
    }
    if helper_version:
        headers["X-Helper-Version"] = helper_version
    normalized = normalize_origin(origin)
    if normalized and is_allowed_origin(normalized, allowed_origins):
        headers["Access-Control-Allow-Origin"] = normalized
        headers["Access-Control-Expose-Headers"] = CORS_EXPOSE_HEADERS
        if preflight:
            headers["Access-Control-Allow-Methods"] = CORS_ALLOW_METHODS
            headers["Access-Control-Allow-Headers"] = CORS_ALLOW_HEADERS
            headers["Access-Control-Max-Age"] = "600"
        if (request_private_network or "").strip().lower() == "true":
            headers["Access-Control-Allow-Private-Network"] = "true"
    return headers


def extract_pairing_token(request: Request) -> str | None:
    """Extract local helper pairing token from Authorization Bearer or X-Helper-Token."""
    auth_header = request.headers.get("authorization", "")
    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
        if token:
            return token
    helper_header = request.headers.get("x-helper-token", "").strip()
    if helper_header:
        return helper_header
    return None


def verify_pairing_token(provided: str | None, expected: str | None) -> bool:
    """Constant-time verification of the local helper pairing token."""
    if not provided or not expected:
        return False
    return hmac.compare_digest(provided.strip(), expected.strip())


def default_local_config_path() -> Path:
    """Return OS-appropriate user config file path for helper pairing settings."""
    if os.name == "nt":
        base = os.getenv("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "dl" / "config.json"
    xdg = os.getenv("XDG_CONFIG_HOME")
    base_dir = Path(xdg) if xdg else Path.home() / ".config"
    return base_dir / "downlodly" / "config.json"


def _write_json_private(path: Path, data: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    os.replace(tmp_path, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def load_or_create_pairing_token(config_path: Path | None = None) -> str:
    """Load persisted pairing token or generate and store a new 256-bit token."""
    target = config_path or default_local_config_path()
    if target.is_file():
        try:
            raw = json.loads(target.read_text(encoding="utf-8"))
            existing = str(raw.get("pairing_token") or "").strip()
            if len(existing) >= 32:
                return existing
        except Exception:
            pass
    token = secrets.token_urlsafe(32)
    payload: dict[str, object] = {}
    if target.is_file():
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                payload = loaded
        except Exception:
            payload = {}
    payload["pairing_token"] = token
    _write_json_private(target, payload)
    return token


def rotate_pairing_token(config_path: Path | None = None) -> str:
    """Generate and persist a fresh 256-bit pairing token, invalidating the old one."""
    target = config_path or default_local_config_path()
    token = secrets.token_urlsafe(32)
    payload: dict[str, object] = {}
    if target.is_file():
        try:
            loaded = json.loads(target.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                payload = loaded
        except Exception:
            payload = {}
    payload["pairing_token"] = token
    _write_json_private(target, payload)
    return token


class DownloadTicketStore:
    """In-memory multi-request download tickets supporting HEAD and 206 Range retries.

    Tickets stay valid for their full TTL (default 5 minutes) so browser download
    managers issuing HEAD probes and resumed Range chunks never hit premature 410s.
    Only SHA-256 digests are retained in memory.
    """

    def __init__(self, default_ttl_seconds: int = DEFAULT_TICKET_TTL_SECONDS) -> None:
        self._default_ttl = max(30, int(default_ttl_seconds))
        self._lock = threading.Lock()
        self._tickets: dict[str, tuple[str, float]] = {}

    def issue(self, job_id: str, ttl_seconds: int | None = None) -> tuple[str, datetime]:
        ttl = max(30, int(ttl_seconds if ttl_seconds is not None else self._default_ttl))
        raw_ticket = secrets.token_urlsafe(32)
        digest = hashlib.sha256(raw_ticket.encode("utf-8")).hexdigest()
        expires_mono = time.monotonic() + ttl
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl)
        with self._lock:
            self._purge_expired_locked()
            self._tickets[digest] = (job_id, expires_mono)
        return raw_ticket, expires_at

    def verify(self, job_id: str, ticket: str | None) -> bool:
        if not ticket or not job_id:
            return False
        provided_digest = hashlib.sha256(ticket.strip().encode("utf-8")).hexdigest()
        now_mono = time.monotonic()
        with self._lock:
            self._purge_expired_locked(now_mono)
            entry = self._tickets.get(provided_digest)
            if entry is None:
                return False
            bound_job_id, expires_mono = entry
            if now_mono >= expires_mono:
                self._tickets.pop(provided_digest, None)
                return False
            return hmac.compare_digest(bound_job_id, job_id)

    def revoke_job(self, job_id: str) -> int:
        with self._lock:
            to_delete = [digest for digest, (jid, _) in self._tickets.items() if jid == job_id]
            for digest in to_delete:
                self._tickets.pop(digest, None)
            return len(to_delete)

    def cleanup_expired(self) -> int:
        with self._lock:
            return self._purge_expired_locked()

    def _purge_expired_locked(self, now_mono: float | None = None) -> int:
        ref = time.monotonic() if now_mono is None else now_mono
        stale = [digest for digest, (_, exp) in self._tickets.items() if ref >= exp]
        for digest in stale:
            self._tickets.pop(digest, None)
        return len(stale)
