[CmdletBinding()]
param(
    [string]$RelayUrl = $(if ($env:VITE_RELAY_URL) { $env:VITE_RELAY_URL } else { "https://coc-room-relay.coc-room-relay.workers.dev" })
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NativeEnvironment = Join-Path $PSScriptRoot "windows-native-toolchain-env.cmd"

$env:TEMP = "F:/CodexData/tmp"
$env:TMP = "F:/CodexData/tmp"
$env:TMPDIR = "F:/CodexData/tmp"
$env:CARGO_HOME = "F:/CodexData/package-cache/cargo"
$env:COC_ROOM_NATIVE_TOOLING = "F:\code\.coc-room-tooling"
$env:VITE_RELAY_URL = $RelayUrl
$env:COC_ROOM_WEB_PORT = "1420"
$env:COC_ROOM_LOCAL_AI_BRIDGE = "enabled"

if (Test-Path -LiteralPath $NativeEnvironment) {
    $nativeVars = & $env:ComSpec /d /c ('call "' + $NativeEnvironment + '" && set')
    if ($LASTEXITCODE -ne 0) { throw "Native toolchain environment setup failed" }
    foreach ($line in $nativeVars) {
        if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process") }
    }
}

$env:PATH = "F:\CodexData\user-cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;F:\CodexData\package-cache\cargo\bin;$env:PATH"

Push-Location $RepoRoot
try {
    Write-Host "Starting Tauri desktop dev host (HMR enabled on http://127.0.0.1:1420, Relay: $RelayUrl)..."
    & pnpm --filter @coc-room/desktop tauri dev
}
finally {
    Pop-Location
}
