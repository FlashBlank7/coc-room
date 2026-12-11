[CmdletBinding()]
param(
    [int]$Port = 1421,
    [string]$RelayUrl = $(if ($env:VITE_RELAY_URL) { $env:VITE_RELAY_URL } else { "https://coc-room-relay.coc-room-relay.workers.dev" }),
    [string]$TunnelToken = $env:COC_ROOM_CLOUDFLARED_TOKEN
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NodeBin = "F:\CodexData\user-cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin"
$ToolingDir = "F:\code\.coc-room-tooling\cloudflared"
$CloudflaredExe = Join-Path $ToolingDir "cloudflared.exe"

$env:TEMP = "F:/CodexData/tmp"
$env:TMP = "F:/CodexData/tmp"
$env:TMPDIR = "F:/CodexData/tmp"
if (Test-Path -LiteralPath $NodeBin) {
    $env:PATH = "$NodeBin;$env:PATH"
}

$ExistingCloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue
if ($ExistingCloudflared) {
    $CloudflaredExe = $ExistingCloudflared.Source
} elseif (-not (Test-Path -LiteralPath $CloudflaredExe -PathType Leaf)) {
    New-Item -ItemType Directory -Force -Path $ToolingDir | Out-Null
    Write-Host "Downloading official cloudflared-windows-amd64.exe to $CloudflaredExe ..."
    Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $CloudflaredExe
}

$env:COC_ROOM_WEB_PORT = "$Port"
$env:COC_ROOM_LOCAL_AI_BRIDGE = "disabled"
$env:COC_ROOM_TUNNEL_HOST = "enabled"
$env:COC_ROOM_TUNNEL_HMR_WSS = "enabled"
$env:VITE_RELAY_URL = $RelayUrl

$ViteLogOut = "F:\CodexData\tmp\coc-room-live-friend-vite-$Port.out.log"
$ViteLogErr = "F:\CodexData\tmp\coc-room-live-friend-vite-$Port.err.log"
$ViteEntry = Join-Path $RepoRoot "apps\desktop\node_modules\vite\bin\vite.js"
$NodeExe = if (Test-Path -LiteralPath (Join-Path $NodeBin "node.exe")) { Join-Path $NodeBin "node.exe" } else { (Get-Command node).Source }

Write-Host "Starting pure player Vite HMR server on http://127.0.0.1:$Port (Local AI Bridge: DISABLED, Relay: $RelayUrl)..."
$viteProc = Start-Process -FilePath $NodeExe -ArgumentList @($ViteEntry, "--mode", "web") -WorkingDirectory (Join-Path $RepoRoot "apps\desktop") -PassThru -NoNewWindow -RedirectStandardOutput $ViteLogOut -RedirectStandardError $ViteLogErr

try {
    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
        if ($viteProc.HasExited) {
            Get-Content -LiteralPath $ViteLogErr -ErrorAction SilentlyContinue
            throw "Player Vite process exited unexpectedly (code $($viteProc.ExitCode))"
        }
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 2
            if ($resp.StatusCode -eq 200) { $ready = $true; break }
        } catch {}
        Start-Sleep -Milliseconds 500
    }
    if (-not $ready) { throw "Timed out waiting for http://127.0.0.1:$Port/" }

    Write-Host "Player Vite HMR server is ready. Opening Cloudflare Tunnel..."
    Write-Host "Keep this window open during playtest. Any frontend code edit will hot-reload in your friend's browser automatically!"
    if ($TunnelToken) {
        & $CloudflaredExe tunnel --no-autoupdate run --token $TunnelToken
    } else {
        for ($attempt = 1; $attempt -le 6; $attempt++) {
            & $CloudflaredExe tunnel --no-autoupdate --url "http://127.0.0.1:$Port"
            Write-Host "cloudflared exited (attempt $attempt/6), retrying in 4s..."
            Start-Sleep -Seconds 4
        }
    }
}
finally {
    if ($viteProc -and -not $viteProc.HasExited) {
        Stop-Process -Id $viteProc.Id -Force -ErrorAction SilentlyContinue
    }
}
