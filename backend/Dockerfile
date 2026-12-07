FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=7860 \
    DOWNLODLY_DATA_DIR=/app/data

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Official Deno binary as default JS runtime for yt-dlp public extractors
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
RUN chmod 755 /usr/local/bin/deno && deno --version

# Non-root UID 1000 for Hugging Face Spaces Docker SDK & Render compatibility
RUN useradd -m -u 1000 appuser

WORKDIR /app

COPY requirements.txt .
RUN pip install --upgrade pip && pip install --upgrade -r requirements.txt

COPY --chown=appuser:appuser app ./app
RUN mkdir -p /app/data/jobs && chown -R appuser:appuser /app/data

USER appuser

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PORT:-7860}/api/health || exit 1

CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-7860}"]
