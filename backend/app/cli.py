"""CLI entrypoint for the Downlodly local loopback helper (`downlodly-helper`)."""

from __future__ import annotations

import argparse
import importlib.metadata
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
from typing import Any, Callable, Sequence
import webbrowser

import httpx
import uvicorn

from app.config import Settings
from app.local_security import (
    PROTOCOL_VERSION,
    default_local_config_path,
    load_or_create_pairing_token,
    normalize_origin,
    rotate_pairing_token,
)
from app.main import create_app
from app.ytdlp_helpers import resolve_binary

STRICT_BIND_HOST = "127.0.0.1"
DEFAULT_HELPER_PORT = 17860
DEFAULT_ALLOWED_ORIGINS = ("https://downlodly.vercel.app",)
DEV_ALLOWED_ORIGIN = "http://localhost:3000"
DEFAULT_POT_PING_URL = "http://127.0.0.1:4416/ping"

SUPPORTED_BROWSERS = ("firefox", "chrome", "chromium", "edge", "brave", "safari", "opera", "vivaldi")
WINDOWS_ABE_BROWSERS = frozenset({"chrome", "chromium", "edge", "brave"})
ABE_WARNING_TEXT = (
    "Windows note: Chrome, Edge, and Brave (127+) use App-Bound Encryption (ABE), "
    "so --cookies-from-browser cannot decrypt them on Windows. "
    "Use Firefox (--cookies-from-browser firefox) or export cookies.txt locally."
)


def validate_bind_host(host: str) -> str:
    """Strictly allow binding only to IPv4 loopback (127.0.0.1)."""
    if host != STRICT_BIND_HOST:
        raise ValueError(
            f"Refusing to bind local helper to '{host}'. Only {STRICT_BIND_HOST} is permitted."
        )
    return host


def validate_port(port: int) -> int:
    if not (1 <= int(port) <= 65535):
        raise ValueError(f"Port must be between 1 and 65535 (got {port}).")
    return int(port)


def validate_browser_name(browser: str | None) -> str | None:
    if browser is None:
        return None
    cleaned = browser.strip().lower()
    if not cleaned:
        return None
    if cleaned not in SUPPORTED_BROWSERS:
        choices = ", ".join(SUPPORTED_BROWSERS)
        raise ValueError(f"Unsupported browser '{browser}'. Choose one of: {choices}.")
    return cleaned


def resolve_allowed_origins(origins: Sequence[str] | None, *, dev: bool = False) -> list[str]:
    """Validate exact HTTP(S) origin allowlist without wildcards."""
    raw_list = list(origins) if origins else list(DEFAULT_ALLOWED_ORIGINS)
    resolved: list[str] = []
    seen: set[str] = set()

    for raw in raw_list:
        candidate = (raw or "").strip()
        if not candidate:
            continue
        if "*" in candidate:
            raise ValueError(f"Wildcard origins are not allowed in local helper mode: '{candidate}'.")
        normalized = normalize_origin(candidate)
        if not normalized:
            raise ValueError(f"Invalid origin URL: '{candidate}'. Provide an exact http:// or https:// origin.")
        if normalized not in seen:
            seen.add(normalized)
            resolved.append(normalized)

    if not resolved:
        resolved.extend(DEFAULT_ALLOWED_ORIGINS)
        seen.update(DEFAULT_ALLOWED_ORIGINS)

    if dev and DEV_ALLOWED_ORIGIN not in seen:
        resolved.append(DEV_ALLOWED_ORIGIN)
    return resolved


def build_pairing_url(
    port: int,
    token: str,
    *,
    origin: str | None = None,
    serve_ui: bool = False,
) -> str:
    """Construct a one-click pairing URL using a URL fragment (#...) never sent to servers."""
    valid_port = validate_port(port)
    if serve_ui:
        base = f"http://{STRICT_BIND_HOST}:{valid_port}"
    else:
        normalized = normalize_origin(origin or DEFAULT_ALLOWED_ORIGINS[0])
        if not normalized:
            raise ValueError("Cannot build pairing URL with an invalid origin.")
        base = normalized
    return f"{base}/#helper_token={token}&port={valid_port}"


