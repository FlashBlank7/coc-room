#requires -Version 7.0
[CmdletBinding()]
param([ValidateSet('test','build')][string]$Action='test')
$ErrorActionPreference='Stop'
$repo = (Resolve-Path $(if($env:COC_ROOM_REPO_ROOT){$env:COC_ROOM_REPO_ROOT}else{Join-Path $PSScriptRoot '..'})).Path
$qa = if($env:COC_ROOM_QA_ROOT){[IO.Path]::GetFullPath($env:COC_ROOM_QA_ROOT)}else{Join-Path $repo 'qa/native-runtime-20261107'}
# Leave tool caches and Rust toolchain selection to the caller or their standard defaults.
if(-not $env:TEMP){$env:TEMP=[IO.Path]::GetTempPath()}
if(-not $env:TMP){$env:TMP=$env:TEMP}
if(-not $env:TMPDIR){$env:TMPDIR=$env:TEMP}
New-Item -ItemType Directory -Force -Path $qa,$env:TEMP | Out-Null
$nativeEnv=Join-Path $PSScriptRoot 'windows-native-toolchain-env.cmd'
$cargoName=if($env:COC_ROOM_CARGO){$env:COC_ROOM_CARGO}else{'cargo'}
$cargo=(Get-Command $cargoName -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$env:PATH=(Split-Path -Parent $cargo)+';'+$env:PATH
$nativeRoot=Join-Path $repo 'apps/desktop/src-tauri'
$attempt=[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')
$logPath=Join-Path $qa "cargo-$Action-$attempt.log"
$resultPath=Join-Path $qa "cargo-$Action-$attempt-result.json"
$arguments = if($Action -eq 'test') { 'test --target x86_64-pc-windows-msvc --release --lib' } else { 'build --target x86_64-pc-windows-msvc --release --bin coc-room --features tauri/custom-protocol' }
$entry=Join-Path $qa "cargo-$Action.cmd"
$commands=@('@echo off')
if($env:COC_ROOM_NATIVE_TOOLING){$env:COC_ROOM_QA_NATIVE_ENV=$nativeEnv;$commands += 'call "%COC_ROOM_QA_NATIVE_ENV%"';$commands += 'if errorlevel 1 exit /b %errorlevel%'}
$env:COC_ROOM_QA_CARGO=$cargo
$commands += ('"%COC_ROOM_QA_CARGO%" '+$arguments)
$commands | Set-Content -LiteralPath $entry -Encoding ascii
Push-Location $nativeRoot
try {
    & $entry 2>&1 | Tee-Object -LiteralPath $logPath
    $buildExit=$LASTEXITCODE
    [pscustomobject]@{attempt=$attempt;log=$logPath;action=$Action;exitCode=$buildExit;completedUtc=[DateTime]::UtcNow.ToString('o');temp=$env:TEMP;cargoHome=$env:CARGO_HOME;rustupHome=$env:RUSTUP_HOME;target='existing release target; no parser rebuild'} | ConvertTo-Json | Set-Content -LiteralPath $resultPath -Encoding utf8
    Copy-Item -LiteralPath $resultPath -Destination (Join-Path $qa "cargo-$Action-latest-result.json") -Force
    exit $buildExit
} finally { Pop-Location }
