# Implementation Plan: Downlodly Web

Source spec: SPEC.md

## Architecture Decisions
- **Split Backend/Frontend**: FastAPI + Docker handles long-running `yt-dlp`, `ffmpeg`, and `mutagen` workloads with SSE progress streaming and file streaming; Next.js App Router on Vercel serves the zero-terminal UI and talks directly to the configured backend URL (default `NEXT_PUBLIC_API_URL`, overridable at runtime in the UI Settings drawer so users can swap between Cloud Backend and Local Docker seamlessly).
- **Design System**: Hallmark `Rim` (`rim`, `--scope app`) with warm black paper, Switzer + Geist Mono, 1px hairlines, zero radius, orange primary signal, sky-blue secondary signal.
- **No Database Required on Free Tier**: Persist job state in lightweight JSON metadata files alongside each job folder under `DATA_DIR/jobs/<job_id>/meta.json` with atomic writes and TTL cleanup (`JOB_TTL_SECONDS`, default 7200s), ensuring zero external DB setup and full persistence across worker reloads.

## Task List
### Phase 1: Backend Core & Media Pipeline
- [ ] Task 1: Backend scaffold, config, SSRF URL validator, and path sanitizer
- [ ] Task 2: Media prober (`yt-dlp` + `ffprobe` + DRM detection + format deduplication)
- [ ] Task 3: Async job runner (`yt-dlp` download + `ffmpeg` clip/remux/convert + `mutagen` tagging + folder templates + ZIP packager + SSE events)
- [ ] Task 4: FastAPI routes, thumbnail proxy, TTL cleanup, Dockerfile (HF Spaces / Render / local compatible), and comprehensive `pytest` suite

### Phase 2: Frontend Application (Next.js + Rim Design System)
- [ ] Task 5: Next.js 15 App Router scaffold + Hallmark `Rim` tokens & base CSS + typed API client
- [ ] Task 6: Stream Intake & Inspector Workbench (probe bar, sample open streams, DRM/error banners, playlist selector, format/container/trim controls)
- [ ] Task 7: Metadata & Folder Organization panel (editable tags, live resolved path tree preview) + Live SSE Queue & Organized File Download / File System Access API saver
- [ ] Task 8: Backend Connection / Settings dialog (runtime switch between Cloud & `localhost:8000`, health diagnostics)

### Phase 3: Integration, Verification & Deployment
- [ ] Task 9: `docker-compose.yml`, root `README.md`, full-stack E2E verification in headless Chromium / DevTools + Hallmark `sloplint`
- [ ] Task 10: Git initialization, GitHub repository push, backend & frontend live deployment + live smoke tests
