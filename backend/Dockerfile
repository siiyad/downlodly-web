FROM brainicism/bgutil-ytdlp-pot-provider:2.0.2-deno AS bgutil_pot

FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=7860 \
    DOWNLODLY_DATA_DIR=/app/data \
    DENO_DIR=/opt/bgutil-pot/.cache/deno \
    DENO_NO_PROMPT=1 \
    DENO_NO_UPDATE_CHECK=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    aria2 \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -version \
    && aria2c --version | head -n 2

# Non-root UID 1000 for Hugging Face Spaces Docker SDK & Render compatibility
RUN useradd -m -u 1000 appuser

# Deno runtime + matching bgutil-pot HTTP server (v2.0.2)
COPY --from=bgutil_pot /usr/bin/deno /usr/local/bin/deno
RUN chmod 755 /usr/local/bin/deno && deno --version
COPY --from=bgutil_pot --chown=appuser:appuser /app /opt/bgutil-pot

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir --upgrade -r requirements.txt "yt-dlp[default]" "bgutil-ytdlp-pot-provider==2.0.2" \
    && yt-dlp --version

COPY --chown=appuser:appuser app ./app
COPY --chown=appuser:appuser start.sh ./start.sh
RUN chmod 755 /app/start.sh && mkdir -p /app/data/jobs && chown -R appuser:appuser /app/data

USER appuser

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PORT:-7860}/api/health || exit 1

CMD ["/app/start.sh"]
