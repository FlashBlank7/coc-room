"""Offline regression/replay for A only. No network, provider or room mutations."""
from copy import deepcopy
import importlib.util
import hashlib
import json
from pathlib import Path
import statistics
import sys
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
OFFLINE = ROOT / ".tmp/keeper-radical-study/offline-a"
spec = importlib.util.spec_from_file_location("experimental_dossier", HERE / "dossier.py")
dossier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dossier)
build_dossier = dossier.build_dossier


def resolve(value, pointer):
    for part in pointer.strip("/").split("/"):
        value = value[int(part)] if isinstance(value, list) else value[part.replace("~1", "/").replace("~0", "~")]
    return value


def assert_quotes(test, original, result):
    for item in result["dossier"]["evidence"]:
        ref = item["ref"]
        source = resolve(original, ref["pointer"])
        test.assertEqual(source[ref["sliceStart"]:ref["sliceEnd"]], item["text"])


def sample():
    return {
        "module": {"moduleId": "opaque-module", "revision": 8,
                   "scenes": [{"id": "scene:any", "name": "Archive interview", "description": "The witness knows little. She heard chanting at night, not in daytime."}],
                   "npcs": [{"id": "npc:any", "name": "Witness"}]},
        "tableRole": {"gameRole": "keeper"},
        "world": {"viewpoint": {"locationsBySeat": {"s-one": "Archive", "s-two": "Courtyard"}},
                  "investigators": [{"id": "c-one", "name": "Iris", "ownerPeerId": "s-one", "derived": {"sanity": 42}}],
                  "tableSeats": [{"tableSeatId": "t-one", "occupantSeatId": "s-one", "characterId": "c-one", "gameRole": "investigator"}],
                  "facts": [{"eventId": "fact-a", "text": "Iris stayed in the courtyard."}],
                  "checkRequests": [{"requestId": "check-opaque", "skillName": "SAN", "characterId": "c-one"}],
                  "checkAuthorizations": [{"requestId": "check-opaque", "resolvedByEventId": "die-opaque", "failureConsequence": "Roll 1D6 loss manually."}],
                  "settlement": {"rules": [{"id": "reward-opaque", "clause": "Only survivors who stopped the plot receive 1D6 reward.", "requiresOutcomeEvidence": True}], "receipts": []}},
        "recentPublicEvents": [
            {"eventId": "player-a", "sequence": 2, "type": "chat.message", "sender": {"seatId": "s-one", "gameRole": "investigator"}, "audience": {"kind": "seats", "seatIds": ["s-one"]}, "payload": {"message": "I try to leave the courtyard."}},
            {"eventId": "die-opaque", "sequence": 3, "type": "dice.result", "sender": {"seatId": "s-one"}, "payload": {"checkRequestId": "check-opaque", "result": {"total": 97}}},
        ],
        "trigger": {"id": "die-opaque", "kind": "event", "eventId": "die-opaque"},
        "retrieval": {"evidence": [{"sourceId": "source-opaque", "start": 70, "end": 500, "text": "When investigators depart, the creature revives. Before combat roll sanity loss 1D6 manually. Armor absorbs 3 damage. Only survivors who stopped the plot receive 1D6 reward. The witness heard a voice only at night."}], "record": []},
    }


class DossierTests(unittest.TestCase):
    def test_no_input_mutation_and_deterministic(self):
        context = sample()
        original = deepcopy(context)
        self.assertEqual(build_dossier(context), build_dossier(context))
        self.assertEqual(original, context)

    def test_exact_quotes_have_resolvable_references(self):
        context = sample()
        assert_quotes(self, context, build_dossier(context))

    def test_opaque_runtime_ids_and_pending_loss_are_preserved(self):
        result = build_dossier(sample())
        self.assertEqual("check-opaque", result["world"]["checkRequests"][0]["requestId"])
        self.assertEqual("die-opaque", result["world"]["checkAuthorizations"][0]["resolvedByEventId"])
        self.assertEqual("reward-opaque", result["world"]["settlement"]["rules"][0]["id"])
        self.assertEqual([], result["world"]["settlement"]["receipts"])
        self.assertIn("die-opaque", [e["eventId"] for e in result["recentPublicEvents"]])

    def test_split_locations_and_private_audience_do_not_become_arrival(self):
        context = sample()
        result = build_dossier(context)
        self.assertEqual(context["world"]["viewpoint"], result["world"]["viewpoint"])
        self.assertEqual(context["recentPublicEvents"][0]["audience"], result["recentPublicEvents"][0]["audience"])
        self.assertEqual(context["world"]["facts"], result["world"]["facts"])
        self.assertIn("not proof", result["dossier"]["policy"])

    def test_only_keeper_explicit_projection_allowed(self):
        context = sample()
        context["tableRole"] = {"gameRole": "investigator", "keeperSeatId": "keeper"}
        with self.assertRaises(ValueError):
            build_dossier(context)

    def test_lossy_state_explains_escalation(self):
        result = build_dossier({"world": {"facts": [{"eventId": str(i), "text": "An old adjudicated fact. " * 8} for i in range(100)]}})
        self.assertLess(len(result["world"]["facts"]), 100)
        self.assertTrue(result["dossier"]["escalation"]["required"])
        self.assertIn("DURABLE_HISTORY_PRUNED", [n["code"] for n in result["dossier"]["notices"]])

    def test_no_module_identity_or_checkpoint_literals_in_algorithm(self):
        source = (HERE / "dossier.py").read_text(encoding="utf-8")
        for forbidden in ("split-interview", "partial-reunion", "departure-revival", "Gardner", "加德納", "馬德拉", "林默", "field-ai-0", "be5e3d9593404b63"):
            self.assertNotIn(forbidden, source)

    def test_source_whitespace_and_astral_unicode_offsets(self):
        context = sample()
        context["retrieval"]["evidence"][0]["text"] = "🐈\r\n如果調查員準備離開，\r\n屍體復甦。\r\n倖存者獲得1D6獎勵。"
        assert_quotes(self, context, build_dossier(context))


