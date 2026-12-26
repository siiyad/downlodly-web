#!/usr/bin/env sh
# Transparent installer for downlodly-helper using uv.
# No telemetry, no obfuscation, no auto-start persistence, no sudo required.
set -eu

SOURCE="${1:-}"

echo "Downlodly Helper Installer"

if ! command -v uv >/dev/null 2>&1; then
    echo "uv not found on PATH. Installing uv from https://astral.sh/uv/install.sh ..."
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="${HOME}/.local/bin:${HOME}/.cargo/bin:${PATH}"
fi

if [ -z "${SOURCE}" ]; then
    SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
    if [ -f "${SCRIPT_DIR}/../backend/pyproject.toml" ]; then
        SOURCE="$(CDPATH= cd -- "${SCRIPT_DIR}/../backend" && pwd)"
    else
        SOURCE="git+https://github.com/siiyad/downlodly-web.git#subdirectory=backend"
    fi
fi

echo "Installing downlodly-helper from: ${SOURCE}"
uv tool install --force "${SOURCE}"

echo ""
echo "Installed cleanly. Next steps:"
echo "  1. Check dependencies:  downlodly-helper doctor"
echo "  2. Start local helper:  downlodly-helper start"
