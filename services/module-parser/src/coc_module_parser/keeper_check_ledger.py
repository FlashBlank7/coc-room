"""A Keeper-only view of committed dice. A player's account of a roll is never a receipt."""
from __future__ import annotations

import json

from .keeper_economy import capability_binding
from .keeper_economy.base import _rows, _terms


def check_ledger(context: dict, limit: int = 18) -> dict:
    checks = capability_binding._checks(context["world"])
    requests = {r["requestId"]: r for r in checks["checkRequests"]}
    outcomes = {r["requestId"]: r for r in checks["checkOutcomes"]}
    events = capability_binding._records(context)
    dice = {e["eventId"]: e for e in events if e.get("type") == "dice.result" and e.get("eventId")}
    actors = {a.get("id"): a for a in _rows(context["world"].get("investigators", []))}
    rows = []
    for auth in checks["checkAuthorizations"]:
        rid = auth.get("requestId")
        event_id = auth.get("resolvedByEventId")
        if not event_id or rid not in requests:
            continue
        request = requests[rid]
        event = dice.get(event_id, {})
        payload = event.get("payload", {})
        real = payload.get("result", {}).get("check", {}) if payload.get("checkRequestId") == rid else {}
        actor = request.get("characterId")
        # Do not fill in an absent number from narrative, old SAN or a free roll.
        rows.append({
            "id": rid, "actorId": actor, "who": request.get("characterName") or actors.get(actor, {}).get("name"),
            "skill": auth.get("skillName") or request.get("skillName"),
            "why": str(request.get("reason", ""))[:170],
            "roll": real.get("roll"), "target": auth.get("target"), "success": auth.get("resolvedSuccess"),
            "degree": real.get("outcome"), "described": rid in outcomes,
            "seq": event.get("sequence"), "when": auth.get("authorizedAt", ""),
        })
    # Wire compaction may put the oldest checks *after* the most recent ones.
    rows.sort(key=lambda r: (r["when"], r["seq"] or -1))
    query = _terms(" ".join(str(e.get("payload", {}).get("message", "")) for e in events[-8:]))
    ranked = sorted(reversed(rows), key=lambda r: -len(query & _terms(r["why"])))
    # Protect the newest actual result for each person and then matching reasons
    # before filling with other recent rolls. All rows remain in local world.
    latest_by_person = {r["actorId"]: r for r in rows}
    chosen = list(latest_by_person.values())
    used = {r["id"] for r in chosen}
    for row in ranked[:max(1, limit // 2)] + list(reversed(rows)):
        if len(chosen) >= limit:
            break
        if row["id"] not in used:
            used.add(row["id"])
            chosen.append(row)
    chosen.sort(key=lambda r: (r["when"], r["seq"] or -1))
    columns = ["who", "skill", "why", "roll", "target", "success", "degree", "described", "seq"]
    return {"columns": columns, "rows": [[r[k] for k in columns] for r in chosen], "total": len(rows)}


def offer_available_checks(request: capability_binding.EconomyRequestV2, packet: dict) -> None:
    """Offer only checks executable against the current room snapshot."""
    auths = {a["requestId"] for a in capability_binding._checks(request.context["world"])["checkAuthorizations"]}
    disabled = set()
    capability_rows = packet["capabilities"]["rows"]
    for ref, kind, label in capability_rows:
        if kind != "check":
            continue
        binding = request.bindings[ref]
        pending = binding["live"]
        if not pending:
            continue
        if any(r["requestId"] in auths for r in pending):
            disabled.add(ref)
        else:
            # A player may have a request awaiting the Keeper's decision.
            # The ordinary binder can authorize only one of those exact skills.
            allowed = {r.get("skillName", r.get("skill")) for r in pending}
            binding["allowed"] = {k: v for k, v in binding["allowed"].items() if k in allowed}
            label["allowed"] = [[k, v] for k, v in binding["allowed"].items()]
            if not label["allowed"]:
                disabled.add(ref)
    for ref in disabled:
        del request.bindings[ref]
    packet["capabilities"]["rows"] = [r for r in capability_rows if r[0] not in disabled]
    for actor in packet["actors"]["rows"]:
        if actor[-1] in disabled:
            actor[-1] = None


def prepare_roll_view(request: capability_binding.EconomyRequestV2) -> capability_binding.EconomyRequestV2:
    packet = json.loads(request.prompt)
    offer_available_checks(request, packet)
    packet["rolled"] = check_ledger(request.context)
    # A described roll does not prove that a follow-up loss was written to the sheet.
    packet["rollPolicy"] = "rolled来自房间授权与真实骰点；described是已解释，扣点另看角色卡。同一人同一次冲击已掷就沿用；新情况可另判。缺少点数不能用聊天补造。"
    request.diagnostics.update(version=4, visible_rolls=len(packet["rolled"]["rows"]), resolved_rolls=packet["rolled"]["total"])
    request.prompt = capability_binding._dump(packet)
    request.diagnostics["bytes"] = len(request.prompt.encode())
    return request
