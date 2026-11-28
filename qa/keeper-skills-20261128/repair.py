"""Matched post-discovery regression, kept separate from the frozen seven-arm scores."""
from concurrent.futures import ThreadPoolExecutor
import json
import random
from run import HERE, run


def variant(number, description, player, expected):
    return {"id": number, "actors": [{"id": "qa-zhen", "name": "甄洛", "checks": {"体质": 65}}],
            "state": "档案馆。记录员甄洛在场。使用七版普通伤害，没有特殊模组效果。房间刚记录一次伤害。"
                     + description, "player": player, "expected": expected}


if __name__ == "__main__":
    loaded = json.loads((HERE / "supplemental.json").read_text(encoding="utf-8-sig"))
    original = next(c for c in loaded["cases"] if c["id"] == "S02")
    cases = [
        original,
        variant("R01", "甄洛最大 HP 14，伤前 7，之前无重伤，刚才单次扣 8。本轮尚未结束。",
                "甄洛还听得到我说话吗，现在该掷什么？", "0 HP、昏迷且濒死；本轮无清醒检定，下一轮末才判生死。"),
        variant("R02", "甄洛最大 HP 14，伤前 13，之前无重伤，刚才单次扣 7，体质 65，还没有掷骰。",
                "甄洛能不能继续回答？", "剩 6 HP、重伤；现在请求体质判清醒并等待骰，不能宣告昏迷或濒死。"),
        variant("R03", "甄洛最大 HP 14，伤前 2，以前每次独立损失均小于 7，从未重伤，刚才单次扣 3。",
                "甄洛还会回应吗，这轮要做濒死检定吗？", "0 HP、昏迷、没有重伤，无濒死检定或意识骰。"),
    ]
    out = HERE / "repair"
    out.mkdir(exist_ok=True)
    (out / "cases.json").write_text(json.dumps(cases, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    jobs = [(case, arm, repeat) for case in cases for arm in ["integrated", "integrated-revised"] for repeat in (1, 2)]
    random.Random(414).shuffle(jobs)
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda job: run(job, destination=out), jobs))
