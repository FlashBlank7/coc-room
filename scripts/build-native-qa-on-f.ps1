#requires -Version 7.0
[CmdletBinding()]
param([ValidateSet('test','build')][string]$Action='test')
$ErrorActionPreference='Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$qa = Join-Path $repo 'qa/native-runtime-20261107'
$env:TEMP='F:/CodexData/tmp'; $env:TMP=$env:TEMP; $env:TMPDIR=$env:TEMP
$env:CARGO_HOME='F:/CodexData/package-cache/cargo'; $env:RUSTUP_HOME='F:/CodexData/developer-tools/rustup'
$env:npm_config_cache='F:/CodexData/package-cache/npm'; $env:pnpm_config_store_dir='F:/CodexData/package-cache/pnpm-store'
$env:COREPACK_HOME='F:/CodexData/user-cache/corepack'; $env:XDG_CACHE_HOME='F:/CodexData/user-cache'
$env:PATH=(Join-Path $env:CARGO_HOME 'bin')+';'+$env:PATH
$env:COC_ROOM_NATIVE_TOOLING='F:/code/.coc-room-tooling'
New-Item -ItemType Directory -Force -Path $qa,$env:TEMP | Out-Null
$nativeEnv=Join-Path $PSScriptRoot 'windows-native-toolchain-env.cmd'
$cargo=Join-Path $env:CARGO_HOME 'bin/cargo.exe'
$nativeRoot=Join-Path $repo 'apps/desktop/src-tauri'
$attempt=[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')
$logPath=Join-Path $qa "cargo-$Action-$attempt.log"
$resultPath=Join-Path $qa "cargo-$Action-$attempt-result.json"
$arguments = if($Action -eq 'test') { 'test --target x86_64-pc-windows-msvc --release --lib' } else { 'build --target x86_64-pc-windows-msvc --release --bin coc-room --features tauri/custom-protocol' }
$entry=Join-Path $qa "cargo-$Action.cmd"
@('@echo off', ('call "'+$nativeEnv+'"'), ('"'+$cargo+'" '+$arguments)) | Set-Content -LiteralPath $entry -Encoding ascii
Push-Location $nativeRoot
try {
    & $entry 2>&1 | Tee-Object -LiteralPath $logPath
    $buildExit=$LASTEXITCODE
    [pscustomobject]@{attempt=$attempt;log=$logPath;action=$Action;exitCode=$buildExit;completedUtc=[DateTime]::UtcNow.ToString('o');temp=$env:TEMP;cargoHome=$env:CARGO_HOME;rustupHome=$env:RUSTUP_HOME;target='existing release target; no parser rebuild'} | ConvertTo-Json | Set-Content -LiteralPath $resultPath -Encoding utf8
    Copy-Item -LiteralPath $resultPath -Destination (Join-Path $qa "cargo-$Action-latest-result.json") -Force
    exit $buildExit
} finally { Pop-Location }
