param([switch]$Foreground, [switch]$MaintenanceStart, [string]$InitialConfigPath)
$ErrorActionPreference = 'Stop'
$gatePath = Join-Path $PSScriptRoot 'runtime\siglip-maintenance.json'
if (-not $MaintenanceStart -and (Test-Path -LiteralPath $gatePath)) {
    $gate = Get-Content -LiteralPath $gatePath -Raw | ConvertFrom-Json
    if ([double]$gate.expiresAt -gt [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) {
        Write-Output 'SigLIP maintenance active; watchdog startup deferred'
        exit 0
    }
}
$mutex = [System.Threading.Mutex]::new($false, 'Local\VidForgePCSiglipStarter')
if (-not $mutex.WaitOne(0)) { exit 0 }
try {
$python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
$service = Join-Path $PSScriptRoot 'service.py'
$tokenPath = Join-Path $PSScriptRoot '..\private\pc-boost-token.txt'
if (-not (Test-Path -LiteralPath $python)) { throw 'SigLIP Python runtime missing' }
if (-not (Test-Path -LiteralPath $tokenPath)) { throw 'Shared private token file missing' }
$weights = Join-Path $PSScriptRoot 'model-hub\model.safetensors'
if (-not (Test-Path -LiteralPath $weights) -or (Get-Item -LiteralPath $weights).Length -ne 1501968264) { throw 'Exact SigLIP weights incomplete; will not start' }
$token = [IO.File]::ReadAllText($tokenPath).Trim()
$hungFile = Join-Path $PSScriptRoot 'runtime\hung-worker.json'
for ($attempt = 0; $attempt -lt 2; $attempt++) {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:18194/health' -Headers @{Authorization="Bearer $token"} -TimeoutSec 20
        if ($health.ready -and $health.model_revision -eq 'f775b65a79762255128c981547af89addcfe0f88') {
            Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue
            Write-Output 'SigLIP already ready on 127.0.0.1:18194'
            exit 0
        }
    } catch { }
    if ($attempt -eq 0) { Start-Sleep -Seconds 2 }
}
# Our own SigLIP process that listens but stays silent is hung; the watchdog calls this script every 90 s
# while unhealthy, and only two CONSECUTIVE silent checks (80-240 s apart) end it (as ffmpeg\start.ps1).
$listener = netstat -ano -p tcp | Select-String '127\.0\.0\.1:18194\s+0\.0\.0\.0:0\s+\S+\s+(\d+)' | Select-Object -First 1
if ($listener) {
    $listenerPid = [int]$listener.Matches[0].Groups[1].Value
    $procPath = (Get-Process -Id $listenerPid -ErrorAction SilentlyContinue).Path
    $procCmd = (Get-CimInstance Win32_Process -Filter "ProcessId = $listenerPid" -ErrorAction SilentlyContinue).CommandLine
    $own = ($procPath -like (Join-Path $PSScriptRoot '.venv\*')) -or ($procCmd -like '*siglip*service.py*')
    if (-not $own) { throw 'Port 18194 occupied by an unverified service; not replacing it' }
    $seen = $null
    try { $seen = Get-Content -LiteralPath $hungFile -Raw | ConvertFrom-Json } catch { }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if ($seen -and ($now - [double]$seen.since -gt 240)) { $seen = $null }
    if ($seen -and [int]$seen.pid -eq $listenerPid -and $now - [double]$seen.since -ge 80) {
        & taskkill.exe /T /F /PID $listenerPid | Out-Null
        Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue
        Add-Content -LiteralPath (Join-Path $PSScriptRoot '..\home-boost-watchdog.log') -Value ((Get-Date).ToString('s') + " killed hung siglip worker pid=$listenerPid (no /health for $($now - [double]$seen.since)s)")
        Start-Sleep -Seconds 3
    } else {
        if (-not ($seen -and [int]$seen.pid -eq $listenerPid)) { (@{ pid = $listenerPid; since = $now } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $hungFile }
        Write-Output "SigLIP pid=$listenerPid listens but does not answer; waiting before replacing it"
        exit 0
    }
} else { Remove-Item -LiteralPath $hungFile -ErrorAction SilentlyContinue }
$env:HF_HUB_OFFLINE = '1'
$env:TOKENIZERS_PARALLELISM = 'false'
$arguments = @('"' + $service + '"')
if ($InitialConfigPath) {
    $resolved = (Resolve-Path -LiteralPath $InitialConfigPath -ErrorAction Stop).Path
    $arguments += @('--initial-config-file', ('"' + $resolved + '"'))
}
if ($Foreground) {
    if ($InitialConfigPath) { & $python $service --initial-config-file $resolved }
    else { & $python $service }
    exit $LASTEXITCODE
}
$process = Start-Process -FilePath $python -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $PSScriptRoot 'service.stdout.log') -RedirectStandardError (Join-Path $PSScriptRoot 'service.stderr.log')
for ($i=0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 2
    $process.Refresh()
    if ($process.HasExited) { throw 'SigLIP exited; see service.stderr.log' }
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:18194/health' -Headers @{Authorization="Bearer $token"} -TimeoutSec 2
        if ($health.ready) { Write-Output "SigLIP ready on 127.0.0.1:18194; PID $($process.Id)"; exit 0 }
    } catch { }
}
throw 'SigLIP readiness timed out; no process was killed'
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
