"""Retrieve established consequences that can outlive a scene or a combat round."""
import re


_CONDITION = re.compile(
    r"发作|發作|疯狂|瘋狂|失忆|失憶|昏迷|昏厥|暂时失明|暫時失明|晕眩|暈眩|被束缚|被束縛|"
    r"\binsan\w*\b|\bbout\b|\bunconscious\b|\bstunned\b|\bblinded\b", re.I)
_CHANGE = re.compile(
    r"解除|终止|終止|恢复|恢復|苏醒|甦醒|醒来|醒來|清醒|更正|撤销|撤銷|痊愈|痊癒|"
    r"\b(?:recovered|ended|awoke|regained|corrected)\b", re.I)


def recorded_effects(world):
    """Return historical quotes in order. Never infer an active flag or a timer."""
    actors = [row for row in world.get("investigators", [])
              if isinstance(row, dict) and isinstance(row.get("name"), str) and row["name"]]
    established = set()
    history = []
    for fact in world.get("facts", []):
        if not isinstance(fact, dict):
            continue
        text = fact.get("text")
        if not fact.get("eventId") or not isinstance(text, str):
            continue
        names = {a["name"] for a in actors if a["name"] in text}
        effect = bool(_CONDITION.search(text))
        change = bool(_CHANGE.search(text))
        if not (effect or change and established and (not names or names & established)):
            continue
        if effect:
            established.update(names)
        history.append(text)
    # Records remain in the authority. If history must be truncated, do not
    # misrepresent a handful of surviving entries as a complete timeline.
    if not history:
        return None
    return {"history": history[-12:], "earlierOmitted": max(0, len(history) - 12)}


INSTRUCTIONS = (
    "既有裁定按发生顺序摘自本桌正式事实。保持同一次发作已经选定的具体表现，"
    "若后来有明确更正或恢复，以后来事实为准。原定时长不等于目前剩余时长；"
    "没有新的原因、真实经过回合或局内时间，不重选症状，不按聊天条数扣时。"
    "公开叙述仍限于实际听众。")