def _resolve_ui_dir(serve_ui: str | None) -> Path | None:
    if serve_ui is None:
        return None
    if serve_ui == "auto":
        candidates = (
            Path(__file__).resolve().parents[2] / "frontend" / "out",
            Path.cwd() / "frontend" / "out",
            Path.cwd() / "out",
        )
        for cand in candidates:
            if cand.is_dir() and (cand / "index.html").is_file():
                return cand.resolve()
        raise ValueError(
            "Could not find a built static UI directory (expected frontend/out/index.html). "
            "Pass an explicit path via --serve-ui <dir>."
        )
    explicit = Path(serve_ui).expanduser().resolve()
    if not explicit.is_dir() or not (explicit / "index.html").is_file():
        raise ValueError(f"Static UI directory '{explicit}' must exist and contain index.html.")
    return explicit


def build_local_settings(
    *,
    port: int = DEFAULT_HELPER_PORT,
    origins: Sequence[str] | None = None,
    dev: bool = False,
    pairing_token: str | None = None,
    save_dir: Path | None = None,
    pot_url: str | None = None,
    enable_aria2c: bool = False,
    force_ipv4: bool = True,
    cookies_from_browser: str | None = None,
    ui_dir: Path | None = None,
    bind_host: str = STRICT_BIND_HOST,
) -> Settings:
    """Create a hardened local-mode Settings instance bound strictly to 127.0.0.1."""
    safe_host = validate_bind_host(bind_host)
    valid_port = validate_port(port)
    allowed_origins = resolve_allowed_origins(origins, dev=dev)
    browser = validate_browser_name(cookies_from_browser)
    token = pairing_token or load_or_create_pairing_token()

    return Settings(
        local_mode=True,
        helper_host=safe_host,
        helper_port=valid_port,
        cors_origins=",".join(allowed_origins),
        cors_origin_regex="",
        pairing_token=token,
        save_dir=save_dir,
        pot_url=pot_url,
        enable_aria2c=enable_aria2c,
        force_ipv4=force_ipv4,
        cookies_from_browser=browser,
        ui_dir=ui_dir,
    )


def _package_version(dist_name: str) -> str | None:
    try:
        return importlib.metadata.version(dist_name)
    except importlib.metadata.PackageNotFoundError:
        return None


def _binary_available(name: str) -> tuple[bool, str | None]:
    found = shutil.which(name)
    if found:
        return True, found
    resolved = resolve_binary(name)
    if resolved != name and Path(resolved).is_file():
        return True, resolved
    return False, None


def _install_hints_for_os(system_name: str | None = None) -> dict[str, str]:
    sys_name = (system_name or platform.system()).lower()
    if sys_name.startswith("win"):
        return {
            "ffmpeg": "winget install Gyan.FFmpeg",
            "deno": "winget install DenoLand.Deno",
            "aria2c": "winget install aria2.aria2",
        }
    if sys_name == "darwin":
        return {
            "ffmpeg": "brew install ffmpeg",
            "deno": "brew install deno",
            "aria2c": "brew install aria2",
        }
    return {
        "ffmpeg": "sudo apt install ffmpeg  # or: sudo dnf install ffmpeg",
        "deno": "curl -fsSL https://deno.land/install.sh | sh",
        "aria2c": "sudo apt install aria2  # or: sudo dnf install aria2",
    }


def _check_dir_writable(target_dir: Path) -> tuple[bool, str | None]:
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=target_dir, prefix=".dl_check_", delete=True) as fh:
            fh.write(b"ok")
            fh.flush()
        return True, None
    except OSError as exc:
        return False, str(exc)


def _probe_pot_server(pot_url: str = DEFAULT_POT_PING_URL) -> bool:
    try:
        with httpx.Client(timeout=0.8, follow_redirects=False) as client:
            resp = client.get(pot_url)
            return resp.status_code == 200
    except Exception:
        return False


