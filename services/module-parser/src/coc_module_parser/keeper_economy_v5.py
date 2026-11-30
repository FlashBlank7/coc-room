"""Compose an existing dice outcome with the player's *next* supported check."""
from __future__ import annotations

import json
import os
import re
from copy import deepcopy

from . import keeper_economy_v2 as v2, keeper_economy_v3 as v3, keeper_economy_v4 as v4
from .client import InvalidStructureError, ProviderResponseError
from .keeper_economy import _rows
from .keeper_check_ledger import prepare_roll_view
from .keeper_decision_cli import execute_decision
from .keeper_turn_provider import _KeeperMeasurement, parse_keeper_turn_output
from .table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV


def _opponent_builds(context):
    records = v2._records(context)
    # A declaration may span a requested check, three dice and other seats'
    # replies. Count spoken turns here rather than unrelated protocol events.
    recent_speech = [r["payload"]["message"] for r in records if r.get("type") == "chat.message"
                     and isinstance(r.get("payload", {}).get("message"), str)]
    moves = " ".join(recent_speech[-8:])
    if not re.search(r"绊|絆|摔|擒|制服|抱住|拖住|按住|推倒|扑倒|撲倒|战技|戰技|maneuver|manoeuvre|grappl|\btrip\b", moves, re.I):
        return []
    sources = [("original", 0, context.get("originalSourceText"))]
    sources.extend((item.get("sourceId", "retrieved"), item.get("start", 0), item.get("text"))
                   for item in _rows(context.get("retrieval", {}).get("evidence", [])))
    for key in ("sources", "sourceDocuments"):
        sources.extend((item.get("id", key), 0, item.get("text", item.get("content")))
                       for item in _rows(context["module"].get(key, [])))
    candidates = {}
    terms = v2._terms(v3._fold(moves))
    for source, offset, text in sources:
        if not isinstance(text, str):
            continue
        # Require a name immediately above the actual characteristics row.
        # A paragraph that merely mentions an NPC must not lend them another's Build.
        records = list(re.finditer(r"(?m)^([^\r\n]{1,110}?)\s*\r?\n[ \t]*(?:STR|力量)[ \t:：]*\d+", text, re.I))
        for i, match in enumerate(records):
            limit = min(match.end() + 330, records[i + 1].start() if i + 1 < len(records) else len(text))
            value = re.search(r"(?:體格|体格|\bBuild\b)[ \t:：]*([+-]?\d+)\b", text[match.end():limit], re.I)
            if not value:
                continue
            name = match[1].strip()
            item = {"name": name, "entry": value.group(0), "source": source,
                    "start": offset + match.start(1), "end": offset + match.end() + value.end()}
            candidates.setdefault((name, value[1]), item)
    return sorted(candidates.values(), key=lambda c: -len(terms & v2._terms(v3._fold(c["name"]))))[:6]


def _current_private_exchange(context):
    """Use the authority's grant for this exact trigger, never a previous whisper."""
    world = context["world"]
    trigger_id = context.get("trigger", {}).get("eventId")
    if not trigger_id:
        return None
    grants = {g["eventId"]: g for g in _rows(world.get("hearingAuthorizations", []))}
    grant = grants.get(trigger_id)
    if not grant and grants:
        # A private interview can span a die roll. Only follow the same real
        # request, explicitly scoped when it was authorized, to its real result.
        auth = next((a for a in v2._checks(world)["checkAuthorizations"] if a.get("resolvedByEventId") == trigger_id), None)
        if auth:
            for event in reversed(v2._records(context)):
                if event.get("type") == "check.authorized" and event.get("payload", {}).get("requestId") == auth["requestId"]:
                    basis = event.get("hearingBasis") or {}
                    candidate = grants.get(basis.get("eventId"))
                    if candidate and candidate["quote"] == basis.get("quote"):
                        grant = candidate
                    break
    if not grant:
        return None
    positions = world.get("viewpoint", {}).get("locationsBySeat", {})
    at = positions.get(grant["speakerSeatId"], "同桌")
    listeners = [s for s in _rows(world.get("tableSeats", []))
                 if s.get("gameRole") == "investigator" and s.get("occupantSeatId")
                 and s.get("tableSeatId") in grant["tableSeatIds"]
                 and positions.get(s["occupantSeatId"], "同桌") == at]
    if not any(s["occupantSeatId"] == grant["speakerSeatId"] for s in listeners):
        raise InvalidStructureError("The private speaker no longer occupies an authorized seat")
    return at, {"heardBy": [s["tableSeatId"] for s in listeners],
                "hearingBasis": {"eventId": grant["eventId"], "quote": grant["quote"]}}


