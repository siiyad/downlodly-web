# Downlodly Web

A minimalist, light-only web utility for inspecting, converting, trimming, tagging, and downloading **open, non-DRM media streams** (HLS `.m3u8` streams, direct MP4/WebM/audio links, playlists, and public media).

## Architecture

```text
downlodly-web/
├── frontend/          # Next.js 16 (App Router, TypeScript, Tailwind CSS) + Server API Proxy
├── backend/           # Python 3.12 FastAPI + FFprobe/FFmpeg + yt-dlp + Deno + mutagen
├── scripts/           # Windows one-click local launcher (start-downlodly.bat / stop-downlodly.bat)
├── docker-compose.yml # Local full-stack runner
└── render.yaml        # Backend Docker service spec
```

- Browser requests go strictly through Next.js server-side proxy routes (`/api/inspect`, `/api/jobs`, `/api/jobs/[id]/events`, `/api/jobs/[id]/download`, `/api/thumbnail`) configured via server-only `DOWNLODLY_API_URL`.
- Direct open HLS (`.m3u8`) and media files are inspected via an `ffprobe` fast-path before falling back to `yt-dlp`.
- Every download job is isolated with a per-job token (`HttpOnly` cookie on the frontend proxy + `X-Job-Token` verification on the backend), global job listing is disabled (`403`), and `/api/health` returns only `{"status": "ok"}`.

## Run Locally (One Click)

On Windows, double-click [scripts/start-downlodly.bat](scripts/start-downlodly.bat):
- Automatically creates `backend/.venv` and installs missing dependencies on first run.
- Starts the local backend (`127.0.0.1:8000`) and frontend (`http://localhost:3000`) in hidden background windows.
- Waits for both health checks and opens `http://localhost:3000` in your browser.
- Run [scripts/stop-downlodly.bat](scripts/stop-downlodly.bat) to shut down both local servers cleanly.

## Manual / Docker Development

### Docker Compose
```bash
docker compose up --build
```
- Frontend: `http://127.0.0.1:3000`
- Backend health: `http://127.0.0.1:8000/api/health`

### Native Commands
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
