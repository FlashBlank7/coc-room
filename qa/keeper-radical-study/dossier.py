"""Experimental A: bounded, extractive KP situation dossier. No provider calls.

The selector knows schema and general lifecycle vocabulary, never module identity.
It is a lossy view, not a replacement canonical state or investigator projection.
"""
from __future__ import annotations

from copy import deepcopy
import json
import re


def _bytes(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _pick(value, keys):
    return {key: deepcopy(value[key]) for key in keys if key in value}


def _event(event):
    result = _pick(event, ("eventId", "sequence", "type", "payload", "audience"))
    sender = event.get("sender", {})
    if sender:
        result["sender"] = _pick(sender, ("seatId", "displayName", "gameRole"))
    elif "senderSeatId" in event:
        result["senderSeatId"] = event["senderSeatId"]
    return result


# These are generic mechanics/causality terms. They select evidence, not outcomes.
_LIFECYCLE = re.compile(
    r"if |when |unless |before |after |must |reward|surviv|escape|depart|reviv|"
    r"sanity|insan|combat|attack|damage|round|如果|若|當|当|一旦|之前|之後|之后|"
    r"離開|离开|逃|復甦|复苏|甦醒|苏醒|復活|复活|獎勵|奖励|倖存|幸存|"
    r"心智|理智|瘋狂|疯狂|戰鬥|战斗|攻擊|攻击|傷害|伤害|回合|護甲|护甲",
    re.I,
)
_DECISIVE = re.compile(
    r"reward|surviv|depart|reviv|escape|initiative|sanity|damage|"
    r"離開|离开|復甦|复苏|復活|复活|獎勵|奖励|倖存|幸存|逃|"
    r"心智|理智|傷害|伤害|護甲|护甲", re.I,
)
_SENTINELS = {
    "transition": re.compile(r"準備.{0,15}離開|准备.{0,15}离开|復甦|复苏|reviv|depart", re.I),
    "settlement": re.compile(r"獎勵(?!骰)|奖励(?!骰)|reward", re.I),
    "sanity": re.compile(r"(?:損失|损失).{0,15}[1-9](?:D|d)[1-9]|sanity", re.I),
    "combat": re.compile(r"護甲|护甲|damage|initiative|每回合|每一回合", re.I),
}


def _flat(text):
    positions = [i for i, char in enumerate(text) if not char.isspace()]
    return "".join(text[i] for i in positions), positions


def _terms(text):
    """Word/CJK bigrams support unseen modules, mixed scripts and real names."""
    text = text.lower()
    terms = set(re.findall(r"[a-z][a-z0-9_-]{2,}", text))
    for run in re.findall(r"[\u3400-\u9fff]{2,}", text):
        terms.update(run[i:i + 2] for i in range(len(run) - 1))
    return terms


def _chunks(text, limit=420):
    """Contiguous original blocks; never join nonadjacent source into a quote."""
    start = 0
    while start < len(text):
        end = min(start + limit, len(text))
        if end < len(text):
            # A paragraph boundary is preferable, but PDF wrapped lines are not.
            cut = max(text.rfind("\n\n", start + limit // 2, end),
                      text.rfind("。", start + limit // 2, end))
            if cut >= 0:
                end = cut + (2 if text[cut:cut + 2] == "\n\n" else 1)
        yield start, end, text[start:end]
        start = end


def _source_candidates(context):
    candidates = []
    retrieval = context.get("retrieval", {})
    for index, item in enumerate(retrieval.get("evidence", [])):
        if isinstance(item.get("text"), str):
            candidates.append((f"/retrieval/evidence/{index}/text", item["text"],
                               _pick(item, ("sourceId", "start", "end", "page", "reason"))))
    module = context.get("module", {})
    # Raw source in other canonical inputs is handled without needing retrieval.
    for index, item in enumerate(module.get("sourceDocuments", [])):
        for field in ("content", "text"):
            if isinstance(item.get(field), str):
                candidates.append((f"/module/sourceDocuments/{index}/{field}", item[field],
                                   {"sourceId": item.get("id")}))
    # Parsed keeper guidance is explicitly labelled as parsed, never original PDF.
    for collection, fields in (("scenes", ("keeperNotes", "description")),
                               ("keeperNotes", ("content",)),
                               ("suggestedChecks", ("purpose", "onSuccess", "onFailure"))):
        for index, item in enumerate(module.get(collection, [])):
            for field in fields:
                if isinstance(item.get(field), str) and item[field]:
                    candidates.append((f"/module/{collection}/{index}/{field}", item[field],
                                       {"entityId": item.get("id"), "parsed": True}))
    return candidates


def build_dossier(context: dict) -> dict:
    """Return a generic, KP-only lossy context; input is never mutated.

    Nominal target is 22 KB. Pending checks and live canonical state take priority;
    oversize is reported rather than silently deleting safety-critical state.
    Consumers must keep the complete context available for explicit escalation.
    """
    if not isinstance(context, dict):
        raise TypeError("context must be a canonical dict")
    role = context.get("tableRole", {})
    declared_role = role.get("gameRole", role.get("role")) if isinstance(role, dict) else role
    if declared_role in ("investigator", "observer", "spectator"):
        raise ValueError("privileged dossier requires keeper context")
    world = context.get("world", {})
    module = context.get("module", {})
    retrieval = context.get("retrieval", {})
    events_by_id = {}
    for item in retrieval.get("record", []) + context.get("recentPublicEvents", []):
        if isinstance(item, dict):
            events_by_id[item.get("eventId", f"anonymous:{len(events_by_id)}")] = _event(item)
    events = sorted(events_by_id.values(), key=lambda e: e.get("sequence", -1))
    chats = [e for e in events if e.get("type") == "chat.message"]
    investigator_chats = [e for e in chats if e.get("sender", {}).get("gameRole") != "keeper"]
    focus_text = json.dumps(world.get("viewpoint", {}), ensure_ascii=False) + " " + " ".join(
        str(e.get("payload", {}).get("message", "")) for e in investigator_chats[-1:])
    focus_terms = _terms(focus_text)
    # Entity names come from this input, not a scenario-specific vocabulary.
    # A shared suffix handles partially differing scripts without guessing facts.
    local_names = []
    for item in module.get("npcs", []) + module.get("locations", []):
        name = item.get("name", "")
        if any(name[i:i + 3] in focus_text for i in range(max(0, len(name) - 2))):
            local_names.append(name)

    def locality(text):
        flat = re.sub(r"\s+", "", text)
        return len(_terms(text) & focus_terms) + sum(flat.count(name) * 12 for name in local_names)

    output = _pick(context, ("trigger", "tableRole"))
    output["sourceCoverage"] = "extractive-dossier-lossy"
    notices = []
    dossier = {
        "version": 1, "strategy": "A", "visibility": "keeper-only",
        "policy": "KP privileged evidence only. Never project module secrets or another actor's private knowledge to an investigator. A viewpoint is a camera/visibility record, not proof that anyone walked there. Player chat expresses an attempt; only explicit adjudicated events establish its outcome. Omitted evidence is unknown, not absent. Preserve manual dice and player choice. Do not settle rewards without actual outcome evidence.",
        "notices": notices,
    }
    output["dossier"] = dossier

    # Durable canonical facts + runtime identifiers; cosmetic/provenance duplication
    # and historical completed check machinery are omitted with explicit notices.
    compact_world = _pick(world, ("viewpoint", "lastSequence", "activeModule", "activeSceneEntityId",
                                  "entities", "artifacts", "facts", "endings", "combat", "combatState",
                                  "pendingDice", "pendingChecks"))
    facts = world.get("facts", [])
    if _bytes(facts) > 4200:
        retained = []
        actor_names = [i.get("name") for i in world.get("investigators", []) if i.get("name")]
        anchors = set(range(max(0, len(facts) - 6), len(facts)))
        anchors.add(0)
        for name in actor_names:
            matches = [i for i, fact in enumerate(facts) if name in fact.get("text", "")]
            anchors.update(matches[-2:])
        priorities = sorted(range(len(facts)), key=lambda i: (i not in anchors, -i))
        for i in priorities:
            if _bytes(retained + [(i, facts[i])]) <= 4200:
                retained.append((i, facts[i]))
        compact_world["facts"] = [deepcopy(f) for _, f in sorted(retained)]
        notices.append({"code": "DURABLE_HISTORY_PRUNED", "available": len(facts), "retained": len(retained),
                        "meaning": "Recent and actor-specific fact anchors retained. Earlier consequences can be missing; escalate before relying on their absence."})
    compact_world["tableSeats"] = [_pick(s, ("tableSeatId", "name", "occupantSeatId", "occupantKind",
                                                 "gameRole", "characterId")) for s in world.get("tableSeats", [])]
    compact_world["investigators"] = [_pick(i, ("id", "name", "ownerPeerId", "occupation", "characteristics",
                                                    "derived", "status", "allowedChecks", "weapons", "inventory"))
                                      for i in world.get("investigators", [])]
    for source, dest in zip(world.get("investigators", []), compact_world["investigators"]):
        if "allowedChecks" not in source and "skills" in source:
            dest["skills"] = deepcopy(source["skills"])
    activity = world.get("tableActivities", {})
    compact_world["tableActivities"] = _pick(activity, ("locations", "entries", "investigations", "characterLocations",
                                                        "characterPositions", "day", "time", "clock"))
    finished = {x.get("requestId") for k in ("checkOutcomes", "checkClosures") for x in world.get(k, [])}
    pending = {x.get("requestId") for x in world.get("checkRequests", []) if x.get("requestId") not in finished}
    for field in ("checkRequests", "checkAuthorizations", "checkClosures", "checkOutcomes"):
        compact_world[field] = deepcopy([x for x in world.get(field, []) if x.get("requestId") in pending])
    # Completed outcomes may still contain an unapplied manual SAN/loss instruction.
    compact_world["checkOutcomes"] += deepcopy(world.get("checkOutcomes", [])[-3:])
    settlement = world.get("settlement", {})
    compact_world["settlement"] = {
        "rules": [_pick(r, ("id", "clause", "requiresOutcomeEvidence", "start", "end")) for r in settlement.get("rules", [])],
        "receipts": deepcopy(settlement.get("receipts", [])),
    }
    output["world"] = compact_world

    # Recent exchange + each actor's previous real action, retaining audience and
    # sender identities. No semantic claim of co-location or shared knowledge.
    selected = {e.get("eventId") for e in events[-5:]}
    actors = {s.get("occupantSeatId") for s in world.get("tableSeats", []) if s.get("gameRole") == "investigator"}
    for actor in actors:
        own = [e for e in chats if e.get("sender", {}).get("seatId", e.get("senderSeatId")) == actor]
        selected.update(e.get("eventId") for e in own[-1:])
    for e in events:
        if e.get("payload", {}).get("checkRequestId") in pending:
            selected.add(e.get("eventId"))
        action = e.get("payload", {}).get("action", {})
        if action.get("kind") == "story.viewpoint" and e in events[-8:]:
            selected.add(e.get("eventId"))
    output["recentPublicEvents"] = [e for e in events if e.get("eventId") in selected]
    dossier["actorEvidence"] = [
        {"seatId": actor, "eventIds": [e.get("eventId") for e in output["recentPublicEvents"]
                                       if e.get("sender", {}).get("seatId", e.get("senderSeatId")) == actor]}
        for actor in sorted(a for a in actors if a)]

    # Keep operation IDs, a small relevant scene/check index, and provenance.
    compact_module = _pick(module, ("schemaVersion", "moduleId", "revision"))
    compact_module["metadata"] = _pick(module.get("metadata", {}), ("title", "language"))
    compact_module["sourceDocuments"] = [_pick(s, ("id", "name", "contentHash")) for s in module.get("sourceDocuments", [])]
    live_ids = set(re.findall(r"(?:scene|location|npc|clue|check|handout):[\w-]+", json.dumps(compact_world, ensure_ascii=False)))
    scored = []
    for index, scene in enumerate(module.get("scenes", [])):
        text = json.dumps(scene, ensure_ascii=False)
        score = locality(text) + (20 if scene.get("id") in live_ids else 0)
        scored.append((score, index, scene))
    chosen_scenes = [s for _, _, s in sorted(scored, key=lambda x: (-x[0], x[1]))[:2]]
    compact_module["scenes"] = [_pick(s, ("id", "name")) for s in module.get("scenes", [])]
    for collection in ("locations", "npcs", "clues", "handouts", "suggestedChecks"):
        compact_module[collection] = [_pick(item, ("id", "name", "skill", "difficulty")) for item in module.get(collection, [])
                                      if item.get("id") in live_ids or (item.get("name") and item.get("name") in focus_text)]
    output["module"] = compact_module

    # Rank contiguous exact source chunks by current action and general conditional
    # lifecycle mechanics. Source + parsed evidence are separately identifiable.
    candidates = []
    sources = _source_candidates(context)
    for pointer, text, reference in sources:
        for start, end, quote in _chunks(text):
            overlap = len(_terms(quote) & focus_terms)
            decisive = len(_DECISIVE.findall(quote))
            score = overlap * 2 + min(10, decisive * 2) + min(3, len(_LIFECYCLE.findall(quote)))
            if reference.get("parsed"):
                score -= 4
            candidates.append((score, pointer, start, end, quote, reference))
    evidence = []
    seen = set()

    def add(pointer, start, end, quote, reference, category):
        identity = re.sub(r"\s+", "", quote)
        if identity in seen or not quote.strip():
            return False
        item = {"ref": {"pointer": pointer, "sliceStart": start, "sliceEnd": end,
                         "offsetUnit": "unicode-codepoints", **reference}, "category": category, "text": quote}
        # Reserve room for notices; state may legitimately exceed the nominal cap.
        if _bytes(evidence + [item]) > 6500 or _bytes(output) + _bytes(evidence + [item]) > 19000:
            return False
        seen.add(identity)
        evidence.append(item)
        return True

    # Preserve the strongest local parsed account in full. This is distinct from
    # an original-source quote and protects nearby NPC qualifications/time facts.
    if chosen_scenes and not local_names:
        local_scene = max(chosen_scenes, key=lambda s: locality(json.dumps(s, ensure_ascii=False)))
        if locality(json.dumps(local_scene, ensure_ascii=False)) > 0:
            scene_index = module.get("scenes", []).index(local_scene)
            for field in ("description",):
                value = local_scene.get(field)
                if isinstance(value, str) and value:
                    add(f"/module/scenes/{scene_index}/{field}", 0, len(value), value,
                        {"entityId": local_scene.get("id"), "parsed": True}, "local-scene")

    original_local = sorted((x for x in candidates if not x[5].get("parsed")),
                            key=lambda x: -locality(x[4]))
    if local_names and original_local:
        _, pointer, start, end, quote, reference = original_local[0]
        # Keep adjacent qualifications together: a witness's "did not see" and
        # subsequent "did hear at night" must not be separated by the chunk cut.
        full_text = next(text for p, text, ref in sources if p == pointer)
        start = max(0, start - 200)
        end = min(len(full_text), start + 1100)
        add(pointer, start, end, full_text[start:end], reference, "current-action-original")

    # Reserve short causal sentinels before topical evidence consumes the budget.
    # Select by mechanics, not retrieval's unreliable global/local reason tag.
    missing = []
    for category, pattern in _SENTINELS.items():
        matches = []
        for pointer, text, reference in sources:
            flat, positions = _flat(text)
            for match in pattern.finditer(flat):
                middle = positions[match.start()]
                start = max(0, middle - 85)
                end = min(len(text), positions[match.end() - 1] + 170)
                quote = text[start:end]
                score = min(12, locality(quote))
                score += 15 if not reference.get("parsed") else 0
                # Conditions + consequence in one contiguous window are preferred.
                score += 10 if re.search(r"如果|一旦|當|当|若|準備|准备|倖存|幸存|surviv|if |when ", quote, re.I) else 0
                if category == "transition" and re.search(r"離開|离开|depart", quote, re.I):
                    score += 30
                matches.append((score, pointer, start, end, quote, reference))
        kept = False
        for _, pointer, start, end, quote, reference in sorted(matches, key=lambda x: -x[0]):
            if add(pointer, start, end, quote, reference, category):
                kept = True
                break
        if not kept:
            missing.append(category)
    # Local source first; parsed text remains a fallback with an honest label.
    local_candidates = sorted(candidates, key=lambda x: (
        -(locality(x[4]) * 2 - (4 if x[5].get("parsed") else 0)), x[1], x[2]))
    for score, pointer, start, end, quote, reference in local_candidates:
        add(pointer, start, end, quote, reference, "current-action")
    dossier["evidence"] = evidence
    dossier["escalation"] = {
        "required": not bool(evidence),
        "conditions": ["needed rule, causal condition, source entity or operation ID absent",
                       "uncertain actor arrival, private disclosure or conflicting state",
                       "unresolved manual dice/loss/reward not supported by available receipt"],
        "action": "Pause the affected adjudication and request the complete canonical context/source around the cited pointer; never invent a missing result.",
    }
    notices.append({"code": "LOSSY_EXTRACTION", "eventsAvailable": len(events), "eventsRetained": len(output["recentPublicEvents"]),
                    "sourceChunksAvailable": len(candidates), "sourceChunksRetained": len(evidence),
                    "omitted": "full source, catalog, most module descriptions and history, completed check machinery, cosmetic fields; canonical input remains authoritative"})
    if missing:
        notices.append({"code": "MISSING_MECHANICS_EVIDENCE", "categories": missing,
                        "meaning": "No retained support; this does not prove the mechanic is absent. Escalate if applicable."})
    if retrieval.get("omittedRecentEvents"):
        notices.append({"code": "UPSTREAM_HISTORY_OMITTED", "count": retrieval["omittedRecentEvents"]})
    if retrieval.get("warnings"):
        notices.append({"code": "UPSTREAM_WARNINGS", "warnings": deepcopy(retrieval["warnings"])})
    if not events:
        notices.append({"code": "NO_ACTION_HISTORY", "meaning": "No recent action evidence supplied; locations and outcomes cannot be inferred."})
    if _bytes(output) > 22000:
        notices.append({"code": "BUDGET_EXCEEDED", "meaning": "Durable state/pending mechanics retained; explicit escalation or external state store needed."})
    return output