def run_doctor(
    *,
    save_dir: Path | None = None,
    pot_url: str | None = None,
    stream: Any = None,
    system_name: str | None = None,
    pot_probe_fn: Callable[[str], bool] | None = None,
) -> tuple[int, dict[str, Any]]:
    """Inspect helper dependencies, binaries, optional PO-token server, and save directory."""
    out = stream or sys.stdout
    sys_label = system_name or platform.system()
    hints = _install_hints_for_os(sys_label)
    effective_save_dir = save_dir or Settings(local_mode=True).effective_save_dir
    ping_url = (pot_url or DEFAULT_POT_PING_URL).rstrip("/")
    if not ping_url.endswith("/ping"):
        ping_url = f"{ping_url}/ping"

    required_pkgs = ("yt-dlp", "yt-dlp-ejs", "curl-cffi", "pillow", "mutagen")
    optional_pkgs = ("bgutil-ytdlp-pot-provider",)

    pkg_results: dict[str, str | None] = {}
    missing_core_pkgs: list[str] = []
    print(f"Downlodly Helper Doctor (protocol v{PROTOCOL_VERSION}, {sys_label})", file=out)
    print("\nPython packages:", file=out)
    for dist in required_pkgs:
        ver = _package_version(dist)
        pkg_results[dist] = ver
        if ver:
            print(f"  [OK]      {dist} ({ver})", file=out)
        else:
            missing_core_pkgs.append(dist)
            print(f"  [MISSING] {dist}", file=out)
    for dist in optional_pkgs:
        ver = _package_version(dist)
        pkg_results[dist] = ver
        tag = "[OK]     " if ver else "[OPT]    "
        detail = ver or "not installed (install extra [pot] only if needed)"
        print(f"  {tag} {dist} ({detail})", file=out)

    print("\nSystem binaries:", file=out)
    bin_results: dict[str, str | None] = {}
    missing_required_bins: list[str] = []
    for name in ("ffmpeg", "ffprobe"):
        ok, path = _binary_available(name)
        bin_results[name] = path
        if ok:
            print(f"  [OK]      {name} ({path})", file=out)
        else:
            missing_required_bins.append(name)
            print(f"  [MISSING] {name} -> install: {hints['ffmpeg']}", file=out)

    deno_ok, deno_path = _binary_available("deno")
    node_ok, node_path = _binary_available("node")
    bin_results["deno"] = deno_path
    bin_results["node"] = node_path
    if deno_ok:
        print(f"  [OK]      deno ({deno_path})", file=out)
    elif node_ok:
        print(f"  [OK]      node ({node_path})  [deno optional while node is present]", file=out)
    else:
        print(f"  [WARN]    deno/node missing (YouTube JS challenges may fail) -> {hints['deno']}", file=out)

    aria_ok, aria_path = _binary_available("aria2c")
    bin_results["aria2c"] = aria_path
    if aria_ok:
        print(f"  [OK]      aria2c ({aria_path})  [opt-in via --enable-aria2c]", file=out)
    else:
        print(f"  [OPT]     aria2c not installed (optional) -> {hints['aria2c']}", file=out)

    pot_up = (pot_probe_fn or _probe_pot_server)(ping_url)
    print(
        f"\nOptional PO-token server ({ping_url}): "
        f"{'[OK] reachable' if pot_up else '[OPT] not running (only needed if YouTube blocks your IP)'}",
        file=out,
    )

    writable, write_err = _check_dir_writable(effective_save_dir)
    if writable:
        print(f"Save directory ({effective_save_dir}): [OK] writable", file=out)
    else:
        print(f"Save directory ({effective_save_dir}): [MISSING] not writable ({write_err})", file=out)

    print(f"\nCookies note: {ABE_WARNING_TEXT}", file=out)

    exit_code = 1 if (missing_core_pkgs or missing_required_bins or not writable) else 0
    report = {
        "packages": pkg_results,
        "binaries": bin_results,
        "pot_reachable": pot_up,
        "save_dir": str(effective_save_dir),
        "save_dir_writable": writable,
        "missing_core_packages": missing_core_pkgs,
        "missing_required_binaries": missing_required_bins,
        "exit_code": exit_code,
    }
    return exit_code, report