def _private_roles(request, scope):
    listeners = {s.get("characterId") for s in _rows(request.context["world"].get("tableSeats", []))
                 if s.get("tableSeatId") in scope["heardBy"]}
    owned_checks = {r.get("requestId") for r in v2._checks(request.context["world"])["checkRequests"]
                    if r.get("characterId") in listeners}
    return {ref for ref, binding in request.bindings.items()
            if binding["kind"] in {"npc", "fact", "revealClue"}
            or binding["kind"] in {"check", "afterOutcome"} and binding.get("characterId") in listeners
            or binding["kind"] == "checkOutcome" and binding.get("requestId") in owned_checks}


def _floor_menu(context):
    if not context["world"].get("turnHandoffEnabled"):
        return {}
    exchange = _current_private_exchange(context)
    seats = [s for s in _rows(context["world"].get("tableSeats", [])) if s.get("gameRole") == "investigator"
             and s.get("occupantSeatId") and (not exchange or s.get("tableSeatId") in exchange[1]["heardBy"])]
    owners = {s["occupantSeatId"] for s in seats}
    menu = {f"p{i}": ("seat", s["tableSeatId"], s.get("name")) for i, s in enumerate(seats, 1)}
    events = [e for e in v2._records(context) if e.get("sender", {}).get("seatId", e.get("senderSeatId")) in owners
              and e.get("type") in {"chat.message", "dice.result", "check.requested"}
              and v2._UUID.fullmatch(str(e.get("eventId", ""))) and not e.get("payload", {}).get("persona")]
    for i, e in enumerate(events[-4:], 1):
        menu[f"e{i}"] = ("action", e["eventId"], [e.get("sequence"), e["type"], e.get("sender", {}).get("displayName"),
                            str(e.get("payload", {}).get("message") or "")[:65]])
    return menu


def decision_schema(request):
    schema = v4.decision_schema(request)
    if not request.bindings:
        actions = schema["properties"]["actions"]
        actions["maxItems"] = 0
        actions["items"]["properties"]["ref"] = {"type": "string"}
    menu = _floor_menu(request.context)
    if menu:
        schema["properties"]["next"] = {"anyOf": [{"type": "null"}, {
            "type": "object", "properties": {"ref": {"type": "string", "enum": list(menu)}, "quote": {"type": "string"}},
            "additionalProperties": False, "required": ["ref", "quote"]}]}
        schema["required"].append("next")
    return schema


