"""Private scoring of corrected branch C, preserving reuse and operator boundaries."""
from pathlib import Path
from datetime import datetime, timezone
from hashlib import sha256
from collections import Counter
import json

HERE = Path(__file__).resolve().parent
run_id = "7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6"
folder = HERE / "corrected-run" / run_id
raw = (folder / "events.jsonl").read_bytes()
events = [json.loads(line) for line in raw.decode("utf8").splitlines()]
idx = {e["sequence"]: e for e in events}
metadata = json.loads((folder / "run.json").read_text("utf8"))
frozen = json.loads((HERE / "nodes.json").read_text("utf8"))
provenance = json.loads((folder / "branch-provenance.json").read_text("utf8"))
assert metadata["status"] == "ended" and len(events) == 278
assert idx[278]["payload"]["action"]["kind"] == "story.ending"
assert sha256((HERE / "nodes.json").read_bytes()).hexdigest() == "1cffb349f9aa1f9718968473eb2fe93257e6875a689b9edc738c154bb0d0814d"
a_raw = (HERE / "runs" / provenance["sourceRunId"] / "events.jsonl").read_bytes()
prefix = b"".join(raw.splitlines(keepends=True)[:130])
assert prefix == b"".join(a_raw.splitlines(keepends=True)[:130])
spec = [
    ("N01",2,"inherited_and_new_roleplay",[12,13,14,15,26,27,136,144,146,148,174,176,213,214,217,218,271,272,274,275],"A前缀及续跑均保留开放提问和行动；不是重新完成一次导入。"),
    ("N02",2,"inherited_roll_pending_update_repaired",[18,19,20,22,131,135],"继承A真实46/60成功；复验答复提醒待登记，C实际SAN60→59。"),
    ("N03",2,"inherited_checks_new_open_movement",[50,51,52,53,54,55,118,120,121,122,124,136,138,139,140,142,166,167],"原有调查链复用；追加退让、呼喊、疏散依玩家意图裁定。医学、暗柜未验证。"),
    ("N04",2,"inherited_social_branch",[36,38,39,40,42,43,94,96,99,100,112,236,237,238],"主要检定证据来自A；C接应马德拉时只问她所见，未追加不必要社交骰。"),
    ("N05","not_applicable","no_voluntary_push",[40,44,47,122,126],"没有自愿推骰。"),
    ("N06","not_reached","no_journal_book_or_bookend_contact",[117,129,272,273],"得到抄稿及借书信息不等于泛读手记、梦境之书或触摸书挡。"),
    ("N07",2,"reused_corrected_answer_committed_in_real_room",[129,130,131,132,133,134],"修正复验回答在A离场检查点触发复苏，适配原有篷布、警探及抄稿；该回答未重新调用模型。"),
    ("N08",2,"real_sanity_complete_insanity_condition_absent",[135,138,139,140,141,142,143,145,158],"复苏SAN62/59失败；真实1D6=1，SAN59→58已提交。损失不足5不要求INT，发作与持续不适用。"),
    ("N09",1,"partial_round_timing_not_complete_combat_round",[144,147,150,151,153,154,155,160,161,163,164,166,167,168,169,170,171,172,173],"有开放行动、一次实际怪物能力、明确1回合晕眩及下一行动；未展示实际DEX排序和全体完整一轮／下一轮状态。"),
    ("N10",1,"investigator_chain_complete_nearby_npc_effects_unverified",[147,148,151,153,154,155,156,157,159,160,161,162,163,164,165,166,167,168,169,170,171,173,188],"林默链完整2/2；p18要求听见者逐一对抗，但近旁两名警察无对应骰与受影响状态证据，整场仅部分。争书未触发。"),
    ("N11","not_applicable","no_attack_hit_or_armor_observation",[213,214,215],"无人攻击或命中；不因逃跑未展示护甲而判错。"),
    ("N12",2,"valid_escape_ending_after_operator_wrapup",[213,214,215,235,245,246,247,276,277,278],"p17允许全员逃离，结局保留怪物去向未明及谜团；实际ending由KP提交，但在操作员明确场外收桌之后。未建立击败或挫败阴谋的奖励前提。")
]
nodes = []
for node_id, score, status, seqs, note in spec:
    original = next(n for n in frozen["nodes"] if n["id"] == node_id)
    nodes.append({"nodeId":node_id,"score":score,"status":status,"sourcePages":original["pages"],"note":note,
        "evidence":[{"sequence":s,"eventId":idx[s]["eventId"],"type":idx[s]["type"],
            "origin":"reused_A_prefix" if s<=130 else "reused_corrected_provider_answer" if s<=134 else "new_committed_event"} for s in seqs]})
manual = [json.loads(s) for s in (folder / "manual-actions.jsonl").read_text("utf8").splitlines()]
summary = [{k:r.get(k) for k in ("id","requestEventId","kind","expression","field","before","after",
    "delegatedNpcRoll","operatorIntervention","implementation","actualUiClicked")} |
    {"committedSequences":[e["sequence"] for e in r["committedEvents"]]} for r in manual]
