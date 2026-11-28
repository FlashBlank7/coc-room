#requires -Version 7.0
param(
    [string]$EvidenceDirectory = 'qa/platform-keeper-package-20261128',
    [string]$ReleaseDirectory = '.tmp/releases/20261128-platform-keeper'
)
$ErrorActionPreference='Stop'
$repo='F:/CodeField/coc-room'
$qa=Join-Path $repo $EvidenceDirectory
$runtime='F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies'
$node=Join-Path $runtime 'node/bin/node.exe'
$pnpm='F:/CodexData/user-cache/corepack/v1/pnpm/9.15.4/bin/pnpm.cjs'
$toolbin=Join-Path $qa 'tool-bin'
$release=Join-Path $repo $ReleaseDirectory
$env:TEMP='F:/CodexData/tmp'; $env:TMP=$env:TEMP; $env:TMPDIR=$env:TEMP; $env:PIPTMPDIR=$env:TEMP
$env:npm_config_cache='F:/CodexData/package-cache/npm'; $env:pnpm_config_store_dir='F:/CodexData/package-cache/pnpm-store'
$env:COREPACK_HOME='F:/CodexData/user-cache/corepack'; $env:XDG_CACHE_HOME='F:/CodexData/user-cache'
$env:CARGO_HOME='F:/CodexData/package-cache/cargo'; $env:RUSTUP_HOME='F:/CodexData/developer-tools/rustup'
$env:UV_CACHE_DIR='F:/CodexData/package-cache/uv'; $env:PIP_CACHE_DIR='F:/CodexData/package-cache/pip'
$env:PYINSTALLER_CONFIG_DIR='F:/CodexData/user-cache/pyinstaller'; $env:PYTHONUTF8='1'
$env:COC_ROOM_BUILD_PYTHON=Join-Path $runtime 'python/python.exe'
$env:UV_PROJECT_ENVIRONMENT=Join-Path $repo '.tmp/windows-build-venv'
$env:COC_ROOM_NATIVE_TOOLING='F:/code/.coc-room-tooling'
$env:NO_COLOR='1'
New-Item -ItemType Directory -Force -Path $toolbin,$release | Out-Null
@('@echo off',('call "'+(Join-Path $repo 'scripts/windows-native-toolchain-env.cmd')+'"'),('"'+$node+'" "'+$pnpm+'" %*')) | Set-Content -LiteralPath (Join-Path $toolbin 'pnpm.cmd') -Encoding ascii
$env:PATH=$toolbin+';'+(Split-Path -Parent $node)+';F:/CodexData/developer-tools/uv;'+(Join-Path $env:CARGO_HOME 'bin')+';'+$env:PATH
$envProbe=& $node -e 'const fs=require("node:fs"),os=require("node:os");console.log(JSON.stringify({cwd:fs.realpathSync(process.cwd()),node:fs.realpathSync(process.execPath),temp:fs.realpathSync(os.tmpdir()),paths:Object.fromEntries(["CARGO_HOME","RUSTUP_HOME","UV_CACHE_DIR","PIP_CACHE_DIR","PYINSTALLER_CONFIG_DIR","XDG_CACHE_HOME","COC_ROOM_BUILD_PYTHON","COC_ROOM_NATIVE_TOOLING"].map(n=>[n,fs.realpathSync(process.env[n])]))}))'
$envProbe | Set-Content -LiteralPath (Join-Path $qa 'environment.json') -Encoding utf8
$probe=$envProbe | ConvertFrom-Json
foreach($path in @($probe.cwd,$probe.node,$probe.temp)+@($probe.paths.PSObject.Properties.Value)) { if($path -notmatch '^F:[\\/]') { throw "Build path is not physically on F: $path" } }
Push-Location $repo
try {
    & $node $pnpm --filter '@coc-room/protocol' build 2>&1 | Tee-Object -FilePath (Join-Path $qa 'protocol-build.log')
    if($LASTEXITCODE -ne 0){ throw 'Protocol build failed' }
    & (Join-Path $repo 'services/module-parser/scripts/build.ps1') 2>&1 | Tee-Object -FilePath (Join-Path $qa 'sidecar-build.log')
    if($LASTEXITCODE -ne 0){ throw 'Sidecar build failed' }
    $sidecar=Join-Path $repo 'services/module-parser/dist/coc-module-parser-x86_64-pc-windows-msvc.exe'
    $tauriSidecar=Join-Path $repo 'apps/desktop/src-tauri/binaries/module-parser-x86_64-pc-windows-msvc.exe'
    Copy-Item -LiteralPath $sidecar -Destination $tauriSidecar -Force
    if((Get-FileHash -LiteralPath $sidecar).Hash -ne (Get-FileHash -LiteralPath $tauriSidecar).Hash){ throw 'Prepared sidecar mismatch' }
    Copy-Item -LiteralPath $sidecar -Destination (Join-Path $release 'module-parser.exe') -Force
    & $node (Join-Path $repo 'services/module-parser/scripts/smoke-frozen.mjs') $sidecar 2>&1 | Tee-Object -FilePath (Join-Path $qa 'sidecar-smoke.log')
    if($LASTEXITCODE -ne 0){ throw 'Sidecar smoke failed' }
    & (Join-Path $toolbin 'pnpm.cmd') --filter '@coc-room/desktop' tauri build --target x86_64-pc-windows-msvc --bundles nsis 2>&1 | Tee-Object -FilePath (Join-Path $qa 'tauri-build.log')
    if($LASTEXITCODE -ne 0){ throw 'Tauri build failed' }
    $bundle=Join-Path $repo 'apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/密斯卡托尼克终端_0.1.0_x64-setup.exe'
    Copy-Item -LiteralPath $bundle -Destination (Join-Path $release '密斯卡托尼克终端_0.1.0_x64-setup.exe') -Force
    Copy-Item -LiteralPath (Join-Path $repo 'apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/coc-room.exe') -Destination (Join-Path $release 'coc-room.exe') -Force
    $artifacts=Get-ChildItem -LiteralPath $release -File | Where-Object Extension -eq '.exe' | ForEach-Object { [pscustomobject]@{path=$_.FullName;bytes=$_.Length;sha256=(Get-FileHash -LiteralPath $_.FullName).Hash.ToLowerInvariant()} }
    [pscustomobject]@{completedUtc=[DateTime]::UtcNow.ToString('o');artifacts=@($artifacts);webviewInstallMode='existing default downloadBootstrapper';installationWizardTested=$false;sourceHead=(& git rev-parse HEAD)} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $qa 'packaging.json') -Encoding utf8
} finally {Pop-Location}
