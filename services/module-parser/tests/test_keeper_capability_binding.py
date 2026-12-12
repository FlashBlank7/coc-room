"""Three synthetic unrelated settings; no stored model outputs or answers."""
import json
from copy import deepcopy

import pytest

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_economy.capability_binding import INSTRUCTIONS, build_economy_request, bind_economy_output, unwrap_context

EVENT = "11111111-1111-4111-8111-111111111111"
ROLL = "22222222-2222-4222-8222-222222222222"


def scenario(theme="orbital"):
    names = {"orbital": ("轨道温室", "气闸", "温室", "压力日志", "压力阀已关闭。"),
             "shrine": ("雪山祠堂", "石阶", "祠堂", "石像底座", "石像底座有一道湿痕。"),
             "ship": ("旧船航海记", "甲板", "船舱", "船长账册", "账册中记着一笔欠款。")}
    title, start, dest, clue, clue_text = names[theme]
    return {"module": {"title": title, "scenes": [{"id": "opening", "name": start, "description": "此处光线暗淡。"}],
                       "locations": [{"id": "next", "name": dest}], "clues": [{"id": "clue", "name": clue, "description": clue_text}],
                       "sources": [{"id": "original", "text": f"调查员从{start}开始。如果调查员离开{dest}时灯还亮着，铃就响起。如果所有调查员都逃出了危险，这也是可行的结局。幸存调查员各获得1D4理智奖励。{clue_text}"}]},
            "world": {"lastSequence": 10, "investigators": [{"id": "actor", "name": "梅", "allowedChecks": [{"skill": f"skill-{i}", "target": 20 + i} for i in range(35)] + [{"skill": "SAN", "target": 47}], "derived": {"sanity": 47}}],
                      "tableSeats": [{"tableSeatId": "table", "occupantSeatId": "human", "characterId": "actor", "name": "梅", "gameRole": "investigator"}],
                      "viewpoint": {"locationsBySeat": {"human": start}}, "facts": []},
            "recentPublicEvents": [], "trigger": {"id": "start", "kind": "start"}}


def call(request, kind, text="当下实际发生的事。", detail="", evidence=()):
    ref = next(h for h, b in request.bindings.items() if b["kind"] == kind)
    return {"ref": ref, "text": text, "detail": detail, "evidence": list(evidence)}


def output(actions=(), speech=()):
    return json.dumps({"speech": list(speech), "actions": list(actions)}, ensure_ascii=False)


@pytest.mark.parametrize("theme", ["orbital", "shrine", "ship"])
def test_three_unrelated_modules_keep_all_skills_under_one_capability(theme):
    value = scenario(theme)
    original = deepcopy(value)
    request = build_economy_request(value)
    assert value == original
    checks = [b for b in request.bindings.values() if b["kind"] == "check"]
    assert len(checks) == 1 and len(checks[0]["allowed"]) == 36
    op = bind_economy_output(output([call(request, "check", detail="skill-34|hard")]), request).operations[0]
    assert (op.skill, op.difficulty, op.characterId) == ("skill-34", "hard", "actor")
    assert "target" not in op.model_dump()
    assert len(request.prompt.encode()) < 10_000
    assert "keeperGuides" not in request.prompt


def test_fully_unwraps_string_context_and_request_envelope():
    value = scenario()
    wrapped = {"payload": {"context": json.dumps({"context": json.dumps(value)})}}
    assert unwrap_context(wrapped) == value
    assert build_economy_request(wrapped).context == value


