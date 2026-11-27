[CmdletBinding()]
param(
    [string]$TargetTriple = "x86_64-pc-windows-msvc",
    [string]$Python = $(if ($env:COC_ROOM_BUILD_PYTHON) { $env:COC_ROOM_BUILD_PYTHON } else { "3.12" })
)

$ErrorActionPreference = "Stop"
$ParserRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw "uv is required. Install it from https://docs.astral.sh/uv/ and retry."
}

Push-Location $ParserRoot
try {
    & uv sync --locked --extra dev --python $Python
    if ($LASTEXITCODE -ne 0) { throw "uv sync failed with exit code $LASTEXITCODE" }

    $BuildStartedUtc = [DateTime]::UtcNow
    & uv run --no-sync pyinstaller --clean --noconfirm module_parser.spec
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }

    $BuiltExecutable = Join-Path $ParserRoot "dist/coc-module-parser.exe"
    if (-not (Test-Path -LiteralPath $BuiltExecutable -PathType Leaf)) {
        throw "PyInstaller did not produce $BuiltExecutable"
    }
    if ((Get-Item -LiteralPath $BuiltExecutable).LastWriteTimeUtc -lt $BuildStartedUtc) {
        throw "PyInstaller output predates this build: $BuiltExecutable"
    }
    $SidecarExecutable = Join-Path $ParserRoot "dist/coc-module-parser-$TargetTriple.exe"
    Copy-Item -LiteralPath $BuiltExecutable -Destination $SidecarExecutable -Force
    if ((Get-FileHash -LiteralPath $BuiltExecutable).Hash -ne (Get-FileHash -LiteralPath $SidecarExecutable).Hash) {
        throw "Sidecar copy does not match the newly built executable"
    }
    Write-Host "Tauri sidecar: $SidecarExecutable"
}
finally {
    Pop-Location
}
