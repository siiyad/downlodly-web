# Downlodly Web

A minimalist, light-only web utility for inspecting, converting, trimming, tagging, and downloading **open, non-DRM media streams** (HLS `.m3u8` streams, direct MP4/WebM/audio links, playlists, images, and local browser-side WASM conversions).

## Architecture

Downlodly supports **two frontend API modes** controlled by `NEXT_PUBLIC_API_MODE`:

1. **Public Web UI + Tiny Local Helper (`NEXT_PUBLIC_API_MODE=helper`, recommended)**
   - The hosted frontend (e.g., Vercel) serves static UI assets only and connects directly from your browser to `downlodly-helper` on `http://127.0.0.1:17860`.
   - Downloads run on **your own IP address** with **zero proxy spend**, **zero media files stored on cloud servers**, and **zero cookie uploads to Vercel**.
   - Browser-only **Local File** mode (`@ffmpeg/ffmpeg` WASM) works immediately with zero helper installed.
2. **Optional Self-Hosted Proxy Mode (`NEXT_PUBLIC_API_MODE=proxy`, default when unset)**
   - Keeps `frontend/src/app/api/**` and `frontend/src/lib/backend.ts` intact so Docker Compose and self-hosted server deployments continue working unchanged.
   - Browser requests go through same-origin Next.js proxy routes backed by server-only `DOWNLODLY_API_URL`.

```text
downlodly-web/
├── frontend/          # Next.js 16 (App Router, TypeScript, Tailwind CSS) + dual-mode client + optional API proxy
│   ├── vercel.json    # Strict CSP (connect-src 'self' http://127.0.0.1:* http://localhost:*) & cache headers
│   ├── public/_headers # Optional Cloudflare Pages headers template (with R2 note for core.wasm)
│   └── scripts/       # sync-media-core.mjs & build-static-ui.mjs (for --serve-ui static export)
├── backend/           # Python 3.11+ FastAPI + FFmpeg + yt-dlp + mutagen + downlodly-helper CLI (pyproject.toml)
├── scripts/           # install-helper.ps1, install-helper.sh, and legacy local launchers
├── docker-compose.yml # Loopback-bound optional self-hosted proxy stack (127.0.0.1:17860 / 127.0.0.1:3000)
└── render.yaml        # Optional cloud backend Docker service spec
```

## Quick Start: Local Helper (`downlodly-helper`)

### Option A — Install persistently with `install-helper` (uses `uv tool install`)

**Windows (PowerShell):**
```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-helper.ps1
```

**macOS / Linux:**
```sh
sh scripts/install-helper.sh
```

Both scripts install `downlodly-helper` cleanly with no telemetry, no admin/sudo rights, and no background auto-start.

### Option B — Run directly with `uvx`

From a local clone:
```bash
uvx --from ./backend downlodly-helper start
```

Or from GitHub:
```bash
uvx --from "git+https://github.com/siiyad/downlodly-web.git#subdirectory=backend" downlodly-helper start
```

### Helper CLI Commands

| Command | Purpose |
| --- | --- |
| `downlodly-helper start` | Binds strictly to `127.0.0.1:17860` (never `0.0.0.0` or `::`), enforces Host/Origin/PNA/token checks, and opens the one-click `#helper_token=...&port=...` pairing URL. Supports `--port`, `--origin` (repeatable), `--dev` (allows `http://localhost:3000`), `--save-dir`, `--pot-url`, `--enable-aria2c`, `--ipv4`/`--no-ipv4`, `--cookies-from-browser`, `--serve-ui [dir]`, and `--no-browser`. |
| `downlodly-helper pair` | Prints the one-click pairing URL (`#helper_token=...&port=...`). Use `--open` to launch your browser, `--serve-ui` to target `http://127.0.0.1:<port>`, or `--dev` for `http://localhost:3000`. |
| `downlodly-helper update` | Explicitly runs `yt-dlp[default]` and `yt-dlp-ejs` upgrade in the active helper environment (supports `--dry-run`). |
| `downlodly-helper doctor` | Verifies required Python packages, `ffmpeg`/`ffprobe`, JS runtime (`deno`/`node`), optional `aria2c`, optional PO-token server (`127.0.0.1:4416`), save-folder writability, and prints the Windows cookie note. |
| `downlodly-helper rotate-token` | Generates a fresh 256-bit pairing token (invalidating the previous token) and prints a new pairing link. Restart any running helper instance afterwards. |

## Same-Origin Static UI (`--serve-ui`) & Safari Fallback

Safari blocks HTTPS web pages from calling `http://127.0.0.1` (mixed-content restriction). To use Downlodly on Safari — or to avoid cross-origin Local Network Access prompts in any browser — build the static UI export and serve it directly from the helper on `http://127.0.0.1:17860`:

```bash
cd frontend
npm install
npm run build:static   # sets NEXT_PUBLIC_API_MODE=helper & NEXT_STATIC_EXPORT=1 -> frontend/out
```

Then start the helper in same-origin UI mode:

```bash
downlodly-helper start --serve-ui
# or explicitly: downlodly-helper start --serve-ui ./frontend/out
```

