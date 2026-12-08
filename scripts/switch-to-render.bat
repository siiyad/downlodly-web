@echo off
setlocal EnableExtensions

pushd "%~dp0.." >nul
set "ROOT_DIR=%CD%"
popd >nul

set "SCRIPTS_DIR=%ROOT_DIR%\scripts"
set "FRONTEND_DIR=%ROOT_DIR%\frontend"
set "RENDER_URL=https://downlodly-api.onrender.com"

echo ============================================================
echo   Downlodly Switch to 24/7 Render Backend
echo ============================================================
echo.

where npx >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js / npx was not found on PATH. Install Node.js 20+ and try again.
    pause
    exit /b 1
)

echo Stopping local tunnel and local backend...
call "%SCRIPTS_DIR%\stop-downlodly.bat" quiet
echo [OK] Local tunnel and backend stopped.
echo.

echo Checking Render backend health (%RENDER_URL%/api/health)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ok = $false; for ($i = 0; $i -lt 12; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%RENDER_URL%/api/health' -TimeoutSec 10; if ($r.StatusCode -eq 200) { $ok = $true; break } } catch {} Start-Sleep -Seconds 3 }; if (-not $ok) { Write-Host '[WARN] Render backend is still waking up; continuing Vercel switch...' -ForegroundColor Yellow } else { Write-Host '[OK] Render backend is healthy.' -ForegroundColor Green }"

echo.
echo Resetting Vercel Production environment to Render...
pushd "%FRONTEND_DIR%" >nul

call npx vercel env add DOWNLODLY_API_URL --environment production --value "%RENDER_URL%" --force --yes
if errorlevel 1 (
    popd >nul
    echo [ERROR] Failed to reset DOWNLODLY_API_URL in Vercel Production.
    pause
    exit /b 1
)

call npx vercel env remove DOWNLODLY_SHARED_SECRET --environment production --confirm-name DOWNLODLY_SHARED_SECRET >nul 2>&1

echo.
echo Deploying https://downlodly.vercel.app to Production...
call npx vercel --prod --yes
set "DEPLOY_ERR=%ERRORLEVEL%"
popd >nul

if not "%DEPLOY_ERR%"=="0" (
    echo [ERROR] Vercel production deployment failed.
    pause
    exit /b 1
)

echo.
echo Verifying live Vercel health (https://downlodly.vercel.app/api/health)...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ok = $false; for ($i = 0; $i -lt 10; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'https://downlodly.vercel.app/api/health' -TimeoutSec 10; if ($r.StatusCode -eq 200) { Write-Host ('[OK] Live health: ' + $r.Content) -ForegroundColor Green; $ok = $true; break } } catch {} Start-Sleep -Seconds 2 }; if (-not $ok) { Write-Host '[WARN] Health check did not return 200 yet; check https://downlodly.vercel.app/api/health' -ForegroundColor Yellow }"

echo.
echo ============================================================
echo   Switched back to Render 24/7 Backend!
echo   Public Site : https://downlodly.vercel.app
echo   API Target  : %RENDER_URL%
echo ============================================================
exit /b 0
