[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path $(if ($env:COC_ROOM_REPO_ROOT) { $env:COC_ROOM_REPO_ROOT } else { Join-Path $PSScriptRoot '..' })).Path
$QaRoot = if ($env:COC_ROOM_QA_ROOT) { [IO.Path]::GetFullPath($env:COC_ROOM_QA_ROOT) } else { Join-Path $RepoRoot 'qa/desktop-package-20261107' }
function Resolve-Tool([string]$Override, [string]$Name) {
    $candidate = if ($Override) { $Override } else { $Name }
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { return (Resolve-Path -LiteralPath $candidate).Path }
    $command = Get-Command $candidate -CommandType Application -ErrorAction Stop | Select-Object -First 1
    return $command.Source
}
$Node = Resolve-Tool $env:COC_ROOM_NODE 'node'
$Pnpm = Resolve-Tool $env:COC_ROOM_PNPM 'pnpm'
$Cargo = Resolve-Tool $env:COC_ROOM_CARGO 'cargo'
$Uv = Resolve-Tool $env:COC_ROOM_UV 'uv'
$ToolBin = Join-Path $QaRoot 'tool-bin'
$NativeEnvironment = Join-Path $PSScriptRoot 'windows-native-toolchain-env.cmd'
# Preserve configured caches and the platform defaults used by each tool.
if (-not $env:TEMP) { $env:TEMP = [IO.Path]::GetTempPath() }
if (-not $env:TMP) { $env:TMP = $env:TEMP }
if (-not $env:TMPDIR) { $env:TMPDIR = $env:TEMP }
if (-not $env:PIPTMPDIR) { $env:PIPTMPDIR = $env:TEMP }
if (-not $env:UV_PROJECT_ENVIRONMENT) { $env:UV_PROJECT_ENVIRONMENT = Join-Path $RepoRoot '.tmp/windows-build-venv' }
$env:NO_COLOR = '1'

New-Item -ItemType Directory -Force -Path $QaRoot, $env:TEMP | Out-Null
# The optional custom toolchain is imported once; otherwise use the active MSVC environment.
if ($env:COC_ROOM_NATIVE_TOOLING) {
    $nativeVariables = & $env:ComSpec /d /c ('call "' + $NativeEnvironment + '" && set')
    if ($LASTEXITCODE -ne 0) { throw 'Native toolchain environment setup failed' }
    foreach ($line in $nativeVariables) {
        if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2], 'Process') }
    }
}
# A JavaScript pnpm override needs a command shim for nested package scripts.
$PnpmLaunch = $Pnpm
$PnpmBin = Split-Path -Parent $Pnpm
if ([IO.Path]::GetExtension($Pnpm) -in @('.cjs', '.js')) {
    New-Item -ItemType Directory -Force -Path $ToolBin | Out-Null
    $env:COC_ROOM_BUILD_NODE = $Node
    $env:COC_ROOM_BUILD_PNPM = $Pnpm
    @('@echo off', '"%COC_ROOM_BUILD_NODE%" "%COC_ROOM_BUILD_PNPM%" %*') | Set-Content -LiteralPath (Join-Path $ToolBin 'pnpm.cmd') -Encoding ascii
    $PnpmLaunch = Join-Path $ToolBin 'pnpm.cmd'
    $PnpmBin = $ToolBin
}
$env:PATH = (@($PnpmBin, (Split-Path -Parent $Node), (Split-Path -Parent $Cargo), (Split-Path -Parent $Uv), $env:PATH) -join ';')

$ProbeScript = Join-Path $QaRoot 'build-environment-probe.cjs'
@'
const fs = require('node:fs');
const os = require('node:os');
const names = ['CARGO_HOME', 'RUSTUP_HOME', 'UV_CACHE_DIR', 'PIP_CACHE_DIR', 'PYINSTALLER_CONFIG_DIR', 'COC_ROOM_NATIVE_TOOLING'];
console.log(JSON.stringify({node:process.version,executable:fs.realpathSync(process.execPath),repository:fs.realpathSync(process.argv[2]),temp:fs.realpathSync(os.tmpdir()),python:process.env.COC_ROOM_BUILD_PYTHON || '3.12',paths:Object.fromEntries(names.map(n=>[n,process.env[n] || null]))}));
'@ | Set-Content -LiteralPath $ProbeScript -Encoding ascii
$EnvironmentProbe = & $Node $ProbeScript $RepoRoot
if ($LASTEXITCODE -ne 0) { throw 'Build environment path probe failed' }
$Probe = $EnvironmentProbe | ConvertFrom-Json
if ([int]($Probe.node.TrimStart('v').Split('.')[0]) -lt 22) { throw 'Node 22 or newer is required' }
$EnvironmentProbe | Set-Content -LiteralPath (Join-Path $QaRoot 'build-environment.json') -Encoding utf8
Push-Location $RepoRoot
try {
    & $PnpmLaunch run build:windows
    $BuildExitCode = $LASTEXITCODE
    [pscustomobject]@{ completedUtc=[DateTime]::UtcNow.ToString('o'); exitCode=$BuildExitCode } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $QaRoot 'build-exit.json') -Encoding utf8
    exit $BuildExitCode
}
finally { Pop-Location }
