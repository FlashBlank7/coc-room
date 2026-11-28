"""Real same-origin bridge keeper turn from a previously saved original module."""
import json
import os
import re
import tempfile
import time
import uuid
from pathlib import Path

import httpx

root = Path(__file__).resolve().parents[2]
qa = Path(__file__).resolve().parent
origin = "http://127.0.0.1:19845"
module_path = root / "qa/module-parse-dead-boarder-20261127/run-2026-11-27T02-07-35-844Z/draft.cocmod.json"
module = json.loads(module_path.read_text(encoding="utf-8"))
with httpx.Client(timeout=240) as client:
    html = client.get(origin).text
    token = re.search(r'name="coc-room-local-ai-token" content="([A-Za-z0-9_-]+)"', html).group(1)
    headers = {"Origin": origin, "x-coc-room-local-ai": token, "Sec-Fetch-Site": "same-origin"}
    status = client.post(origin + "/__coc_room_local_ai/v1/status", headers=headers, json={}).json()
    safe_status = status.get("result", status)
    request_id = str(uuid.uuid4())
    context = {"module": module, "sourceCoverage": "structured-only", "world": {"lastSequence": 0, "entities": [], "artifacts": [], "investigators": [{"id": "pc-solo", "name": "调查员", "characteristics": {"str": 50, "con": 50, "pow": 60}, "skills": {"侦查": 60, "聆听": 50}}], "checkRequests": [], "checkAuthorizations": [], "checkClosures": [], "checkOutcomes": [], "facts": [], "endings": [], "tableActivities": []}, "recentPublicEvents": [], "trigger": {"id": "solo-start", "kind": "start"}}
    started = time.monotonic()
    response = client.post(origin + "/__coc_room_local_ai/v1/keeper-turn", headers=headers, json={"id": request_id, "provider": "codex", "model": "", "context": json.dumps(context, ensure_ascii=False)})
    events = [json.loads(line) for line in response.text.splitlines() if line.strip()]
    result = {"httpStatus": response.status_code, "elapsedSeconds": round(time.monotonic() - started, 2), "provider": "codex", "modelSetting": "", "moduleTitle": module["metadata"]["title"], "moduleSourceDocuments": len(module.get("sourceDocuments", [])), "moduleSourceTextChars": sum(len(doc.get("text", "")) for doc in module.get("sourceDocuments", [])), "bridgeStatus": safe_status, "events": events, "environment": {key: os.environ.get(key) for key in ("TEMP", "TMP", "TMPDIR")}, "tempfile": tempfile.gettempdir(), "serviceTier": None, "cost": None}
    qa.joinpath("live-result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    terminal = events[-1] if events else {}
    print(json.dumps({"httpStatus": response.status_code, "elapsedSeconds": result["elapsedSeconds"], "terminalType": terminal.get("type"), "sourceChars": result["moduleSourceTextChars"], "operationKinds": [op.get("kind") for op in terminal.get("result", {}).get("turn", {}).get("operations", [])], "error": terminal.get("error", {}).get("code")}, ensure_ascii=False))
