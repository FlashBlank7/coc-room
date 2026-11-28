"""Make an investigator-readable replay from committed public room events."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

DIFFICULTIES = {"regular": "常规", "hard": "困难", "extreme": "极难"}
OUTCOMES = {**DIFFICULTIES, "critical": "大成功", "failure": "失败", "fumble": "大失败"}

def describe(event: dict) -> tuple[str, str] | None:
    kind = event["type"]
    data = event["payload"]
    if kind == "chat.message":
        return ("KP" if event["sender"].get("gameRole") == "keeper" else "林默", data["message"])
    if kind == "entity.upserted":
        entity = data["entity"]
        return ("公开场景" if entity["kind"] == "scene" else "公开资料", " · ".join(filter(None, (entity["name"], entity["description"]))))
    if kind == "check.requested":
        return "KP 请求检定", f"{data['skillName']} · {data['reason']}"
    if kind == "check.authorized":
        difficulty = data["requiredDifficulty"]
        return "房间批准检定", f"{data['skillName']} · {DIFFICULTIES.get(difficulty, difficulty)} · 目标值 {data['target']}"
    if kind == "dice.result":
        roll = data["result"]
        text = f"{roll['expression']} → {roll['total']}"
        check = roll.get("check")
        if check:
            outcome = OUTCOMES.get(check["outcome"], check["outcome"])
            text += f"（{outcome}，{'通过' if check['success'] else '未通过'}本次检定）"
        return "房间掷骰", text
    if kind in {"check.outcome.described", "check.closed"}:
        return "检定裁定", data.get("text") or data.get("note") or data.get("reason", "")
    if kind == "table.action":
        action = data["action"]
        if action["kind"] == "story.ending":
            return "结局", action["title"] + " · " + action["text"]
        if action["kind"] == "story.incident":
            return "记入本团事实", action["text"]
        if action["kind"] == "story.clue.publish":
            return "发布线索", " · ".join(filter(None, (action.get("title"), action.get("body"))))
    if kind == "artifact.upserted":
        artifact = data["artifact"]
        return "公开资料", " · ".join(filter(None, (artifact["title"], artifact.get("body"))))
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    run = json.loads((args.run / "run.json").read_text(encoding="utf-8"))
    lines = ["# 《死去的房客》桌上记录", "", f"场次 `{run['runId']}`。以下只列房间已经公开的发言、检定、资料和结局。编号对应房间事件。含剧透。", ""]
    cards = {}
    for raw in (args.run / "events.jsonl").read_text(encoding="utf-8").splitlines():
        event = json.loads(raw)
        if event["audience"]["kind"] != "room":
            continue
        entry = describe(event)
        if event["type"] in {"table.seat.character.assigned", "character.updated"}:
            card = event["payload"]["character"]
            values = {"当前理智": card["derived"]["sanity"], "当前生命": card["derived"]["hitPoints"]}
            values.update({s["name"]: s["value"] for s in card["skills"]})
            before = cards.get(card["id"], {})
            changes = [f"{key} {before[key]} → {value}" for key, value in values.items() if key in before and value != before[key]]
            if changes:
                entry = ("房间已更新角色卡", card["name"] + " · " + "，".join(changes))
            cards[card["id"]] = values
        if entry:
            who, message = entry
            lines.extend([f"**{event['sequence']} · {who}**", "", message, ""])
    (args.output or args.run / "table.md").write_text("\n".join(lines), encoding="utf-8")


if __name__ == "__main__":
    main()