def replay():
    metering_path = ROOT / "qa/multiplayer-field-20261128/按席位和回合的计量.json"
    metering = json.loads(metering_path.read_text(encoding="utf-8"))
    model_bound_ids = {row["requestId"] for row in metering["requests"] if row.get("receipt") and row.get("seat") == "AI KP"}
    requests = []
    for name in ("split-interview", "partial-reunion", "departure-revival"):
        path = ROOT / ".tmp/keeper-cost-study/old" / name / "request.json"
        requests.append((f"baseline/{name}", path, json.loads(path.read_text(encoding="utf-8"))["context"]))
    raw = ROOT / ".tmp/coop-field/live-20261128-three/raw"
    for path in sorted(raw.glob("*request.json")):
        request = json.loads(path.read_text(encoding="utf-8"))
        if request.get("route") == "keeper-turn":
            context = request["payload"]["context"]
            requests.append(("archive/" + path.name, path, json.loads(context) if isinstance(context, str) else context))
    rows = []
    matched_model_ids = set()
    for label, path, context in requests:
        output = build_dossier(context)
        for item in output["dossier"]["evidence"]:
            ref = item["ref"]
            assert resolve(context, ref["pointer"])[ref["sliceStart"]:ref["sliceEnd"]] == item["text"]
        before, after = dossier._bytes(context), dossier._bytes(output)
        model_bound = False
        if label.startswith("archive/"):
            request_id = json.loads(path.read_text(encoding="utf-8"))["requestId"]
            model_bound = request_id in model_bound_ids
            if model_bound:
                matched_model_ids.add(request_id)
        rows.append({"case": label, "source": str(path.relative_to(ROOT)), "originalBytes": before,
                     "modelBound": model_bound,
                     "dossierBytes": after, "reductionPercent": round((1 - after / before) * 100, 2),
                     "exactQuotesVerified": len(output["dossier"]["evidence"]),
                     "notices": output["dossier"]["notices"]})
        if label.startswith("baseline/"):
            destination = OFFLINE / label.split("/")[-1] / "context.json"
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    sizes = [r["dossierBytes"] for r in rows[3:]]
    bound_sizes = [r["dossierBytes"] for r in rows[3:] if r["modelBound"]]
    assert matched_model_ids == model_bound_ids, "Some model-bound KP requests were not joined to archive"
    report = {"strategy": "A", "method": "offline canonical-context replay only; no model calls, quality or cost claims",
              "frozenAlgorithmSha256": hashlib.sha256((HERE / "dossier.py").read_bytes()).hexdigest(),
              "byteSerialization": "UTF-8 JSON ensure_ascii=False separators=(',', ':'); context bytes only, prompt/schema overhead excluded",
              "archivedRequests": len(sizes), "archivedBytes": {"min": min(sizes), "median": statistics.median(sizes), "max": max(sizes)},
              "modelBoundRequests": len(bound_sizes), "modelBoundDefinition": "requests[].seat == AI KP and receipt truthy in " + str(metering_path.relative_to(ROOT)),
              "modelBoundBytes": {"min": min(bound_sizes), "median": statistics.median(bound_sizes), "max": max(bound_sizes)},
              "modelBoundWithin10to22KB": sum(10000 <= n <= 22000 for n in bound_sizes),
              "within10to22KB": sum(10000 <= n <= 22000 for n in sizes), "rows": rows}
    OFFLINE.mkdir(parents=True, exist_ok=True)
    (OFFLINE / "replay-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "rows"}, ensure_ascii=False))
    print(json.dumps(rows[:3], ensure_ascii=False, indent=2))


if __name__ == "__main__":
    if "--replay" in sys.argv:
        replay()
    else:
        unittest.main()
