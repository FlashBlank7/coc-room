# Reuses the project's validated per-run native smoke isolation; never launches the ordinary profile.
#requires -Version 7.0
[CmdletBinding()]
param([ValidateSet('Prepare','Launch','Close','Stop','Snapshot')][string]$Action='Prepare', [ValidateRange(1,9)][int]$Generation=1)
$ErrorActionPreference='Stop'
$env:TEMP='F:/CodexData/tmp'; $env:TMP=$env:TEMP; $env:TMPDIR=$env:TEMP
$env:npm_config_cache='F:/CodexData/package-cache'; $env:XDG_CACHE_HOME='F:/CodexData/user-cache'
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$receiptPath=Join-Path $PSScriptRoot 'native-receipt.json'
. (Join-Path $repo 'scripts/prepare-native-smoke-profile.ps1')
function WriteJson($Path,$Value){$Value|ConvertTo-Json -Depth 12|Set-Content -LiteralPath $Path -Encoding utf8}
function UserSnapshot($Label){
  $items=@()
  foreach($folderId in @('3eb685db-65f9-4cf6-a03a-e3ef65729f3d','f1b32785-6fba-4fcf-9d55-7b8e7f157091')){
    $root=Join-Path ([SmokeProfileFolders]::Folder($folderId)) 'org.coc-room.desktop'
    foreach($name in @('coc-room.db','coc-room.db-wal','coc-room.db-shm')){
      $file=Join-Path $root $name
      if(Test-Path -LiteralPath $file -PathType Leaf){$f=Get-Item -LiteralPath $file;$items+=@{path=$file;real=[SmokeProfileFolders]::Real($file);bytes=$f.Length;sha256=(Get-FileHash -LiteralPath $file).Hash}}
      else{$items+=@{path=$file;exists=$false}}
    }
  }
  WriteJson (Join-Path $PSScriptRoot "native-user-database-$Label.json") $items
}
if($Action -eq 'Prepare'){
  if(Test-Path -LiteralPath $receiptPath){throw 'Fresh native receipt already exists; preserve it and use its owned run.'}
  $runId='qa-chat-20261128-'+[guid]::NewGuid().ToString('N').Substring(0,10)
  $root=Join-Path $repo '.tmp/chat-flow-native-runtime'
  $profile=Prepare-NativeSmokeProfile -QaRoot $root -RunId $runId -Role single -Mode interactive -RelayUrl 'http://127.0.0.1:8787'
  if([SmokeProfileFolders]::Real($profile.RunDirectory) -notmatch '^\\\\\?\\F:\\'){throw 'Native runtime must physically resolve to F.'}
  WriteJson $receiptPath @{runId=$runId;qaRoot=$root;cdpPort=19992;profile=$profile}
  UserSnapshot 'before'
  Write-Output "Prepared isolated native run $runId"
  exit
}
$receipt=Get-Content -LiteralPath $receiptPath -Raw|ConvertFrom-Json
if($Action -eq 'Launch'){
  if($receipt.process){
    $old=Get-CimInstance Win32_Process -Filter "ProcessId=$($receipt.process.pid)"
    if($old -and $old.ExecutablePath -ieq $receipt.process.executable -and $old.CreationDate.ToUniversalTime().Ticks -eq ([datetime]$receipt.process.createdUtc).ToUniversalTime().Ticks){throw 'Prior owned native process is still running.'}
  }
  if(Get-NetTCPConnection -State Listen -LocalPort $receipt.cdpPort -ErrorAction SilentlyContinue){throw 'Native CDP port is occupied; preserve existing process.'}
  $profile=Prepare-NativeSmokeProfile -QaRoot $receipt.qaRoot -RunId $receipt.runId -Role single -Mode interactive -Generation $Generation -RelayUrl 'http://127.0.0.1:8787'
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=$($receipt.cdpPort) --remote-debugging-address=127.0.0.1"
  $exe=Join-Path $PSScriptRoot 'native-coc-room.exe'
  $process=Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $PSScriptRoot 'native.stdout.log') -RedirectStandardError (Join-Path $PSScriptRoot 'native.stderr.log') -PassThru
  $identity=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)"
  if(-not $identity){throw 'Native process exited before its identity could be recorded.'}
  if($receipt.process){$receipt|Add-Member -Force priorProcesses @(@($receipt.priorProcesses)+$receipt.process|Where-Object {$_})}
  $receipt|Add-Member -Force process @{pid=$identity.ProcessId;generation=$Generation;createdUtc=$identity.CreationDate.ToUniversalTime().ToString('o');executable=$identity.ExecutablePath;commandLine=$identity.CommandLine;binarySha256=(Get-FileHash -LiteralPath $exe).Hash;binaryLastWriteUtc=(Get-Item -LiteralPath $exe).LastWriteTimeUtc.ToString('o')}
  WriteJson $receiptPath $receipt
  $deadline=[DateTime]::UtcNow.AddSeconds(20)
  $ready=$false
  do{
    try{$targets=Invoke-RestMethod -Uri "http://127.0.0.1:$($receipt.cdpPort)/json/list" -TimeoutSec 2;$ready=(@($targets|Where-Object url -Like 'http://tauri.localhost/*').Count -gt 0)}catch{}
    if(-not $ready){Start-Sleep -Milliseconds 250}
  }while(-not $ready -and [DateTime]::UtcNow -lt $deadline)
  if(-not $ready){throw 'Owned native process launched but its WebView CDP target is not ready; receipt preserved.'}
  Write-Output "Launched owned isolated native process $($identity.ProcessId)"
}elseif($Action -in @('Close','Stop')){
  if(-not $receipt.process){throw 'No native process receipt.'}
  $entry=Get-CimInstance Win32_Process -Filter "ProcessId=$($receipt.process.pid)"
  if($entry){
    if($entry.ExecutablePath -ine $receipt.process.executable -or $entry.CommandLine -cne $receipt.process.commandLine -or $entry.CreationDate.ToUniversalTime().Ticks -ne ([datetime]$receipt.process.createdUtc).ToUniversalTime().Ticks){throw 'Refusing to stop reused or unrecognized PID.'}
    if($Action -eq 'Close'){
      $process=Get-Process -Id $entry.ProcessId
      if(-not $process.CloseMainWindow()){throw 'Owned process has no closable main window.'}
      if(-not $process.WaitForExit(10000)){throw 'Owned process did not exit after ordinary window close.'}
      WriteJson (Join-Path $PSScriptRoot "native-close-g$Generation.json") @{pid=$entry.ProcessId;ordinaryWindowClose=$true;exited=$true;completedAt=[DateTime]::UtcNow.ToString('o')}
    }else{
      & taskkill.exe /PID ([string]$entry.ProcessId) /T /F | Out-Null
      if($LASTEXITCODE -ne 0){throw 'Owned process stop failed.'}
    }
  }
  $null=Prepare-NativeSmokeProfile -QaRoot $receipt.qaRoot -RunId $receipt.runId -Role single -Mode interactive -Generation $Generation -RelayUrl 'http://127.0.0.1:8787'
  UserSnapshot 'after'
}else{
  $null=Prepare-NativeSmokeProfile -QaRoot $receipt.qaRoot -RunId $receipt.runId -Role single -Mode interactive -RelayUrl 'http://127.0.0.1:8787'
  UserSnapshot 'manual'
}
