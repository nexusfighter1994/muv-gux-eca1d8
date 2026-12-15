# 2026-11-09: control-tunnel.ps1 and bulk-tunnels.ps1 died silently around 00:00Z and nothing restarted them; the server
# hook fell back to the single main tunnel without an error, so Home trims took 18-30 s instead of 7-10 s for 16 h.
# Runs every minute (task "VidForge Home Tunnel Watchdog"). It starts a tunnel script only when that script is gone AND
# one of its forwards is missing. A running script keeps reconnecting its own ssh, and live orphaned forwards are left alone.
param(
    [switch]$DryRun,
    [string]$ProcessJson,
    [string]$SpecJson,
    [string]$Root = $PSScriptRoot,
    [int]$BootGraceMinutes = 5
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $PSScriptRoot 'home-boost-watchdog.log'
function Note($text) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' tunnel-watchdog ' + $text) }

$spec = if ($SpecJson) { $SpecJson | ConvertFrom-Json } else { @(
    [pscustomobject]@{ Name = 'control-tunnel.ps1'; Ports = @(18291) },
    [pscustomobject]@{ Name = 'bulk-tunnels.ps1'; Ports = @(18391, 18491, 18591) }
) }

function Get-TunnelActions($processes, $spec) {
    foreach ($item in $spec) {
        $pattern = '(^|[\\/"\s])' + [regex]::Escape($item.Name) + '("|\s|$)'
        $hostUp = @($processes | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -match $pattern }).Count -gt 0
        $missing = @($item.Ports | Where-Object {
            $port = $_
            @($processes | Where-Object { $_.Name -eq 'ssh.exe' -and $_.CommandLine -match ('-R\s*10\.0\.3\.1:' + $port + ':') }).Count -eq 0
        })
        if (-not $hostUp -and $missing.Count -gt 0) {
            [pscustomobject]@{ Name = $item.Name; Missing = ($missing -join ',') }
        }
    }
}

try {
    if (-not $ProcessJson -and $BootGraceMinutes -gt 0) {
        # start-home-boost.ps1 starts the tunnels at login; do not race it.
        $uptime = (Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
        if ($uptime.TotalMinutes -lt $BootGraceMinutes) { exit 0 }
    }
    $processes = if ($ProcessJson) { $ProcessJson | ConvertFrom-Json } else {
        Get-CimInstance Win32_Process -Filter "Name='ssh.exe' OR Name='powershell.exe'" | Select-Object Name, CommandLine
    }
    foreach ($action in @(Get-TunnelActions $processes $spec)) {
        if ($DryRun) { Write-Output "START $($action.Name) missing=$($action.Missing)"; continue }
        $script = Join-Path $Root $action.Name
        $command = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $script + '"'
        # WMI start: independent of this short-lived process.
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; CurrentDirectory = $Root }
        Note "started $($action.Name) missing=$($action.Missing) rc=$($result.ReturnValue) pid=$($result.ProcessId)"
    }
} catch {
    Note "error $($_.Exception.Message)"
    exit 1
}