def build_update_command(python_exe: str | None = None) -> list[str]:
    """Build explicit, transparent upgrade command for yt-dlp[default] and yt-dlp-ejs."""
    exe = python_exe or sys.executable
    uv_bin = shutil.which("uv")
    if uv_bin:
        return [uv_bin, "pip", "install", "--python", exe, "--upgrade", "yt-dlp[default]", "yt-dlp-ejs"]
    return [exe, "-m", "pip", "install", "--upgrade", "yt-dlp[default]", "yt-dlp-ejs"]


def run_update(*, dry_run: bool = False, stream: Any = None) -> int:
    """Explicitly upgrade yt-dlp[default] and yt-dlp-ejs in the active helper environment."""
    out = stream or sys.stdout
    cmd = build_update_command()
    print(f"Upgrade command: {' '.join(cmd)}", file=out)
    if dry_run:
        print("Dry run enabled; no packages were modified.", file=out)
        return 0
    try:
        proc = subprocess.run(cmd, check=False)
    except OSError as exc:
        print(f"Failed to run updater: {exc}", file=out)
        return 1
    if proc.returncode == 0:
        print("yt-dlp and yt-dlp-ejs updated successfully. Restart downlodly-helper if it is running.", file=out)
    else:
        print(f"Update exited with status {proc.returncode}.", file=out)
    return int(proc.returncode)


def _cmd_pair(args: argparse.Namespace) -> int:
    config_path = Path(args.config).expanduser() if args.config else default_local_config_path()
    allowed = resolve_allowed_origins(args.origin, dev=args.dev)
    token = load_or_create_pairing_token(config_path)
    url = build_pairing_url(
        args.port,
        token,
        origin=allowed[0],
        serve_ui=bool(args.serve_ui),
    )
    print(url)
    if args.open:
        webbrowser.open(url)
    return 0


def _cmd_rotate_token(args: argparse.Namespace) -> int:
    config_path = Path(args.config).expanduser() if args.config else default_local_config_path()
    allowed = resolve_allowed_origins(args.origin, dev=args.dev)
    token = rotate_pairing_token(config_path)
    url = build_pairing_url(
        args.port,
        token,
        origin=allowed[0],
        serve_ui=bool(args.serve_ui),
    )
    print("Pairing token rotated. Restart any running helper instance to apply the new token.")
    print(url)
    if args.open:
        webbrowser.open(url)
    return 0


