"""Private, source-backed recall for conversations about a person or object."""
import math
import re
from collections import Counter

from . import keeper_economy_v2 as v2
from .keeper_witness_questions import ASK, normalized


_TRADITIONAL = str.maketrans("鑰鎖櫃屜證聽樓備託頭側樓幫遞攜動發", "钥锁柜屉证听楼备托头侧楼帮递携动发")
_SENTENCE = re.compile(r"[^。！？.!?]+(?:[。！？.!?]+|$)")
_DIALOGUE = re.compile(r"问|問|打听|打聽|告诉|告訴|答|声称|聲稱|说过|說過|提过|提過|ask|tell|said", re.I)
_POSSESSION = re.compile(r"(?:有没有|有没有人有|有無|有无|是否有|您有|你有|能用|可否借|能借|借用|拿出)([\u3400-\u9fff]{2,18}?)(?:吗|嗎|么|麼|让|讓|[，。？?]|开门|開門)")
_HANDLING = re.compile(r"拿[出著着]|取出|携带|攜帶|手[持执執]|保管|持有|摇晃|搖晃|掏出|佩[戴帶]|握[著着]|挂[著着]|掛著|递给|遞給")


def _tokens(text):
    words = re.findall(r"[\u3400-\u9fff]+|[a-z0-9]+", normalized(text).translate(_TRADITIONAL).lower())
    return {piece for word in words for piece in (
        [word[i:i+2] for i in range(len(word)-1)] if ord(word[0]) >= 0x3400 else [word]) if len(piece) >= 2}


def testimony_evidence(context):
    seats = {s.get("occupantSeatId"): s.get("gameRole") for s in v2._rows(context["world"].get("tableSeats", []))}
    player_lines, previous = [], []
    for e in v2._records(context):
        if e.get("type") != "chat.message":
            continue
        text = e.get("payload", {}).get("message")
        if not isinstance(text, str) or e.get("payload", {}).get("persona"):
            continue
        role = e.get("sender", {}).get("gameRole") or seats.get(e.get("sender", {}).get("seatId") or e.get("senderSeatId"))
        if role == "keeper":
            previous.append((e, text))
        elif role == "investigator":
            player_lines.append((e, text))
    if not player_lines:
        return None
    # Only recent player requests can open the witness file; no later replies
    # or secret scenario names are used to decide what the player asked.
    cutoff = previous[-1][0].get("sequence", 0) if previous else -1
    current = [t for e, t in player_lines if e.get("sequence", -1) > cutoff]
    if not current or not any(ASK.search(t) or _DIALOGUE.search(t) for t in current):
        return None
    questions = [part.strip() for t in current for part in re.split(r"(?<=[?？。！!；;])|\n+", t)
                 if ("?" in part or "？" in part or _DIALOGUE.search(part)) and part.strip()]
    if not questions:
        return None
    queries = [_tokens(t) for t in questions]
    query = set().union(*queries)
    source = context.get("originalSourceText") or ""
    passages = []
    for m in _SENTENCE.finditer(source):
        quote = m.group().strip()
        if not quote or len(quote) > 480:
            continue
        tokens = _tokens(re.sub(r"\s+", "", quote))
        passages.append((m.start() + m.group().index(quote), quote, tokens))
    if not passages:
        return None
    frequency = Counter(t for _, _, words in passages for t in words & query)
    weights = {t: math.log((1 + len(passages)) / (1 + n)) for t, n in frequency.items()}
    def score(words, target=query):
        return sum(weights.get(t, 0) for t in words & target)
    # A witness can be asked two different questions in one utterance. General
    # scene overlap must not consume every slot before the last one is read.
    selected = []
    # Distinguish an object someone holds from the same word in a room
    # inventory, backstory or book title. Pass evidence, not an inferred owner.
    for question in questions:
        for mention in _POSSESSION.finditer(normalized(question).translate(_TRADITIONAL)):
            noun = mention[1].split("的")[-1].removeprefix("备用").removeprefix("備用")
            if len(noun) < 2:
                continue
            candidates = []
            for i, (_, quote, words) in enumerate(passages):
                compact = normalized(re.sub(r"\s+", "", quote)).translate(_TRADITIONAL)
                if noun in compact and _HANDLING.search(compact):
                    candidates.append((score(words), i))
            if candidates:
                matched = max(candidates, key=lambda row: row[0])[1]
                if matched not in selected:
                    selected.append(matched)
    selected = selected[:3]
    for target in reversed(queries):
        if len(selected) >= 3:
            break
        picked = max(range(len(passages)), key=lambda i: score(passages[i][2], target))
        if score(passages[picked][2], target) > 0 and picked not in selected:
            selected.append(picked)
    originals = []
    for index in selected:
        pos, quote, _ = passages[index]
        start = pos
        if index and pos - passages[index - 1][0] < 260:
            start = passages[index - 1][0]
        end = pos + len(quote)
        if index + 1 < len(passages) and passages[index + 1][0] + len(passages[index + 1][1]) - end < 220:
            end = passages[index + 1][0] + len(passages[index + 1][1])
        originals.append({"start": start, "end": end, "text": source[start:end]})
    old = [(score(_tokens(t)), e, t) for e, t in previous if len(t) <= 1000]
    old = sorted((row for row in old if row[0] > 0), key=lambda row: (-row[0], -row[1].get("sequence", 0)))[:2]
    heard = [{"seq": e["sequence"], "scope": e.get("audience"), "heardBy": e.get("heardBy"),
              "place": e.get("perceivedAt"), "text": t} for _, e, t in old]
    return {"original": originals, "priorKeeperSpeech": heard} if originals or heard else None


INSTRUCTIONS = (
    "询问人物或物件时，witnessFile内original是来源候选，核对原文中到底是谁做了什么。对门邻居、房东、"
    "管理人等不同身份不能因为话题相同就合并。priorKeeperSpeech是本桌先前真正说过的话，"
    "保留各自听众和出处。若先前台词与原文或现场冲突，角色可以承认自己说错或解释情况；"
    "不要悄悄反口，不要把尚未被证实的转述变成场景事实。模组可能把某位证人设计成预设调查员；"
    "只有真实席位绑定了该角色才等该玩家作答。无人扮演且已由KP演过的证人，继续由你扮演。")


def presentation(request, prompt):
    from .keeper_compact import presentation as base_presentation
    import json
    body, instructions = base_presentation(request, prompt)
    evidence = testimony_evidence(request.context)
    if not evidence:
        return body, instructions
    data = json.loads(body)
    data["witnessFile"] = evidence
    return v2._dump(data), instructions + "\n" + INSTRUCTIONS
