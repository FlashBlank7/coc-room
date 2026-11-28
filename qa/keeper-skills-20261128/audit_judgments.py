"""Read-only integrity/coverage audit for blinded judgments; writes one QA report."""
from hashlib import sha256
import json
from pathlib import Path
import judge

HERE = Path(__file__).resolve().parent
cases = json.loads((HERE / "cases.json").read_text(encoding="utf-8-sig"))["cases"]
report = {"expectedCases": len(cases), "expectedResponses": len(cases) * 7 + 14,
          "completedCases": 0, "completedResponses": 0, "missing": [], "errors": [],
          "modelEvidence": [], "ambiguities": []}
for position, case in enumerate(cases):
    path = HERE / "judgments" / f"{case['id']}.json"
    if not path.exists():
        report["missing"].append(case["id"])
        continue
    value = json.loads(path.read_text(encoding="utf-8"))
    mapping = value["mapping"]
    expected_repeats = [1, 2] if position in (0, 6) else [1]
    expected_pairs = {(arm, rep) for arm in judge.ARMS for rep in expected_repeats}
    actual_pairs = {(identity["arm"], identity["repeat"]) for identity in mapping.values()}
    if expected_pairs != actual_pairs or len(mapping) != len(expected_pairs):
        report["errors"].append({"case": case["id"], "error": "mapping coverage mismatch"})
    if value["rubric"] != {"criteria": case["criteria"], "criticalFailure": case["criticalFailure"]}:
        report["errors"].append({"case": case["id"], "error": "rubric changed after judgment"})
    for identity in mapping.values():
        turnpath = HERE / "turns" / identity["file"]
        if sha256(turnpath.read_bytes()).hexdigest() != identity["fileSha256"]:
            report["errors"].append({"case": case["id"], "file": identity["file"], "error": "turn changed after judgment"})
    try:
        judge.validate(value["judgment"], [{"candidateId": key} for key in mapping], len(case["criteria"]))
    except ValueError as exc:
        report["errors"].append({"case": case["id"], "error": str(exc)})
    settings = value["judge"].get("observedCliSettings", {})
    report["modelEvidence"].append({"case": case["id"], "requestedModel": value["judge"]["modelRequested"],
                                    "requestedEffort": value["judge"]["effortRequested"], "observed": settings,
                                    "fingerprint": value["fingerprint"]})
    if settings.get("model") and settings["model"] != judge.MODEL:
        report["errors"].append({"case": case["id"], "error": "observed model differs"})
    if settings.get("reasoning effort") and settings["reasoning effort"] != judge.EFFORT:
        report["errors"].append({"case": case["id"], "error": "observed effort differs"})
    report["ambiguities"].extend({"case": case["id"], "text": text} for text in value["judgment"].get("ambiguities", []))
    report["completedCases"] += 1
    report["completedResponses"] += len(mapping)
aggregate = HERE / "judgments" / "aggregate.json"
if aggregate.exists():
    agg = json.loads(aggregate.read_text(encoding="utf-8"))
    if agg["judgedCases"] != report["completedCases"] or agg["judgedResponses"] != report["completedResponses"]:
        report["errors"].append({"error": "aggregate coverage differs from judgments"})
report["integrityPassed"] = not report["errors"]
report["coverageComplete"] = not report["missing"] and report["completedResponses"] == report["expectedResponses"]
judge.write_json(HERE / "judgments" / "audit.json", report)
print(json.dumps({k: report[k] for k in ("completedCases", "completedResponses", "missing", "errors", "integrityPassed", "coverageComplete")}, ensure_ascii=False))
