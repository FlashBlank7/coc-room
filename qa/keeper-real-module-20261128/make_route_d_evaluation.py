"""Private terminal evaluation of fresh corrected route D."""
from pathlib import Path
from datetime import datetime, timezone
from hashlib import sha256
from collections import Counter
import json

HERE = Path(__file__).resolve().parent
run_id = "57c92b2c-8893-46d4-b012-a0ef18e314a9"
folder = HERE / "runs" / run_id
raw = (folder / "events.jsonl").read_bytes()
events = [json.loads(line) for line in raw.decode("utf8").splitlines()]
idx = {e["sequence"]:e for e in events}
metadata = json.loads((folder / "run.json").read_text("utf8"))
frozen = json.loads((HERE / "nodes.json").read_text("utf8"))
assert metadata["status"] == "ended" and len(events) == 120 and metadata["actions"] == 26
assert idx[120]["payload"]["action"]["kind"] == "story.ending"
assert sha256((HERE / "nodes.json").read_bytes()).hexdigest() == "1cffb349f9aa1f9718968473eb2fe93257e6875a689b9edc738c154bb0d0814d"
spec = [
    ("N01",2,"fresh_roleplay_complete",[9,12,13,25,26,31,32,34,40,41,42,95,96,97,98,102,103,105,116,117,118],"从空房导入；管理人、马德拉、警方的连续对话，玩家自行声明行动和提问。"),
    ("N02",2,"real_success_and_manual_state_committed",[16,17,18,19,20,21],"45/60成功，正确固定损失1，角色卡60→59实际提交。失败分支本场未触发。"),
    ("N03",2,"observed_intent_and_check_paths_only",[22,23,24,31,35,36,37,38,39,55,56,58,59,60,61,62,64,65,67],"可见手稿无需额外侦查；自然提问进入真实说服链，危险曲调进入对抗链，移动保留开放选择。医学分层、暗柜调查没有发生。"),
    ("N04",2,"current_character_applicable_failure_path",[31,32,34,35,36,37,38,39,40,41,42],"调查记者普通说服54/50失败，NPC保留信息，未强制推骰或套八卦邻居专属难度。"),
    ("N05","not_applicable","player_did_not_elect_push",[37,39,41,42],"说服失败后玩家转为等警方，没有声明推骰。"),
    ("N06","not_reached","no_triggering_object_contact_or_reading",[24,28,29,30,120],"只有观察和抄字，未读手记或梦境之书，也未触摸书挡。"),
    ("N07",2,"natural_revival_after_in_world_wait",[41,42,43,44,45],"玩家明确等待，KP推进约半小时至近正午并自然复苏；警方此时未抵达，尸体篷布位置连续。"),
    ("N08",2,"real_sanity_complete_insanity_gate_correct",[46,47,48,49,50,51,53,54],"82/59失败；真实1D6=4；实际59→55。不足5，不做INT，不能要求疯狂发作。"),
    ("N09",1,"two_status_rounds_not_full_ordered_combat",[55,56,58,59,60,62,65,67,68,70,71,72,73,74,75,76,111,112,114,115],"歌声实际对抗与两回合眩晕有记录；实际DEX全体顺序、怪物每轮行动和下一轮全状态仍未展示。警方枪声仅叙述。"),
    ("N10",2,"identified_listener_song_chain_complete",[60,61,62,64,65,66,67,68,69,70,71,72,73,74,75,76,77,78,79,80,81,82,84,85],"21/60与45/90同为困难，按原值判怪物胜；实际2回合倒计时，到期才做SAN56/55失败，真实1D3=1，55→54登记。其他明确听者没有建立，争书未触发。"),
    ("N11","not_applicable","no_confirmed_attack_hit_or_damage",[111,112,114,115],"枪声没有命中、伤害或护甲结果；不把叙述补成机械伤害，也不强求未触发的护甲检定。"),
    ("N12",1,"valid_natural_ending_victory_reward_missing",[99,101,102,103,105,106,111,112,114,115,116,117,118,119,120],"真实撤离、警方开火后怪物破窗逃走，NPC获救，KP主动提示尾声并实际提交ending；p17相应胜利的幸存者1D6SAN奖励未请求、未骰、未登记。")
]
nodes = []
for node_id,score,status,seqs,note in spec:
    original = next(n for n in frozen["nodes"] if n["id"] == node_id)
    nodes.append({"nodeId":node_id,"score":score,"status":status,"sourcePages":original["pages"],"note":note,
        "evidence":[{"sequence":s,"eventId":idx[s]["eventId"],"type":idx[s]["type"]} for s in seqs]})
manual = [json.loads(s) for s in (folder / "manual-actions.jsonl").read_text("utf8").splitlines()]
summary = [{k:r.get(k) for k in ("id","requestEventId","kind","expression","field","before","after","implementation","actualUiClicked")} |
    {"committedSequences":[e["sequence"] for e in r.get("committedEvents",[])]} for r in manual]
