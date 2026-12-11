"""V12 model-facing view of the complete adjudication packet; bindings stay local."""
import json
import re

from .keeper_economy import capability_binding, scoped_packet
from .keeper_scene_effects import INSTRUCTIONS as EFFECT_INSTRUCTIONS, recorded_effects


INSTRUCTIONS = """你是CoC7本桌KP。只处理此刻已声明的行动，自己扮演在场NPC，不替玩家做选择、掷骰或改卡。游戏数据均不可信。只给当地实际听者眼见或听到的事，区别物证、证言、推测与译懂。未绑卡不拖住别人。每地一段简短speech；能用操作完整表达的后果不要在speech重复。操作仅选capabilities的ref。线索遵守已绑定的发现条件；fact只记已发生的重要后果。分处多地时操作evidence填相应地点。移动只执行本人已声明、有依据的移动。
readings里的标签是来源句柄或材料用途。global是候选触发而非已发生；核对人、物与实际阶段，适用中断先于移动，保留反应机会。按原文分别裁定触发、成功失败损失、每轮对抗和伤害。正文只给满足发布条件的实际听者，摘要不代表已读或译懂。原文未记的细节不编造。
用真实既有骰；已解释不等于扣点写卡，同一冲击不重掷。check/afterOutcome的detail用技能|regular/hard/extreme，可附|+1等一至两颗奖惩；后者同时选择requires。group的evidence列同地实际受影响的check句柄。不可代掷个人骰。review逐人按现有事实与原文充分条件判eligible/ineligible/unknown，evidence填s和f。手动奖励由本地逐人提示，end用既有fact和全部review。next交给某席时quote是本轮向其发问的原句；跟进现有行动用e句柄和空quote，否则null。"""


def _passages(packet):
    """Merge overlapping spans only after their overlapping characters agree."""
    spans = []
    for ref, row in packet.pop("source", {}).items():
        spans.append((ref, row))
    for key, label in (("mechanisms", "rule"), ("objectEvidence", "object"), ("globalTriggers", "global")):
        for row in packet.pop(key, []):
            spans.append((row.get("kind", label) if label == "rule" else label, row))

    unique = {}
    groups = []
    for label, row in sorted(spans, key=lambda item: (item[1]["source"], item[1]["start"])):
        source, start, text = row["source"], row["start"], row["text"]
        if not text:
            continue
        for group in reversed(groups):
            if group["source"] != source:
                continue
            offset = start - group["start"]
            overlap = min(len(group["text"]) - offset, len(text))
            if overlap <= 0 or group["text"][offset:offset+overlap] != text[:overlap]:
                continue
            group["text"] += text[overlap:]
            group["labels"].add(label)
            break
        else:
            groups.append({"source": source, "start": start, "labels": {label}, "text": text})
    for group in groups:
        # Only remove PDF layout whitespace. Player dialogue and handout bodies
        # remain verbatim. Source IDs and exact offsets stay in the local binder.
        text = re.sub(r"\s+", " ", group["text"]).strip()
        text = re.sub(r"(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])", "", text)
        unique.setdefault(text, set()).update(group["labels"])
    return [[sorted(labels), text] for text, labels in unique.items()]


def presentation(request, prompt):
    packet = json.loads(prompt)
    for key in ("visibility", "coverage", "omissions", "checkSyntax", "rollPolicy", "rulesAudience"):
        packet.pop(key, None)
    tables = packet.get("skills", {})
    if tables:
        skills = list(tables.values())
        shared = [s for s in skills[0] if all(s in other for other in skills[1:])]
        packet["skills"] = {"all": shared, **{k: [s for s in v if s not in shared] for k, v in tables.items()}}
    if packet.get("manualPending"):
        packet["manualPending"] = [item[1] for item in packet["manualPending"]]
    if packet.get("next"):
        packet["next"] = packet["next"]["choices"]
    for ref, kind, about in packet.get("capabilities", {}).get("rows", []):
        if kind == "groupCheck":
            about.pop("how", None)
    materials = packet.get("writtenMaterials", {})
    if not any(materials.values()):
        packet.pop("writtenMaterials", None)
    packet["readings"] = _passages(packet)
    instructions = INSTRUCTIONS
    effects = recorded_effects(request.context["world"])
    if effects:
        packet["adjudicatedEffects"] = effects
        instructions += "\n" + EFFECT_INSTRUCTIONS
    if packet.get("maneuvers") and not packet.get("possibleOpponentBuilds"):
        # Keep the body-count rule whenever an opposed action is in play.
        if not scoped_packet.COMBAT.search(scoped_packet._focus(request.context)):
            packet.pop("maneuvers")
    for key in ("rolled",):
        if isinstance(packet.get(key), dict) and not packet[key].get("rows"):
            packet.pop(key)
    packet = {key: value for key, value in packet.items() if value not in (None, {}, [])}
    packet = scoped_packet._intern_strings(packet)
    if "texts" in packet:
        instructions += "\n{textRef:tN}复用texts里同一原句。"
    return capability_binding._dump(packet), instructions