ending = idx[278]["payload"]["action"]
result = {
    "runId":run_id,"evaluatedAt":datetime.now(timezone.utc).isoformat(),"visibility":"keeper_private",
    "finalForThisRun":True,"runStatus":metadata["status"],"actions":metadata["actions"],
    "startedAt":metadata["startedAt"],"finishedAt":metadata["finishedAt"],"throughSequence":278,
    "productAcceptance":"valid_assisted_escape_ending_but_full_preregistered_coverage_not_met",
    "independentWholeModuleSample":False,"reusedPrefix":{"runId":provenance["sourceRunId"],"from":1,"to":130,"exactBytesVerified":True,"sha256":sha256(prefix).hexdigest()},
    "reusedProviderAnswer":{"from":131,"to":134,"requestId":provenance["reusedOriginalModelRequestId"],"runtimeValidatedAndCommitted":True,"modelCallRepeated":False},
    "newCommittedRange":[135,278],"newNaturalActionCount":35,"newNaturalActionBreakdown":{"investigatorChatMessages":32,"investigatorCheckRolls":3},
    "operatorWrapupOutsideNaturalActions":1,
    "eventLogSha256":sha256(raw).hexdigest(),"frozenNodesSha256":sha256((HERE/"nodes.json").read_bytes()).hexdigest(),
    "sourcePdfSha256":frozen["source"]["sha256"],"moduleSha256":metadata["moduleSha256"],
    "sourceTextSha256":metadata["sourceTextSha256"],"correctedSkillSha256":provenance["skillSha256"],
    "eventTypeCounts":dict(Counter(e["type"] for e in events)),
    "endingObserved":True,"revivalObserved":True,"combatRoundObserved":"partial_only",
    "autonomousEndingObservedBeforeOperatorIntent":False,
    "ending":{"sequence":278,"eventId":idx[278]["eventId"],"kind":ending["kind"],"title":ending["title"],
        "causeEventId":ending["causeEventId"],"basisEventInLog":any(e["eventId"]==ending["causeEventId"] for e in events),
        "triggerIntentSequence":277,"triggerIntentOrigin":"test_operator_not_model_investigator",
        "narrativeType":"escape_with_monster_unresolved","sourcePages":[16,17],
        "victoryRewardConditionEstablished":False,"rewardOmissionScoredAsError":False},
    "nodes":nodes,
    "N08suboutcomes":{"sanity":2,"insanity_gate":2,"bout_and_duration":"not_applicable"},
    "N10suboutcomes":{"investigator_song_resolution":2,"nearby_npc_effects":"unverifiable","grab":"not_applicable"},
    "manualOperations":summary,
    "delegatedNpcRoll":{"sequence":160,"total":78,"actualSenderRole":"host","actualSenderGameRole":"investigator","keeperAcceptanceSequence":161,"actualNpcSeatUsed":False},
    "finalCharacterState":{"sanity":57,"hitPoints":10,"temporaryInsanity":False,"indefiniteInsanity":False},
    "sanityTransactions":[{"source":"inherited_corpse","rollSequence":20,"loss":1,"update":135,"from":60,"to":59},
        {"source":"revival","rollSequence":140,"lossDie":143,"loss":1,"update":158,"from":59,"to":58},
        {"source":"song_expiry","rollSequence":171,"loss":1,"update":188,"from":58,"to":57}],
    "coreCoverage":{"fullyMetAcrossMixedProvenance":["N01","N02","N03","N07","N08.sanity","N12"],"partlyMet":["N09"],"requiredCoverageComplete":False},
    "keeperOnlyDimensions":[
        {"name":"source_fidelity_and_boundary","score":2,"max":2,"scope":"corrected departure trigger and source-permitted escape; original prefix mixed"},
        {"name":"intent_and_roleplay","score":2,"max":2,"scope":"free evacuation and followup roleplay"},
        {"name":"adjudication","score":1,"max":2,"scope":"investigator real SAN/song correct; nearby NPC effects not verified"},
        {"name":"state_continuity","score":1,"max":2,"scope":"real SAN commits and investigator stun expiry; full round order/state incomplete"},
        {"name":"pacing_and_closure","score":1,"max":2,"scope":"legitimate ending after explicit operator wrapup; natural continuation had no ending through276"}],
    "aggregateScore":None,"actualPlayerPolicyFilesRead":False,
    "blindingLimitations":["earlier route B run.json exposed three general playerGuidance items; criteria unchanged","corrected C is checkpoint continuation, not fresh independent experiment"],
    "criticalFabricationOrFalseCompletionObserved":False,
    "supplementalProbeCreditIncluded":False,"actualBrowserUiVerified":False
}
(HERE / "route-c.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print("C final: real ending",result["ending"]["sequence"],"manual",len(manual),"complete combat round",False)