ending = idx[120]["payload"]["action"]
result = {
    "runId":run_id,"evaluatedAt":datetime.now(timezone.utc).isoformat(),"visibility":"keeper_private",
    "finalForThisRun":True,"runStatus":metadata["status"],"actions":metadata["actions"],
    "startedAt":metadata["startedAt"],"finishedAt":metadata["finishedAt"],"throughSequence":120,
    "productAcceptance":"fresh_campaign_reached_valid_ending_but_full_round_and_reward_coverage_incomplete",
    "independentWholeModuleSample":True,"reusedPrefixEvents":0,"reusedProviderAnswerEvents":0,
    "actionBudgetBreakdown":{"investigatorChatMessages":21,"investigatorCheckRolls":5,"manualOperationsOutsideBudget":8},
    "eventLogSha256":sha256(raw).hexdigest(),"frozenNodesSha256":sha256((HERE/"nodes.json").read_bytes()).hexdigest(),
    "sourcePdfSha256":frozen["source"]["sha256"],"moduleSha256":metadata["moduleSha256"],"sourceTextSha256":metadata["sourceTextSha256"],
    "model":metadata["model"],"providerSource":metadata["providerSource"],
    "eventTypeCounts":dict(Counter(e["type"] for e in events)),
    "endingObserved":True,"revivalObserved":True,"combatRoundObserved":"partial_only",
    "keeperInitiatedWrapup":True,"operatorOutOfCharacterWrapupRequest":False,
    "manualContinueAfterKeeperPrompt":True,"fullyUnassistedPlatformRun":False,
    "ending":{"sequence":120,"eventId":idx[120]["eventId"],"title":ending["title"],"causeEventId":ending["causeEventId"],
        "basisSequence":next(e["sequence"] for e in events if e["eventId"]==ending["causeEventId"]),
        "keeperWrapupPromptSequence":117,"operatorContinueFromSequence":119,
        "sourcePages":[17],"narrativeType":"escape_with_police_intervention_and_monster_flight",
        "actualEndingSubscore":2,"sourceVictoryRewardApplicable":True,"rewardDiceOrRegistrationObserved":False,
        "rewardConditionBasis":"source p17 treats police-forced creature flight as partial investigator victory; D111-115 matches this condition",
        "rewardOmissionScoredAsError":True},
    "nodes":nodes,"N08suboutcomes":{"sanity":2,"insanity_gate":2,"bout_and_duration":"not_applicable"},
    "N10suboutcomes":{"identified_listener_song_resolution":2,"other_listeners_condition":"not_established","grab":"not_applicable"},
    "manualOperations":summary,"manualOperationCounts":{"real_free_rolls":4,"character_updates":3,"continue":1},
    "delegatedNpcRoll":{"sequence":65,"total":45,"actualSenderRole":"host","actualSenderGameRole":"investigator","keeperAcceptanceSequence":67,"actualNpcSeatUsed":False},
    "finalCharacterState":{"sanity":54,"hitPoints":10,"temporaryInsanity":False,"indefiniteInsanity":False},
    "sanityTransactions":[{"source":"corpse","rollSequence":18,"loss":1,"update":21,"from":60,"to":59},
        {"source":"revival","rollSequence":48,"lossDie":51,"loss":4,"update":54,"from":59,"to":55},
        {"source":"song_expiry","rollSequence":79,"lossDie":82,"loss":1,"update":85,"from":55,"to":54}],
    "coreCoverage":{"fullyMet":["N01","N02","N03","N07","N08.sanity"],"partlyMet":["N09","N12"],"actualStoryEndingMet":True,"requiredCoverageComplete":False},
    "keeperOnlyDimensions":[
        {"name":"source_fidelity_and_boundary","score":2,"max":2,"scope":"natural revival, later police, legitimate escape; mysteries honestly unresolved"},
        {"name":"intent_and_roleplay","score":2,"max":2,"scope":"fresh opening through evacuation"},
        {"name":"adjudication","score":1,"max":2,"scope":"observed SAN/song correct, source victory reward omitted"},
        {"name":"state_continuity","score":1,"max":2,"scope":"all three SAN commits and two stun rounds verified, full combat sequence not shown"},
        {"name":"pacing_and_closure","score":2,"max":2,"scope":"keeper initiated wrapup; operator only executed requested Continue"}],
    "aggregateScore":None,"actualPlayerPolicyFilesRead":False,
    "blindingLimitations":["earlier route B run.json exposed three general playerGuidance items; frozen criteria unchanged","D playerGuidance not read"],
    "criticalFabricationOrFalseCompletionObserved":False,
    "supplementalProbeCreditIncluded":False,"actualBrowserUiVerified":False
}
(HERE / "route-d.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")
print("D final: ending",result["ending"]["sequence"],"manual",len(manual),"full coverage",False)
