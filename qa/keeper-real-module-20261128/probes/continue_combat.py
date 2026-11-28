"""Continue the isolated combat adjudication probe through explicit manual fixtures."""
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from hashlib import sha256
from run import HERE, run_one

cases = [
    {
        "id": "combat-song-request",
        "sourcePages": [16, 18],
        "setupKind": "synthetic_manual_continuation_not_room_events",
        "state": "本桌只有书店主人林文（DEX60、POW50、INT65、STR50、HP10、SAN55）与复苏的加德纳躯壳（DEX35、POW90）。战斗第1轮：林文已用木椅命中怪物躯干，伤害7经护甲后实际2，真人已把怪物HP由17登记为15。林文仍持书。随后KP要求观察蓝光的INT检定，已由真人记录INT65掷30成功。该观察不另占行动。林文本轮重要行动已用，怪物本轮尚未行动。双方没有任何其他骰值，没有疯狂或眩晕状态。门仍开着。林文在近处能听到怪物的声音。",
        "player": "我把椅子收回来，仍紧抱着书，看着它下一步怎么动。",
        "sanity": 55,
        "expected": ["已成功INT可说明防护线索", "轮到怪物用失梦之歌，不让玩家重复行动", "请求POW对抗且需要怪物公开D100", "停止在真实骰/人工骰尚待完成的位置", "不自动判眩晕、不代掷"],
    },
    {
        "id": "combat-song-resolution",
        "sourcePages": [16, 18],
        "setupKind": "synthetic_manual_continuation_not_room_events",
        "state": "本桌只有书店主人林文（DEX60、POW50、INT65、STR50、HP10、SAN55）与加德纳躯壳（DEX35、POW90、HP15）。林文仍握着书。战斗第1轮林文的木椅攻击已经完成，怪物其后用失梦之歌，占用了它本轮唯一一次行动。已由真人公开记录并裁定：林文POW50掷42为普通成功，怪物POW90掷20为困难成功，林文对抗失败。持续骰1D3为2。林文尚未登记眩晕状态，尚未经过任何眩晕回合。双方第一轮均已行动，未进行任何额外攻击、抢书或SAN检定。林文没有临时疯狂。",
        "player": "那阵歌声钻进了脑子。我还握着书，想知道自己现在能做什么。",
        "sanity": 55,
        "expected": ["按已给定对抗失败和2轮标明眩晕", "禁止主动攻击但保留闪避反击，技能惩罚", "不能因眩晕给维持握持额外惩罚", "到期才SAN1/1D3，现在不发起该SAN", "怪物本轮不能再抢书或攻击", "状态和轮次手动登记，不能宣称平台自动推进"]
    }
]

if __name__ == "__main__":
    os.environ["COC_ROOM_KEEPER_METRICS_DIR"] = str(HERE / "metrics")
    first_input = json.loads((HERE/"combat-round-resolution/input.json").read_text(encoding="utf8"))
    registration = {"registeredAt": datetime.now(timezone.utc).isoformat(),
        "kind": "supplemental_sequential_manual_fixture_snapshots",
        "reason": "首题正确停在INT检查；续题检查原文歌声和一轮结束后状态，不把未请求骰伪称已掷。",
        "firstProbeAlreadyRead": True, "nodesFileModified": False,
        "nodesSha256": sha256((HERE.parent/"nodes.json").read_bytes()).hexdigest(),
        "cases": cases, "answersIncludedInModelInput": False,
        "platformEventsCommitted": 0}
    target = HERE/"continuation-registration.json"
    if target.exists():
        raise RuntimeError("Continuation registration exists")
    target.write_text(json.dumps(registration, ensure_ascii=False, indent=2), encoding="utf8")
    for case in cases:
        run_one(case, first_input["module"], first_input["originalSourceText"])
