param(
    [Parameter(Mandatory = $true)][string]$CloudflaredExe,
    [Parameter(Mandatory = $true)][string]$FrontendDir,
    [Parameter(Mandatory = $true)][string]$TunnelLog,
    [Parameter(Mandatory = $true)][string]$TunnelErr,
    [Parameter(Mandatory = $true)][string]$TunnelPidFile,
    [string]$SharedSecret = "",
    [string]$Protocol = "http2",
    [int]$MaxDnsWaitSec = 900
)

$ErrorActionPreference = "Stop"

# Ensure PowerShell 5.1 (.NET Framework) uses TLS 1.2+ for any HTTPS calls
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$curlPath = $null
$curlCmd = Get-Command curl.exe -ErrorAction SilentlyContinue
if ($curlCmd) {
    $curlPath = $curlCmd.Source
}

function Read-LogText {
    param([string[]]$Paths)
    $parts = @()
    foreach ($p in $Paths) {
        if (-not (Test-Path $p)) { continue }
        $fs = $null
        $sr = $null
        try {
            $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            $sr = New-Object System.IO.StreamReader($fs)
            $parts += $sr.ReadToEnd()
        } catch {
            # Ignore transient read errors while cloudflared writes logs
        } finally {
            if ($sr) { $sr.Dispose() }
            elseif ($fs) { $fs.Dispose() }
        }
    }
    return ($parts -join "`n")
}

function Clear-DnsCacheSafe {
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & ipconfig /flushdns 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  [DNS] Flushed Windows DNS resolver cache." -ForegroundColor DarkGray
        } else {
            Write-Host "  [DNS] ipconfig /flushdns skipped (exit $LASTEXITCODE; likely requires elevation)." -ForegroundColor DarkGray
        }
    } catch {
        Write-Host "  [DNS] ipconfig /flushdns failed ($($_.Exception.Message)); continuing." -ForegroundColor DarkGray
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Resolve-HostnameDoH {
    param(
        [Parameter(Mandatory = $true)][string]$Hostname,
        [int]$MaxTimeSec = 8
    )

    if (-not $curlPath) {
        return [PSCustomObject]@{ State = "unavailable"; Addresses = @(); Detail = "curl.exe not found" }
    }

    $endpoints = @(
        @{ Name = "1.1.1.1"; Url = "https://1.1.1.1/dns-query?name=$Hostname&type=A"; Header = "accept: application/dns-json" },
        @{ Name = "dns.google"; Url = "https://dns.google/resolve?name=$Hostname&type=A"; Header = $null }
    )

    $lastDetail = "no DoH endpoint queried"
    foreach ($ep in $endpoints) {
        $curlArgs = @("-fsS", "--max-time", "$MaxTimeSec")
        if ($ep.Header) { $curlArgs += @("-H", $ep.Header) }
        $curlArgs += $ep.Url

        $stdoutLines = @()
        $stderrLines = @()
        $exitCode = -1
        $prevEap = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            $rawOutput = & $curlPath @curlArgs 2>&1
            $exitCode = $LASTEXITCODE
            foreach ($item in $rawOutput) {
                if ($item -is [System.Management.Automation.ErrorRecord]) {
                    $stderrLines += $item.Exception.Message
                } else {
                    $stdoutLines += [string]$item
                }
            }
        } finally {
            $ErrorActionPreference = $prevEap
        }

        if ($exitCode -ne 0) {
            $errMsg = ($stderrLines -join " ").Trim()
            $lastDetail = "$($ep.Name) curl exit $exitCode ($errMsg)"
            continue
        }

        $rawJson = ($stdoutLines -join "`n").Trim()
        try {
            $json = $rawJson | ConvertFrom-Json
        } catch {
            $lastDetail = "$($ep.Name) invalid JSON"
            continue
        }

        $status = [int]$json.Status
        $ips = @()
        if ($json.Answer) {
            $ips = @($json.Answer | Where-Object { $_.type -eq 1 -and $_.data } | ForEach-Object { [string]$_.data })
        }

        if ($status -eq 0 -and $ips.Count -gt 0) {
            return [PSCustomObject]@{
                State     = "resolved"
                Addresses = $ips
                Detail    = "$($ep.Name) returned $($ips -join ', ')"
            }
        }

        if ($status -eq 3) {
            return [PSCustomObject]@{
                State     = "nxdomain"
                Addresses = @()
                Detail    = "$($ep.Name) returned NXDOMAIN (Status 3)"
            }
        }

        $lastDetail = "$($ep.Name) returned Status $status"
    }

    return [PSCustomObject]@{
        State     = "error"
        Addresses = @()
        Detail    = $lastDetail
    }
}

