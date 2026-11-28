[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$QaRoot = Join-Path $RepoRoot 'qa/chat-flow-20261128'
$Runtime = 'F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies'
$Node = Join-Path $Runtime 'node/bin/node.exe'
$Pnpm = 'F:/CodexData/user-cache/corepack/v1/pnpm/9.15.4/bin/pnpm.cjs'
$ToolBin = Join-Path $QaRoot 'native-tool-bin'
$NativeEnvironment = Join-Path $RepoRoot 'scripts/windows-native-toolchain-env.cmd'
if (-not $env:COC_ROOM_NATIVE_TOOLING) { $env:COC_ROOM_NATIVE_TOOLING = 'F:/code/.coc-room-tooling' }

$env:TEMP = 'F:/CodexData/tmp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:PIPTMPDIR = $env:TEMP
$env:npm_config_cache = 'F:/CodexData/package-cache/npm'
$env:pnpm_config_store_dir = 'F:/CodexData/package-cache/pnpm-store'
$env:COREPACK_HOME = 'F:/CodexData/user-cache/corepack'
$env:XDG_CACHE_HOME = 'F:/CodexData/user-cache'
$env:CARGO_HOME = 'F:/CodexData/package-cache/cargo'
$env:RUSTUP_HOME = 'F:/CodexData/developer-tools/rustup'
$env:UV_CACHE_DIR = 'F:/CodexData/package-cache/uv'
$env:PIP_CACHE_DIR = 'F:/CodexData/package-cache/pip'
$env:PYINSTALLER_CONFIG_DIR = 'F:/CodexData/user-cache/pyinstaller'
$env:COC_ROOM_BUILD_PYTHON = Join-Path $Runtime 'python/python.exe'
$env:UV_PROJECT_ENVIRONMENT = Join-Path $RepoRoot '.tmp/windows-build-venv'
$env:NO_COLOR = '1'

New-Item -ItemType Directory -Force -Path $QaRoot, $ToolBin, $env:TEMP, $env:npm_config_cache, $env:pnpm_config_store_dir, $env:UV_CACHE_DIR, $env:PIP_CACHE_DIR, $env:PYINSTALLER_CONFIG_DIR | Out-Null
foreach ($File in @($Node, $Pnpm, $env:COC_ROOM_BUILD_PYTHON, (Join-Path $env:CARGO_HOME 'bin/cargo.exe'), (Join-Path $env:RUSTUP_HOME 'toolchains/1.98.0-x86_64-pc-windows-msvc/bin/rustc.exe'), 'F:/CodexData/developer-tools/uv/uv.exe', (Join-Path $env:COC_ROOM_NATIVE_TOOLING 'clang+llvm-23.1.0-x86_64-pc-windows-msvc/bin/clang-cl.exe'), (Join-Path $env:COC_ROOM_NATIVE_TOOLING 'clang+llvm-23.1.0-x86_64-pc-windows-msvc/bin/lld-link.exe'), (Join-Path $env:COC_ROOM_NATIVE_TOOLING 'llvm-rc-utf8.cmd'))) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw "Required F-drive build tool is missing: $File" }
}
@('@echo off', ('call "' + $NativeEnvironment + '"'), ('"' + $Node + '" "' + $Pnpm + '" %*')) | Set-Content -LiteralPath (Join-Path $ToolBin 'pnpm.cmd') -Encoding ascii
$env:PATH = $ToolBin + ';' + (Split-Path -Parent $Node) + ';F:/CodexData/developer-tools/uv;' + (Join-Path $env:CARGO_HOME 'bin') + ';' + $env:PATH

$ProbeScript = Join-Path $QaRoot 'native-build-environment-probe.cjs'
@'
const fs = require('node:fs');
const os = require('node:os');
const names = ['CARGO_HOME', 'RUSTUP_HOME', 'UV_CACHE_DIR', 'PIP_CACHE_DIR', 'PYINSTALLER_CONFIG_DIR', 'COC_ROOM_NATIVE_TOOLING'];
console.log(JSON.stringify({node:process.version,executable:fs.realpathSync(process.execPath),repository:fs.realpathSync(process.argv[2]),temp:fs.realpathSync(os.tmpdir()),python:fs.realpathSync(process.env.COC_ROOM_BUILD_PYTHON),paths:Object.fromEntries(names.map(n=>[n,fs.realpathSync(process.env[n])]))}));
'@ | Set-Content -LiteralPath $ProbeScript -Encoding ascii
$EnvironmentProbe = & $Node $ProbeScript $RepoRoot
if ($LASTEXITCODE -ne 0) { throw 'Build environment path probe failed' }
$Probe = $EnvironmentProbe | ConvertFrom-Json
foreach ($RealPath in @($Probe.executable, $Probe.repository, $Probe.temp, $Probe.python) + @($Probe.paths.PSObject.Properties.Value)) {
    if ($RealPath -notmatch '^F:[\\/]') { throw "Build path is not physically on F: $RealPath" }
}
if ([int]($Probe.node.TrimStart('v').Split('.')[0]) -lt 22) { throw 'Node 22 or newer is required' }
$EnvironmentProbe | Set-Content -LiteralPath (Join-Path $QaRoot 'native-build-environment.json') -Encoding utf8
Push-Location $RepoRoot
try {
    $BuildEntry=Join-Path $QaRoot 'native-build.cmd'
    @('@echo off', ('call "'+$NativeEnvironment+'"'), ('"'+$Node+'" "'+$Pnpm+'" --filter @coc-room/desktop tauri build --target x86_64-pc-windows-msvc --bundles nsis')) | Set-Content -LiteralPath $BuildEntry -Encoding ascii
    & $BuildEntry
    $BuildExitCode = $LASTEXITCODE
    [pscustomobject]@{ completedUtc=[DateTime]::UtcNow.ToString('o'); exitCode=$BuildExitCode } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $QaRoot 'native-build-exit.json') -Encoding utf8
    exit $BuildExitCode
}
finally { Pop-Location }
