#requires -Version 7.0
$ErrorActionPreference='Stop'
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$env:TEMP='F:/CodexData/tmp';$env:TMP=$env:TEMP;$env:TMPDIR=$env:TEMP
$exit=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'native-build-exit.json') -Raw|ConvertFrom-Json
if($exit.exitCode -ne 0){throw 'Final native build did not pass.'}
$sources=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'native-build-source.json') -Raw|ConvertFrom-Json
foreach($source in $sources){
  if((Get-FileHash -LiteralPath (Join-Path $repo $source.path)).Hash -cne $source.sha256){throw "Source changed since final build started: $($source.path)"}
}
$release=Join-Path $repo '.tmp/releases/20261128-chat-flow'
New-Item -ItemType Directory -Force -Path $release | Out-Null
$target=Join-Path $repo 'apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release'
$installer=Join-Path $target 'bundle/nsis/密斯卡托尼克终端_0.1.0_x64-setup.exe'
$native=Join-Path $target 'coc-room.exe'
if((Get-Item -LiteralPath $native).LastWriteTimeUtc -lt (Get-Item -LiteralPath (Join-Path $PSScriptRoot 'native-build-source.json')).LastWriteTimeUtc){throw 'Native EXE predates final source snapshot.'}
$output=Join-Path $release (Split-Path -Leaf $installer)
Copy-Item -LiteralPath $installer -Destination $output -Force
Copy-Item -LiteralPath $native -Destination (Join-Path $PSScriptRoot 'native-coc-room.exe') -Force
$sha=(Get-FileHash -LiteralPath $output).Hash
if($sha -cne (Get-FileHash -LiteralPath $installer).Hash){throw 'Copied installer hash mismatch.'}
$nativeSha=(Get-FileHash -LiteralPath $native).Hash
if($nativeSha -cne (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'native-coc-room.exe')).Hash){throw 'Native smoke copy hash mismatch.'}
Set-Content -LiteralPath ($output+'.sha256') -Value ($sha+'  '+(Split-Path -Leaf $output)) -Encoding utf8NoBOM
$assets=Get-ChildItem -LiteralPath (Join-Path $repo 'apps/desktop/dist/assets') -Filter 'RoomViewV2-*.js' | ForEach-Object {@{name=$_.Name;bytes=$_.Length;sha256=(Get-FileHash -LiteralPath $_.FullName).Hash}}
$manifest=@{completedUtc=[DateTime]::UtcNow.ToString('o');buildCompletedUtc=$exit.completedUtc;installer=@{path=$output;bytes=(Get-Item -LiteralPath $output).Length;sha256=$sha};native=@{path=$native;smokeCopy=(Join-Path $PSScriptRoot 'native-coc-room.exe');bytes=(Get-Item -LiteralPath $native).Length;sha256=$nativeSha};assets=$assets;sources=$sources;installerExecuted=$false}
$manifest|ConvertTo-Json -Depth 12|Set-Content -LiteralPath (Join-Path $PSScriptRoot 'native-release.json') -Encoding utf8
$manifest|ConvertTo-Json -Depth 12|Set-Content -LiteralPath (Join-Path $release 'release.json') -Encoding utf8
Write-Output ($output+' SHA256 '+$sha)
