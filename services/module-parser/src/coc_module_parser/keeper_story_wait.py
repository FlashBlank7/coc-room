"""Give the Keeper timed scene cues when a player actually chooses to wait."""
import re
from functools import lru_cache
import json
from unicodedata import normalize

from .keeper_economy import capability_binding, settlement_evidence


WAIT = re.compile(r"(?:我|我们|我們|原地|继续|繼續|愿意|願意|守在|打算|决定|決定|先|留在).{0,36}?(?:等候|等到|等待|守候|等[上个個一二三四五六七八九十半几幾\d])|\b(?:i|we)(?:'ll| will| can)? wait\b", re.I)
NEGATED_WAIT = re.compile(r"(?:不必|无需|無需|不再|不能|不用|不想|不愿|不願|别|別)(?:再)?(?:等|守候)|\b(?:won't|cannot|don't|do not|can't) wait\b", re.I)
MECHANICAL_WAIT = re.compile(r"(?:等|待|wait).{0,16}(?:骰点|骰點|投骰|掷骰|擲骰|检定结果|檢定結果|dice|roll result)", re.I)
DURATION = re.compile(r"(?:[一二兩两三四五六七八九十百半幾几數数\d]+\s*(?:[个個]?小[時时]|分[鐘钟]|minutes?|hours?)|正午|午夜|破曉|黎明|midnight|noon)", re.I)
TABLE_TIME = re.compile(r"(?:遊戲|游戏|游玩|遊玩|现实|現實|本場|本场|session|playing|real)[\s\S]{0,10}(?:時間|时间|time)|開場時間|开场时间", re.I)
CONDITION = re.compile(r"才[会會可]|[之以過过]後|[之以过過]后|[钟鐘时時]後|[钟鐘时時]后|一旦|當.{0,40}時|[会會]在|才可以|after\b|when\b|until\b", re.I)
PROJECTION = re.compile(r"(?:等了|守了|花了|耗了|过了|過了|过去|過去|流逝)|(?:minutes?|hours?) (?:have |had )?(?:passed|elapsed)", re.I)
UNCERTAIN = re.compile(r"(?:如果|假如|假设|假設|也许|也許|是否|并未|並未|并没有|並沒有|没有过|沒有過|没过|沒過|还没有|還沒有|还没等|還沒等|若.{0,10}(?:过|過|等)|\bif\b|would have)", re.I)
SCHEDULE = re.compile(r"(?:时间安排|時間安排|團務安排|团务安排|session schedule|session timeline).{0,16}[:：]", re.I)
LIST_ITEM = re.compile(r"^\s*[．•●\-]")
SENTENCES = re.compile(r".+?(?:[。！？!?]|\.(?=\s|$)|\Z)", re.S)

WAIT_INSTRUCTIONS = (
    "waitScene 是当事人已经宣告的等待和有页内原文位置的计时依据。玩家愿意等，不代表这段时间已经过去。"
    "仅读已发生的主持记录确认经过的时间，不相加同时行动，不用现实运行时间或轮数折算游戏内时间。"
    "在本次主持中把等待推进到眼前第一个适用变化，或结算一段有意义的局内时间。"
    "若资料区分剧情时间、现实团时和由主持择机登场，分别判断。不要把求援已发出直接跳写为援军已到；"
    "检查等待期间的其它场景条件与在场调查员的真实行动。有变化时只给实际在场者可感知的部分，"
    "分处几地就各在本地发一条可感知的观察；门外听到声音和屋内看见具体事物应分开，"
    "公开事实、申请检定的说明也沿用在场者范围。保留别处调查员自己的选择。"
    "另一个人需立即掷骰或回应危险时停在那个时点，不替他作决定。"
)


def separate_fact_locations(request):
    packet = json.loads(request.prompt)
    occupied = packet["occupied"]
    if len(occupied) < 2:
        return
    rows = packet["capabilities"]["rows"]
    ref = next((key for key, op in request.bindings.items() if op["kind"] == "fact"), None)
    if ref is None:
        return
    request.bindings.pop(ref)
    rows[:] = [row for row in rows if row[0] != ref]
    for place in occupied:
        handle = f"fact-{place}"
        request.bindings[handle] = {"kind": "fact", "at": place}
        rows.append([handle, "fact", {"at": place, "scope": "只记录这里能够感知的事实"}])
    request.prompt = capability_binding._dump(packet)


@lru_cache(maxsize=6)
def source_cues(source):
    rows = []
    for part in SENTENCES.finditer(source):
        raw = part.group()
        start = part.start() + len(raw) - len(raw.lstrip())
        quote = raw.strip()
        folded = normalize("NFKC", re.sub(r"\s+", "", quote))
        if len(quote) > 750 or not DURATION.search(folded):
            continue
        if not (CONDITION.search(folded) or TABLE_TIME.search(folded) or CONDITION.search(quote)):
            continue
        # A published playtest timetable often lists its minutes in bullets.
        # Retain the session-time label only within the same uninterrupted list.
        heading = list(SCHEDULE.finditer(source, max(0, start - 1600), start))
        list_context = False
        if heading and LIST_ITEM.match(quote):
            between = source[heading[-1].end():start]
            list_context = all(not line.strip() or line[:1].isspace() or LIST_ITEM.match(line) for line in between.splitlines())
        rows.append((start, start + len(quote), quote, bool(TABLE_TIME.search(folded) or TABLE_TIME.search(quote) or list_context)))
    return rows


def wait_scene(context):
    events = capability_binding._records(context)
    seats = {row.get("occupantSeatId"): row.get("gameRole") for row in capability_binding._rows(context["world"].get("tableSeats", []))}
    def role(event):
        return event.get("sender", {}).get("gameRole") or seats.get(event.get("senderSeatId"))
    def message(event):
        return event.get("payload", {}).get("message", "") if event.get("type") == "chat.message" else ""
    waits = []
    for event in reversed(events):
        if role(event) == "keeper" and message(event):
            break
        phrase = message(event)
        if role(event) == "investigator" and WAIT.search(phrase) and not NEGATED_WAIT.search(phrase) and not MECHANICAL_WAIT.search(phrase):
            waits.append({"eventId": event["eventId"], "who": event.get("senderSeatId") or event.get("sender", {}).get("seatId"), "text": phrase})
    if not waits:
        return None
    confirmed = []
    for event in events:
        phrase = message(event)
        if not phrase or role(event) != "keeper":
            continue
        for part in SENTENCES.finditer(phrase):
            quote = part.group().strip()
            clauses = re.split(r"[，,；;]", quote)
            if any(DURATION.search(normalize("NFKC", c)) and PROJECTION.search(c) and not UNCERTAIN.search(c) for c in clauses):
                confirmed.append({"eventId": event["eventId"], "sequence": event.get("sequence"), "excerpt": quote})
    source = context.get("originalSourceText") or ""
    cues = source_cues(source)
    terms = capability_binding._terms(settlement_evidence._fold(" ".join(row["text"] for row in waits)))
    def relevance(row):
        bare = re.sub(r"\s+", "", row[2])
        return len(terms & capability_binding._terms(settlement_evidence._fold(bare))), int(not row[3]), int(bool(CONDITION.search(bare)))
    ranked = sorted(cues, key=relevance, reverse=True)
    return {"playersWaiting": waits[::-1], "keeperTimeExcerpts": confirmed[-5:],
            "timedSourceCandidates": [{"start": a, "end": b, "text": txt, "mentionsTableTime": table}
                for a, b, txt, table in ranked[:6]]}
