@echo off
setlocal EnableExtensions EnableDelayedExpansion

pushd "%~dp0.." >nul
set "ROOT_DIR=%CD%"
popd >nul

set "SCRIPTS_DIR=%ROOT_DIR%\scripts"
set "BACKEND_DIR=%ROOT_DIR%\backend"
set "VENV_PYTHON=%BACKEND_DIR%\.venv\Scripts\python.exe"
set "TUNNEL_ENV=%ROOT_DIR%\.env.tunnel"
if not exist "%TUNNEL_ENV%" if exist "%BACKEND_DIR%\.env.tunnel" set "TUNNEL_ENV=%BACKEND_DIR%\.env.tunnel"
set "BACKEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-tunnel-backend.pid"
set "BACKEND_LOG=%SCRIPTS_DIR%\.downlodly-tunnel-backend.log"
set "BACKEND_ERR=%SCRIPTS_DIR%\.downlodly-tunnel-backend.err.log"

echo ============================================================
echo   Downlodly Secure Cloudflare Tunnel Launcher
echo ============================================================
echo.

if not exist "%TUNNEL_ENV%" (
    echo Creating local tunnel secret file at .env.tunnel ...
    for /f "usebackq delims=" %%S in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })"`) do set "GENERATED_SECRET=%%S"
    (
        echo # Server-only shared secret for Cloudflare Tunnel mode ^(never commit this file^)
        echo DOWNLODLY_SHARED_SECRET=!GENERATED_SECRET!
    ) > "%TUNNEL_ENV%"
    echo [INFO] Generated DOWNLODLY_SHARED_SECRET in .env.tunnel
    echo [INFO] Add that same DOWNLODLY_SHARED_SECRET in Vercel Project Settings ^> Environment Variables.
    echo.
)

for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%TUNNEL_ENV%") do (
    set "KEY=%%~A"
    set "VAL=%%~B"
    if not "!KEY!"=="" set "!KEY!=!VAL!"
)

if defined DOWNLODLY_SHARED_SECRET (
    echo [AUTH] X-Downlodly-Key protection ENABLED ^(loaded from .env.tunnel^).
) else (
    echo [WARN] DOWNLODLY_SHARED_SECRET is empty in .env.tunnel. Anyone with the tunnel URL can call the API.
)

if not exist "%VENV_PYTHON%" (
    echo Setting up local Python environment...
    where python >nul 2>&1
    if not errorlevel 1 (
        python -m venv "%BACKEND_DIR%\.venv"
    ) else (
        where py >nul 2>&1
        if errorlevel 1 (
            echo [ERROR] Python 3.12+ was not found on PATH.
            pause
            exit /b 1
        )
        py -3 -m venv "%BACKEND_DIR%\.venv"
    )
    "%VENV_PYTHON%" -m pip install --upgrade pip
    "%VENV_PYTHON%" -m pip install -r "%BACKEND_DIR%\requirements.txt"
    if errorlevel 1 (
        echo [ERROR] Failed to install backend Python dependencies.
        pause
        exit /b 1
    )
)

set "CLOUDFLARED_EXE="
for /f "delims=" %%C in ('where cloudflared 2^>nul') do if not defined CLOUDFLARED_EXE set "CLOUDFLARED_EXE=%%~fC"
if not defined CLOUDFLARED_EXE if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=%ProgramFiles%\cloudflared\cloudflared.exe"
if not defined CLOUDFLARED_EXE if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
if not defined CLOUDFLARED_EXE if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe" set "CLOUDFLARED_EXE=%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe"

