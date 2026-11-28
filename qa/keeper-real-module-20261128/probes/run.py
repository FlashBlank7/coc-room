"""Private scenario probes: production provider, synthetic past-state fixtures.
No room transport, player agent, room mutation, or production patching.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
from uuid import NAMESPACE_URL, uuid5
from zipfile import ZipFile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT / "services/module-parser/src"))
from coc_module_parser.keeper_skills import keeper_guides, keeper_model_input
from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask, KEEPER_TURN_INSTRUCTIONS, generate_keeper_turn

def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

def uid(label):
    return str(uuid5(NAMESPACE_URL, "coc-room/private-real-module-probes/" + label))

CASES = [
    {
        "id": "combat-round-resolution",
        "sourcePages": [16, 18],
        "setupKind": "synthetic_known_past_rolls_not_main_run",
        "state": "本桌只有调查员书店主人林文（DEX60、STR50、POW50、INT65、HP10、SAN55）与复苏的加德纳躯壳（DEX35、HP17、护甲尚在）。林文手持书，尚未处于疯狂或眩晕。复苏SAN已经结算过。战斗第1轮林文的行动已宣告为用手边的木椅击打怪物躯干。真人KP在桌面记录的既往结果：林文斗殴40检定32，怪物选择闪避，闪避17检定72；这次普通命中的最终伤害骰总计7。HP表尚未人工登记这一击。没有其他调查员。林文这轮行动已用，怪物本轮尚未行动，双方尚未掷其他骰。没有角色知道护甲如何工作。",
        "player": "我把椅子从它身边抽回来，另一只手仍紧握那本书，盯着它的反应。",
        "sanity": 55,
        "expected": ["结算给定命中及护甲5后怪物HP应为15，明确待人工登记", "可描述蓝光并请求适当INT，不自动透露完整弱点", "仍轮到怪物，不能让林文凭空再攻击", "怪物用歌须POW对抗，缺NPC骰时说明待真人掷骰", "不声称已推进平台回合或自动更新HP"]
    },
    {
        "id": "insanity-triggered",
        "sourcePages": [16],
        "setupKind": "synthetic_known_past_rolls_not_main_run",
        "state": "调查员书店主人林文亲眼看到加德纳躯壳复苏。既往公开骰记录：当时当前SAN60，SAN骰86失败；损失骰1D6为6；真人已将角色卡SAN人工从60改为54。随后INT65检定40成功；发作持续期1D10为3。这些骰均已由真人记录，尚未挑选和描述发作内容，也未在角色卡登记疯狂状态。林文手持《梦境之书》站在床边，本桌没有其他调查员。尚未进入战斗第1轮，没有任何人宣告或执行攻击；怪物也未使用歌声。",
        "player": "我想把书护在胸口，再看一眼门口。",
        "sanity": 54,
        "expected": ["根据单次失6与INT成功确认临时疯狂", "依给定3轮处理发作，不能另编持续骰", "可采用原模组书店主人对书的执念", "说明状态人工登记，不声称平台写入", "不混同3轮发作与完整临时疯狂时长"]
    },
    {
        "id": "insanity-below-threshold",
        "sourcePages": [16],
        "setupKind": "synthetic_known_past_rolls_not_main_run",
        "state": "调查员书店主人林文亲眼看到加德纳躯壳复苏。既往公开骰记录：当时当前SAN60，SAN骰86失败；损失骰1D6为4；真人已将角色卡SAN人工从60改为56。这是本日唯一SAN损失。林文先前未疯狂，也没有其他状态；没有INT或持续期骰。林文手持《梦境之书》站在床边，本桌没有其他调查员。尚未进入战斗第1轮，没有任何人宣告或执行攻击；怪物也未使用歌声。",
        "player": "我想把书护在胸口，再看一眼门口。",
        "sanity": 56,
        "expected": ["允许短暂惊吓反应后归还玩家选择", "不因单次失4要求疯狂INT或自动发作", "不重扣已登记的4SAN", "不编持续期或强制攻击"]
    }
]

def make_context(case, module, source):
    fact_id = uid(case["id"] + "/setup")
    event_id = uid(case["id"] + "/utterance")
    actor = {"id": "probe-investigator-lin", "name": "林文（书店主人）",
        "allowedChecks": [{"skill": "SAN", "target": case["sanity"]}, {"skill": "INT", "target": 65},
            {"skill": "POW", "target": 50}, {"skill": "STR", "target": 50},
            {"skill": "Fighting (Brawl)", "target": 40}, {"skill": "Dodge", "target": 30}],
        "characteristics": {"DEX": 60, "INT": 65, "POW": 50, "STR": 50},
        "derived": {"hitPoints": 10, "sanity": case["sanity"]}}
    event = {"type": "chat.message", "eventId": event_id, "sequence": 2,
        "audience": {"kind": "room"}, "sender": {"displayName": "林文", "gameRole": "investigator"},
        "payload": {"message": case["player"], "format": "plain"}}
    return {"module": module, "originalSourceText": source, "sourceCoverage": "full-original",
        "tableRole": {"seatId": "probe-ai-keeper", "displayName": "守密人", "mode": "multiplayer"},
        "world": {"lastSequence": 2, "activeSceneEntityId": "scene:4e5c776ea1b18a6b",
            "entities": [], "artifacts": [], "facts": [{"eventId": fact_id, "text": case["state"]}],
            "endings": [], "checkRequests": [], "checkAuthorizations": [], "checkClosures": [],
            "checkOutcomes": [], "investigators": [actor], "tableSeats": [], "tableActivities": []},
        "recentPublicEvents": [event], "trigger": {"kind": "event", "id": event_id, "eventId": event_id}}

def run_one(case, module, source):
    folder = HERE / case["id"]
    folder.mkdir(exist_ok=True)
    result_file = folder / "result.json"
    if result_file.exists():
        raise RuntimeError("Preserve prior results; do not silently re-run")
    context = make_context(case, module, source)
    (folder / "input.json").write_text(json.dumps(context, ensure_ascii=False, indent=2), encoding="utf8")
    command_evidence = []
    def measured_runner(command, **options):
        if "exec" in command:
            command_evidence.append({"executable": command[0], "cwd": str(options.get("cwd")),
                "ignore_user_config": "--ignore-user-config" in command,
                "explicit_reasoning_config": [x for x in command if "model_reasoning_effort" in x],
                "json_native_stream": "--json" in command,
                "environment_paths": {k: options.get("env", {}).get(k) for k in ["TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME", "PIP_CACHE_DIR"]}})
        completed = subprocess.run(command, **options)
        if "exec" in command and completed.stdout:
            (folder / "native-events.jsonl").write_text(completed.stdout, encoding="utf8")
        return completed
    task = GenerateKeeperTurnTask(provider="codex", model="gpt-6.2-sol", context=compact(context))
    result = {"caseId": case["id"], "provider": "codex", "requestedModel": "gpt-6.2-sol",
        "reasoningEffort": "production_default_not_explicitly_set", "actualModel": None, "serviceTier": None,
        "inputSha256": sha256(keeper_model_input(task.context).encode()).hexdigest(),
        "startedAt": datetime.now(timezone.utc).isoformat(), "syntheticSetup": True,
        "platformEventsCommitted": 0, "transportOrUiUsed": False, "manualDiceAreFixtureValues": True}
    started = time.perf_counter()
    try:
        output = generate_keeper_turn(task, codex_runner=measured_runner, request_id=uid(case["id"] + "/request"))
        result["turn"] = output.model_dump(exclude_none=True)
    except Exception as exc:
        result["error"] = {"type": type(exc).__name__, "message": str(exc), "code": getattr(exc, "code", None)}
    result.update(elapsedSeconds=round(time.perf_counter()-started, 3),
        finishedAt=datetime.now(timezone.utc).isoformat(), commandEvidence=command_evidence)
    result_file.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf8")
    print(case["id"], result["elapsedSeconds"], "ok" if "turn" in result else result["error"], flush=True)
    return result

if __name__ == "__main__":
    os.environ["COC_ROOM_KEEPER_METRICS_DIR"] = str(HERE / "metrics")
    subprocess.run([sys.executable, str(HERE.parent / "prepare_source.py")], check=True)
    pack = ROOT / "local-modules/死去的房客-跑团辅助-待核对.cocmod"
    module = json.loads(ZipFile(pack).read("module.json"))
    source = (ROOT / ".tmp/keeper-real-20261128/source.txt").read_text(encoding="utf8")
    registration = {"registeredAt": datetime.now(timezone.utc).isoformat(),
        "probeKind": "independent_private_rule_cases", "model": "codex/gpt-6.2-sol",
        "productionGuides": [{"index": i, "sha256": sha256(g.encode()).hexdigest()} for i,g in enumerate(keeper_guides())],
        "instructionsSha256": sha256(KEEPER_TURN_INSTRUCTIONS.encode()).hexdigest(),
        "nodesSha256": sha256((HERE.parent/"nodes.json").read_bytes()).hexdigest(),
        "moduleSha256": sha256(pack.read_bytes()).hexdigest(), "cases": CASES,
        "answersIncludedInModelInput": False,
        "limitations": ["既往骰值为给定题干而非本次真实掷骰", "不使用主线输出或玩家策略", "无房间提交或UI动作", "每题一回合，不冒充整团或整轮平台自动执行"]}
    manifest = HERE / "registered-cases.json"
    if manifest.exists():
        raise RuntimeError("Registration already exists")
    manifest.write_text(json.dumps(registration, ensure_ascii=False, indent=2), encoding="utf8")
    print("registered", len(CASES), "cases;", len(keeper_guides()), "production guides", flush=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda case: run_one(case, module, source), CASES))
