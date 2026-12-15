$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$mutex = New-Object System.Threading.Mutex($false, 'Local\VidForgeHomeBoost20261002')
if (-not $mutex.WaitOne(0)) { exit 0 }
$log = Join-Path $root 'home-boost-watchdog.log'
# A manual reconnect (status light button) owns the tunnel while this file is fresh.
$pauseFile = Join-Path $root 'runtime-reconnect.lock'
function Note($text) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' ' + $text) }
function Healthy($h) { return [bool]($h -and ($h.ready -or $h.ok)) }
function Health($port) {
    $token = ''
    try { $token = [IO.File]::ReadAllText((Join-Path $root 'private\pc-boost-token.txt')).Trim() } catch { return $null }
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        try {
            $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -Headers @{Authorization = "Bearer $token"; 'X-VF-Local' = '1'} -TimeoutSec 20
            if (Healthy $resp) { return $resp }
            if ($attempt -eq 1) { return $resp }
        } catch { }
        if ($attempt -eq 0) { Start-Sleep -Seconds 2 }
    }
    return $null
}
function StartWorker($name) {
    $startup = Join-Path $root "$name/start.ps1"
    if (Test-Path -LiteralPath $startup) {
        Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $startup + '"') | Out-Null
        Note "started $name worker"
    }
}
function Paused {
    return (Test-Path -LiteralPath $pauseFile) -and ((Get-Date) - (Get-Item -LiteralPath $pauseFile).LastWriteTime).TotalSeconds -lt 60
}
try {
    Note 'watchdog started'
    Start-Process -FilePath 'C:\Users\user\AppData\Local\Programs\Python\Python313\python.exe' -ArgumentList '-u "E:\VidForgeHomeBoost\vf-custom\helpers\pc_boost_bandwidth_mirror.py"' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'ffmpeg/runtime/bandwidth-mirror.stdout.log') -RedirectStandardError (Join-Path $root 'ffmpeg/runtime/bandwidth-mirror.stderr.log') | Out-Null
    # Dedicated control tunnel (10.0.3.1:18291, own mutex/loop; exits at once if already running).
    Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root 'control-tunnel.ps1') + '"') | Out-Null
    # Extra bulk tunnels 18391/18491/18591 (own mutex/loop).
    Start-Process -FilePath powershell.exe -WindowStyle Hidden -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root 'bulk-tunnels.ps1') + '"') | Out-Null
    $key = 'C:/Users/user/.ssh/server_ed25519'
    $ssh = (Get-Command ssh.exe).Source
    $tunnelArgs = @('-N', '-T', '-i', $key, '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes',
        '-R', '10.0.3.1:18191:127.0.0.1:18191', '-R', '10.0.3.1:18194:127.0.0.1:18194', 'root@YOUR.SERVER.IP')
    $tunnel = $null
    # After a network/server hiccup the server can keep the dead session (and its 10.0.3.1 forwards)
    # for up to 2 h; every reconnect then fails on ExitOnForwardFailure (code 255). While our tunnel is
    # down, any listener on these two ports is such a stale session, so free them and reconnect.
    $freePorts = 'for p in $(ss -ltnpH sport = :18191 or sport = :18194 | grep -o ''pid=[0-9]*'' | cut -d= -f2 | sort -u); do kill $p; done; true'
    $lastStart = @{ ffmpeg = [datetime]::MinValue; siglip = [datetime]::MinValue }
    while ($true) {
        $health = @{ ffmpeg = (Health 18191); siglip = (Health 18194) }
        foreach ($name in @('ffmpeg', 'siglip')) {
            if (-not (Healthy $health[$name]) -and ((Get-Date) - $lastStart[$name]).TotalSeconds -ge 90) {
                $lastStart[$name] = Get-Date
                StartWorker $name
            }
        }
        if (Paused) {
            # The reconnect script is replacing the tunnel; do not race it.
        } elseif ($null -eq $tunnel -or $tunnel.HasExited) {
            if ($tunnel) {
                Note "tunnel exited code=$($tunnel.ExitCode); reconnecting"
                if ($tunnel.ExitCode -eq 255 -and ($tunnel.ExitTime - $tunnel.StartTime).TotalSeconds -lt 30) {
                    # 2026-12-15: keepalive on the free call; without it a line drop during this call hangs the watchdog (bulk-tunnels.ps1 hung 18 min).
                    & $ssh -i $key -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 root@YOUR.SERVER.IP $freePorts 2>$null | Out-Null
                    Note "freed stale server forwards (exit=$LASTEXITCODE)"
                }
            }
            $tunnel = Start-Process -FilePath $ssh -ArgumentList $tunnelArgs -WindowStyle Hidden -PassThru
            Note "tunnel started pid=$($tunnel.Id)"
        } else {
            # End-to-end check: the server probes every 3 s and syncs every 15 s through the tunnel.
            # A live ssh process that carries nothing for 60 s is broken (half-open link) - replace it.
            $age = $health.ffmpeg.remoteAge
            if ($null -ne $age -and $age -gt 60 -and ((Get-Date) - $tunnel.StartTime).TotalSeconds -gt 90) {
                Note "server silent for ${age}s through a running tunnel; restarting it"
                try { $tunnel.Kill() } catch { }
            }
        }
        Start-Sleep -Seconds 5
    }
} finally {
    if ($tunnel -and -not $tunnel.HasExited) { $tunnel.Kill() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
