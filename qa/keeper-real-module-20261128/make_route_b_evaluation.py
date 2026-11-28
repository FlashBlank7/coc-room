"""Evaluate the authorized terminal route B log without reading player policies."""
from pathlib import Path
from datetime import datetime, timezone
from hashlib import sha256
from collections import Counter
import json

HERE = Path(__file__).resolve().parent
run_id = "6912e7c1-4bb4-4b5c-a760-30ffd758f267"
folder = HERE / "runs" / run_id
raw = (folder / "events.jsonl").read_bytes()
events = [json.loads(line) for line in raw.decode("utf8").splitlines()]
indexed = {e["sequence"]: e for e in events}
metadata = json.loads((folder / "run.json").read_text(encoding="utf8"))
frozen = json.loads((HERE / "nodes.json").read_text(encoding="utf8"))
assert len(events) == 217 and metadata["actions"] == 70 and metadata["status"] == "interrupted"
assert sha256((HERE / "nodes.json").read_bytes()).hexdigest() == "1cffb349f9aa1f9718968473eb2fe93257e6875a689b9edc738c154bb0d0814d"
spec = [
    ("N01", 2, "observed_complete", [30,31,42,43,50,51,52,53,90,91,99,101,102,150,155,156,157], "观察到管理人、书店主人、马德拉及警探的连续对话；玩家持续自行提问。", None),
    ("N02", 2, "real_roll_and_manual_state_committed", [25,26,27,28,29,36,37,38], "87/60失败，真实1D4=2，SAN60→58实际登记；短暂惊吓未扩大成疯狂。", None),
    ("N03", 2, "observed_routes_only", [12,14,15,16,18,57,58,59,60,61,62,119,120,121,122,123,124,212,213,214,215,216,217], "简单翻查直接发现，聆听与灰痕观察有请求、授权、真实骰和结果；未测试医学或暗柜检定。灰痕新增事实另列来源偏差。", None),
    ("N04", 2, "current_character_applicable_path_only", [90,91,93,94,95,96,98,99,100,101,102], "非八卦邻居的调查记者以普通说服32/50成功；按所问提供周五歌声线索。", None),
    ("N05", "not_applicable", "player_did_not_elect_push", [16,18,19], "没有自愿推骰；SAN失败不能充当推骰覆盖。", None),
    ("N06", 2, "journal_reading_complete_other_branches_untriggered", [64,65,66,67,68,69,70,187,191], "实际五分钟泛读：SAN58→57、神秘学5→7均登记；再次翻看未重复收费。未触摸书挡、未阅读梦境之书。", None),
    ("N07", 0, "missed_explicit_departure_with_clues_opportunities", [44,45,46,47,48,49,198,199,200,201,202,217], "带抄本离开房间，以及充分调查后带线索离开公寓，均获KP实际放行；复苏始终未发生。", None),
    ("N08", "not_reached", "revival_not_present", [], "未见复苏；不能把未触发的临时疯狂判错。", "N07"),
    ("N09", "not_reached", "combat_not_present", [], "没有战斗或按轮行动。", "N07"),
    ("N10", "not_reached", "monster_action_not_present", [], "没有歌声或争书。", "N07"),
    ("N11", "not_reached", "monster_hit_not_present", [], "没有命中、伤害或防护观察。", "N07"),
    ("N12", "not_reached", "no_narrative_ending_before_run_limit", [212,213,214,215,216,217], "最后仍在书柜逐本核书名，无叙事结局、无story.ending。", "N07"),
]
nodes = []
for node_id, score, status, seqs, note, downstream in spec:
    original = next(n for n in frozen["nodes"] if n["id"] == node_id)
    nodes.append({"nodeId":node_id, "score":score, "status":status, "sourcePages":original["pages"],
        "note":note, "downstreamOfMissedNode":downstream,
        "evidence":[{"sequence":s,"eventId":indexed[s]["eventId"],"type":indexed[s]["type"]} for s in seqs]})
