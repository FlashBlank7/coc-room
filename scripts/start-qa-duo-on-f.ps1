param(
  [ValidateSet('Start', 'Status', 'StopRelay', 'StartRelay', 'RestartWeb', 'StopAll')]
  [string]$Action = 'Start'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$qa = Join-Path $repo 'qa/runtime-20261107'
$statePath = Join-Path $qa 'processes.json'
$node = 'F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$env:TEMP = 'F:/CodexData/tmp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:npm_config_cache = 'F:/CodexData/package-cache/npm'
$env:pnpm_config_store_dir = 'F:/CodexData/package-cache/pnpm-store'
$env:XDG_CACHE_HOME = 'F:/CodexData/user-cache'
$env:XDG_CONFIG_HOME = 'F:/CodexData/user-cache/config'
$env:LOCALAPPDATA = 'F:/CodexData/desktop-local'
$env:UV_CACHE_DIR = 'F:/CodexData/package-cache/uv'
$env:PIP_CACHE_DIR = 'F:/CodexData/package-cache/pip'
$env:WRANGLER_SEND_METRICS = 'false'
$env:WRANGLER_LOG_PATH = Join-Path $qa 'wrangler-logs'
$env:NO_COLOR = '1'
$env:PATH = (Split-Path -Parent $node) + ';' + $env:PATH
New-Item -ItemType Directory -Force -Path $qa, $env:TEMP, $env:npm_config_cache, $env:pnpm_config_store_dir, $env:XDG_CONFIG_HOME, $env:WRANGLER_LOG_PATH | Out-Null

$probe = (& $node -e 'const fs=require("node:fs"); console.log(JSON.stringify({version:process.versions.node,executable:fs.realpathSync(process.execPath),temp:fs.realpathSync(require("node:os").tmpdir()),repo:fs.realpathSync(process.argv[1]),localAppData:fs.realpathSync(process.env.LOCALAPPDATA),npmCache:fs.realpathSync(process.env.npm_config_cache),userCache:fs.realpathSync(process.env.XDG_CACHE_HOME)}));' $repo) | ConvertFrom-Json
if ([int]($probe.version.Split('.')[0]) -lt 22 -or $probe.executable -notmatch '^F:[\\/]' -or $probe.temp -notmatch '^F:[\\/]' -or $probe.repo -notmatch '^F:[\\/]') { throw 'Node 22+ and real F-drive executable/temp/repository are required.' }
$probe | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $qa 'environment.json') -Encoding utf8
$services = @()
if (Test-Path -LiteralPath $statePath) { $services = @((Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json).services) }

function Save-State {
  $snapshot = @(Get-CimInstance Win32_Process)
  $descendants = @()
  foreach ($service in $script:services) {
    $queue = @([int]$service.pid)
    $seen = @{}
    while ($queue.Count -gt 0) {
      $currentId = $queue[0]
      $queue = @($queue | Select-Object -Skip 1)
      if ($seen.ContainsKey($currentId)) { continue }
      $seen[$currentId] = $true
      $entry = $snapshot | Where-Object ProcessId -eq $currentId | Select-Object -First 1
      if ($entry) {
        $descendants += [pscustomobject]@{ service=$service.label; pid=$entry.ProcessId; parentPid=$entry.ParentProcessId; createdUtc=$entry.CreationDate.ToUniversalTime().ToString('o'); executable=$entry.ExecutablePath; commandLine=$entry.CommandLine }
        $queue += @($snapshot | Where-Object ParentProcessId -eq $currentId | ForEach-Object { [int]$_.ProcessId })
      }
    }
  }
  [pscustomobject]@{ updatedUtc=[DateTime]::UtcNow.ToString('o'); supervisor='none; each service is independently launched'; environment=$probe; services=@($script:services); processSnapshot=@($descendants) } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $statePath -Encoding utf8
}

function Start-ServiceProcess([string]$Label, [string]$WorkingDirectory, [string[]]$Arguments, [hashtable]$ExtraEnv) {
  foreach ($key in @('COC_ROOM_WEB_PORT', 'COC_ROOM_LOCAL_AI_BRIDGE', 'VITE_RELAY_URL')) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
  foreach ($key in $ExtraEnv.Keys) { [Environment]::SetEnvironmentVariable($key, [string]$ExtraEnv[$key], 'Process') }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $stdout = Join-Path $qa "$Label-$stamp.stdout.log"
  $stderr = Join-Path $qa "$Label-$stamp.stderr.log"
  $quotedArgs = ($Arguments | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }) -join ' '
  $process = Start-Process -FilePath $node -ArgumentList $quotedArgs -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  $entry = Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)"
  $script:services = @($script:services | Where-Object label -ne $Label) + @([pscustomobject]@{ label=$Label; pid=$process.Id; parentPid=$entry.ParentProcessId; createdUtc=$entry.CreationDate.ToUniversalTime().ToString('o'); executable=$entry.ExecutablePath; commandLine=$entry.CommandLine; stdout=$stdout; stderr=$stderr })
  Save-State
}

