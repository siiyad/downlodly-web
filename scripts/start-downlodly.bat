@echo off
setlocal EnableExtensions EnableDelayedExpansion

pushd "%~dp0.." >nul
set "ROOT_DIR=%CD%"
popd >nul

set "SCRIPTS_DIR=%ROOT_DIR%\scripts"
set "BACKEND_DIR=%ROOT_DIR%\backend"
set "FRONTEND_DIR=%ROOT_DIR%\frontend"
set "VENV_PYTHON=%BACKEND_DIR%\.venv\Scripts\python.exe"
set "BACKEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-backend.pid"
set "FRONTEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-frontend.pid"
set "BACKEND_LOG=%SCRIPTS_DIR%\.downlodly-backend.log"
set "FRONTEND_LOG=%SCRIPTS_DIR%\.downlodly-frontend.log"

echo Starting Downlodly...

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js was not found on PATH. Install Node.js 20+ and try again.
    pause
    exit /b 1
)

if not exist "%VENV_PYTHON%" (
    echo Setting up local Python environment ^(first run^)...
    where python >nul 2>&1
    if not errorlevel 1 (
        python -m venv "%BACKEND_DIR%\.venv"
    ) else (
        where py >nul 2>&1
        if errorlevel 1 (
            echo [ERROR] Python 3.12+ was not found on PATH. Install Python and try again.
            pause
            exit /b 1
        )
        py -3 -m venv "%BACKEND_DIR%\.venv"
    )
    if errorlevel 1 (
        echo [ERROR] Failed to create Python virtual environment.
        pause
        exit /b 1
    )
    "%VENV_PYTHON%" -m pip install --upgrade pip
    "%VENV_PYTHON%" -m pip install -r "%BACKEND_DIR%\requirements.txt"
    if errorlevel 1 (
        echo [ERROR] Failed to install backend Python dependencies.
        pause
        exit /b 1
    )
)

set "NEEDS_FRONTEND_INSTALL=0"
if not exist "%FRONTEND_DIR%\node_modules\next\dist\bin\next" set "NEEDS_FRONTEND_INSTALL=1"
if not exist "%FRONTEND_DIR%\node_modules\@ffmpeg\ffmpeg\package.json" set "NEEDS_FRONTEND_INSTALL=1"

if "!NEEDS_FRONTEND_INSTALL!"=="1" (
    echo Installing frontend packages...
    pushd "%FRONTEND_DIR%" >nul
    call npm.cmd install --no-audit --no-fund
    set "NPM_ERR=!ERRORLEVEL!"
    popd >nul
    if not "!NPM_ERR!"=="0" (
        echo [ERROR] Failed to install frontend packages.
        pause
        exit /b 1
    )
    if exist "%FRONTEND_DIR%\.next\BUILD_ID" del /q "%FRONTEND_DIR%\.next\BUILD_ID" >nul 2>&1
)

if not exist "%FRONTEND_DIR%\public\media-engine\core.wasm" (
    pushd "%FRONTEND_DIR%" >nul
    call node scripts\sync-media-core.mjs
    popd >nul
)

if not exist "%FRONTEND_DIR%\.next\BUILD_ID" (
    echo Building Downlodly UI ^(first run^)...
    set "RAYON_NUM_THREADS=1"
    pushd "%FRONTEND_DIR%" >nul
    call npm.cmd run build
    set "BUILD_ERR=!ERRORLEVEL!"
    popd >nul
    if not "!BUILD_ERR!"=="0" (
        echo [ERROR] Frontend build failed.
        pause
        exit /b 1
    )
)

rem Check if already running cleanly
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3000/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 (
    echo Downlodly is already running at http://localhost:3000
    if not "%DOWNLODLY_NO_BROWSER%"=="1" start "" "http://localhost:3000"
    exit /b 0
)

call "%SCRIPTS_DIR%\stop-downlodly.bat" quiet

set "DOWNLODLY_API_URL=http://127.0.0.1:8000"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath '%VENV_PYTHON%' -ArgumentList '-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8000' -WorkingDirectory '%BACKEND_DIR%' -WindowStyle Hidden -RedirectStandardOutput '%BACKEND_LOG%' -RedirectStandardError '%SCRIPTS_DIR%\.downlodly-backend.err.log' -PassThru; Set-Content -Path '%BACKEND_PID_FILE%' -Value $p.Id -NoNewline"
if errorlevel 1 (
    echo [ERROR] Could not launch backend worker.
    pause
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath 'node' -ArgumentList 'node_modules\next\dist\bin\next','start','--port','3000' -WorkingDirectory '%FRONTEND_DIR%' -WindowStyle Hidden -RedirectStandardOutput '%FRONTEND_LOG%' -RedirectStandardError '%SCRIPTS_DIR%\.downlodly-frontend.err.log' -PassThru; Set-Content -Path '%FRONTEND_PID_FILE%' -Value $p.Id -NoNewline"
if errorlevel 1 (
    echo [ERROR] Could not launch frontend server.
    call "%SCRIPTS_DIR%\stop-downlodly.bat" quiet
    pause
    exit /b 1
)

echo Waiting for local services to become ready...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ok = $false; for ($i = 0; $i -lt 45; $i++) { try { $b = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8000/api/health' -TimeoutSec 2; $f = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3000/api/health' -TimeoutSec 2; if ($b.StatusCode -eq 200 -and $f.StatusCode -eq 200) { $ok = $true; break } } catch {} Start-Sleep -Seconds 1 }; if (-not $ok) { exit 1 }"
if errorlevel 1 (
    echo [ERROR] Downlodly failed to respond on localhost:3000. Check logs under scripts\.
    call "%SCRIPTS_DIR%\stop-downlodly.bat" quiet
    pause
    exit /b 1
)

echo Downlodly is running at http://localhost:3000
echo Use scripts\stop-downlodly.bat when you want to stop the background servers.
if not "%DOWNLODLY_NO_BROWSER%"=="1" start "" "http://localhost:3000"
exit /b 0
