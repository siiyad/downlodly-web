# Downlodly Desktop (Tauri v2)

A clean, minimal, zero-terminal desktop wrapper around `downlodly-helper` and the static Downlodly UI (`frontend/out`).

## Packaging Strategy Decision

| Strategy | Installer Size | Windows Defender / AV Risk | `yt-dlp` Updates | Verdict |
| --- | --- | --- | --- | --- |
| PyInstaller single-file blob | ~80–150 MB | **High** (self-extracting unsigned bootloader frequently flagged) | Slow (re-download entire app) | **Rejected** |
| **Tauri v2 shell + first-launch `uv` bootstrap** | **~5–12 MB** | **Low** (native Rust shell + official Astral `uv` + plain Python venv) | **Instant** (in-place `uv pip install --upgrade yt-dlp[default] yt-dlp-ejs`) | **Chosen** |

### How First-Launch Works
1. Downlodly Desktop opens immediately into a calm light-only bootstrap window (`bootstrap/index.html`) — raw logs stay hidden behind **Details**.
2. If `uv` is not already installed, it downloads the official Astral `uv` binary for your OS/CPU directly from `github.com/astral-sh/uv` into:
   - **Windows:** `%LOCALAPPDATA%\dl\tools\uv.exe` (short path avoids `MAX_PATH` 260-char errors)
   - **macOS / Linux:** `~/.local/share/downlodly/tools/uv`
3. Creates an isolated Python 3.12 virtual environment (`venv/`) and installs the bundled pure-Python `downlodly_helper-*.whl` (or `downlodly-helper>=1.0.0` from PyPI when no wheel is bundled).
4. Checks `ffmpeg`, `ffprobe`, `deno`, and `node` (displaying friendly setup status and a one-line install hint if `ffmpeg`/`ffprobe` is missing, with a **Continue anyway** option).
5. Launches `downlodly-helper start --port 17860 --serve-ui <resources/ui> --no-browser` strictly bound to `127.0.0.1:17860` with the existing 256-bit pairing token stored in `config.json` and default save folder `~/Downloads/Downlodly`.
6. Navigates the window directly to `http://127.0.0.1:17860/#helper_token=...&port=17860` — **100% same-origin**:
   - Eliminates Safari mixed-content restrictions.
   - Eliminates Chrome 142+ "Apps on device" / Local Network Access prompts.
   - Eliminates CORS errors completely.
   - Exposes zero Tauri IPC privileges to the navigated web UI.

## Features
- **Single instance & deep link:** Registers `downlodly://` so clicking `Already installed? Open app` on the website focuses the existing window instead of spawning a second server.
- **1-click in-app auto-updater:** Uses `tauri-plugin-updater` strictly from Rust (zero extra IPC permissions granted to `http://127.0.0.1:17860`), checking `https://github.com/siiyad/downlodly-web/releases/latest/download/latest.json` silently after launch and on demand via **Check for Updates** in the tray menu. Never interrupts an active download.
- **Safe helper wheel upgrades:** Compares a SHA-256 content stamp for the bundled `downlodly_helper-*.whl` so desktop upgrades reinstall only `downlodly-helper` when the wheel changes — preserving `config.json`, your pairing token, `~/Downloads/Downlodly`, and any newer user-updated `yt-dlp`.
- **System tray menu:** `Open Downlodly`, `Open Downloads Folder`, `Check for Updates`, `Update yt-dlp`, `Launch at Login` (opt-in, **OFF** by default), `Restart Helper`, `Quit`.
- **Quiet `yt-dlp` update awareness:** Checks PyPI at most once every 24 hours in the background and surfaces a calm tray reminder when a newer `yt-dlp` is available (never silently mutates `yt-dlp` during a download).
- **Clean teardown:** Closing the window or clicking `Quit` terminates the `downlodly-helper` process tree and any child `ffmpeg`/`yt-dlp` subprocesses (no orphans on Windows/macOS/Linux).
- **One-click `yt-dlp` updates:** Runs `uv pip install --python <venv_python> --upgrade yt-dlp[default] yt-dlp-ejs` with a clear success or error dialog (blocked while a download is running).

## Building Locally

Prerequisites: Rust stable (with MSVC Build Tools + WebView2 on Windows, Xcode CLT on macOS, or `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf` on Ubuntu/Debian), Node 20+, and `uv`.

```sh
# 1. Build static UI into desktop/src-tauri/resources/ui/
cd frontend
npm ci
npm run build:static
rm -rf ../desktop/src-tauri/resources/ui/*
cp -r out/* ../desktop/src-tauri/resources/ui/

# 2. Build pure-Python helper wheel into desktop/src-tauri/resources/wheels/
cd ..
uv build backend --wheel --out-dir desktop/src-tauri/resources/wheels

# 3. Build Tauri desktop installers
cd desktop
npx @tauri-apps/cli@2 build
```

For development overrides, set `DOWNLODLY_HELPER_SOURCE` (e.g., path to `./backend`) before launching the desktop app.

## Unsigned Open-Source Builds (SmartScreen & Gatekeeper)

Release workflows include optional code-signing hooks, skipped gracefully when signing secrets are not configured. Without paid EV/Developer ID certificates:
- **Windows SmartScreen:** Click **More info → Run anyway** on first launch. You can verify the installer hash against `SHA256SUMS.txt` on the GitHub Release page.
- **macOS Gatekeeper:** Right-click `Downlodly.app` → **Open**, or run `xattr -cr /Applications/Downlodly.app` once. Verify against `SHA256SUMS.txt`.
- **Linux:** Mark `.AppImage` executable (`chmod +x Downlodly_*.AppImage`) or install the `.deb` package (`sudo dpkg -i downlodly_*.deb`).

### Optional Code-Signing & Auto-Updater Secrets (GitHub Actions)
- **In-app auto-updater (Ed25519):** `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (matching public key goes into `desktop/src-tauri/tauri.conf.json` under `plugins.updater.pubkey`; never commit the private key). If the secret is unset, CI gracefully skips updater signing and `latest.json` generation while still publishing standard installers and `SHA256SUMS.txt`.
- **Windows:** `WINDOWS_CERTIFICATE` (base64-encoded `.pfx`), `WINDOWS_CERTIFICATE_PASSWORD`
- **macOS:** `APPLE_CERTIFICATE` (base64-encoded `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`