@pytest.mark.parametrize("archived", [False, True])
def test_an_existing_module_card_is_not_offered_for_creation_again(archived):
    value = scenario()
    value["module"].update(moduleId="模组A", revision=2)
    # Independently computed using the room's JSON.stringify + SHA-256 format.
    artifact_id = "module-clue-6940e1004ba36e2d662fa046a78e5bc553f12ba9ba4c4d1c9a07a6da42b108b3"
    audience = {"kind": "seats", "seatIds": ["human"]}
    value["world"]["artifacts"] = [{"artifactId": artifact_id, "kind": "clue", "title": "玩家自己改过的标题",
                                    "audience": audience, "archived": archived}]
    request = build_economy_request(value)
    assert not any(b["kind"] == "revealClue" for b in request.bindings.values())
    row = next(r for r in json.loads(request.prompt)["entities"] if r[1] == "clues")
    assert row[3] == {"existingCard": artifact_id, "audience": audience, "archived": archived}

    value["module"]["revision"] = 3
    assert any(b["kind"] == "revealClue" for b in build_economy_request(value).bindings.values())
    value["module"]["revision"] = 2
    value["world"]["artifacts"].clear()
    assert any(b["kind"] == "revealClue" for b in build_economy_request(value).bindings.values())


def test_check_allowlist_cannot_be_invented_or_duplicate_authorization():
    value = scenario()
    request = build_economy_request(value)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([call(request, "check", detail="invented|regular")]), request)
    value["world"]["checkRequests"] = [{"requestId": "r", "characterId": "actor", "skillName": "skill-34", "reason": "查看压力日志。"}]
    request = build_economy_request(value)
    op = bind_economy_output(output([call(request, "check", detail="skill-34|regular")]), request).operations[0]
    assert op.requestId == "r"
    value["world"]["checkAuthorizations"] = [{"requestId": "r", "target": 54}]
    request = build_economy_request(value)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([call(request, "check", detail="skill-34|regular")]), request)
    assert not any(b["kind"] == "checkOutcome" for b in request.bindings.values())


def test_clue_is_bound_to_real_success_and_keeps_manual_result_pending():
    value = scenario()
    value["world"]["checkRequests"] = [{"requestId": "r", "characterId": "actor", "skillName": "skill-34", "reason": "查看压力日志。"}]
    value["world"]["checkAuthorizations"] = [{"requestId": "r", "target": 54}]
    request = build_economy_request(value)
    assert not any(b["kind"] == "revealClue" for b in request.bindings.values())
    value["world"]["checkAuthorizations"][0].update(resolvedByEventId=ROLL, resolvedSuccess=True)
    value["world"]["checkOutcomes"] = [{"requestId": "r", "text": "检定已描述，手动理智扣点仍待卡片确认。"}]
    request = build_economy_request(value)
    op = bind_economy_output(output([call(request, "revealClue", text="阀已关闭。")]), request).operations[0]
    assert op.basis == "check" and op.requestId == "r"
    assert not any(b["kind"] == "checkOutcome" for b in request.bindings.values())
    assert "手动理智扣点仍待卡片确认" in request.prompt


@pytest.mark.parametrize("sentence,allowed", [
    ("我向维修员道谢，自己回到温室，走到门边。随后我等答复。", True),
    ("我起身。回到温室后，我查看仪表。", True),
    ("我不去温室，叫你回到温室。", False),
    ("陈雨走到温室。", False),
    ("如果我回到温室，你会来吗？", False),
    ("我建议大家回到温室。", False),
])
def test_movement_uses_full_actual_sentence_and_only_own_seat(sentence, allowed):
    value = scenario()
    value["trigger"] = {"id": "event", "kind": "event", "eventId": EVENT}
    value["recentPublicEvents"] = [{"eventId": EVENT, "sequence": 10, "type": "chat.message", "audience": {"kind": "room"}, "sender": {"seatId": "human"}, "payload": {"message": sentence}}]
    request = build_economy_request(value)
    movements = [b for b in request.bindings.values() if b["kind"] == "viewpoint"]
    assert bool(movements) is allowed
    if allowed:
        op = bind_economy_output(output([call(request, "viewpoint")]), request).operations[0]
        assert op.tableSeatIds == ["table"] and op.basis[0].quote in sentence