function Invoke-HealthCheck {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [switch]$UseDoH,
        [string]$ResolveIp = "",
        [int]$MaxTimeSec = 8
    )

    if ($curlPath) {
        $curlArgs = @("-fsS", "--max-time", "$MaxTimeSec", "-w", "`n__STATUS__:%{http_code}")
        if ($ResolveIp) {
            $uri = [uri]$Url
            $port = if ($uri.Port -gt 0) { $uri.Port } elseif ($uri.Scheme -eq "https") { 443 } else { 80 }
            $curlArgs += @("--resolve", "$($uri.Host):${port}:$ResolveIp")
        } elseif ($UseDoH) {
            $curlArgs += @("--doh-url", "https://1.1.1.1/dns-query")
        }
        $curlArgs += $Url

        $stdoutLines = @()
        $stderrLines = @()
        $exitCode = -1
        $prevEap = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            $rawOutput = & $curlPath @curlArgs 2>&1
            $exitCode = $LASTEXITCODE
            foreach ($item in $rawOutput) {
                if ($item -is [System.Management.Automation.ErrorRecord]) {
                    $stderrLines += $item.Exception.Message
                } else {
                    $stdoutLines += [string]$item
                }
            }
        } finally {
            $ErrorActionPreference = $prevEap
        }

        $stdout = ($stdoutLines -join "`n").Trim()
        $stderr = ($stderrLines -join " ").Trim()
        $httpCode = "000"
        $body = $stdout
        if ($stdout -match '(?s)^(.*?)\r?\n?__STATUS__:(\d{3})$') {
            $body = $Matches[1].Trim()
            $httpCode = $Matches[2]
        }

        $ok = $false
        $jsonErr = $null
        if ($exitCode -eq 0 -and $httpCode -eq "200") {
            try {
                $json = $body | ConvertFrom-Json
                if ($json.status -eq "ok") {
                    $ok = $true
                } else {
                    $jsonErr = "unexpected body: $body"
                }
            } catch {
                $jsonErr = "invalid JSON body: $body"
            }
        }

        $isDnsError = ($exitCode -eq 6) -or ($stderr -match 'Could not resolve host|resolve host')
        $detail = if ($stderr) {
            $stderr
        } elseif ($jsonErr) {
            $jsonErr
        } elseif ($body) {
            "body: $body"
        } else {
            "no error detail"
        }

        return [PSCustomObject]@{
            Ok         = $ok
            ExitCode   = $exitCode
            HttpCode   = $httpCode
            Body       = $body
            Error      = $detail
            IsDnsError = $isDnsError
            UsedDoH    = [bool]$UseDoH
            Summary    = "HTTP $httpCode | curl exit $exitCode | $detail"
        }
    }

    # Fallback if curl.exe is not available (TLS 1.2 is already enabled above)
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec $MaxTimeSec
        $code = [int]$resp.StatusCode
        $body = ([string]$resp.Content).Trim()
        $ok = $false
        $detail = "unexpected body: $body"
        if ($code -eq 200) {
            try {
                $json = $body | ConvertFrom-Json
                if ($json.status -eq "ok") {
                    $ok = $true
                    $detail = "ok"
                }
            } catch {
                $detail = "invalid JSON body: $body"
            }
        }
        return [PSCustomObject]@{
            Ok         = $ok
            ExitCode   = if ($ok) { 0 } else { 1 }
            HttpCode   = "$code"
            Body       = $body
            Error      = $detail
            IsDnsError = $false
            UsedDoH    = $false
            Summary    = "HTTP $code | $detail"
        }
    } catch {
        $msg = $_.Exception.Message
        $statusCode = "000"
        if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
            $statusCode = "$([int]$_.Exception.Response.StatusCode)"
        }
        $isDnsError = $msg -match 'remote name could not be resolved|No such host|NameResolutionFailure'
        return [PSCustomObject]@{
            Ok         = $false
            ExitCode   = 1
            HttpCode   = $statusCode
            Body       = ""
            Error      = $msg
            IsDnsError = $isDnsError
            UsedDoH    = $false
            Summary    = "HTTP $statusCode | $msg"
        }
    }
}

