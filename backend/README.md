# downlodly-helper

Tiny local loopback helper for [Downlodly Web](https://downlodly.vercel.app).

`downlodly-helper` runs `yt-dlp`, `FFmpeg`, and `mutagen` directly on your own computer (`127.0.0.1:17860`) using your own IP address — no cloud proxy bans, no server storage, no telemetry, and no cookies uploaded to third-party servers.

## Install

Using `uv` (recommended):

```sh
uv tool install downlodly-helper
```

Or run directly without a permanent install:

```sh
uvx downlodly-helper start
```

Or using `pipx` / `pip`:

```sh
pipx install downlodly-helper
```

For optional extras:

- `downlodly-helper[ffmpeg]` — bundles `imageio-ffmpeg` fallback (system `ffmpeg` + `ffprobe` are still recommended)
- `downlodly-helper[pot]` — optional PO-token provider (`bgutil-ytdlp-pot-provider`)

## Commands

| Command | Description |
| --- | --- |
| `downlodly-helper start` | Starts strictly on `127.0.0.1:17860` and prints/opens the one-click pairing URL (`#helper_token=...`). |
| `downlodly-helper start --serve-ui [dir]` | Serves a built static UI directly from `http://127.0.0.1:17860` (same-origin mode). |
| `downlodly-helper pair` | Prints the current pairing URL (use `--open` to launch your browser). |
| `downlodly-helper doctor` | Checks Python packages, `ffmpeg`/`ffprobe`, JS runtime (`deno`/`node`), and save-folder writability. |
| `downlodly-helper update` | Explicitly upgrades `yt-dlp[default]` and `yt-dlp-ejs` in the helper environment. |
| `downlodly-helper rotate-token` | Generates a new 256-bit pairing token and invalidates the previous one. |

## Security Model

- Binds strictly to IPv4 loopback (`127.0.0.1`) — refuses `0.0.0.0`, `::`, or LAN interfaces.
- Enforces strict `Host` header validation (DNS rebinding protection), exact `Origin` allowlist (no wildcards), PNA/LNA preflight headers, and constant-time 256-bit Bearer pairing tokens.
- Saves downloaded files locally to `~/Downloads/Downlodly` (override with `--save-dir`).
- Zero telemetry, zero background daemons, zero admin/sudo privileges required.

## Windows Cookie Note

On Windows, Chrome, Edge, and Brave (127+) use App-Bound Encryption (ABE), so `--cookies-from-browser` cannot decrypt them on Windows. Use Firefox (`--cookies-from-browser firefox`) or pass a locally exported `cookies.txt` in the UI (kept in memory only).

## Legal Scope

Designed exclusively for open, non-DRM media streams. Source code and desktop app releases are available at <https://github.com/siiyad/downlodly-web>.
