param(
    [Parameter(Mandatory = $true)][string]$CloudflaredExe,
    [Parameter(Mandatory = $true)][string]$FrontendDir,
    [Parameter(Mandatory = $true)][string]$TunnelLog,
    [Parameter(Mandatory = $true)][string]$TunnelErr,
    [Parameter(Mandatory = $true)][string]$TunnelPidFile,
    [string]$SharedSecret = ""
)

$ErrorActionPreference = "Stop"

foreach ($f in @($TunnelLog, $TunnelErr)) {
    if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}

$cfProc = $null
try {
    $cfProc = Start-Process -FilePath $CloudflaredExe `
        -ArgumentList @("tunnel", "--url", "http://127.0.0.1:8000") `
        -WindowStyle Hidden `
        -RedirectStandardOutput $TunnelLog `
        -RedirectStandardError $TunnelErr `
        -PassThru
    Set-Content -Path $TunnelPidFile -Value $cfProc.Id -NoNewline

    Write-Host "Waiting for Cloudflare Tunnel URL..."
    $tunnelUrl = $null
    for ($i = 0; $i -lt 60; $i++) {
        if ($cfProc.HasExited) {
            throw "cloudflared exited unexpectedly (code $($cfProc.ExitCode)). Check $TunnelErr"
        }
        foreach ($logPath in @($TunnelErr, $TunnelLog)) {
            if (Test-Path $logPath) {
                $content = Get-Content -Path $logPath -Raw -ErrorAction SilentlyContinue
                if ($content -match '(https://[a-zA-Z0-9-]+\.trycloudflare\.com)') {
                    $tunnelUrl = $Matches[1]
                    break
                }
            }
        }
        if ($tunnelUrl) { break }
        Start-Sleep -Milliseconds 500
    }

    if (-not $tunnelUrl) {
        throw "Timed out waiting for trycloudflare.com URL. Check $TunnelErr"
    }

    Write-Host "[OK] Tunnel URL captured: $tunnelUrl" -ForegroundColor Cyan
    Write-Host "Verifying tunnel health ($tunnelUrl/api/health)..."

    $healthy = $false
    for ($i = 0; $i -lt 20; $i++) {
        try {
            $resp = Invoke-WebRequest -UseBasicParsing -Uri "$tunnelUrl/api/health" -TimeoutSec 5
            if ($resp.StatusCode -eq 200) {
                $json = $resp.Content | ConvertFrom-Json
                if ($json.status -eq "ok") {
                    $healthy = $true
                    break
                }
            }
        } catch {
            # Wait for trycloudflare DNS propagation
        }
        Start-Sleep -Seconds 2
    }

    if (-not $healthy) {
        throw "Tunnel URL $tunnelUrl/api/health did not return 200 {status:ok}."
    }

    Write-Host "[OK] Tunnel health verified: 200 {`"status`":`"ok`"}" -ForegroundColor Green
    Write-Host ""
    Write-Host "Syncing Vercel Production primary backend (DOWNLODLY_API_URL only; fallback URL remains intact)..." -ForegroundColor Cyan

    Push-Location $FrontendDir
    try {
        & npx vercel env add DOWNLODLY_API_URL --environment production --value $tunnelUrl --force --yes
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to update DOWNLODLY_API_URL in Vercel Production."
        }

        if ($SharedSecret) {
            & npx vercel env add DOWNLODLY_SHARED_SECRET --environment production --value $SharedSecret --force --yes
            if ($LASTEXITCODE -ne 0) {
                throw "Failed to update DOWNLODLY_SHARED_SECRET in Vercel Production."
            }
        } else {
            & npx vercel env remove DOWNLODLY_SHARED_SECRET --environment production --confirm-name DOWNLODLY_SHARED_SECRET 2>$null | Out-Null
        }

        Write-Host ""
        Write-Host "Deploying https://downlodly.vercel.app to Production..." -ForegroundColor Cyan
        & npx vercel --prod --yes
        if ($LASTEXITCODE -ne 0) {
            throw "Vercel production deployment failed."
        }
    } finally {
        Pop-Location
    }

    Write-Host "Verifying live Vercel site (https://downlodly.vercel.app/api/health)..."
    $liveOk = $false
    for ($i = 0; $i -lt 10; $i++) {
        try {
            $liveResp = Invoke-WebRequest -UseBasicParsing -Uri "https://downlodly.vercel.app/api/health" -TimeoutSec 10
            if ($liveResp.StatusCode -eq 200) {
                $liveJson = $liveResp.Content | ConvertFrom-Json
                if ($liveJson.status -eq "ok") {
                    $liveOk = $true
                    break
                }
            }
        } catch {}
        Start-Sleep -Seconds 2
    }

    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "  TUNNEL LIVE & SYNCED TO VERCEL PRODUCTION" -ForegroundColor Green
    Write-Host "  Public Site : https://downlodly.vercel.app" -ForegroundColor Green
    Write-Host "  Tunnel URL  : $tunnelUrl" -ForegroundColor Green
    if ($liveOk) {
        Write-Host "  Live Health : 200 {`"status`":`"ok`"}" -ForegroundColor Green
    } else {
        Write-Host "  Live Health : Pending propagation (check https://downlodly.vercel.app/api/health)" -ForegroundColor Yellow
    }
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "Keep this window open while using the tunnel."
    Write-Host "Press Ctrl+C (or run scripts\switch-to-render.bat later) to stop."
    Write-Host ""

    while (-not $cfProc.HasExited) {
        Start-Sleep -Seconds 2
    }
} finally {
    if ($cfProc -and -not $cfProc.HasExited) {
        Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path $TunnelPidFile) {
        Remove-Item $TunnelPidFile -Force -ErrorAction SilentlyContinue
    }
}
