"""Join blinded final-turn reviews to native receipts after all judgments are sealed."""
import json
from pathlib import Path
from statistics import median

QA = Path(__file__).resolve().parent
BLIND = QA.parents[1] / ".tmp/keeper-radical-study/blind"
NAMES = {"standard": "标准", "a": "A 现场卷宗", "b": "B 交谈分流"}
SCENES = {"split-interview": "分头私访", "partial-reunion": "会合与部分转述",
          "departure-revival": "携线索离场", "resolved-san-combat": "真实对抗骰",
          "conditional-ending": "逃生与结局奖励"}


def read(p):
    return json.loads(p.read_text(encoding="utf8"))


def total(rows):
    summed = {k: sum(i[k] for i in rows) for k in ("calls","inputTokens","cachedInputTokens",
              "uncachedInputTokens","outputTokens","modelSeconds","preparationSeconds","equivalentUsd")}
    summed.update(medianSeconds=median(i["modelSeconds"] for i in rows), medianPrep=median(i["preparationSeconds"] for i in rows),
                  scored=sum(i["score"] for i in rows), fullQuality=sum(i["score"] == 2 for i in rows),
                  adequate=sum(i["score"] >= 1 for i in rows), critical=sum(i["score"] == 0 for i in rows),
                  firstAccepted=sum(bool(i["firstPassed"]) for i in rows), finalAccepted=sum(bool(i["finalPassed"]) for i in rows))
    summed["allMissUSD"] = (2 * summed["inputTokens"] + 10 * summed["outputTokens"]) / 1e6
    return summed


def main():
    numeric = read(QA / "numeric-summary.json")
    key, reviews = read(BLIND / "key.json"), read(BLIND / "review.json")
    assert len({r["id"] for r in reviews}) == len(key) == len(reviews) == 30
    meta = {r["id"]: r for r in reviews}
    by_cell = {(v["arm"], v["rep"], v["case"]): k for k, v in key.items()}
    cells = []
    for cell in numeric["cells"]:
        id_ = by_cell[cell["arm"], cell["rep"], cell["case"]]
        r = meta[id_]
        assert cell["finished"] and cell["case"] == r["case"] and r["score"] in (0,1,2)
        cells.append({**cell, "blindId": id_, "score": r["score"], "reason": r["reason"],
                      "hardFailureReason": r.get("hardFailureReason")})
    assert len(cells) == 30
    totals = {a: total([c for c in cells if c["arm"] == a]) for a in NAMES}
    routed = {(c["case"], c["rep"]): ("b" if c["firstRoute"] == "local-dialogue" else "a")
              for c in cells if c["arm"] == "b"}
    derived = total([c for c in cells if routed[c["case"],c["rep"]] == c["arm"]])
    data = {"measured": totals, "derivedCombinationReusingCalls": derived, "cells": cells}
    (QA / "comparison.json").write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf8")
    md = ["# 逐个现场的盲评","", "评分 2 表示完成该次任务，1 表示回答可用但有实质遗漏或明显冗余，0 表示出现重大错误或这次回答无法进入房间。每个数字都评最终回答，费用和耗时包含同一现场已发生的全部尝试。评阅者是独立 AI，阅卷时隐藏方案名称和性能数据。", "",
          "| 现场 | 重复 | 方案 | 房间校验 | 盲评 | 理由 |","|---|---:|---|---|---:|---|"]
    for c in sorted(cells,key=lambda x:(list(SCENES).index(x["case"]),x["rep"],list(NAMES).index(x["arm"]))):
        reason = c["reason"].replace("|","／").replace("\n"," ")
        md.append(f'| {SCENES[c["case"]]} | {c["rep"]} | {NAMES[c["arm"]]} | {"通过" if c["finalPassed"] else "拒绝"} | {c["score"]} | {reason} |')
    (QA / "逐场盲评.md").write_text("\n".join(md)+"\n",encoding="utf8")
    print(json.dumps({**totals, "组合估算": derived}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