def test_old_move_does_not_authorize_repeating_arrival_and_ai_assignment_must_match():
    value = scenario()
    value["world"]["tableSeats"][0]["aiAssignmentId"] = "assignment-a"
    value["recentPublicEvents"] = [{"eventId": EVENT, "sequence": 5, "type": "chat.message", "audience": {"kind": "room"}, "sender": {"seatId": "human", "extensions": {"tableAiAssignmentId": "assignment-b"}}, "payload": {"message": "我走进温室。"}}]
    assert not any(b["kind"] == "viewpoint" for b in build_economy_request(value).bindings.values())
    value["recentPublicEvents"][0]["sender"]["extensions"]["tableAiAssignmentId"] = "assignment-a"
    value["recentPublicEvents"].append({"eventId": ROLL, "sequence": 6, "type": "table.action", "payload": {"action": {"kind": "story.viewpoint", "tableSeatIds": ["table"], "location": "气闸"}}})
    assert not any(b["kind"] == "viewpoint" for b in build_economy_request(value).bindings.values())


def test_free_dice_keep_reason_and_do_not_create_player_outcome():
    value = scenario()
    value["recentPublicEvents"] = [{"eventId": ROLL, "sequence": 9, "type": "dice.result", "sender": {"seatId": "human"}, "payload": {"reason": "无人值守机械的反应骰，不是梅的检定。", "result": {"kind": "percentile", "total": 17}}}]
    request = build_economy_request(value)
    assert "无人值守机械的反应骰，不是梅的检定" in request.prompt
    assert not any(b["kind"] == "checkOutcome" for b in request.bindings.values())


def test_reward_qualification_uses_source_branch_and_fact_then_real_room_dice():
    value = scenario("ship")
    condition = "如果所有调查员都逃出了危险，这也是可行的结局。"
    value["world"]["settlement"] = {"rules": [{"id": "reward", "clause": "幸存调查员各获得1D4理智奖励。", "outcomeContext": condition, "requiresOutcomeEvidence": True}], "receipts": []}
    value["world"]["facts"] = [{"eventId": EVENT, "text": "梅和全部同伴均已活着离船，脱离眼前危险。"}]
    request = build_economy_request(value)
    ref, binding = next((h, b) for h, b in request.bindings.items() if b["kind"] == "review")
    source = binding["conditionSources"][0]
    assert request.sources[source]["text"] == condition
    action = call(request, "review", text="全体已离船脱险，符合原文全体逃出的充分分支，无需消灭威胁。", detail="eligible", evidence=[source, "f1"])
    op = bind_economy_output(output([action]), request).operations[0]
    assert op.kind == "sanityReward" and op.expression == "1D4"
    assert op.outcomeEvidence.sourceQuote == condition and op.outcomeEvidence.factEventId == EVENT
    assert "result" not in op.model_dump() and "after" not in op.model_dump()
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([action, call(request, "ending")]), request)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([call(request, "review", detail="eligible", evidence=["f1"])]), request)


def test_no_card_and_no_human_keeper_does_not_block_supported_play():
    value = scenario("shrine")
    value["world"]["investigators"] = []
    value["world"]["tableSeats"][0].pop("characterId")
    request = build_economy_request(value)
    assert json.loads(request.prompt)["unboundCards"] == ["梅"]
    assert not any(b["kind"] == "check" for b in request.bindings.values())
    place = next(h for h, name in request.locations.items() if name == "石阶")
    result = bind_economy_output(output(speech=[{"at": place, "text": "石阶上有一层薄雪，门缝透出微光。"}]), request)
    assert result.operations[0].kind == "observe"
    assert "不等待无关的人补卡" in INSTRUCTIONS


def test_unseated_card_does_not_turn_an_npc_into_player_control():
    value = scenario()
    value["world"]["investigators"].append({"id": "npc-card", "name": "维修员", "allowedChecks": [{"skill": "repair", "target": 80}]})
    request = build_economy_request(value)
    assert len([b for b in request.bindings.values() if b["kind"] == "check"]) == 1
    assert all(row[1] != "维修员" for row in json.loads(request.prompt)["actors"]["rows"])
