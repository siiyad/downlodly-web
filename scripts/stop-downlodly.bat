@echo off
setlocal EnableExtensions

pushd "%~dp0.." >nul
set "ROOT_DIR=%CD%"
popd >nul

set "SCRIPTS_DIR=%ROOT_DIR%\scripts"
set "BACKEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-backend.pid"
set "TUNNEL_BACKEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-tunnel-backend.pid"
set "TUNNEL_PID_FILE=%SCRIPTS_DIR%\.downlodly-tunnel.pid"
set "FRONTEND_PID_FILE=%SCRIPTS_DIR%\.downlodly-frontend.pid"

if exist "%FRONTEND_PID_FILE%" (
    set /p FE_PID=<"%FRONTEND_PID_FILE%"
    if defined FE_PID taskkill /PID %FE_PID% /T /F >nul 2>&1
    del /q "%FRONTEND_PID_FILE%" >nul 2>&1
)

if exist "%BACKEND_PID_FILE%" (
    set /p BE_PID=<"%BACKEND_PID_FILE%"
    if defined BE_PID taskkill /PID %BE_PID% /T /F >nul 2>&1
    del /q "%BACKEND_PID_FILE%" >nul 2>&1
)

if exist "%TUNNEL_BACKEND_PID_FILE%" (
    set /p TBE_PID=<"%TUNNEL_BACKEND_PID_FILE%"
    if defined TBE_PID taskkill /PID %TBE_PID% /T /F >nul 2>&1
    del /q "%TUNNEL_BACKEND_PID_FILE%" >nul 2>&1
)

if exist "%TUNNEL_PID_FILE%" (
    set /p CF_PID=<"%TUNNEL_PID_FILE%"
    if defined CF_PID taskkill /PID %CF_PID% /T /F >nul 2>&1
    del /q "%TUNNEL_PID_FILE%" >nul 2>&1
)

rem Clean up any lingering Downlodly listener or cloudflared tunnel scoped to this workspace/port 8000
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = '%ROOT_DIR%'.ToLower(); Get-CimInstance Win32_Process | Where-Object { (($_.Name -eq 'python.exe' -or $_.Name -eq 'node.exe') -and $_.CommandLine -and (($_.CommandLine.ToLower().Contains($root) -and $_.CommandLine -match 'uvicorn|next-server|next(\.js|\\dist\\bin\\next)?\s+start') -or ($_.CommandLine -match 'next-server \(v'))) -or ($_.Name -eq 'cloudflared.exe' -and $_.CommandLine -and $_.CommandLine -match '127\.0\.0\.1:8000') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

if not "%~1"=="quiet" (
    echo Downlodly local servers stopped cleanly.
)
exit /b 0