def _cmd_start(args: argparse.Namespace) -> int:
    config_path = Path(args.config).expanduser() if args.config else default_local_config_path()
    ui_dir = _resolve_ui_dir(args.serve_ui)
    save_dir = Path(args.save_dir).expanduser() if args.save_dir else None
    browser = validate_browser_name(args.cookies_from_browser)
    if browser and os.name == "nt" and browser in WINDOWS_ABE_BROWSERS:
        print(f"[WARN] {ABE_WARNING_TEXT}", file=sys.stderr)

    token = load_or_create_pairing_token(config_path)
    cfg = build_local_settings(
        port=args.port,
        origins=args.origin,
        dev=args.dev,
        pairing_token=token,
        save_dir=save_dir,
        pot_url=args.pot_url,
        enable_aria2c=bool(args.enable_aria2c),
        force_ipv4=bool(args.ipv4),
        cookies_from_browser=browser,
        ui_dir=ui_dir,
        bind_host=STRICT_BIND_HOST,
    )
    pair_url = build_pairing_url(
        cfg.helper_port,
        token,
        origin=cfg.effective_local_allowed_origins[0],
        serve_ui=ui_dir is not None,
    )

    print(f"Starting Downlodly Helper v{cfg.app_version} (protocol v{PROTOCOL_VERSION})")
    print(f"Listening strictly on http://{STRICT_BIND_HOST}:{cfg.helper_port}")
    print(f"Allowed origins: {', '.join(cfg.effective_local_allowed_origins)}")
    print(f"One-click pairing URL: {pair_url}")

    if not args.no_browser:
        webbrowser.open(pair_url)

    app = create_app(cfg)
    uvicorn.run(app, host=STRICT_BIND_HOST, port=cfg.helper_port, log_level="info")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="downlodly-helper",
        description=(
            "Run Downlodly's local loopback helper on 127.0.0.1 using your own IP address. "
            f"{ABE_WARNING_TEXT}"
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    start_p = sub.add_parser(
        "start",
        help="Start the local helper strictly bound to 127.0.0.1.",
        description=(
            "Binds strictly to 127.0.0.1 (never 0.0.0.0 or ::) and enforces Host, exact Origin, "
            f"PNA/LNA preflight, and pairing-token auth. {ABE_WARNING_TEXT}"
        ),
    )
    start_p.add_argument("--port", type=int, default=DEFAULT_HELPER_PORT, help="Loopback port (default: 17860).")
    start_p.add_argument(
        "--origin",
        action="append",
        help="Allowed exact web UI origin (repeatable). Defaults to https://downlodly.vercel.app.",
    )
    start_p.add_argument("--dev", action="store_true", help="Also allow http://localhost:3000.")
    start_p.add_argument("--config", help="Optional path to helper config JSON (stores pairing token).")
    start_p.add_argument("--save-dir", help="Override default local save folder (~/Downloads/Downlodly).")
    start_p.add_argument("--pot-url", help="Optional bgutil-pot server URL (e.g., http://127.0.0.1:4416).")
    start_p.add_argument("--enable-aria2c", action="store_true", help="Opt in to capped 4-connection aria2c.")
    start_p.add_argument(
        "--ipv4",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Prefer IPv4 outgoing requests (use --no-ipv4 on IPv6-only networks).",
    )
    start_p.add_argument(
        "--cookies-from-browser",
        choices=SUPPORTED_BROWSERS,
        help=(
            "Opt-in local cookie source (per-request cookies.txt remains default). "
            "Use 'firefox' on Windows; Chrome/Edge/Brave 127+ use App-Bound Encryption on Windows."
        ),
    )
    start_p.add_argument(
        "--serve-ui",
        nargs="?",
        const="auto",
        default=None,
        help="Serve the built static UI directly from http://127.0.0.1:<port> (optional path).",
    )
    start_p.add_argument("--no-browser", action="store_true", help="Do not automatically open the pairing URL.")

    pair_p = sub.add_parser("pair", help="Print the one-click pairing URL (#helper_token=...&port=...).")
    pair_p.add_argument("--port", type=int, default=DEFAULT_HELPER_PORT)
    pair_p.add_argument("--origin", action="append")
    pair_p.add_argument("--dev", action="store_true")
    pair_p.add_argument("--config")
    pair_p.add_argument("--serve-ui", action="store_true")
    pair_p.add_argument("--open", action="store_true", help="Open the pairing URL in the default browser.")

    rot_p = sub.add_parser("rotate-token", help="Rotate the stored pairing token and print the new URL.")
    rot_p.add_argument("--port", type=int, default=DEFAULT_HELPER_PORT)
    rot_p.add_argument("--origin", action="append")
    rot_p.add_argument("--dev", action="store_true")
    rot_p.add_argument("--config")
    rot_p.add_argument("--serve-ui", action="store_true")
    rot_p.add_argument("--open", action="store_true")

    upd_p = sub.add_parser("update", help="Explicitly upgrade yt-dlp[default] and yt-dlp-ejs.")
    upd_p.add_argument("--dry-run", action="store_true", help="Print the upgrade command without running it.")

    doc_p = sub.add_parser("doctor", help="Check Python packages, binaries, save folder, and browser cookie notes.")
    doc_p.add_argument("--save-dir")
    doc_p.add_argument("--pot-url")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "start":
            return _cmd_start(args)
        if args.command == "pair":
            return _cmd_pair(args)
        if args.command == "rotate-token":
            return _cmd_rotate_token(args)
        if args.command == "update":
            return run_update(dry_run=bool(args.dry_run))
        if args.command == "doctor":
            save_dir = Path(args.save_dir).expanduser() if args.save_dir else None
            code, _report = run_doctor(save_dir=save_dir, pot_url=args.pot_url)
            return code
    except ValueError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
