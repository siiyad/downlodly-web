# Transparent installer for downlodly-helper using uv.
# No telemetry, no obfuscation, no auto-start persistence, no admin rights required.
[CmdletBinding()]
param(
    [string]$Source = ""
)

$ErrorActionPreference = "Stop"

Write-Host "Downlodly Helper Installer (Windows)"

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "uv not found on PATH. Installing uv from https://astral.sh/uv/install.ps1 ..."
    powershell -ExecutionPolicy ByPass -Command "irm https://astral.sh/uv/install.ps1 | iex"
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to install uv. Install it manually from https://docs.astral.sh/uv/ and re-run."
        exit 1
    }
    $env:Path = "$HOME\.local\bin;$HOME\.cargo\bin;$env:Path"
}

if (-not $Source) {
    $repoBackend = Join-Path $PSScriptRoot "..\backend"
    if (Test-Path (Join-Path $repoBackend "pyproject.toml")) {
        $Source = (Resolve-Path $repoBackend).Path
    } else {
        $Source = "git+https://github.com/siiyad/downlodly-web.git#subdirectory=backend"
    }
}

Write-Host "Installing downlodly-helper from: $Source"
uv tool install --force $Source
if ($LASTEXITCODE -ne 0) {
    Write-Error "downlodly-helper installation failed."
    exit 1
}

Write-Host ""
Write-Host "Installed cleanly. Next steps:"
Write-Host "  1. Check dependencies:  downlodly-helper doctor"
Write-Host "  2. Start local helper:  downlodly-helper start"
Write-Host ""
Write-Host "Note: On Windows, Chrome/Edge/Brave (127+) use App-Bound Encryption for cookies."
Write-Host "Use Firefox (--cookies-from-browser firefox) or export cookies.txt if a site requires login."
