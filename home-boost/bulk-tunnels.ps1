$ErrorActionPreference = 'Continue'
# 2026-11-06: extra SSH connections for Home bulk transfers (blob uploads, render outputs).
# One Win32-OpenSSH connection caps throughput: 16 MB took 10.9 s through the busy main tunnel
# vs 1.96 s through a quiet one, and each of ~20 output streams ran at 83 KB/s, so 20 MB
# composition results hit the 420 s offload deadline. The server hook spreads bulk transfers
# over these ports and falls back to 18191. Home's own pacing (net-limits.json) still caps the line.
$root = $PSScriptRoot
$mutex = New-Object System.Threading.Mutex($false, 'Local\VidForgeHomeBulkTunnels20261106')
if (-not $mutex.WaitOne(0)) { exit 0 }
$log = Join-Path $root 'home-boost-watchdog.log'
function Note($text) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' bulk-tunnels ' + $text) }
$key = 'C:/Users/user/.ssh/server_ed25519'
$ssh = (Get-Command ssh.exe).Source
$ports = @(18391, 18491, 18591)
$tunnels = @{}
function TunnelArgs($port) {
    return @('-N', '-T', '-i', $key, '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes',
        '-R', "10.0.3.1:${port}:127.0.0.1:18191", 'root@YOUR.SERVER.IP')
}
try {
    Note "started ports=$($ports -join ',')"
    while ($true) {
        foreach ($port in $ports) {
            $tunnel = $tunnels[$port]
            if ($null -eq $tunnel -or $tunnel.HasExited) {
                if ($tunnel) {
                    Note "port=$port exited code=$($tunnel.ExitCode); reconnecting"
                    if ($tunnel.ExitCode -eq 255 -and ($tunnel.ExitTime - $tunnel.StartTime).TotalSeconds -lt 30) {
                        $free = "for p in `$(ss -ltnpH sport = :$port | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do kill `$p; done; true"
                        # 2026-12-15 night watch: the free-forward call had no keepalive; a Home internet drop during it hung this script 18 min (18391 missing).
                        & $ssh -i $key -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 root@YOUR.SERVER.IP $free 2>$null | Out-Null
                        Note "port=$port freed stale server forward (exit=$LASTEXITCODE)"
                    }
                }
                $tunnels[$port] = Start-Process -FilePath $ssh -ArgumentList (TunnelArgs $port) -WindowStyle Hidden -PassThru
                Note "port=$port ssh pid=$($tunnels[$port].Id)"
            }
        }
        Start-Sleep -Seconds 5
    }
} finally {
    foreach ($tunnel in $tunnels.Values) { if ($tunnel -and -not $tunnel.HasExited) { $tunnel.Kill() } }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
