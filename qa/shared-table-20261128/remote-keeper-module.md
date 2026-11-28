# Remote human KP: actual module and scene publication

Passed at 2026-11-28 10:01 JST on the running local application at `http://127.0.0.1:19803`, with the actual relay at `http://127.0.0.1:8787`.

Two fresh isolated Edge contexts were used. The creator imported the existing parsed first revision of 《死去的房客》, selected investigator, and explicitly applied the pending module from the metadata-only table selector. The friend joined unassigned, selected KP, and opened the private workbench. The friend's browser received the exact revision as an **83,431-byte module response in three RTCDataChannel frames**. The 96,697-byte source JSON package contains ten scenes. Its real private scene passage appeared in the KP workbench and did not appear in the investigator's visible document. The receiving browser's module-library store remained empty.

The remote KP edited and confirmed a public opening through the actual scene workbench. The creator received both the scene name and the exact public text in the room. The creator remained investigator and had no private workbench or private passage. The final run had zero page errors and zero model requests. No application changes were needed for this check.

Evidence:

- `remote-keeper-module.cjs`: independent reproducible script; does not change `acceptance.cjs` or `ai-opening.cjs`.
- `remote-keeper-module.json`: final measured result.
- `remote-keeper-owner-public-scene.png`: creator investigator's visible result.
- `remote-keeper-private-workbench.png`: actual private module material; local QA only.
- `remote-keeper-module-failure.json` and `remote-keeper-failure-*.png`: earlier harness attempts. The observer initially did not reassemble transport fragments; later selectors assumed an expanded scene heading or chose its hidden duplicate. These were measurement/selector corrections, not application failures. The corrected final run passed.

Run in PowerShell with F-drive temporary paths:

```powershell
$env:TEMP = 'F:/CodexData/tmp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
& F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe qa/shared-table-20261128/remote-keeper-module.cjs
```

Limits: both contexts ran on the same Windows computer. This verifies actual local relay and WebRTC transport, exact module material delivery, KP-only rendering, and a remote authoritative scene change. It does not establish cross-machine/public-internet connectivity, model behavior, or full-session human usability.
