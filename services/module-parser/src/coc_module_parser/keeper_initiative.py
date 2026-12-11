"""Select source-backed initiative evidence for the Keeper when turn order matters."""
from __future__ import annotations

import re

from .keeper_economy import capability_binding
from .keeper_economy.settlement_evidence import _fold

ORDER = re.compile(r"敏捷|\bDEX\b|先攻|行动顺序|行動順序|谁先动|誰先動|initiative|turn order", re.I)
COMBAT = re.compile(r"战斗|戰鬥|回合|怪物|敌方|敵方|出手|行动顺序|行動順序|combat|round|opponent|turn order", re.I)
HEADER = re.compile(r"(?m)^(?P<name>[^\r\n]{1,90})\r?\n[ \t]*(?P<row>(?:STR|力量)\s*[:：]?\s*\d{1,3}\b[^\r\n]{0,190})", re.I)
DEX = re.compile(r"(?:\bDEX\b|敏捷)\s*[:：]?\s*(\d{1,3})(?!\d)", re.I)
ORDER_RULE = re.compile(r"(?:敏捷|\bDEX\b|(?<=的)DEX).{0,32}(?:比|先于|先於|higher than|before)|(?:按(?:照)?|依|in order of)\s*(?:敏捷|DEX).{0,24}(?:行动|行動|排列|act)", re.I)
# Source lines can wrap in the middle of a rule. Offsets always address the original text.
SENTENCE = re.compile(r"[^。！？!?\n][^。！？!?]{0,380}[。！？!?]", re.I)


def _sources(context):
    original = context.get("originalSourceText")
    if isinstance(original, str) and original.strip():
        yield "original", 0, original
    for row in capability_binding._rows(context.get("retrieval", {}).get("evidence", [])):
        if isinstance(row.get("text"), str) and isinstance(row.get("start"), int):
            yield row.get("sourceId") or "retrieved", row["start"], row["text"]
    for key in ("sources", "sourceDocuments"):
        for doc in capability_binding._rows(context["module"].get(key, [])):
            text = doc.get("text") or doc.get("content")
            if isinstance(text, str):
                yield str(doc.get("id", key)), 0, text


def initiative_evidence(context):
    events = capability_binding._records(context)
    current = [e["payload"]["message"] for e in events if e.get("type") == "chat.message"
               and isinstance(e.get("payload", {}).get("message"), str)][-7:]
    recent = " ".join(current)
    if not (ORDER.search(" ".join(current[-3:])) and COMBAT.search(recent)):
        return None
    terms = capability_binding._terms(_fold(recent))
    blocks, rules = {}, {}
    for source, offset, text in _sources(context):
        for match in HEADER.finditer(text):
            attribute = DEX.search(match["row"])
            name = match["name"].strip()
            if not attribute or not name or re.search(r"[。！？!?]", name):
                continue
            end = match.start("row") + attribute.end()
            excerpt = text[match.start():end]
            key = (name, int(attribute[1]))
            blocks.setdefault(key, {"label": name, "dex": key[1], "source": source,
                                    "start": offset+match.start(), "end": offset+end, "text": excerpt})
        for sentence in SENTENCE.finditer(text):
            excerpt = sentence.group().strip()
            if not ORDER_RULE.search(re.sub(r"\s+", " ", excerpt)):
                continue
            start = sentence.start() + sentence.group().index(excerpt)
            rules.setdefault("".join(excerpt.split()), {"source": source, "start": offset+start,
                             "end": offset+start+len(excerpt), "text": excerpt})
    sheets = [{"name": actor["name"], "dex": actor["characteristics"]["dex"]}
              for actor in capability_binding._rows(context["world"].get("investigators", []))
              if actor.get("name") and isinstance((actor.get("characteristics") or {}).get("dex"), int)]
    candidates = sorted(blocks.values(), key=lambda b: -len(terms & capability_binding._terms(_fold(b["label"]))))[:5]
    return {"currentSheetDEX": sheets, "candidateStatBlocks": candidates, "sourceOrderClauses": list(rules.values())[:4]}


INSTRUCTIONS = ("initiative 中的 currentSheetDEX 直接来自本桌角色卡。candidateStatBlocks 各自带有原文名和属性，"
                "只将与当前实际对手相符的一条用于排序。已宣布的行动和已发生的骰点保留。轮到角色时，"
                "现在回应其已声明的行动与必要检定；需要玩家选择时只问真正缺的选择。不要把私有属性表公开给调查员。")
