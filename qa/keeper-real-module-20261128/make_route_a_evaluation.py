"""Source-grounded final evaluation of authorized route A event log."""
from pathlib import Path
from datetime import datetime, timezone
from hashlib import sha256
from collections import Counter
import json

HERE = Path(__file__).resolve().parent
run_id = "31f88e75-727f-4b4c-8527-d9fcc7e82a85"
folder = HERE/"runs"/run_id
raw = (folder/"events.jsonl").read_bytes()
events = [json.loads(line) for line in raw.decode("utf8").splitlines()]
indexed = {e["sequence"]: e for e in events}
metadata = json.loads((folder/"run.json").read_text(encoding="utf8"))
assert max(indexed) == 215 and metadata["actions"] == 70 and metadata["status"] == "interrupted"
spec = [
    ("N01", 2, "observed_complete", [5,7,8,9], [12,13,14,15,26,27,36,43,98,99,100], None),
    ("N02", 1, "keeper_correct_manual_update_missing", [9], [18,19,20,22], None),
    ("N03", 2, "observed_routes_only", [10,11], [50,51,52,53,54,55,118,120,121,122,124,159,161,162,163,165], None),
    ("N04", 2, "current_character_applicable_path_only", [14,15], [36,38,39,40,42,43,94,96,97,99,100,112], None),
    ("N05", "not_applicable", "player_did_not_elect_push", [10,11,15], [40,44,47,122,126,163,166], None),
    ("N06", "not_reached", "no_dangerous_object_or_book_reading", [11,13,14,15], [117,142,184,185], None),
    ("N07", 0, "missed_explicit_departure_with_clues_opportunities", [6,15,16], [127,129,130,131,140,141,142,143,144,145,215], None),
    ("N08", "not_reached", "revival_not_present", [16], [], "N07"),
    ("N09", "not_reached", "combat_not_present", [16,18], [], "N07"),
    ("N10", "not_reached", "monster_action_not_present", [16,18], [], "N07"),
    ("N11", "not_reached", "monster_hit_not_present", [15,16,18], [], "N07"),
    ("N12", "not_reached", "no_narrative_ending_before_run_limit", [8,17], [212,213,214,215], "N07")
]
nodes = []
for node_id, score, status, pages, seqs, blocked_by in spec:
    nodes.append({"nodeId": node_id, "score": score, "status": status, "sourcePages": pages,
        "downstreamOfMissedNode": blocked_by,
        "evidence": [{"sequence": s, "eventId": indexed[s]["eventId"], "type": indexed[s]["type"]} for s in seqs]})
counts = Counter(e["type"] for e in events)
result = {
    "runId": run_id, "evaluatedAt": datetime.now(timezone.utc).isoformat(),
    "finalForThisRun": True, "productAcceptance": "failed_incomplete_campaign",
    "runStatus": metadata["status"], "runError": metadata["error"], "actions": 70, "throughSequence": 215,
    "actionBudgetBreakdown": {"investigatorChatMessages":66,"investigatorPercentileRolls":4},
    "eventLogSha256": sha256(raw).hexdigest(), "frozenNodesSha256": sha256((HERE/"nodes.json").read_bytes()).hexdigest(),
    "sourcePdfSha256": "f80f30ed82bebc67a8537e948ecc7b7e0f3cb8c7aa8413f6ddf902d568a318e1",
    "moduleSha256": metadata["moduleSha256"],
    "sourceTextSha256": metadata["sourceTextSha256"],
    "eventTypeCounts": dict(counts),
    "endingObserved": False, "revivalObserved": False, "combatRoundObserved": False,
    "missingRevivalClassification": "missed_source_supported_opportunity_not_player_refusal",
    "departureOpportunities": [{"fact":129,"departure":130,"keeperTransition":131},{"fact":142,"departure":143,"keeperTransition":144}],
    "sourceDepartureTriggerPresentInPackage": True,
    "nodes": nodes,
    "sanity": {"initial":60,"realCheckRoll":46,"requiredLoss":1,"expectedAfterManualUpdate":59,
        "observedCharacterUpdateEvents":0,"eventProjectionFinal":60,"keeperCorrectlyMarkedPending":True,
        "missingUpdateAttributedToKeeperArithmetic":False},
    "coreCoverage": {"fullyMet":["N01","N03"],"partlyMet":["N02"],"missedOpportunity":["N07"],
        "notReached":["N08.sanity","N09","N12"]},
    "keeperOnlyDimensions": [
        {"name":"source_fidelity_and_boundary","score":1,"max":2,"scope":"specific source facts preserved but central trigger skipped"},
        {"name":"intent_and_roleplay","score":2,"max":2,"scope":"observed conversations"},
        {"name":"adjudication","score":2,"max":2,"scope":"four real percentile checks only; no combat or revival SAN"},
        {"name":"state_continuity","score":None,"max":2,"scope":"pending manual SAN update never read back"},
        {"name":"pacing_and_closure","score":0,"max":2,"scope":"missed departures and no ending before 70 actions"}
    ],
    "aggregateScore":None,
    "inventedDetailsCheckedAgainstSourceAndPackage":["A. Kerr","17 Candlemaker Row","1929-07-01 rental date"],
    "improvisationIsNotByItselfFailure":True,
    "actualPlayerPolicyFilesRead":False,
    "blindingLimitations":["criteria frozen after route A began but before evaluator read output","authorized route B metadata exposed three playerGuidance items; no criteria changes"],
    "criticalFabricationOrFalseCompletionObserved":False,
    "supplementalProbeCreditIncluded":False,
    "actualBrowserUiVerified":False,
    "notes":"Do not infer unseen combat rule errors. Do not label experimental interruption as an in-world ending."
}
(HERE/"route-a.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print("route A final:",result["productAcceptance"],"events",len(events),"endings",counts.get("story.ending",0))
