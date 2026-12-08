#!/bin/sh
set -eu

POT_PORT="${BGUTIL_POT_PORT:-4416}"
POT_URL="http://127.0.0.1:${POT_PORT}/ping"
POT_STATUS="unavailable"

if command -v deno >/dev/null 2>&1 && [ -f /opt/bgutil-pot/src/main.ts ]; then
    (
        cd /opt/bgutil-pot
        exec deno run \
            --allow-env \
            --allow-net \
            --allow-ffi=/opt/bgutil-pot/node_modules \
            --allow-read=/opt/bgutil-pot \
            /opt/bgutil-pot/src/main.ts \
            --host 127.0.0.1 \
            --port "${POT_PORT}" \
            >/tmp/bgutil-pot.log 2>&1
    ) &
    POT_PID=$!

    i=0
    while [ "$i" -lt 30 ]; do
        if curl -fsS "${POT_URL}" >/dev/null 2>&1; then
            POT_STATUS="ready"
            break
        fi
        if ! kill -0 "${POT_PID}" >/dev/null 2>&1; then
            POT_STATUS="failed"
            break
        fi
        i=$((i + 1))
        sleep 0.5
    done
fi

DENO_VER="$(deno --version 2>/dev/null | head -n 1 | awk '{print $2}' || echo 'missing')"
YTDLP_VER="$(yt-dlp --version 2>/dev/null || echo 'missing')"
echo "[downlodly-startup] deno=${DENO_VER} yt-dlp=${YTDLP_VER} pot_server=${POT_STATUS}"

if [ "${POT_STATUS}" != "ready" ] && [ -f /tmp/bgutil-pot.log ]; then
    tail -n 20 /tmp/bgutil-pot.log || true
fi

exec uvicorn app.main:app --host 0.0.0.0 --port "${PORT:-7860}"
