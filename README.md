# Downlodly Web

A minimalist, light-only web utility for inspecting, converting, trimming, tagging, and downloading **open, non-DRM media streams** (HLS `.m3u8` streams, public videos, playlists, and audio extraction).

## Architecture

```text
downlodly-web/
├── frontend/          # Next.js 16 (App Router, TypeScript, Tailwind CSS) + Server API Proxy
├── backend/           # Python 3.12 FastAPI + yt-dlp + FFmpeg + mutagen (Dockerized)
├── docker-compose.yml # Local full-stack runner
└── render.yaml        # Backend Docker service spec
```

- All browser API requests go strictly through Next.js server-side proxy routes (`/api/inspect`, `/api/jobs`, `/api/jobs/[id]/events`, `/api/jobs/[id]/download`, `/api/thumbnail`) configured via the server-only `DOWNLODLY_API_URL` environment variable.
- Every download job is isolated with a high-entropy per-job token (`HttpOnly` cookie on the frontend proxy + `X-Job-Token` verification on the backend). Global job listing is disabled (`403`), and `/api/health` returns only `{"status": "ok"}`.

## Local Development

### Option 1: Docker Compose
```bash
docker compose up --build
```
- Frontend: `http://127.0.0.1:3000`
- Backend health: `http://127.0.0.1:8000/api/health`

### Option 2: Run Natively
1. **Backend** (Python 3.12+ and `ffmpeg` on `PATH`):
   ```bash
   cd backend
   python -m venv .venv
   # Windows: .venv\Scripts\activate  |  macOS/Linux: source .venv/bin/activate
   pip install -r requirements.txt
   uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
   ```
2. **Frontend** (Node 20+):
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
  python -m pytest -v
  ```
- **Frontend checks**:
  ```bash
  cd frontend
  npm run typecheck
  npm run lint
  npm run build
  ```

## Legal Scope
Downlodly is designed exclusively for **open, non-DRM media streams**. DRM-protected streams and private/internal network URLs are rejected at validation and inspection stages.