foreach ($f in @($TunnelLog, $TunnelErr)) {
    if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue }
}

$cfProc = $null
try {
    $cfArgs = @("tunnel", "--protocol", $Protocol, "--url", "http://127.0.0.1:8000")
    Write-Host "Starting cloudflared ($($cfArgs -join ' '))..."
    $cfProc = Start-Process -FilePath $CloudflaredExe `
        -ArgumentList $cfArgs `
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
        $content = Read-LogText -Paths @($TunnelErr, $TunnelLog)
        if ($content -match '(https://[a-zA-Z0-9-]+\.trycloudflare\.com)') {
            $tunnelUrl = ($Matches[1] -replace '[\r\n]+', '').Trim().TrimEnd('/')
            break
        }
        Start-Sleep -Milliseconds 500
    }

    if (-not $tunnelUrl) {
        throw "Timed out waiting for trycloudflare.com URL. Check $TunnelErr"
    }

    Write-Host "[OK] Tunnel URL captured: $tunnelUrl" -ForegroundColor Cyan
    Write-Host "Waiting for cloudflared tunnel connection registration..."

    $registered = $false
    $regInfo = ""
    for ($i = 0; $i -lt 60; $i++) {
        if ($cfProc.HasExited) {
            throw "cloudflared exited unexpectedly before registering (code $($cfProc.ExitCode)). Check $TunnelErr"
        }
        $content = Read-LogText -Paths @($TunnelErr, $TunnelLog)
        if ($content -match '(?m)^.*Registered tunnel connection.*$') {
            $registered = $true
            $regLine = $Matches[0]
            $details = @()
            if ($regLine -match 'location=(\S+)') { $details += "location=$($Matches[1])" }
            if ($regLine -match 'protocol=(\S+)') { $details += "protocol=$($Matches[1])" }
            if ($details.Count -gt 0) { $regInfo = " ($($details -join ', '))" }
            break
        }
        Start-Sleep -Milliseconds 500
    }

    if ($registered) {
        Write-Host "[OK] Tunnel connection registered$regInfo." -ForegroundColor Cyan
    } else {
        Write-Host "[WARN] Did not observe 'Registered tunnel connection' within 30s. Waiting 5s before DNS check..." -ForegroundColor Yellow
        Start-Sleep -Seconds 5
    }

    # Check authoritative DNS over HTTPS first so Windows / hotspot DNS does not negative-cache NXDOMAIN.
    # Cloudflare Quick Tunnels can take 2-14+ minutes to publish new *.trycloudflare.com records
    # (upstream issue: cloudflare/cloudflared#1835). Keep the tunnel running while waiting.
    $tunnelHost = ([uri]$tunnelUrl).Host
    $resolvedIps = @()
    $dohIntervalSec = 15
    $dohErrors = 0
    $dnsWaitWatch = [System.Diagnostics.Stopwatch]::StartNew()
    Write-Host "Checking public DNS propagation via DoH for $tunnelHost (avoids OS NXDOMAIN caching)..."

    while ($dnsWaitWatch.Elapsed.TotalSeconds -lt $MaxDnsWaitSec) {
        if ($cfProc.HasExited) {
            throw "cloudflared exited unexpectedly while waiting for DNS (code $($cfProc.ExitCode)). Check $TunnelErr"
        }

        $doh = Resolve-HostnameDoH -Hostname $tunnelHost -MaxTimeSec 8
        if ($doh.State -eq "resolved") {
            $resolvedIps = $doh.Addresses
            $elapsed = [int]$dnsWaitWatch.Elapsed.TotalSeconds
            Write-Host "[OK] Public DNS published after ${elapsed}s ($($doh.Detail))." -ForegroundColor Cyan
            break
        }

        if ($doh.State -eq "unavailable") {
            Write-Host "  [DNS] DoH unavailable ($($doh.Detail)); waiting 5s before direct health check..." -ForegroundColor Yellow
            Start-Sleep -Seconds 5
            break
        }

        if ($doh.State -eq "error") {
            $dohErrors++
            Write-Host "  [DNS] DoH probe error ($dohErrors/3): $($doh.Detail)" -ForegroundColor Yellow
            if ($dohErrors -ge 3) {
                Write-Host "  [DNS] DoH unreachable; falling back to direct curl health checks." -ForegroundColor Yellow
                break
            }
        } else {
            $dohErrors = 0
            $elapsed = [int]$dnsWaitWatch.Elapsed.TotalSeconds
            $mins = [Math]::Floor($elapsed / 60)
            $secs = $elapsed % 60
            $stamp = "{0:00}:{1:00}" -f $mins, $secs
            if ($elapsed -lt 15) {
                Write-Host "  [DNS $stamp] $($doh.Detail) - waiting for Cloudflare to publish record (do not restart; restarting resets the queue)..." -ForegroundColor DarkGray
            } else {
                Write-Host "  [DNS $stamp] $($doh.Detail) (Cloudflare quick-tunnel DNS can take 2-14 min; see cloudflare/cloudflared#1835)..." -ForegroundColor Yellow
            }
        }

        for ($s = 0; $s -lt $dohIntervalSec; $s++) {
            if ($cfProc.HasExited) {
                throw "cloudflared exited unexpectedly while waiting for DNS (code $($cfProc.ExitCode)). Check $TunnelErr"
            }
            if ($dnsWaitWatch.Elapsed.TotalSeconds -ge $MaxDnsWaitSec) { break }
            Start-Sleep -Seconds 1
        }
    }
    $dnsWaitWatch.Stop()

    if ($resolvedIps.Count -eq 0 -and $dohErrors -lt 3 -and $curlPath) {
        throw "Timed out after ${MaxDnsWaitSec}s waiting for Cloudflare to publish DNS for $tunnelHost (still NXDOMAIN on authoritative DNS; see cloudflare/cloudflared#1835). Check $TunnelErr"
    }

    $healthUrl = "$tunnelUrl/api/health"
    Write-Host "Verifying tunnel health ($healthUrl)..."

    $maxAttempts = 15
    $retryDelaySec = 3
    $healthy = $false
    $healthyMode = ""
    $dnsFlushed = $false
    $lastDiag = "no probe executed"

    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        if ($cfProc.HasExited) {
            throw "cloudflared exited unexpectedly during health check (code $($cfProc.ExitCode)). Check $TunnelErr"
        }

        $res = Invoke-HealthCheck -Url $healthUrl -MaxTimeSec 8
        if ($res.Ok) {
            $healthy = $true
            $healthyMode = "system"
            break
        }

        Write-Host "  [Attempt $attempt/$maxAttempts] $($res.Summary)" -ForegroundColor Yellow
        $lastDiag = $res.Summary

        if ($res.IsDnsError) {
            if (-not $dnsFlushed) {
                Clear-DnsCacheSafe
                $dnsFlushed = $true
            }
            if ($curlPath) {
                $dohRes = Invoke-HealthCheck -Url $healthUrl -UseDoH -MaxTimeSec 8
                if ($dohRes.Ok) {
                    $healthy = $true
                    $healthyMode = "doh"
                    break
                }
                Write-Host "  [Attempt $attempt/$maxAttempts] DoH (1.1.1.1) failed: $($dohRes.Summary)" -ForegroundColor Yellow
                $lastDiag = "$($res.Summary) | DoH: $($dohRes.Summary)"

                if ($dohRes.IsDnsError -and $resolvedIps.Count -gt 0) {
                    $ipRes = Invoke-HealthCheck -Url $healthUrl -ResolveIp $resolvedIps[0] -MaxTimeSec 8
                    if ($ipRes.Ok) {
                        $healthy = $true
                        $healthyMode = "resolve:$($resolvedIps[0])"
                        break
                    }
                    Write-Host "  [Attempt $attempt/$maxAttempts] --resolve $($resolvedIps[0]) failed: $($ipRes.Summary)" -ForegroundColor Yellow
                    $lastDiag = "$lastDiag | resolve($($resolvedIps[0])): $($ipRes.Summary)"
                }
            }
        }

        if ($attempt -lt $maxAttempts) {
            Start-Sleep -Seconds $retryDelaySec
        }
    }

    if (-not $healthy) {
        throw "Tunnel URL $healthUrl did not return 200 {`"status`":`"ok`"} after $maxAttempts attempts. Last error: $lastDiag. Check $TunnelErr"
    }

    if ($healthyMode -eq "system") {
        Write-Host "[OK] Tunnel health verified: 200 {`"status`":`"ok`"}" -ForegroundColor Green
    } elseif ($healthyMode -eq "doh") {
        Write-Host "[OK] Tunnel health verified via DoH (1.1.1.1): 200 {`"status`":`"ok`"}" -ForegroundColor Green
        Write-Host "[INFO] Local OS/ISP DNS has not resolved the new subdomain yet; Vercel uses global DNS." -ForegroundColor Yellow
    } else {
        Write-Host "[OK] Tunnel health verified via DoH-resolved IP ($healthyMode): 200 {`"status`":`"ok`"}" -ForegroundColor Green
        Write-Host "[INFO] Local OS/ISP DNS and 1.1.1.1 still had a negative cache; Vercel uses global DNS." -ForegroundColor Yellow
    }
    Write-Host ""
    Write-Host "Syncing Vercel Production primary backend (DOWNLODLY_API_URL only; fallback URL remains intact)..." -ForegroundColor Cyan

    $cleanTunnelUrl = ($tunnelUrl -replace '[\r\n]+', '').Trim().TrimEnd('/')
    $cleanSharedSecret = ($SharedSecret -replace '[\r\n]+', '').Trim()

    Push-Location $FrontendDir
    try {
        & npx vercel env add DOWNLODLY_API_URL --environment production --value $cleanTunnelUrl --force --yes
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to update DOWNLODLY_API_URL in Vercel Production."
        }

        if ($cleanSharedSecret) {
            & npx vercel env add DOWNLODLY_SHARED_SECRET --environment production --value $cleanSharedSecret --force --yes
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
    $lastLiveDiag = "no probe executed"
    for ($i = 1; $i -le 10; $i++) {
        $liveRes = Invoke-HealthCheck -Url "https://downlodly.vercel.app/api/health" -MaxTimeSec 10
        if ($liveRes.Ok) {
            $liveOk = $true
            break
        }
        $lastLiveDiag = $liveRes.Summary
        if ($liveRes.IsDnsError -and $curlPath) {
            $liveDohRes = Invoke-HealthCheck -Url "https://downlodly.vercel.app/api/health" -UseDoH -MaxTimeSec 10
            if ($liveDohRes.Ok) {
                $liveOk = $true
                break
            }
            $lastLiveDiag = "$($liveRes.Summary) | DoH: $($liveDohRes.Summary)"
        }
        if ($i -lt 10) {
            Start-Sleep -Seconds 2
        }
    }
    if (-not $liveOk) {
        Write-Host "  [WARN] Last Vercel health check result: $lastLiveDiag" -ForegroundColor Yellow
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
