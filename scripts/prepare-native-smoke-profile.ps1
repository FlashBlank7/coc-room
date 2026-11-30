#requires -Version 7.0
# Portable-root Windows native smoke setup. Dot-source, then call the function.
# The local developer entry point separately enforces physical F-drive storage.
function Prepare-NativeSmokeProfile {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$QaRoot,
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]{16,64}$')][string]$RunId,
    [Parameter(Mandatory)][ValidateSet('host','player','storage','single')][string]$Role,
    [Parameter(Mandatory)][ValidateSet('storage','direct','relay','session-direct','session-relay','session-v2-direct','interactive')][string]$Mode,
    [ValidateRange(1,9)][int]$Generation=1,
    [string]$RelayUrl='http://127.0.0.1:18787'
  )
  $ErrorActionPreference='Stop'
  if(-not [IO.Path]::IsPathFullyQualified($QaRoot)){throw 'QA root must be absolute'}
  if(-not ('SmokeProfileFolders' -as [type])){
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Text;
public static class SmokeProfileFolders {
 [DllImport("shell32.dll")] static extern int SHGetKnownFolderPath(ref Guid id,uint flags,IntPtr token,out IntPtr result);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string name,uint access,uint share,IntPtr security,uint mode,uint flags,IntPtr template);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandle(SafeFileHandle file,StringBuilder result,uint size,uint flags);
 public static string Folder(string id){Guid g=new Guid(id);IntPtr p;int hr=SHGetKnownFolderPath(ref g,0,IntPtr.Zero,out p);if(hr!=0)Marshal.ThrowExceptionForHR(hr);try{return Marshal.PtrToStringUni(p);}finally{Marshal.FreeCoTaskMem(p);}}
 public static string Real(string name){using(var h=CreateFile(name,0,7,IntPtr.Zero,3,0x02000000,IntPtr.Zero)){if(h.IsInvalid)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());var b=new StringBuilder(32768);uint n=GetFinalPathNameByHandle(h,b,(uint)b.Capacity,0);if(n==0||n>=b.Capacity)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());return b.ToString();}}
}
'@
  }
  New-Item -ItemType Directory -Force -Path $QaRoot | Out-Null
  $baseReal=[SmokeProfileFolders]::Real($QaRoot)
  $run=Join-Path $QaRoot $RunId
  New-Item -ItemType Directory -Force -Path $run | Out-Null
  $runReal=[SmokeProfileFolders]::Real($run)
  if($runReal -ine ($baseReal.TrimEnd('\')+'\'+$RunId)){throw 'QA run directory redirects outside its designated root'}
  $marker=Join-Path $run 'native-qa-run.json'
  if(Test-Path -LiteralPath $marker){
    $value=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
    if($value.schemaVersion -ne 1 -or $value.runId -ne $RunId -or @($value.PSObject.Properties).Count -ne 2){throw 'QA run marker mismatch'}
  }else{[IO.File]::WriteAllText($marker,(@{schemaVersion=1;runId=$RunId}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))}
  $identifier="org.coc-room.desktop.qa-$RunId-$Role"
  $roaming=[SmokeProfileFolders]::Folder('3eb685db-65f9-4cf6-a03a-e3ef65729f3d')
  $local=[SmokeProfileFolders]::Folder('f1b32785-6fba-4fcf-9d55-7b8e7f157091')
  $paths=@()
  foreach($plan in @(@{base=$roaming;leaf='roaming'},@{base=$local;leaf='local'})){
    $target=Join-Path $run "$Role/$($plan.leaf)"
    $link=Join-Path $plan.base $identifier
    if(-not(Test-Path -LiteralPath $link)){
      if(Test-Path -LiteralPath $target){throw 'Refusing an unregistered existing QA target'}
      New-Item -ItemType Directory -Force -Path $target | Out-Null
      $targetReal=[SmokeProfileFolders]::Real($target)
      if($targetReal -ine ($runReal+'\'+$Role+'\'+$plan.leaf)){throw 'QA storage target redirects outside this role'}
      New-Item -ItemType Junction -Path $link -Target $target | Out-Null
    }else{
      if((Get-Item -LiteralPath $link).LinkType -ne 'Junction'){throw 'Refusing to replace an existing non-QA app directory'}
      $targetReal=[SmokeProfileFolders]::Real($target)
    }
    if($targetReal -ine ($runReal+'\'+$Role+'\'+$plan.leaf) -or [SmokeProfileFolders]::Real($link) -ine $targetReal){throw 'QA KnownFolder mapping does not match this run/role'}
    $paths += [pscustomobject]@{knownFolderPath=$link;target=$target;realPath=$targetReal}
  }
  $exports=Join-Path $run "$Role/exports";New-Item -ItemType Directory -Force -Path $exports | Out-Null
  $result=Join-Path $run "$Role.result-g$Generation.json"
  if(Test-Path -LiteralPath $result){throw 'QA result already exists for this generation'}
  $environment=@{COC_ROOM_NETWORK_SMOKE='1';COC_ROOM_NETWORK_SMOKE_ROOT=$QaRoot;COC_ROOM_NETWORK_SMOKE_RUN_ID=$RunId;COC_ROOM_NETWORK_SMOKE_ROLE=$Role;COC_ROOM_NETWORK_SMOKE_MODE=$Mode;COC_ROOM_NETWORK_SMOKE_GENERATION=[string]$Generation;COC_ROOM_NETWORK_SMOKE_URL=$RelayUrl;COC_ROOM_NETWORK_SMOKE_COORDINATION=(Join-Path $run 'rendezvous.json');COC_ROOM_NETWORK_SMOKE_RESULT=$result;COC_ROOM_NETWORK_SMOKE_EXPORT_DIR=$exports}
  foreach($key in $environment.Keys){[Environment]::SetEnvironmentVariable($key,$environment[$key],'Process')}
  return [pscustomobject]@{RunDirectory=$run;ResultPath=$result;ExportDirectory=$exports;Identifier=$identifier;Paths=$paths;Environment=$environment}
}
