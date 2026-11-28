"""Route the archived production KP requests; no call to any model."""
import json
import sys
from collections import Counter
from pathlib import Path

from dialogue import admit

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/module-parser/src"))
from strategies import prepare_request


def flat_price(receipt):
    total = receipt["input_tokens"]
    cached = receipt["cached_input_tokens"]
    return (2 * (total - cached) + .1 * cached + 10 * receipt["output_tokens"]) / 1_000_000


def main():
    archive = ROOT / ".tmp/coop-field/live-20261128-three/raw"
    usage = json.loads((ROOT / "qa/multiplayer-field-20261128/按席位和回合的计量.json").read_text(encoding="utf8"))
    measured = {row["requestId"]: row["receipt"] for row in usage["requests"] if row["seat"] == "AI KP" and row.get("receipt")}
    counts, totals, sizes = Counter(), Counter(), Counter()
    trigger_counts, trigger_costs = Counter(), Counter()
    timeline = []
    has_receipt = set()
    for path in sorted(archive.glob("*-request.json")):
        row = json.loads(path.read_text(encoding="utf8"))
        rid = row["requestId"]
        if row["route"] != "keeper-turn" or rid not in measured:
            continue
        context = json.loads(row["payload"]["context"])
        _, route = admit(context)
        has_receipt.add(rid)
        counts[route] += 1
        totals[route] += flat_price(measured[rid])
        trigger = context["trigger"]
        trigger_counts[trigger["kind"]] += 1
        trigger_costs[trigger["kind"]] += flat_price(measured[rid])
        timeline.append((row["callIndex"], trigger["kind"], trigger.get("eventId")))
        for arm in ("standard", "a", "b"):
            _, prompt, _, _, _ = prepare_request(arm, context)
            sizes[arm] += len(prompt.encode("utf8"))
    assert has_receipt and has_receipt == set(measured)
    seen_triggers = set()
    continued_from_seen = 0
    for _, kind, event_id in sorted(timeline):
        if event_id and kind == "continue" and event_id in seen_triggers:
            continued_from_seen += 1
        if event_id:
            seen_triggers.add(event_id)
    report = {"historicalMeasuredCalls": len(has_receipt), "byRoute": counts,
              "actualModelCallsInOfflineReplay": 0,
              "byTriggerKind": trigger_counts, "historicalEquivalentUSDByTriggerKind": trigger_costs,
              "continueRequestsReferencingAnEarlierChargedTrigger": continued_from_seen,
              "historicalSolStandardEquivalentByRouteUSD": totals,
              "maxHistoricalFractionIfDialogueBecameFree": totals["dialogue"] / sum(totals.values()),
              "userPromptBytesExcludingSystemAndSchema": sizes}
    dest = Path(__file__).with_name("campaign-profile.json")
    dest.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
    print(dest.name, report)


if __name__ == "__main__":
    main()
