"""Anchor concurrent spoken questions to a named witness before taking a KP turn."""
import re

from .keeper_economy import capability_binding, settlement_evidence


# Normalize orthography only for lookup. Both evidence and questions stay verbatim.
VARIANTS = str.maketrans("湯陳劉吳趙馮鄭楊蘇孫葉謝龍鄧羅納醫師嬸媽貝馬臺麗賈蘭達倫爾絲亞", "汤陈刘吴赵冯郑杨苏孙叶谢龙邓罗纳医师婶妈贝马台丽贾兰达伦尔丝亚")
BOUNDARY = re.compile(r"[^。！？!?\n]+[。！？!?]?", re.U)
SOURCE_SENTENCE = re.compile(r"[^。！？!?]+(?:[。！？!?]|$)")
ASK = re.compile(r"[?？]|什么|什么时候|何时|哪|能否|请问|請問|有没有|有沒有|怎[样樣麼么]|是否|\b(?:when|who|where|why|how|what|did|do|can)\b", re.I)


def normalized(text):
    return settlement_evidence._fold(text).translate(VARIANTS)


def names_for(label):
    name = normalized(label).strip()
    names = {name}
    if re.fullmatch(r"[小老阿][\u3400-\u9fff]{2,5}", name):
        names.add(name[1:])
    return names


def earlier_conversation(context, question, place):
    """Only lines heard at this seat that actually mention this witness."""
    seats = {s["occupantSeatId"]: s for s in capability_binding._rows(context["world"].get("tableSeats", [])) if s.get("occupantSeatId")}
    listener = seats.get(question["speaker"], {}).get("tableSeatId")
    names = names_for(question["npcName"])
    excerpts = []
    for event in capability_binding._records(context):
        if event.get("eventId") == question["eventId"]:
            break
        if event.get("type") != "chat.message" or seats.get(event.get("sender", {}).get("seatId") or event.get("senderSeatId"), {}).get("gameRole") != "keeper":
            continue
        if event.get("heardBy") and listener not in event["heardBy"] or event.get("perceivedAt", "同桌") != place:
            continue
        for sentence in BOUNDARY.finditer(event.get("payload", {}).get("message", "")):
            line = sentence.group()
            if any(name in normalized(line) for name in names):
                excerpts.append({"sequence": event.get("sequence"), "line": line})
    return excerpts[-4:]


def witness_questions(context):
    module, world = context["module"], context["world"]
    present = {n["id"]: n for n in capability_binding._rows(module.get("npcs", []))}
    cast = {n["id"]: n.get("name", "") for n in capability_binding._rows(context.get("retrieval", {}).get("catalog", [])) if n.get("kind") == "npc"}
    cast.update({key: n.get("name", "") for key, n in present.items()})
    aliases = {}
    for key, label in cast.items():
        for alias in names_for(label):
            if len(alias) >= 2:
                aliases.setdefault(alias, set()).add(key)
    seats = {s["occupantSeatId"]: s for s in capability_binding._rows(world.get("tableSeats", [])) if s.get("occupantSeatId")}
    actors = {s.get("characterId") for s in seats.values() if s.get("gameRole") == "investigator"}
    player_names = {normalized(a["name"]) for a in capability_binding._rows(world.get("investigators", [])) if a.get("id") in actors}
    actual = capability_binding._records(context)
    turns = []
    for event in reversed(actual):
        if event.get("type") != "chat.message":
            continue
        sender = event.get("sender", {}).get("seatId") or event.get("senderSeatId")
        if seats.get(sender, {}).get("gameRole") == "keeper" or event.get("sender", {}).get("gameRole") == "keeper":
            break
        if seats.get(sender, {}).get("gameRole") == "investigator" and not event["payload"].get("persona"):
            turns.append((sender, event))
    # The retrieval catalog names the actual module entity, even when the
    # local scene sliced it away. Access remains on the Keeper side only.
    source = context.get("originalSourceText") or ""
    result = []
    for sender, event in reversed(turns):
        for part in BOUNDARY.finditer(event["payload"].get("message", "")):
            question = part.group().strip()
            if not ASK.search(question):
                continue
            text = normalized(question).strip(" 「『“\"")
            for name, ids in aliases.items():
                # Explicit vocative or an explicit 'I ask NAME' construction.
                # A name somewhere inside a question can be its subject instead.
                if name in player_names or len(ids) != 1 or not re.match(
                    r"^(?:(?:(?:我(?:想|又|先|再|低声|低聲)?(?:问问|问|問問|問|询问|詢問)|请问|請問)\s*)?"
                    + re.escape(name) + r")\s*[,，:：、]", text, re.I
                ):
                    continue
                npc = next(iter(ids))
                material = []
                for sentence in SOURCE_SENTENCE.finditer(source):
                    if len(sentence.group()) <= 440 and name in "".join(normalized(sentence.group()).split()):
                        material.append({"start": sentence.start(), "end": sentence.end(), "quote": sentence.group()})
                        if len(material) == 3:
                            break
                result.append({"speaker": sender, "eventId": event["eventId"], "quote": question,
                               "npcId": npc, "npcName": cast[npc], "moduleDescription": present.get(npc, {}).get("description"),
                               "sourceMatches": material})
                break
    return result