`build-static-ui.mjs` temporarily stashes `src/app/api` during the export build (since Next.js `output: "export"` forbids dynamic route handlers) and always restores it before exiting, so proxy mode and Docker Compose remain untouched.

On `http://127.0.0.1:17860`:
- Visiting the `#helper_token=...&port=17860` link saves the token in `localStorage` and immediately strips the fragment via `history.replaceState`.
- Refreshing `http://127.0.0.1:17860` reconnects automatically using the stored token with zero cross-origin prompts.
- Visiting `http://127.0.0.1:17860` without a stored token shows the graceful **Connect your local helper** card (run `downlodly-helper pair --serve-ui --open` or paste the pairing link manually).

## Browser Permissions & Cookie Notes

### Chrome 142+ "Apps on device" (Local Network Access)
- On cold first load while unpaired, the helper-mode UI **does not** fire unprompted loopback requests before a user gesture so you aren't hit with an unexpected permission dialog.
- If you previously clicked **Block** on the **Local network / Apps on device** prompt:
  1. Click the site settings icon in the address bar.
  2. Set **Local network** / **Apps on device** to **Allow**.
  3. Reload the page or click **Retry Connection** in the setup card.
  - Alternatively, switch to `downlodly-helper start --serve-ui` and use `http://127.0.0.1:17860` on the same origin.

### Cookies & Windows Chrome App-Bound Encryption
- In **helper mode**, an optional **cookies.txt (local only)** paste/file field appears under the URL bar (max 512 KB).
- Cookies stay **in React memory only** — never saved to `localStorage`, history, or logs — and are sent directly to your local helper (`POST /api/probe` and `POST /api/jobs`) on `127.0.0.1`. They are never rendered or transmitted in proxy mode.
- **Windows note:** Chrome, Edge, and Brave (127+) use **App-Bound Encryption (ABE)** on Windows, so automatic browser extraction (`--cookies-from-browser`) cannot decrypt them on Windows. Use **Firefox** (`--cookies-from-browser firefox`) or export cookies locally using the **Get cookies.txt LOCALLY** browser extension.

## Deployment Notes

### Vercel (`frontend/vercel.json`)
- Set `NEXT_PUBLIC_API_MODE=helper` for the public web UI + local helper deployment (or omit/`proxy` for server-proxy mode).
- `frontend/vercel.json` applies a strict CSP with `connect-src 'self' http://127.0.0.1:* http://localhost:*` (no wildcards), `img-src 'self' blob: data:` (required by `AuthenticatedThumb.tsx` Blob URLs), `worker-src 'self' blob:`, and `'wasm-unsafe-eval'` for local `@ffmpeg/ffmpeg` WASM processing.

### Cloudflare Pages + R2 (Optional Future Target)
- `frontend/public/_headers` ships as a ready-to-use headers template (ignored by Vercel).
- **Asset size limit:** Cloudflare Pages enforces a 25 MiB per-file limit, while `frontend/public/media-engine/core.wasm` is **32,232,419 bytes (~30.74 MiB)**. To deploy on Cloudflare Pages, upload `core.wasm` to Cloudflare R2, update `wasmURL` in `frontend/src/lib/local-media.ts`, and add only that exact R2 origin to `connect-src`.

### Docker Compose (Optional Self-Hosted Proxy Mode)
```bash
docker compose up --build
```
- Published ports bind strictly to IPv4 loopback (**never `0.0.0.0`**):
  - Backend: `http://127.0.0.1:17860/api/health` (changed from `8000:7860` to match the local-helper port)
  - Frontend: `http://127.0.0.1:3000` (`NEXT_PUBLIC_API_MODE=proxy` pointing to `http://backend:17860`)
- To run the Docker backend strictly in local-helper mode instead, follow the commented `DOWNLODLY_LOCAL_MODE=true` / `DOWNLODLY_PAIRING_TOKEN` block inside `docker-compose.yml`.

## Testing & Verification
- **Backend tests:**
  ```bash
  cd backend
  python -m pytest -v
  ```
- **Frontend checks (both modes):**
  ```bash
  cd frontend
  npm run typecheck
  npm run lint
  NEXT_PUBLIC_API_MODE=helper npm run build
  NEXT_PUBLIC_API_MODE=proxy npm run build
  ```

## Known Follow-Ups
- **Subtitle embedding gap (pre-existing):** `backend/app/job_manager.py` currently sets `writesubtitles` / `writeautomaticsub` when `embed_subtitles` is enabled, but does not yet configure `FFmpegEmbedSubtitle` / mux downloaded subtitle tracks into the final video container. Tracked as a future follow-up outside the local-helper migration.

## Code Signing (Windows Releases)

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Privacy

Downlodly runs locally on your own device with zero telemetry, zero analytics, and zero server-side tracking. Media URLs, downloaded files, optional in-memory cookies, and local history never leave your machine to any Downlodly server.

## Legal Scope
Downlodly is designed exclusively for **open, non-DRM media streams**. DRM-protected streams and private/internal network URLs are rejected at validation and inspection stages.
