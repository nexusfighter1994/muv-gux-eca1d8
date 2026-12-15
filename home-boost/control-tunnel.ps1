$ErrorActionPreference = 'Continue'
# 2026-11-06: dedicated SSH connection for small Home control requests (health, blob check, submit,
# poll, delete). On the shared tunnel (18191 + 18194) they queued behind bulk transfers: 0.9-2.3 s per
# request through the tunnel vs 3 ms locally, ~10 requests per trim. The server hook uses 18291 and
# falls back to 18191 when this forward is absent. Bulk uploads/downloads stay on the main tunnel.
$root = $PSScriptRoot
$mutex = New-Object System.Threading.Mutex($false, 'Local\VidForgeHomeControlTunnel20261106')
if (-not $mutex.WaitOne(0)) { exit 0 }
$log = Join-Path $root 'home-boost-watchdog.log'
function Note($text) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' control-tunnel ' + $text) }
$key = 'C:/Users/user/.ssh/server_ed25519'
$ssh = (Get-Command ssh.exe).Source
$tunnelArgs = @('-N', '-T', '-i', $key, '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'TCPKeepAlive=yes',
    '-R', '10.0.3.1:18291:127.0.0.1:18191', 'root@YOUR.SERVER.IP')
$freePort = 'for p in $(ss -ltnpH sport = :18291 | grep -o ''pid=[0-9]*'' | cut -d= -f2 | sort -u); do kill $p; done; true'
$tunnel = $null
try {
    Note 'started'
    while ($true) {
        if ($null -eq $tunnel -or $tunnel.HasExited) {
            if ($tunnel) {
                Note "exited code=$($tunnel.ExitCode); reconnecting"
                if ($tunnel.ExitCode -eq 255 -and ($tunnel.ExitTime - $tunnel.StartTime).TotalSeconds -lt 30) {
                    # 2026-12-15 night watch: the free-forward call had no keepalive; a Home internet drop during it hung this script 18 min (18391 missing).
                    & $ssh -i $key -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 root@YOUR.SERVER.IP $freePort 2>$null | Out-Null
                    Note "freed stale server forward (exit=$LASTEXITCODE)"
                    Start-Sleep -Seconds 5
                }
            }
            $tunnel = Start-Process -FilePath $ssh -ArgumentList $tunnelArgs -WindowStyle Hidden -PassThru
            Note "ssh pid=$($tunnel.Id)"
        }
        Start-Sleep -Seconds 5
    }
} finally {
    if ($tunnel -and -not $tunnel.HasExited) { $tunnel.Kill() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