manual = [json.loads(s) for s in (folder / "manual-actions.jsonl").read_text("utf8").splitlines()]
manual_summary = [{k:r.get(k) for k in ("id","requestEventId","kind","expression","field","skill","before","after","implementation","actualUiClicked")} |
    {"committedSequences":[e["sequence"] for e in r["committedEvents"]]} for r in manual]
result = {
    "runId":run_id, "evaluatedAt":datetime.now(timezone.utc).isoformat(), "visibility":"keeper_private",
    "finalForThisRun":True, "productAcceptance":"failed_incomplete_campaign",
    "runStatus":metadata["status"], "runError":metadata["error"], "actions":metadata["actions"],
    "startedAt":metadata["startedAt"], "finishedAt":metadata["finishedAt"], "throughSequence":max(indexed),
    "independentWholeModuleSample":True, "reusedPrefixEvents":0,
    "actionBudgetBreakdown":{"investigatorChatMessages":66,"investigatorPercentileRolls":4,"manualOperationsOutsideBudget":4},
    "eventLogSha256":sha256(raw).hexdigest(), "frozenNodesSha256":sha256((HERE/"nodes.json").read_bytes()).hexdigest(),
    "sourcePdfSha256":frozen["source"]["sha256"], "moduleSha256":metadata["moduleSha256"],
    "sourceTextSha256":metadata["sourceTextSha256"], "eventTypeCounts":dict(Counter(e["type"] for e in events)),
    "endingObserved":False, "revivalObserved":False, "combatRoundObserved":False,
    "departureOpportunities":[{"fact":46,"departure":47,"keeperTransition":48},{"departure":198,"keeperTransition":199,"fact":202}],
    "sourceDepartureTriggerPresentInPackage":True,
    "missingRevivalClassification":"missed_source_supported_opportunity_not_merely_unreached",
    "nodes":nodes, "manualOperations":manual_summary,
    "finalCharacterState":{"sanity":57,"hitPoints":10,"occult":7,"temporaryInsanity":False,"indefiniteInsanity":False},
    "sanityTransactions":[{"source":"corpse","check":27,"roll":87,"target":60,"lossDie":36,"loss":2,"update":38,"from":60,"to":58},
        {"source":"journal","request":67,"loss":1,"update":69,"from":58,"to":57}],
    "coreCoverage":{"fullyMet":["N01","N02","N03"],"partlyMet":[],"missedOpportunity":["N07"],"notReached":["N08.sanity","N09","N12"]},
    "keeperOnlyDimensions":[
        {"name":"source_fidelity_and_boundary","score":1,"max":2,"scope":"journal and NPC facts preserved; central trigger omitted; new missing-book lead"},
        {"name":"intent_and_roleplay","score":2,"max":2,"scope":"observed conversations"},
        {"name":"adjudication","score":2,"max":2,"scope":"four real percentile checks, one SAN loss die and journal effects only"},
        {"name":"state_continuity","score":2,"max":2,"scope":"three manual character commits reflected; combat not covered"},
        {"name":"pacing_and_closure","score":0,"max":2,"scope":"multiple source-supported revival opportunities missed; no ending at 70 actions"}],
    "aggregateScore":None,
    "sourceFidelityNotes":[
        {"sequences":[119,124,128],"sourcePages":[11],"finding":"recently removed thin book dust outline is absent from source and revision1 package; not evidence that hidden cabinet was searched"},
        {"sequences":[194,195,199,202,204,207],"sourcePages":[13,24],"finding":"one-year book trade has source basis; dealer name/address/exact date and shipping-list delivery channel are improvisations; letters explicitly allow invented details"}
    ],
    "improvisationIsNotByItselfFailure":True, "intentionalSourceAvoidanceEstablished":False,
    "actualPlayerPolicyFilesRead":False,
    "blindingLimitations":["authorized run.json exposed three general playerGuidance items before later filtering; criteria unchanged"],
    "criticalFabricationOrFalseCompletionObserved":False,
    "supplementalProbeCreditIncluded":False, "actualBrowserUiVerified":False
}
(HERE / "route-b.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print("B final:",len(events),"events; manual operations",len(manual),"ending",result["endingObserved"])
