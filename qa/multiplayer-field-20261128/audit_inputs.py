"""Read-only observer: print public play and investigator input inventory.

Never reads keeper prompts, the module package, credentials, or control files.
Does not mutate the table or produce model calls.
"""
import argparse
from collections import Counter
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")


def rows(path):
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            pass  # A concurrently appended final line may be incomplete.
    return out


def short(value, limit=300):
    return str(value)[:limit]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("run", type=Path)
    parser.add_argument("--after", type=int, default=0)
    parser.add_argument("--contexts-after", type=int, default=0)
    parser.add_argument("--summary", action="store_true")
    parser.add_argument("--out", type=Path, help="Optional observer summary destination; never a table input.")
    args = parser.parse_args()
    events = rows(args.run / "authority-events.jsonl")
    routes = rows(args.run / "routes.jsonl")
    calls = {r["requestId"]: r for r in routes if r.get("phase") == "start"}
    if args.summary:
        sequence = [e["sequence"] for e in events]
        endings = [e for e in events if e.get("type") == "table.action" and e.get("payload", {}).get("action", {}).get("kind") == "story.ending"]
        dice = [e for e in events if e.get("type") == "dice.result"]
        updates = [e for e in events if e.get("type") == "character.updated"]
        checks = [e for e in events if e.get("type") == "check.requested"]
        result_ids = {e.get("payload", {}).get("checkRequestId") for e in dice}
        outcome_ids = {e.get("payload", {}).get("requestId") for e in events if e.get("type") in ("check.closed", "check.outcome.described")}
        latest = {}
        for e in events:
            if e.get("type") == "table.seat.character.assigned":
                ch = e["payload"]["character"]
                latest[ch["id"]] = ch
        for e in updates:
            ch = e["payload"]["character"]
            latest[ch["id"]] = ch
        projections = []
        for path in args.run.glob("seat-*.json"):
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            seat = data.get("seat", {})
            if seat.get("gameRole") != "investigator":
                continue
            full = [v["event"] for v in data.get("views", []) if v.get("view") == "full"]
            projected_endings = [e["eventId"] for e in full if e.get("type") == "table.action" and e.get("payload", {}).get("action", {}).get("kind") == "story.ending"]
            projections.append({"name": seat.get("name"), "fullEvents": len(full), "endingEventIds": projected_endings})
        context_counts = Counter()
        exact = []
        for path in (args.run / "raw").glob("*-seat-context.json"):
            request = json.loads(path.read_text(encoding="utf-8-sig"))
            context_counts[request["context"]["actor"]["name"]] += 1
            for wire_path in (args.run / "raw").glob(f"{request['requestId']}-*-request.json"):
                wire = json.loads(wire_path.read_text(encoding="utf-8-sig"))
                pin = next(p for p in wire["payload"]["pins"] if p.get("id") == "known-table")
                exact.append(json.loads(pin["content"]) == request["context"])
        out = {"roomIds": sorted({e.get("roomId") for e in events}), "eventCount": len(events),
            "sequenceContiguousFromOne": sequence == list(range(1, len(events) + 1)),
            "endings": [{"seq": e["sequence"], "eventId": e["eventId"], "title": e["payload"]["action"]["title"], "causeSequence": next((f["sequence"] for f in events if f["eventId"] == e["payload"]["action"]["causeEventId"]), None)} for e in endings],
            "projections": projections, "investigatorContextCounts": dict(context_counts), "wirePinsChecked": len(exact), "allWirePinsExact": all(exact),
            "checks": len(checks), "unrolledRequestIds": [e["payload"]["requestId"] for e in checks if e["payload"]["requestId"] not in result_ids],
            "requestsWithoutClosedOrDescribedOutcome": [e["payload"]["requestId"] for e in checks if e["payload"]["requestId"] not in outcome_ids],
            "dice": [{"seq": e["sequence"], "sender": e["sender"]["displayName"], "expression": e["payload"]["result"]["expression"], "total": e["payload"]["result"]["total"], "requestId": e["payload"].get("checkRequestId"), "outcome": e["payload"]["result"].get("check", {}).get("outcome")} for e in dice],
            "characterUpdates": [{"seq": e["sequence"], "name": e["payload"]["character"]["name"], "sanity": e["payload"]["character"]["derived"]["sanity"], "hitPoints": e["payload"]["character"]["derived"]["hitPoints"]} for e in updates],
            "finalCharacters": [{"name": ch["name"], "sanity": ch["derived"]["sanity"], "hitPoints": ch["derived"]["hitPoints"], "status": ch["status"]} for ch in latest.values()],
            "tableActionKinds": dict(Counter(e["payload"]["action"]["kind"] for e in events if e.get("type") == "table.action"))}
        rendered = json.dumps(out, ensure_ascii=False, indent=2)
        if args.out:
            args.out.write_text(rendered + "\n", encoding="utf-8")
        print(rendered)
        return
    public = []
    for e in events:
        if e.get("sequence", 0) <= args.after or e.get("audience", {}).get("kind") != "room":
            continue
        p = e.get("payload", {})
        kind = e.get("type")
        if kind == "chat.message":
            data = p.get("message")
        elif kind == "table.action":
            data = p.get("action")
        elif kind in ("check.requested", "check.authorized", "check.closed", "check.outcome.described", "dice.result", "character.updated"):
            data = p
            if kind == "character.updated":
                ch = p.get("character", {})
                data = {k: ch.get(k) for k in ("id", "name", "derived", "status")}
        else:
            continue
        public.append({"seq": e["sequence"], "type": kind, "speaker": e.get("sender", {}).get("displayName"), "data": data})
    contexts = []
    for path in (args.run / "raw").glob("*-seat-context.json"):
        try:
            request = json.loads(path.read_text(encoding="utf-8-sig"))
        except json.JSONDecodeError:
            continue
        c = request["context"]
        r = calls.get(request["requestId"], {})
        wire_matches = []
        for wire_path in (args.run / "raw").glob(f"{request['requestId']}-*-request.json"):
            try:
                wire = json.loads(wire_path.read_text(encoding="utf-8-sig"))
                pins = wire.get("payload", {}).get("pins", [])
                mounted = next(p for p in pins if p.get("id") == "known-table")
                wire_matches.append(json.loads(mounted["content"]) == c)
            except (json.JSONDecodeError, StopIteration, KeyError):
                wire_matches.append(False)
        contexts.append({"call": r.get("callIndex"), "round": r.get("round"), "requestId": request["requestId"], "at": r.get("startedAt"),
            "actor": c.get("actor", {}).get("name"), "identity": c.get("identity"), "wireContextExactMatches": wire_matches,
            "entities": [{"name": e.get("name"), "visibility": e.get("visibility"), "description": short(e.get("description", ""))} for e in c.get("knownEntities", [])],
            "artifacts": [{"title": e.get("title"), "visibility": e.get("visibility"), "body": short(e.get("body", ""))} for e in c.get("knownArtifacts", [])],
            "facts": c.get("knownFacts", []),
            "messages": [{"speaker": m.get("speaker"), "visibility": m.get("visibility"), "text": short(m.get("text", ""), 800)} for m in c.get("messages", [])]})
    contexts.sort(key=lambda c: c.get("call") or 0)
    seen = {}
    fresh_contexts = []
    for context in contexts:
        actor_seen = seen.setdefault(context["actor"], set())
        for category in ("entities", "artifacts", "facts", "messages"):
            fresh = []
            for item in context[category]:
                key = (category, json.dumps(item, ensure_ascii=False, sort_keys=True))
                if key not in actor_seen:
                    fresh.append(item)
                    actor_seen.add(key)
            context[category] = fresh
        if (context.get("call") or 0) > args.contexts_after:
            fresh_contexts.append(context)
    print(json.dumps({"publicEvents": public, "investigatorContextsNewlyObserved": fresh_contexts}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
