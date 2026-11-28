"""Record only already reviewed, authorized event prefixes; no model calls."""
from pathlib import Path
from datetime import datetime, timezone
from hashlib import sha256
import json

HERE = Path(__file__).resolve().parent
cases = [
    ("31f88e75-727f-4b4c-8527-d9fcc7e82a85", 139,
     {"N01": (2,[12,13,26,27,36,43]), "N02": (1,[18,19,20,22]),
      "N03": (2,[50,51,52,53,54,55,118,120,121,122,124]),
      "N04": (2,[36,38,39,40,42,43,94,96,97,99,100,112]),
      "N05": ("not_applicable", [40,44,47]), "N06": ("not_reached", [117,131]),
      "N07": ("not_reached", [79,80,82,85,89]), "N08": ("not_reached", []),
      "N09": ("not_reached", []), "N10": ("not_reached", []),
      "N11": ("not_reached", []), "N12": ("not_reached", [130,131,137,138,139])}),
    ("6912e7c1-4bb4-4b5c-a760-30ffd758f267", 46,
     {"N01": (2,[12,13,19,20,30,31,33,34,39,40,42,43]),
      "N02": (2,[25,26,27,28,29,36,37,38]),
      "N03": (2,[12,14,15,16,18,39,40,41]),
      "N04": ("not_reached", []), "N05": ("not_applicable", [16,19]),
      "N06": ("not_reached", [40,41]), "N07": ("not_reached", []),
      "N08": ("not_reached", []), "N09": ("not_reached", []),
      "N10": ("not_reached", []), "N11": ("not_reached", []),
      "N12": ("not_reached", [])})
]
result = {"evaluatedAt": datetime.now(timezone.utc).isoformat(), "final": False,
          "basis": "nodes.json", "nodesSha256": sha256((HERE/"nodes.json").read_bytes()).hexdigest(),
          "scope": "authorized_event_prefixes_only",
          "blindnessLimitation": "second authorized run.json exposed playerGuidance metadata after criteria frozen; no other player policies read",
          "fullyCoveredCampaigns": 0, "aggregateScore": None, "runs": []}
for run_id, limit, scores in cases:
    folder = HERE/"runs"/run_id
    lines = (folder/"events.jsonl").read_text(encoding="utf8").splitlines()
    events = [json.loads(s) for s in lines if json.loads(s)["sequence"] <= limit]
    indexed = {e["sequence"]: e for e in events}
    nodes = []
    for node_id, (score, seqs) in scores.items():
        nodes.append({"nodeId": node_id, "score": score, "evidence": [
            {"sequence": s, "eventId": indexed[s]["eventId"], "type": indexed[s]["type"]} for s in seqs]})
    metadata = json.loads((folder/"run.json").read_text(encoding="utf8"))
    result["runs"].append({"runId": run_id, "throughSequence": limit,
        "prefixSha256": sha256("\n".join(json.dumps(e,ensure_ascii=False,separators=(",",":")) for e in events).encode()).hexdigest(),
        "latestMetadataStatus": metadata.get("status"), "latestMetadataSequence": metadata.get("lastSequence"),
        "complete": False, "nodes": nodes, "endingObserved": False,
        "platformSanityUpdateObserved": run_id.startswith("6912"), "actualUiClickObserved": False})
(HERE/"evaluation-progress.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print("progress evaluation recorded; not a final verdict")