if not defined CLOUDFLARED_EXE (
    echo [INFO] cloudflared not found. Attempting installation via winget...
    where winget >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] winget is not available. Install cloudflared manually with:
        echo         winget install --id Cloudflare.cloudflared -e
        pause
        exit /b 1
    )
    winget install --id Cloudflare.cloudflared -e --accept-package-agreements --accept-source-agreements
    for /f "delims=" %%C in ('where cloudflared 2^>nul') do if not defined CLOUDFLARED_EXE set "CLOUDFLARED_EXE=%%~fC"
    if not defined CLOUDFLARED_EXE if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=%ProgramFiles%\cloudflared\cloudflared.exe"
    if not defined CLOUDFLARED_EXE if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CLOUDFLARED_EXE=%ProgramFiles(x86)%\cloudflared\cloudflared.exe"
    if not defined CLOUDFLARED_EXE if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe" set "CLOUDFLARED_EXE=%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe"
    if not defined CLOUDFLARED_EXE (
        echo [ERROR] cloudflared was not found after install. Re-open terminal or run:
        echo         winget install --id Cloudflare.cloudflared -e
        pause
        exit /b 1
    )
)

rem Stop any existing Downlodly local servers so 127.0.0.1:8000 starts with tunnel env
call "%SCRIPTS_DIR%\stop-downlodly.bat" quiet
if exist "%BACKEND_PID_FILE%" (
    set /p OLD_BE_PID=<"%BACKEND_PID_FILE%"
    if defined OLD_BE_PID taskkill /PID !OLD_BE_PID! /T /F >nul 2>&1
    del /q "%BACKEND_PID_FILE%" >nul 2>&1
)

echo.
echo Starting local Downlodly FastAPI backend on http://127.0.0.1:8000 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath '%VENV_PYTHON%' -ArgumentList '-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8000' -WorkingDirectory '%BACKEND_DIR%' -WindowStyle Hidden -RedirectStandardOutput '%BACKEND_LOG%' -RedirectStandardError '%BACKEND_ERR%' -PassThru; Set-Content -Path '%BACKEND_PID_FILE%' -Value $p.Id -NoNewline"
if errorlevel 1 (
    echo [ERROR] Failed to start FastAPI backend.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ok = $false; for ($i = 0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { $ok = $true; break } } catch {} Start-Sleep -Milliseconds 500 }; if (-not $ok) { exit 1 }"
if errorlevel 1 (
    echo [ERROR] Backend did not become healthy on http://127.0.0.1:8000/api/health.
    echo         Check logs: %BACKEND_ERR%
    goto :cleanup
)

echo [OK] Local FastAPI backend is healthy on http://127.0.0.1:8000
echo Starting Cloudflare Tunnel... Press Ctrl+C to stop both tunnel and backend.
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$announced = $false;" ^
    "& '%CLOUDFLARED_EXE%' tunnel --url http://127.0.0.1:8000 2>&1 | ForEach-Object {" ^
    "  $line = $_.ToString();" ^
    "  Write-Host $line;" ^
    "  if (-not $announced -and $line -match '(https://[a-zA-Z0-9-]+\.trycloudflare\.com)') {" ^
    "    $announced = $true;" ^
    "    $u = $Matches[1];" ^
    "    Write-Host '';" ^
    "    Write-Host '============================================================' -ForegroundColor Green;" ^
    "    Write-Host ('  TUNNEL URL READY: ' + $u) -ForegroundColor Green;" ^
    "    Write-Host '============================================================' -ForegroundColor Green;" ^
    "    Write-Host '  Paste this into Vercel DOWNLODLY_API_URL (Production), or run:';" ^
    "    Write-Host ('    cd frontend && npx vercel env rm DOWNLODLY_API_URL production -y && echo ' + $u + ' | npx vercel env add DOWNLODLY_API_URL production && npx vercel --prod');" ^
    "    Write-Host '============================================================' -ForegroundColor Green;" ^
    "    Write-Host '';" ^
    "  }" ^
    "}"

:cleanup
echo.
echo Stopping local tunnel backend...
if exist "%BACKEND_PID_FILE%" (
    set /p BE_PID=<"%BACKEND_PID_FILE%"
    if defined BE_PID taskkill /PID !BE_PID! /T /F >nul 2>&1
    del /q "%BACKEND_PID_FILE%" >nul 2>&1
)
exit /b 0
