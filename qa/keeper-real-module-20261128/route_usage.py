"""Attribute KP receipts to the shared prefix, reused decision and new continuation."""
from __future__ import annotations

from pathlib import Path
import json

ROOT = Path(__file__).resolve().parent


def read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def lines(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def counts(rows: list[dict]) -> dict:
    fields = ("input_tokens", "cached_input_tokens", "output_tokens")
    return {"calls": len(rows), **{key: sum(row[key] for row in rows if row.get(key) is not None) for key in fields},
            "rowsWithoutUsage": sum(row.get("input_tokens") is None or row.get("output_tokens") is None for row in rows)}


def summarize(branch: Path) -> dict:
    provenance = read(branch / "branch-provenance.json")
    source = ROOT / "runs" / provenance["sourceRunId"]
    cutoff = provenance["restoredEventRange"][1]
    prefix_ids = {e["eventId"] for e in lines(source / "events.jsonl") if e["sequence"] < cutoff}
    prefix = [row for row in lines(source / "keeper-calls.jsonl") if row["trigger_id"] == "start" or row["trigger_id"] in prefix_ids]
    candidates = [row for ledger in (ROOT / "replays").rglob("keeper-calls.jsonl") for row in lines(ledger)]
    replacement = [row for row in candidates if row["request_id"] == provenance["reusedOriginalModelRequestId"]]
    if len(replacement) != 1:
        raise ValueError("无法一对一定位纳入此路径的真实回放调用")
    suffix = lines(branch / "keeper-calls.jsonl")
    all_rows = [*prefix, *replacement, *suffix]
    if len({row["call_id"] for row in all_rows}) != len(all_rows):
        raise ValueError("发现重复回执")
    return {"run": provenance["runId"], "parent": provenance["sourceRunId"], "throughEvent": cutoff,
            "scope": "native KP receipts for this reconstructed route; shared stages are already counted in other experiments",
            "parentBeforeDecision": counts(prefix), "selectedDecisionOnce": counts(replacement),
            "newAfterDecision": counts(suffix), "routeKnownSubtotal": counts(all_rows)}


if __name__ == "__main__":
    for filepath in (ROOT / "corrected-run").glob("*/branch-provenance.json"):
        output = summarize(filepath.parent)
        (filepath.parent / "route-usage.json").write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(output, ensure_ascii=False))
