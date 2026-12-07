# Downlodly Web — Production Specification

## Objective
Minimalist, light-only web utility for inspecting, converting, trimming, tagging, and downloading **open, non-DRM media streams** (HLS `.m3u8`, public videos, playlists, and audio extraction).

## Architecture
- `frontend/`: Next.js 16 (App Router, TypeScript, Tailwind CSS) with server-side API proxy routes (`src/app/api/*`) using the server-only `DOWNLODLY_API_URL` environment variable.
- `backend/`: Python 3.12 FastAPI + `yt-dlp` + `FFmpeg` + `mutagen` (Dockerized).

## Security & Privacy Contract
- **No Exposed Backend URLs**: Client code calls same-origin `/api/*` endpoints only; `DOWNLODLY_API_URL` is strictly server-side.
- **Minimal Health Endpoint**: `GET /health` and `GET /api/health` return only `{"status": "ok"}`.
- **Per-Job Isolation**: `GET /api/jobs` returns `403`. `POST /api/jobs` generates a high-entropy token (`secrets.token_urlsafe(24)`) sealed in an `HttpOnly` job-scoped cookie on the frontend proxy and verified in constant time (`X-Job-Token`) on all job-scoped backend routes.
- **Sanitized Errors**: Zero stack traces, file paths, or raw extractor stderr returned to clients.
- **SSRF & DRM Guards**: Only public `http://` and `https://` URLs resolving to non-private IPs are permitted; DRM streams are rejected.