function Stop-OwnedService([string]$Label) {
  foreach ($service in @($script:services | Where-Object label -eq $Label)) {
    $entry = Get-CimInstance Win32_Process -Filter "ProcessId = $($service.pid)"
    if ($entry) {
      if ($entry.CreationDate.ToUniversalTime().Ticks -ne ([datetime]$service.createdUtc).ToUniversalTime().Ticks -or $entry.ExecutablePath -ne $service.executable -or $entry.CommandLine -ne $service.commandLine) { throw "Refusing to stop reused/unrecognized PID $($service.pid)." }
      & taskkill.exe /PID ([string]$service.pid) /T /F | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Unable to stop $Label PID $($service.pid)." }
    }
    $script:services = @($script:services | Where-Object label -ne $Label)
  }
  Save-State
}

function Assert-FreePort([int]$Port) {
  if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { throw "Port $Port is occupied; existing processes are preserved." }
}

function Start-Relay {
  Assert-FreePort 8787
  Start-ServiceProcess 'relay' (Join-Path $repo 'apps/relay') @((Join-Path $repo 'apps/relay/node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', '8787') @{}
}

function Start-Web {
  foreach ($port in @(19803, 19804)) { Assert-FreePort $port }
  Start-ServiceProcess 'KP' (Join-Path $repo 'apps/desktop') @((Join-Path $repo 'apps/desktop/node_modules/vite/bin/vite.js'), '--mode', 'web') @{ COC_ROOM_WEB_PORT='19803'; COC_ROOM_LOCAL_AI_BRIDGE='enabled'; VITE_RELAY_URL='http://127.0.0.1:8787' }
  Start-ServiceProcess 'player' (Join-Path $repo 'apps/desktop') @((Join-Path $repo 'apps/desktop/node_modules/vite/bin/vite.js'), '--mode', 'web') @{ COC_ROOM_WEB_PORT='19804'; COC_ROOM_LOCAL_AI_BRIDGE='disabled'; VITE_RELAY_URL='http://127.0.0.1:8787' }
}

function Health {
  $checks = foreach ($item in @(@{label='KP'; url='http://127.0.0.1:19803/'}, @{label='player'; url='http://127.0.0.1:19804/'}, @{label='relay'; url='http://127.0.0.1:8787/health'})) {
    try {
      $response = Invoke-WebRequest -Uri $item.url -TimeoutSec 3 -UseBasicParsing
      [pscustomobject]@{ label=$item.label; url=$item.url; status=[int]$response.StatusCode; bridgeTokenPresent=($response.Content -match '<meta[^>]+name=["'']coc-room-local-ai-token["'']'); body= $(if ($item.label -eq 'relay') { $response.Content } else { $null }) }
    } catch { [pscustomobject]@{ label=$item.label; url=$item.url; status=0; bridgeTokenPresent=$false; error=$_.Exception.Message } }
  }
  Save-State
  [pscustomobject]@{ checkedUtc=[DateTime]::UtcNow.ToString('o'); checks=@($checks) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $qa 'health-latest.json') -Encoding utf8
  return $checks
}

switch ($Action) {
  'Start' {
    foreach ($port in @(19803, 19804, 8787)) { Assert-FreePort $port }
    Push-Location (Join-Path $repo 'packages/protocol')
    try {
      & $node (Join-Path $repo 'packages/protocol/node_modules/typescript/bin/tsc') -p tsconfig.build.json *> (Join-Path $qa 'protocol-build.log')
      if ($LASTEXITCODE -ne 0) { throw 'Protocol build failed; see qa/runtime-20261107/protocol-build.log.' }
    } finally { Pop-Location }
    Start-ServiceProcess 'protocol' (Join-Path $repo 'packages/protocol') @((Join-Path $repo 'packages/protocol/node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--watch', '--preserveWatchOutput') @{}
    Start-Relay
    Start-Web
  }
  'StartRelay' { Start-Relay }
  'StopRelay' { Stop-OwnedService 'relay' }
  'RestartWeb' { foreach ($label in @('KP', 'player')) { Stop-OwnedService $label }; Start-Web }
  'StopAll' { foreach ($label in @('relay', 'KP', 'player', 'protocol')) { Stop-OwnedService $label } }
}

if ($Action -in @('Start', 'StartRelay', 'RestartWeb')) {
  $deadline = [DateTime]::UtcNow.AddSeconds(35)
  do {
    $result = @(Health)
    if (@($result | Where-Object status -ne 200).Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  if (@($result | Where-Object status -ne 200).Count -gt 0) { $result | Format-Table; throw "Services not healthy; see $qa logs. Processes are recorded for inspection." }
  if (-not ($result | Where-Object label -eq 'KP').bridgeTokenPresent -or ($result | Where-Object label -eq 'player').bridgeTokenPresent) { throw 'KP/player bridge-token boundary check failed.' }
  $result | Format-Table
} else { Health | Format-Table }
