param(
    [string]$Python = 'C:\Users\user\AppData\Local\Programs\Python\Python313\python.exe',
    [string]$FFmpeg = 'C:\Users\user\AppData\Local\Programs\compress-video\resources\ffmpeg.exe',
    [string]$TokenFile = (Join-Path $PSScriptRoot '..\private\pc-boost-token.txt'),
    [int]$Port = 18191,
    [switch]$MaintenanceStart,
    [string]$InitialConfigPath
)
$ErrorActionPreference = 'Stop'
$gatePath = Join-Path $PSScriptRoot 'runtime\ffmpeg-maintenance.json'
if (-not $MaintenanceStart -and (Test-Path -LiteralPath $gatePath)) {
    $gate = Get-Content -LiteralPath $gatePath -Raw | ConvertFrom-Json
    if ([double]$gate.expiresAt -gt [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) {
        Write-Output 'FFmpeg worker maintenance active; watchdog startup deferred'
        exit 0
    }
}
$mutex = [System.Threading.Mutex]::new($false, 'Local\VidForgePCFFmpegStarter')
if (-not $mutex.WaitOne(0)) { exit 0 }
try {
    if (-not (Test-Path -LiteralPath $TokenFile -PathType Leaf)) { throw 'Shared token file is missing; parent must create it once.' }
    $headers = @{ Authorization = 'Bearer ' + [IO.File]::ReadAllText((Resolve-Path -LiteralPath $TokenFile)).Trim(); 'X-VF-Local' = '1' }
    $hungFile = Join-Path $PSScriptRoot 'runtime\hung-worker.json'
    try {
        # 15 s: a busy but healthy worker answered /health in up to 3.5 s (2026-11-05 22:35) and missed
        # the watchdog's 4 s twice at PC 97 % (2026-11-06 04:39/04:43); a hung worker never answers.
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers $headers -TimeoutSec 15
        if ($health.service -eq 'vidforge-pc-ffmpeg' -or $null -ne $health.config.cpuWorkers) {
            Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue
            Write-Output "FFmpeg worker already running (ready=$($health.ready), enabled=$($health.config.enabled))"
            exit 0
        }
    } catch { }
    # A worker that still listens but no longer answers /health is hung (2026-11-05 21:25: 204 blocked
    # threads, 118 CLOSE_WAIT sockets) and the checks below would keep it forever. The watchdog calls
    # this script every 90 s while unhealthy: only two CONSECUTIVE silent checks (80-240 s apart) end it;
    # an older mark is a past, recovered hiccup and starts a new observation.
    $listener = netstat -ano -p tcp | Select-String ("127\.0\.0\.1:$Port\s+0\.0\.0\.0:0\s+\S+\s+(\d+)") | Select-Object -First 1
    if ($listener) {
        $listenerPid = [int]$listener.Matches[0].Groups[1].Value
        $seen = $null
        try { $seen = Get-Content -LiteralPath $hungFile -Raw | ConvertFrom-Json } catch { }
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        if ($seen -and ($now - [double]$seen.since -gt 240)) { $seen = $null }
        if ($seen -and [int]$seen.pid -eq $listenerPid -and $now - [double]$seen.since -ge 80) {
            & taskkill.exe /T /F /PID $listenerPid | Out-Null
            Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue
            Add-Content -LiteralPath (Join-Path $PSScriptRoot '..\home-boost-watchdog.log') -Value ((Get-Date).ToString('s') + " killed hung ffmpeg worker pid=$listenerPid (no /health for $($now - [double]$seen.since)s)")
            Start-Sleep -Seconds 3
        } else {
            if (-not ($seen -and [int]$seen.pid -eq $listenerPid)) { (@{ pid = $listenerPid; since = $now } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $hungFile }
            # 90 s later the watchdog asks again; a recovered worker then clears the mark above.
            Write-Output "FFmpeg worker pid=$listenerPid listens but does not answer; waiting before replacing it"
            exit 0
        }
    } else { Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue }
    $workerSources = @((Join-Path $PSScriptRoot 'pc_ffmpeg_worker.py'),
        'E:\VidForgeHomeBoost\vf-speed-20261002\ffmpeg\pc_ffmpeg_worker.py',
        'C:\Users\user\Documents\Codex\2026-07-04\du-bist-codex-auf-users-windows\vf-speed-20261002\ffmpeg\pc_ffmpeg_worker.py')
    $existingWorkers = @(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object {
        $line = $_.CommandLine
        $knownSource = @($workerSources | Where-Object { $line -and $line.Contains($_) }).Count -gt 0
        $knownSource -and $line -match ('--port\s+' + $Port + '(?:\s|$)')
    })
    if ($existingWorkers.Count -gt 0) {
        Write-Output 'FFmpeg worker bootstrap still running; duplicate startup deferred'
        exit 0
    }
    $connections = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($connections) { throw 'Worker port is occupied by an unverified listener; refusing duplicate startup.' }
    $arguments = @('-u', ('"' + (Join-Path $PSScriptRoot 'pc_ffmpeg_worker.py') + '"'),
        '--ffmpeg', ('"' + $FFmpeg + '"'), '--token-file', ('"' + (Resolve-Path -LiteralPath $TokenFile) + '"'), '--port', $Port)
    if ($InitialConfigPath) {
        $resolved = (Resolve-Path -LiteralPath $InitialConfigPath -ErrorAction Stop).Path
        $arguments += @('--initial-config-file', ('"' + $resolved + '"'))
    }
    $graphicsPointer = Join-Path $PSScriptRoot 'runtime\graphics-release.json'
    if (Test-Path -LiteralPath $graphicsPointer -PathType Leaf) {
        $graphics = Get-Content -LiteralPath $graphicsPointer -Raw | ConvertFrom-Json
        $graphicsRoot = [IO.Path]::GetFullPath([string]$graphics.root)
        if (-not $graphicsRoot.StartsWith('E:\VidForgeHomeBoost\graphics-releases\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid graphics release root' }
        if (-not (Test-Path -LiteralPath (Join-Path $graphicsRoot 'motion-offload\runtime.json') -PathType Leaf)) { throw 'Frozen graphics release missing' }
        $env:VF_GRAPHICS_ROOT = $graphicsRoot
        # 2026-12-21: jobs check only the pins they need (graphics-release-pins.py); the full 1 GB check runs once per start, in the background.
        try { Start-Process -FilePath $Python -ArgumentList ('"' + (Join-Path $PSScriptRoot 'graphics-release-pins.py') + '"'), 'verify' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden } catch { }
    }
    $process = Start-Process -FilePath $Python -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $PSScriptRoot 'worker.stdout.log') -RedirectStandardError (Join-Path $PSScriptRoot 'worker.stderr.log')
    for ($i = 0; $i -lt 45; $i++) {
        Start-Sleep -Seconds 1
        if ($process.HasExited) { throw 'FFmpeg worker exited during startup; see local stderr log.' }
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers $headers -TimeoutSec 1
            if ($health.ready) { Write-Output "FFmpeg worker ready on loopback port $Port (disabled until configured)"; exit 0 }
        } catch { }
    }
    throw 'Worker readiness timed out; inspect local logs.'
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
