#requires -Version 7.0
[CmdletBinding()]
param(
  [ValidateSet('Prepare','Launch','Stop','Snapshot','Control','RunStorage','StartRelay','StopRelay','RunV2')][string]$Action='Prepare',
  [string]$RunId=('qa-'+[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)),
  [ValidateSet('storage','session-v2-direct','interactive')][string]$Mode='storage',
  [ValidateSet('host','player','storage','single')][string]$Role='storage',
  [ValidateRange(1,9)][int]$Generation=1,
  [ValidateSet('relay-down','relay-restored','restart-player','restart-host')][string]$Phase='relay-down',
  [ValidateRange(1024,65535)][int]$RelayPort=18787,
  [int]$TimeoutSeconds=240
)
$ErrorActionPreference='Stop'
$repo=(Resolve-Path $(if($env:COC_ROOM_REPO_ROOT){$env:COC_ROOM_REPO_ROOT}else{Join-Path $PSScriptRoot '..'})).Path
$qa=if($env:COC_ROOM_QA_ROOT){[IO.Path]::GetFullPath($env:COC_ROOM_QA_ROOT)}else{Join-Path $repo 'qa/native-runtime-20261107'}
$nodeName=if($env:COC_ROOM_NODE){$env:COC_ROOM_NODE}else{'node'}
$node=(Get-Command $nodeName -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$exe=if($env:COC_ROOM_NATIVE_EXE){[IO.Path]::GetFullPath($env:COC_ROOM_NATIVE_EXE)}else{Join-Path $repo 'apps/desktop/src-tauri/target/x86_64-pc-windows-msvc/release/coc-room.exe'}
if(-not $env:TEMP){$env:TEMP=[IO.Path]::GetTempPath()}
if(-not $env:TMP){$env:TMP=$env:TEMP}
if(-not $env:TMPDIR){$env:TMPDIR=$env:TEMP}
$env:PATH=(Split-Path -Parent $node)+';'+$env:PATH
if($RunId -notmatch '^[a-z0-9-]{16,64}$'){throw 'Invalid QA run ID'}
if($RelayPort -in @(8787,19803,19804)){throw 'Existing product QA ports cannot be used by native diagnostics'}
New-Item -ItemType Directory -Force -Path $qa | Out-Null
function Real([string]$Path){
  $result=& $node -e 'process.stdout.write(require("node:fs").realpathSync.native(process.argv[1]))' $Path
  if($LASTEXITCODE -ne 0){throw "Cannot resolve path: $Path"}; return [string]$result
}
$run=Join-Path $qa $RunId
if(-not ('NativeQaKnownFolders' -as [type])){
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NativeQaKnownFolders {
 [DllImport("shell32.dll")] static extern int SHGetKnownFolderPath(ref Guid folder,uint flags,IntPtr token,out IntPtr path);
 public static string Get(string id){Guid g=new Guid(id);IntPtr p;int hr=SHGetKnownFolderPath(ref g,0,IntPtr.Zero,out p);if(hr!=0)Marshal.ThrowExceptionForHR(hr);try{return Marshal.PtrToStringUni(p);}finally{Marshal.FreeCoTaskMem(p);}}
}
'@
}
$roaming=[NativeQaKnownFolders]::Get('3eb685db-65f9-4cf6-a03a-e3ef65729f3d')
$local=[NativeQaKnownFolders]::Get('f1b32785-6fba-4fcf-9d55-7b8e7f157091')
function WriteJson([string]$Path,$Value){$Value|ConvertTo-Json -Depth 15 | Set-Content -LiteralPath $Path -Encoding utf8}
function Snapshot([string]$Label){
  $items=@(); foreach($base in @($roaming,$local)){
    $root=Join-Path $base 'org.coc-room.desktop'
    foreach($name in @('coc-room.db','coc-room.db-wal','coc-room.db-shm')){
      $path=Join-Path $root $name
      if(Test-Path -LiteralPath $path -PathType Leaf){$file=Get-Item -LiteralPath $path;$items += [pscustomobject]@{path=$path;real=(Real $path);exists=$true;bytes=$file.Length;sha256=(Get-FileHash -LiteralPath $path).Hash}}
      else{$items += [pscustomobject]@{path=$path;exists=$false}}
    }
  }
  WriteJson (Join-Path $run "user-database-$Label.json") $items
  return ,$items
}
# Keep the local wrapper and CI profile creation on one implementation.
. (Join-Path $PSScriptRoot 'prepare-native-smoke-profile.ps1')
function Prepare([string]$ForRole,[int]$ForGeneration=1){
  $profile=Prepare-NativeSmokeProfile -QaRoot $qa -RunId $RunId -Role $ForRole -Mode $Mode -Generation $ForGeneration -RelayUrl "http://127.0.0.1:$RelayPort"
  foreach($item in $profile.Paths){
    $physical=Real $item.target
    if(-not $physical.StartsWith((Real $run).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Local QA storage is not physically inside this run'}
  }
  WriteJson (Join-Path $run "$ForRole.paths.json") $profile
}

function Launch([string]$ForRole,[int]$ForGeneration){
  $receipt=Join-Path $run "$ForRole.process-g$ForGeneration.json"
  if(Test-Path -LiteralPath $receipt){throw 'This role/generation was already launched; use a new generation/run'}
  $saved=@{};foreach($item in Get-ChildItem Env: | Where-Object Name -like 'COC_ROOM_NETWORK_SMOKE*'){$saved[$item.Name]=$item.Value;[Environment]::SetEnvironmentVariable($item.Name,$null,'Process')}
  try{
    Prepare $ForRole $ForGeneration
    $windowStyle=if($Mode -eq 'interactive'){'Normal'}else{'Hidden'}
    $process=Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -WindowStyle $windowStyle -RedirectStandardOutput (Join-Path $run "$ForRole.g$ForGeneration.stdout.log") -RedirectStandardError (Join-Path $run "$ForRole.g$ForGeneration.stderr.log") -PassThru
    $entry=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
    if(-not $entry){throw 'Native process exited before its identity could be recorded'}
    WriteJson $receipt ([pscustomobject]@{pid=$entry.ProcessId;createdUtc=$entry.CreationDate.ToUniversalTime().ToString('o');executable=$entry.ExecutablePath;commandLine=$entry.CommandLine;runId=$RunId;role=$ForRole;generation=$ForGeneration;mode=$Mode;windowStyle=$windowStyle;binarySha256=(Get-FileHash -LiteralPath $exe).Hash})
  }finally{foreach($item in Get-ChildItem Env: | Where-Object Name -like 'COC_ROOM_NETWORK_SMOKE*'){[Environment]::SetEnvironmentVariable($item.Name,$null,'Process')};foreach($key in $saved.Keys){[Environment]::SetEnvironmentVariable($key,$saved[$key],'Process')}}
}
function StopOwned([string]$Receipt){
  if(-not(Test-Path -LiteralPath $Receipt)){return}
  $owned=Get-Content -LiteralPath $Receipt -Raw|ConvertFrom-Json
  $entry=Get-CimInstance Win32_Process -Filter "ProcessId=$($owned.pid)"
  if(-not $entry){return}
  if($entry.ExecutablePath -ine $owned.executable -or $entry.CommandLine -cne $owned.commandLine -or $entry.CreationDate.ToUniversalTime().Ticks -ne ([datetime]$owned.createdUtc).ToUniversalTime().Ticks){throw 'Refusing to stop reused or unrecognized PID'}
  & taskkill.exe /PID ([string]$entry.ProcessId) /T /F | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Owned process tree stop failed'}
}
function Control([string]$NewPhase){
  $target=Join-Path $run 'control.json';$sequence=1
  if(Test-Path -LiteralPath $target){$old=Get-Content -LiteralPath $target -Raw|ConvertFrom-Json;if($old.runId -ne $RunId){throw 'Control belongs to another run'};$sequence=[long]$old.sequence+1}
  $staging=Join-Path $run ('control-'+[guid]::NewGuid().ToString('N')+'.tmp')
  WriteJson $staging ([pscustomobject]@{schemaVersion=1;runId=$RunId;sequence=$sequence;phase=$NewPhase;details=@{}})
  [IO.File]::Move($staging,$target,$true)
}
function AssertAlive([string]$ForRole,[int]$ForGeneration){
  $receipt=Join-Path $run "$ForRole.process-g$ForGeneration.json"
  $owned=Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json
  $entry=Get-CimInstance Win32_Process -Filter "ProcessId=$($owned.pid)"
  if(-not $entry -or $entry.CreationDate.ToUniversalTime().Ticks -ne ([datetime]$owned.createdUtc).ToUniversalTime().Ticks){throw "Native $ForRole g$ForGeneration exited without a result; see its stderr log"}
}
function ConfirmRelayDown{
  $deadline=[datetime]::UtcNow.AddSeconds(8)
  do{$listeners=@(Get-NetTCPConnection -State Listen -LocalPort $RelayPort -ErrorAction SilentlyContinue);if(-not $listeners.Count){break};Start-Sleep -Milliseconds 200}while([datetime]::UtcNow -lt $deadline)
  $responded=$false;try{$null=Invoke-WebRequest -Uri "http://127.0.0.1:$RelayPort/health" -TimeoutSec 2;$responded=$true}catch{}
  WriteJson (Join-Path $run 'relay-down-proof.json') @{timeUtc=[datetime]::UtcNow.ToString('o');port=$RelayPort;listening=($listeners.Count -gt 0);healthResponded=$responded}
  if($listeners.Count -or $responded){throw 'Independent relay is still reachable after owned-tree stop'}
}
function CleanupOwned{
  foreach($receipt in Get-ChildItem -LiteralPath $run -Filter '*.process-g*.json'){StopOwned $receipt.FullName}
  StopOwned (Join-Path $run 'relay.process.json')
}
function WaitPhase([string]$ForRole,[string]$Expected,[int]$ForGeneration=1){
  $deadline=[datetime]::UtcNow.AddSeconds($TimeoutSeconds)
  do{
    foreach($file in Get-ChildItem -LiteralPath $run -Filter "$ForRole.phase-*.json"){$value=Get-Content -LiteralPath $file.FullName -Raw|ConvertFrom-Json;if($value.phase -eq $Expected -and $value.generation -eq $ForGeneration){Write-Output "$ForRole g$ForGeneration $Expected";return}}
    $result=Join-Path $run "$ForRole.result-g$ForGeneration.json"
    if(Test-Path -LiteralPath $result){$value=Get-Content -LiteralPath $result -Raw|ConvertFrom-Json;throw "Native process finished before $Expected; ok=$($value.ok); see private result file"}
    AssertAlive $ForRole $ForGeneration
    Start-Sleep -Milliseconds 350
  }while([datetime]::UtcNow -lt $deadline)
  throw "Timed out awaiting $ForRole g$ForGeneration $Expected"
}
function WaitResult([string]$ForRole,[int]$ForGeneration=1){
  $target=Join-Path $run "$ForRole.result-g$ForGeneration.json";$deadline=[datetime]::UtcNow.AddSeconds($TimeoutSeconds)
  while (-not (Test-Path -LiteralPath $target)) {
    if ([datetime]::UtcNow -gt $deadline) { throw "Timed out awaiting $ForRole result" }
    try { AssertAlive $ForRole $ForGeneration }
    catch {
      # The process can publish its result and exit between the two observations.
      if (Test-Path -LiteralPath $target) { break }
      throw
    }
    Start-Sleep -Milliseconds 350
  }
  $value=Get-Content -LiteralPath $target -Raw|ConvertFrom-Json
  if(-not $value.ok){throw "Native $ForRole diagnostic failed; see private result file"}
  $receipt=Get-Content -LiteralPath (Join-Path $run "$ForRole.process-g$ForGeneration.json") -Raw|ConvertFrom-Json
  $process=Get-Process -Id $receipt.pid -ErrorAction SilentlyContinue
  if($process -and -not $process.WaitForExit(10000)){throw "Native $ForRole g$ForGeneration wrote its result but did not exit"}
  Write-Output "$ForRole g$ForGeneration passed"
}
function StartRelay{
  if(Get-NetTCPConnection -State Listen -LocalPort $RelayPort -ErrorAction SilentlyContinue){throw 'Independent native relay port is occupied; existing service preserved'}
  $env:WRANGLER_SEND_METRICS='false';$env:WRANGLER_LOG_PATH=Join-Path $run 'wrangler-logs'
  $relayScript=Join-Path $repo 'apps/relay/node_modules/wrangler/bin/wrangler.js'
  $persist=Join-Path $run 'relay-state'
  $arguments='"'+$relayScript+'" dev --config wrangler.dev.jsonc --ip 127.0.0.1 --port '+$RelayPort+' --persist-to "'+$persist+'" --inspector-port '+($RelayPort+1)
  $process=Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory (Join-Path $repo 'apps/relay') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $run ('relay-'+[DateTime]::UtcNow.ToString('HHmmss')+'.stdout.log')) -RedirectStandardError (Join-Path $run ('relay-'+[DateTime]::UtcNow.ToString('HHmmss')+'.stderr.log')) -PassThru
  $entry=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
  WriteJson (Join-Path $run 'relay.process.json') ([pscustomobject]@{pid=$entry.ProcessId;createdUtc=$entry.CreationDate.ToUniversalTime().ToString('o');executable=$entry.ExecutablePath;commandLine=$entry.CommandLine;port=$RelayPort;persistence=$persist})
  $deadline=[datetime]::UtcNow.AddSeconds(45)
  do{try{$response=Invoke-WebRequest -Uri "http://127.0.0.1:$RelayPort/health" -TimeoutSec 2;if($response.StatusCode -eq 200){return}}catch{};Start-Sleep -Milliseconds 400}while([datetime]::UtcNow -lt $deadline)
  throw 'Native QA relay did not become healthy'
}
New-Item -ItemType Directory -Force -Path $run | Out-Null
$marker=Join-Path $run 'native-qa-run.json'
if(Test-Path -LiteralPath $marker){$existing=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json;if($existing.schemaVersion -ne 1 -or $existing.runId -ne $RunId){throw 'QA run marker mismatch'}}
else{WriteJson $marker ([pscustomobject]@{schemaVersion=1;runId=$RunId})}
switch($Action){
 'Prepare'{Prepare $Role}
 'Launch'{Launch $Role $Generation}
 'Stop'{StopOwned (Join-Path $run "$Role.process-g$Generation.json")}
 'Snapshot'{Snapshot ('manual-'+[DateTime]::UtcNow.ToString('HHmmss'))|Out-Null}
 'Control'{Control $Phase}
 'StartRelay'{StartRelay}
 'StopRelay'{StopOwned (Join-Path $run 'relay.process.json')}
 'RunStorage'{
   $Mode='storage';$Role='storage';$before=Snapshot 'before'
   try{Launch 'storage' 1;WaitResult 'storage'}finally{CleanupOwned;$after=Snapshot 'after';$same=($before|ConvertTo-Json -Depth 5 -Compress) -ceq ($after|ConvertTo-Json -Depth 5 -Compress);WriteJson (Join-Path $run 'user-database-comparison.json') @{unchanged=$same};if(-not $same){throw 'User native database/WAL/SHM changed'}}
 }
 'RunV2'{
   $Mode='session-v2-direct';$before=Snapshot 'before'
   try{
     StartRelay;Launch 'host' 1;Launch 'player' 1
     WaitPhase 'host' 'direct-ready';WaitPhase 'player' 'direct-ready'
     StopOwned (Join-Path $run 'relay.process.json');ConfirmRelayDown;Control 'relay-down'
     WaitPhase 'host' 'offline-transfer-ok';WaitPhase 'player' 'offline-transfer-ok'
     StartRelay;Control 'relay-restored'
     WaitPhase 'host' 'relay-restored-observed';WaitPhase 'player' 'relay-restored-observed'
     Control 'restart-player';WaitResult 'player';WaitPhase 'host' 'player-offline-event';Launch 'player' 2
     WaitPhase 'player' 'player-restart-ok' 2
     Control 'restart-host';WaitResult 'host';WaitPhase 'player' 'host-disconnected' 2;Launch 'host' 2
     WaitResult 'host' 2;WaitResult 'player' 2
   }finally{
     CleanupOwned
     $after=Snapshot 'after';$same=($before|ConvertTo-Json -Depth 5 -Compress) -ceq ($after|ConvertTo-Json -Depth 5 -Compress);WriteJson (Join-Path $run 'user-database-comparison.json') @{unchanged=$same}
     if(-not $same){throw 'User native database/WAL/SHM changed'}
   }
 }
}
Write-Output "Native QA run: $run"
