# Downlodly Web

A production-grade, zero-terminal web application for inspecting, converting, tagging, and organizing **open, non-DRM media streams** (HLS `.m3u8` streams, public videos, playlists, and audio extraction with structured metadata and folder templates).

## Split Architecture

Standard serverless runtimes (such as Vercel Functions) impose 10-60s execution limits, 4.5 MB payload caps, and lack native FFmpeg binaries. Downlodly solves this with a split monorepo architecture:

```text
downlodly-web/
├── frontend/          # Next.js 16 (App Router, TypeScript, Tailwind CSS) -> Vercel
├── backend/           # Python 3.12 FastAPI + yt-dlp + FFmpeg + mutagen (Dockerized) -> Hugging Face Spaces / Render
├── docker-compose.yml # One-command local full-stack runner (fallback for rate-limited cloud IPs)
├── SPEC.md            # Architecture & API contract
└── README.md          # Setup, architecture, and deployment guide
```

### Live Endpoints
- **GitHub Repository:** https://github.com/siiyad/downlodly-web
- **Frontend (Vercel Production):** https://frontend-navy-xi-gdl1haaz3q.vercel.app
- **Backend Worker (Render Docker Blueprint):** [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/siiyad/downlodly-web) _(Configured via [`render.yaml`](./render.yaml) — Hugging Face Spaces Docker SDK now requires HF PRO)_

## Key Features
- **Stream & Playlist Inspector (`/api/probe`)**: Detects direct video/audio streams, `.m3u8` HLS manifests, and playlists without downloading first. Explicitly blocks DRM-encrypted streams and private/SSRF network targets.
- **Zero-Terminal Conversion & Trim (`/api/jobs`)**:
  - Video containers: `MP4`, `MKV`, `WEBM` (with resolution ceilings up to 4K or explicit stream selection).
  - Audio extraction: `MP3`, `M4A`, `FLAC`, `OPUS`, `WAV` (`128k` to `320k`).
  - Optional start/end timestamp clipping (`MM:SS` or `HH:MM:SS`) and English subtitle fetching.
- **Structured Metadata & Folder Organization**:
  - Embeds ID3v2 / MP4 / FLAC / Opus tags and cover artwork via `mutagen` and `ffmpeg`.
  - Organizes outputs using preset or custom templates (`{uploader}/{album}/{index} - {title}`) with live path preview.
  - Downloads as single files, organized `.zip` bundles, or writes directly to a chosen local directory in Chromium browsers via the File System Access API.
- **Real-Time SSE Telemetry (`/api/jobs/{id}/events`)**: Streams download progress, speed, byte counts, stage transitions, and execution logs to the browser.
- **Runtime Worker Switcher**: Switch between the hosted cloud worker and `http://localhost:8000` directly in the UI settings dialog if a cloud IP encounters upstream rate limits.

## Local Development

### Option 1: One-Command Docker Compose
```bash
docker compose up --build
```
- Frontend: `http://localhost:3000`
- Backend API: `http://localhost:8000` (health check at `/health`)

### Option 2: Run Natively (Python + Node)
1. **Backend** (requires Python 3.12+ and `ffmpeg` on `PATH`):
   ```bash
   cd backend
   python -m venv .venv
   # Windows: .venv\Scripts\activate  |  macOS/Linux: source .venv/bin/activate
   pip install -r requirements.txt
   uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload
   ```
2. **Frontend** (requires Node 20+):
   ```bash
   cd frontend
   cp .env.example .env.local
   npm install
   npm run dev
   ```

## Testing & Verification
- **Backend tests**:
  ```bash
  cd backend
  pytest -v
  ```
- **Frontend checks**:
  ```bash
  cd frontend
  npm run typecheck
  npm run lint
  npm run build
  ```

## Legal & Compliance Scope
Downlodly is designed exclusively for **open, non-DRM media streams** (public-domain/Creative Commons media, open HLS feeds, user-owned streams). DRM-protected streams and internal/private network URLs are rejected at validation and probe stages.
