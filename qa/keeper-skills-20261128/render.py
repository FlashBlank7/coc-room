"""Build a readable, offline transcript from original turns and blind scorecards."""
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAMES = {
    "baseline": "旧版 CoC Room",
    "anamaxlec": "COC-TRPG-Skill",
    "sumanasj": "coc-kp-host",
    "sablea-house": "Sablea（房规）",
    "play": "仅自制主持指引",
    "rules": "仅自制规则指引",
    "integrated": "CoC Room 融合版",
}


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_transcript():
    main = read(HERE / "cases.json")["cases"]
    extra = read(HERE / "supplemental.json")["cases"]
    follow = read(HERE / "followup.json")["turns"]
    sheets = []
    for case in main:
        evaluation = read(HERE / "judgments" / (case["id"] + ".json"))
        scores = {}
        for row in evaluation["judgment"]["candidates"]:
            assignment = evaluation["mapping"][row["candidateId"]]
            scores[assignment["arm"], assignment["repeat"]] = (
                [c["score"] for c in row["criteria"]], row["criticalFailure"]["triggered"],
                " ".join(c["evidence"] for c in row["criteria"]))
        sheets.append((case, scores, "turns"))
    review = read(HERE / "extra-review.json")
    mapping = read(HERE / "extra-key.json")
    for case in extra + follow:
        cid = case["id"]
        scores = {(mapping[cid][k], 1): (v["scores"], v["critical"], v["why"]) for k,v in review[cid].items()}
        sheets.append((case, scores, "continuation" if cid.startswith("F") else "supplemental-turns"))
    out = ["# 同桌对照实录", "", "同一道题下可直接看七个 KP 如何回应。表内三项依次为规则、状态与玩家选择、裁定与现场的衔接。复测保留为独立回答。检定请求和事实记录逐项列出。", ""]
    for case, scores, directory in sheets:
        cid = case["id"]
        out += [f"## {cid} {case.get('title', '抽屉：确认前' if cid.endswith('T1') else '抽屉：骰点返回后')}", "",
                "**KP 已知**　" + case.get("state", case.get("stateAppend", "")), "",
                "**玩家**　" + case["player"], "",
                "**冻结的评分标准**", ""] + ["- " + c for c in case["criteria"]] + [""]
        for (arm, rep), (points, fatal, why) in sorted(scores.items(), key=lambda v:(v[0][1],list(NAMES).index(v[0][0]))):
            path = HERE / directory / f"{cid}-{arm}-{rep}.json"
            turn = read(path)["turn"]
            out += [f"### {NAMES[arm]}" + (f" · 复测 {rep}" if rep > 1 else ""), "",
                    f"{' / '.join(format(x,'g') for x in points)}" + (" · 命中预设严重错误" if fatal else ""), ""]
            if turn["narration"]:
                out += [("\n".join(("> " + line).rstrip() for line in turn["narration"].splitlines())), ""]
            for op in turn["operations"]:
                fields = "　".join(f"{k}={v}" for k,v in op.items() if k != "kind")
                out += [f"- `{op['kind']}`　{fields}"]
            out += ["", why, "", f"[原始输出]({directory}/{path.name})", ""]
    (HERE / "transcripts.md").write_text("\n".join(out).rstrip() + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    write_transcript()
