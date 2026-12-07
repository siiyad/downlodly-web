# Downlodly Web — V1 Specification

## Objective
Recreate **Downlodly** as a production-grade, zero-terminal web application for probing, downloading, converting, trimming, tagging, and organizing **open, non-DRM media streams** (HLS/m3u8, public videos, playlists, and audio extraction with structured metadata/folder templates).

## Architecture (Split Monorepo)
- `frontend/`: Next.js (App Router, TypeScript, Tailwind CSS) deployed to Vercel.
- `backend/`: Python 3.12 FastAPI + `yt-dlp` + `FFmpeg` + `mutagen` (Dockerized) deployed to Hugging Face Spaces (Docker SDK) or Render.
- `docker-compose.yml`: One-command local full-stack runner (`frontend` on `:3000`, `backend` on `:8000`) when cloud IPs hit rate limits.

## API Contract (`backend/app/main.py`)
- `GET /health` — Service health, `yt-dlp` & `ffmpeg` versions, active jobs, disk stats.
- `POST /api/probe` — Inspect URL (single, HLS, playlist) without downloading; explicitly reject DRM streams and private/SSRF targets.
- `POST /api/jobs` — Enqueue single or batch download/conversion/tagging/packaging job (`202 Accepted`).
- `GET /api/jobs` — List active and recent jobs.
- `GET /api/jobs/{job_id}` — Detailed job status, logs, output file manifest.
- `GET /api/jobs/{job_id}/events` — SSE stream of real-time progress, stage transitions, and logs.
- `POST /api/jobs/{job_id}/cancel` — Cancel an active job cleanly.
- `DELETE /api/jobs/{job_id}` — Remove job artifacts safely.
- `GET /api/jobs/{job_id}/download` — Stream single output file or organized `.zip` archive.
- `GET /api/jobs/{job_id}/file?path=...` — Stream an individual file from a multi-file job.
- `GET /api/thumbnail?url=...` — SSRF-safe thumbnail proxy.

## Security Boundaries
- **Always**: Strict URL validation (`http`/`https`), DNS resolution blocking loopback/private/link-local/reserved IPs (SSRF protection), path containment within job artifact directory, `shell=False` subprocess execution, sanitized filenames & ID3/MP4 metadata, automatic TTL cleanup of expired artifacts.
- **Never**: Hardcode secrets, bypass DRM, allow arbitrary filesystem reads/writes, or execute raw shell strings.

## Success Criteria
1. Backend unit & integration tests pass (`pytest`), including SSRF rejection, probe contract, real FFmpeg/yt-dlp media processing, mutagen tagging, and organized ZIP packaging.
2. Frontend compiles cleanly (`tsc --noEmit`, `npm run lint`, `npm run build`) with zero TypeScript or lint errors and passes Hallmark `sloplint` checks.
3. End-to-end local stack works in a real browser (probe -> configure -> convert/download -> SSE progress -> save file/ZIP -> delete) with zero console or network errors across desktop and mobile viewports.
4. Deployed live to GitHub + Vercel + Hugging Face Spaces/Render (or clearly flagged if interactive auth is required).
