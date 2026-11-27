F-drive browser QA runtime (2026-11-07)

Repository: F:/code/coc-room (not moved)
Existing Node: F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe (24.22.1)
This entry sets temporary, Node/package, Wrangler, Python cache, and local application data paths on F.
No package installation, browser automation, AI call, or user-data cleanup is performed by this entry.

From PowerShell in F:/code/coc-room:
  & ./scripts/start-qa-duo-on-f.ps1 -Action Status
  & ./scripts/start-qa-duo-on-f.ps1 -Action Start

Start requires 19803/19804/8787 to be free. Existing listeners are never killed implicitly.
KP: http://127.0.0.1:19803/?duoRole=keeper
Player: http://127.0.0.1:19804/?duoRole=player
Relay health: http://127.0.0.1:8787/health

Each service is independently started in a hidden window. There is no cross-service supervisor.
For an established WebRTC connection test, stop only the owned relay tree:
  & ./scripts/start-qa-duo-on-f.ps1 -Action StopRelay
The two Vite processes and protocol watcher remain running. Health output will show relay unavailable.
Restore only the relay:
  & ./scripts/start-qa-duo-on-f.ps1 -Action StartRelay

Restart the owned Vite processes (does not stop relay or protocol):
  & ./scripts/start-qa-duo-on-f.ps1 -Action RestartWeb
Stop all processes launched and recorded by this entry:
  & ./scripts/start-qa-duo-on-f.ps1 -Action StopAll
Before taskkill, the script checks PID, creation time, executable, and command line against its receipt.
If a PID is reused or its identity differs, it refuses to kill it.

Receipts:
  environment.json: Node real executable, real tmpdir/repository/cache paths
  processes.json: owned root PIDs, parent PIDs, creation times, current descendant snapshot, log filenames
  health-latest.json: latest endpoint and KP-only bridge token presence checks (no token contents)
  http-latency-latest.json: 3 rounds of HTML, Vite client, app entry, App, stylesheet, optimized dependency checks
  process-metrics-latest.json and listeners-latest.json: current Windows process/port observations
  *.stdout.log / *.stderr.log: per-service logs

Default development fix: apps/desktop/vite.config.ts now ignores native/generated trees during browser watching,
and isolates optimized dependency cache per web port. Both normal dev:web:duo and this QA entry use it.
Before the fix, src-tauri/target contained 20,222 files; both Vite processes grew above 22,000 handles
and first HTML requests exceeded 15 seconds. After the fix, the initial multi-route probe found 0 failures
over 24 requests per browser origin, with maxima 49 ms / 38 ms and approximately 575 handles per Vite.
The normal random-port duo smoke also passed, with cold Vite startup 970 ms / 994 ms.

These HTTP checks establish serving/transformation and process health. They do not establish browser rendering,
room synchronization, or direct WebRTC behavior. Those require the parent task's real two-page browser test.
