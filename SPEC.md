# Downlodly Web — Production Specification

## Objective
Minimalist, light-only web utility for inspecting, converting, trimming, tagging, and downloading **open, non-DRM media streams** (HLS `.m3u8`, public videos, playlists, images, and browser-side WASM conversions).

## Architecture (Dual-Mode)
- `frontend/`: Next.js 16 (App Router, TypeScript, Tailwind CSS) supporting `NEXT_PUBLIC_API_MODE=helper|proxy`.
  - **Public Web UI + Local Helper (`helper` mode, target production model):** Static/hosted UI talks directly from the user's browser to `downlodly-helper` on `http://127.0.0.1:<port>` (default `17860`) using the user's own IP address, zero proxy spend, and zero media or cookie uploads to Vercel. Optional `npm run build:static` produces `frontend/out` for same-origin `downlodly-helper start --serve-ui`.
  - **Optional Self-Hosted Proxy (`proxy` mode, backwards-compatible):** Retains `src/app/api/**` and `src/lib/backend.ts` so Docker Compose and self-hosted deployments route requests through server-only `DOWNLODLY_API_URL`.
  - **Local File WASM Mode:** Runs 100% client-side using self-hosted `@ffmpeg/ffmpeg` assets under `public/media-engine/` with zero helper or server required.
- `backend/`: Python 3.11+ FastAPI + `yt-dlp` + `yt-dlp-ejs` + `curl_cffi` + `FFmpeg` + `mutagen` + `Pillow`, packaged as `downlodly-helper` (`pyproject.toml`, `app/cli.py`).

## Security & Privacy Contract
- **Loopback-Only Helper Binding:** `downlodly-helper start` binds strictly to `127.0.0.1` (never `0.0.0.0` or `::`). `docker-compose.yml` publishes `127.0.0.1:17860:17860` and `127.0.0.1:3000:3000` only.
- **Host, Origin, and PNA/LNA Gates (helper mode):** Validates `Host` strictly against loopback hosts (DNS-rebinding defense), enforces exact Origin matching with zero wildcards, and responds with `Access-Control-Allow-Private-Network: true` only for allowlisted origins.
- **Pairing Token & Fragment Hygiene:** 256-bit pairing tokens are stored locally with restricted permissions (`0600` on POSIX), delivered via URL fragment (`#helper_token=...&port=...`), validated (`port` `1024–65535`, token `/^[A-Za-z0-9_-]{32,256}$/`), persisted only in helper mode, and stripped immediately via `window.history.replaceState`. Tokens can be rotated via `downlodly-helper rotate-token`.
- **No Unprompted Cold-Load Loopback Probes:** Cross-origin helper mode never fires loopback requests before a user gesture while unpaired. `navigator.permissions.query({ name: "loopback-network" })` is wrapped in `try/catch`; Safari users are guided to same-origin `http://127.0.0.1:17860` (`--serve-ui`).
- **Ticketed Downloads & Authenticated Streams:** Helper mode uses `fetch()` + `ReadableStream` SSE (with `Authorization: Bearer` + `X-Job-Token` + `AbortController` + 2s polling fallback), fetches thumbnails as revocable Blob URLs (`AuthenticatedThumb.tsx`), and issues multi-request TTL download tickets (`POST /api/jobs/{id}/download-ticket`) for anchor downloads supporting `HEAD` and `206 Range` retries. Never puts pairing or job tokens in URL query strings in helper mode.
- **Local-Only In-Memory Cookies:** Optional `cookies.txt` input exists only in helper mode, lives in React memory only (never `localStorage`, history, or logs), is sent directly to `127.0.0.1` (`POST /api/probe` and `POST /api/jobs`), and is never transmitted to Vercel. Windows users are informed of Chrome/Edge/Brave App-Bound Encryption.
- **Strict CSP:** `frontend/vercel.json` enforces `connect-src 'self' http://127.0.0.1:* http://localhost:*`, `img-src 'self' blob: data:`, `worker-src 'self' blob:`, `'wasm-unsafe-eval'`, `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, and `form-action 'self'`.
- **Proxy Mode Isolation (unchanged):** Client code calls same-origin `/api/*` only; `DOWNLODLY_API_URL` stays server-only; job tokens are sealed in `HttpOnly` job-scoped cookies and verified in constant time (`X-Job-Token`).
- **Minimal Health Endpoint:** `GET /health` and `GET /api/health` return `{"status": "ok"}` (plus `"protocol": 1` in local helper mode).
- **Per-Job Isolation & Sanitized Errors:** `GET /api/jobs` returns `403`; zero stack traces, file paths, or raw extractor stderr are returned to clients.
- **SSRF & DRM Guards:** Only public `http://` and `https://` URLs resolving to non-private IPs are permitted; DRM streams are rejected.

## Known Follow-Ups
- **Subtitle embedding:** `backend/app/job_manager.py` requests `writesubtitles` / `writeautomaticsub` when `embed_subtitles` is enabled, but does not yet run `FFmpegEmbedSubtitle` to mux downloaded subtitles into the final output file.
- **Cloudflare Pages + R2 (optional):** `frontend/public/media-engine/core.wasm` is 32,232,419 bytes (~30.74 MiB), exceeding Cloudflare Pages' 25 MiB asset limit; R2 hosting is documented in `frontend/public/_headers`.
