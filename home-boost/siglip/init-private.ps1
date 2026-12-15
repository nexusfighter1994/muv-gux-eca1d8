$ErrorActionPreference = 'Stop'
$directory = Join-Path $PSScriptRoot '..\private'
New-Item -ItemType Directory -Path $directory -Force | Out-Null
$path = Join-Path $directory 'pc-boost-token.txt'
if (-not (Test-Path -LiteralPath $path)) {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    try {
        $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            $encoded = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($bytes))
            $stream.Write($encoded, 0, $encoded.Length)
        } finally { $stream.Dispose() }
    } catch [IO.IOException] {
        if (-not (Test-Path -LiteralPath $path)) { throw }
    }
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
icacls $path /inheritance:r /grant:r "${identity}:(F)" 'SYSTEM:(F)' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Cannot restrict token file ACL' }
Write-Output 'Shared private token file ready; value not printed.'