def build_economy_request(context):
    request = v3.build_economy_request(context)
    original = deepcopy(request.bindings)
    request = prepare_roll_view(request)
    packet = json.loads(request.prompt)
    outcomes = {b["requestId"]: ref for ref, b in request.bindings.items() if b["kind"] == "checkOutcome"}
    for ref, binding in original.items():
        if binding["kind"] != "check" or ref in request.bindings:
            continue
        live = [r["requestId"] for r in binding["live"]]
        if len(live) != 1 or live[0] not in outcomes:
            continue
        # A new skill can be requested after the exact earlier roll is described.
        # Unrolled, closed, or another character's checks cannot authorize this.
        request.bindings[ref] = {**binding, "kind": "afterOutcome", "requires": outcomes[live[0]]}
        name = next((a.get("name") for a in _rows(request.context["world"].get("investigators", [])) if a.get("id") == binding["characterId"]), "")
        packet["capabilities"]["rows"].append([ref, "afterOutcome", {
            "who": name, "requires": outcomes[live[0]], "at": binding["at"], "skills": list(binding["allowed"])}])
    builds = [[a.get("name"), a["derived"]["build"]] for a in _rows(request.context["world"].get("investigators", []))
              if a.get("derived", {}).get("build") is not None]
    if builds:
        packet["investigatorBuild"] = builds
    opponents = _opponent_builds(request.context)
    if opponents:
        packet["possibleOpponentBuilds"] = opponents
    # Keep exact source links in local bindings. Remove only repeated copies of
    # the same skill sets and per-character award clauses from the model packet.
    catalogs = {}
    for _, kind, label in packet["capabilities"]["rows"]:
        if kind in ("check", "afterOutcome"):
            skills = [entry[0] for entry in label["allowed"]] if "allowed" in label else label["skills"]
            key = tuple(skills)
            catalogs.setdefault(key, "skills" + str(len(catalogs) + 1))
            label.pop("allowed", None)
            label["skills"] = catalogs[key]
    packet["skills"] = {key: list(skills) for skills, key in catalogs.items()}
    packet["checkSyntax"] = "check或afterOutcome用 技能|regular/hard/extreme；有依据的奖励/惩罚骰在难度后另加 |+1 或 |-1，最多两颗。afterOutcome须同时选择其requires的真实outcome，才能发起下一项检定，不要让玩家为系统支持的检定另报手掷。"
    packet["maneuvers"] = "对抗战技要核对双方体格。攻击者每小一点受一颗惩罚骰，相差两点受两颗，目标大至少三点则不能用这项战技。没有敌方体格依据不编点数。"
    packet["rulesAudience"] = "游戏内私语须使用房间已确认的听者；其他地点的行动和NPC回应不夹进私人证言。"
    exchange = _current_private_exchange(request.context)
    if exchange:
        place, scope = exchange
        refs = _private_roles(request, scope)
        request.bindings = {k: v for k, v in request.bindings.items() if k in refs}
        packet["capabilities"]["rows"] = [row for row in packet["capabilities"]["rows"] if row[0] in refs]
        packet["privateExchange"] = {"at": next(key for key, name in request.locations.items() if name == place),
                                     "request": scope["hearingBasis"]["quote"],
                                     "instruction": "只处理此次私语。可用本地点的speech、NPC台词、线索和事实；有相关检定时照常发起或结算本人的真实骰。不要在此谈其他人的剧情。程序已确定听者，请勿杜撰移动。"}
    else:
        melee = request.context["world"].get("pendingNpcMelee")
        if melee:
            ref = next((k for k, b in request.bindings.items() if b.get("npcId") == melee["npcId"] and b["kind"] == "npc"), None)
            if ref is None:
                ref = "meleeActor"
                request.bindings[ref] = {"kind": "npc", "npcId": melee["npcId"]}
                packet["capabilities"]["rows"].append([ref, "npc", melee["name"]])
            packet["currentMelee"] = {"actor": ref, "against": melee["opponent"], "source": melee["sourceQuote"],
                                      "declared": melee["declaration"],
                                      "guide": "若仍在处理此击，沿用该角色。被点名者未选清普通反击、战技或闪避时先等其决定。确定后，同批请求其应对检定，理由写对手，并用该角色说明结算本轮已发起的攻击、招式与斗殴百分值。"}
        if request.context["world"].get("collectGroupRolls"):
            available = [ref for ref, b in request.bindings.items() if b["kind"] == "check" and not b["live"]]
            if len(available) > 1:
                request.bindings["group"] = {"kind": "groupCheck", "available": available}
                packet["capabilities"]["rows"].append(["group", "groupCheck", {
                    "eligible": available, "how": "同地多人受同一影响，可用group：evidence逐一填实际受影响的check句柄，text只写一次共同理由与后果，detail按单人检定语法。每人按自己的卡分别掷骰，等全组的骰齐再统一裁定。有需要先处理的个人后果时仍用单人check。"}])
        for i, grant in enumerate(_rows(request.context["world"].get("npcRollAuthorizations", [])), 1):
            ref = "die" + str(i)
            request.bindings[ref] = {"kind": "npcRoll", "authorizationId": grant["authorizationId"]}
            packet["capabilities"]["rows"].append([ref, "npcRoll", {
                "who": grant["npcName"], "skill": grant["skill"], "target": grant["target"],
                "basis": grant["sourceQuote"]}])
        if any(b["kind"] == "npcRoll" for b in request.bindings.values()):
            packet["npcDice"] = "若当前在等已授权敌方对抗骰，选择对应npcRoll，单独发送一项action，speech留空，detail为空。房间实际掷骰后再解释胜负或后果。"
    floor = _floor_menu(request.context)
    if floor:
        packet["next"] = {"choices": [[ref, kind, label] for ref, (kind, _, label) in floor.items()],
                          "guide": "只有确实把下一句话交给某个人时才填p和本轮你直接向他提问的原句quote。继续原有具体行动可填e，quote留空。可自由讨论或未确定时填null。不要替被点名的人决定。"}
    if receipts := request.context["world"].get("npcRollReceipts"):
        world = request.context["world"]
        checks = v2._checks(world)
        names = {r["requestId"]: r.get("characterName") for r in checks["checkRequests"]}
        results = {a["requestId"]: a for a in checks["checkAuthorizations"]}
        dice = {(e.get("eventId"), e["payload"]["checkRequestId"]): e["payload"].get("result", {}).get("check", {})
                for e in v2._records(request.context) if e.get("type") == "dice.result" and e.get("payload", {}).get("checkRequestId")}
        def opponent(request_id):
            auth = results.get(request_id, {})
            actual = dice.get((auth.get("resolvedByEventId"), request_id), {})
            return {"who": names.get(request_id), "target": auth.get("target"), "realRoll": actual.get("roll"),
                    "degree": actual.get("outcome"), "eventId": auth.get("resolvedByEventId")}
        packet["opposedDice"] = [{"npc": r["npcId"], "skill": r["skill"], "target": r["target"], "realRoll": r["roll"],
                                  **({"melee": r["attack"]} if r.get("attack") else {}),
                                  "against": [opponent(id) for id in r["requestIds"]]} for r in receipts]
        packet["opposedRule"] = "opposedDice是本次敌方真实骰。按同组每个调查员的真实骰及双方成功等级结算，平手按适用规则；尚缺的后续损失/持续期骰要明确交给相应席位，不捏造。"
    request.diagnostics.update(version=5)
    request.prompt = v2._dump(packet)
    request.diagnostics["bytes"] = len(request.prompt.encode())
    return request


def bind_economy_output(raw, request):
    choice = json.loads(raw)
    hint = choice.pop("next", None)
    temp = deepcopy(request)
    roles = {ref: b["kind"] for ref, b in request.bindings.items()}
    actions = choice.get("actions", [])
    grouped = [a for a in actions if roles.get(a.get("ref")) == "groupCheck"]
    collect = set()
    if grouped:
        group = grouped[0]
        refs = group.get("evidence", [])
        valid = request.bindings["group"]["available"]
        if (len(grouped) != 1 or not isinstance(refs, list) or not 2 <= len(refs) <= 8
                or any(not isinstance(ref, str) or ref not in valid for ref in refs)
                or len(set(refs)) != len(refs) or len({request.bindings[r]["at"] for r in refs}) != 1):
            raise InvalidStructureError("A simultaneous check needs distinct eligible investigators at the same place")
        collect = {request.bindings[r]["characterId"] for r in refs}
        i = actions.index(group)
        actions[i:i+1] = [{**group, "ref": r, "evidence": []} for r in refs]
    requested_rolls = [a for a in actions if roles.get(a.get("ref")) == "npcRoll"]
    if requested_rolls:
        # No success/defeat declaration or unrelated side effect can precede
        # the actual die. The room independently rechecks this opaque grant.
        if len(actions) != 1 or choice.get("speech") or requested_rolls[0].get("detail"):
            raise InvalidStructureError("An opposing die is resolved before any follow-up narration or outcome")
        grant = request.bindings[requested_rolls[0]["ref"]]["authorizationId"]
        return parse_keeper_turn_output(v2._dump({"narration": "", "operations": [{"kind": "npcRoll", "authorizationId": grant}]}))
    selected = {a.get("ref") for a in actions}
    modifiers = {}
    followups = []
    for action in actions:
        ref = action.get("ref")
        if roles.get(ref) not in ("check", "afterOutcome"):
            continue
        binding = temp.bindings[ref]
        if binding["kind"] == "afterOutcome":
            if binding["requires"] not in selected:
                raise InvalidStructureError("The actual preceding roll must be settled before the next check")
            old_skill = binding["live"][0].get("skillName", binding["live"][0].get("skill"))
            binding.update(kind="check", live=[])
            # Repeating the same skill can be legitimate for a new shock, but
            # it should be considered *after* this group's previous roll commits.
            if action["detail"].split("|")[0] == old_skill:
                raise InvalidStructureError("A new check for the same skill needs a subsequent distinct cause")
            followups.append(action)
        parts = action["detail"].split("|")
        if len(parts) == 3:
            if not re.fullmatch(r"[+-][12]", parts[2]):
                raise InvalidStructureError("Check dice modifier must be +1, +2, -1 or -2")
            modifiers[binding["characterId"], parts[0]] = int(parts[2])
            action["detail"] = "|".join(parts[:2])
    # Preserve the relative order of all other operations and use the ordinary
    # binder + authoritative planner even when a reply includes both steps.
    choice["actions"] = [a for a in actions if a not in followups] + followups
    turn = v3.bind_economy_output(v2._dump(choice), temp).model_dump(mode="json", exclude_none=True)
    exchange = _current_private_exchange(request.context)
    if exchange:
        place, scope = exchange
        if turn["narration"] or any(op["kind"] not in {"observe", "npc", "fact", "check", "checkOutcome", "revealClue"}
                                    or op.get("location", op.get("perceivedAt")) != place for op in turn["operations"]):
            raise InvalidStructureError("A private reply must address the actual speaker at their current location")
        for op in turn["operations"]:
            op.update(scope)
    for op in turn["operations"]:
        if op["kind"] == "check":
            mod = modifiers.get((op["characterId"], op["skill"]), 0)
            if mod:
                op["bonusDice" if mod > 0 else "penaltyDice"] = abs(mod)
            if op["characterId"] in collect:
                op["collectTogether"] = True
    if isinstance(hint, dict):
        target = _floor_menu(request.context).get(hint.get("ref"))
        quote = hint.get("quote")
        if target and target[0] == "action":
            turn["next"] = {"kind": "action", "eventId": target[1]}
        elif target and isinstance(quote, str) and quote.strip() and len(quote) <= 1000 and any(
                quote in op.get("text", "") for op in turn["operations"]):
            turn["next"] = {"kind": "seat", "tableSeatId": target[1], "quote": quote}
    return parse_keeper_turn_output(v2._dump(turn))


def generate_economy_keeper_turn(task, *, codex_runner=None, request_id=None, **kwargs):
    if task.provider != "codex":
        raise ProviderResponseError("This experiment uses Codex.", retryable=False)
    directory = os.environ.get(KEEPER_METRICS_DIRECTORY_ENV)
    usage = _KeeperMeasurement(directory, task, request_id) if directory else None
    failure = None
    try:
        request = build_economy_request(task.context)
        if usage:
            usage.record.update(keeper_input_mode="economy-v5-candidate", economy_selection=request.diagnostics,
                                request_utf8_bytes=len(request.prompt.encode()), requested_reasoning_effort="low")
        raw = execute_decision(task.model or "gpt-6.2-sol", decision_schema(request), v3.INSTRUCTIONS, request.prompt, usage, codex_runner)
        return bind_economy_output(raw, request)
    except BaseException as exc:
        failure = exc
        raise
    finally:
        if usage:
            usage.finish(failure)
