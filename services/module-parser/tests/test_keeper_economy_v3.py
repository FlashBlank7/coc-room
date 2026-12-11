import json
from copy import deepcopy

import pytest

from coc_module_parser.keeper_economy.settlement_evidence import (INSTRUCTIONS, build_economy_request, concrete_mechanisms, object_evidence,
    guard_keeper_settlement, bind_economy_output)
from test_keeper_capability_binding import scenario, call, output, EVENT


def reward_context():
    value = scenario()
    value["world"]["facts"] = [{"eventId": EVENT, "text": "梅与全部同伴都已活着离开险境。"}]
    value["world"]["settlement"] = {"rules": [{"id": "survival", "clause": "幸存者各获得1D8理智奖励。", "outcomeContext": "如果所有调查员都逃出了危险，这也是可行的结局。", "requiresOutcomeEvidence": True}], "receipts": []}
    return value


def eligible(request):
    b = next(b for b in request.bindings.values() if b["kind"] == "review")
    return call(request, "review", text="全体已脱险，符合充分分支。", detail="eligible", evidence=[b["conditionSources"][0], "f1"])


def test_manual_eligible_can_end_without_converting_known_qualification_to_unknown():
    request = build_economy_request(reward_context())
    turn = bind_economy_output(output([eligible(request), call(request, "ending", text="众人在安全处结束本次调查。")]), request)
    ending = turn.operations[-1]
    assert ending.kind == "ending" and ending.rewardReview[0].status == "eligible"
    assert ending.rewardReview[0].delivery == "manual"
    assert not any(op.kind == "sanityReward" for op in turn.operations)


def test_manual_notice_without_ending_is_typed_and_never_an_automatic_dice_write():
    request = build_economy_request(reward_context())
    turn = bind_economy_output(output([eligible(request)], speech=[{"at": "l1", "text": "奖励已经到账，请再自己掷1D8并更新角色卡。"}]), request)
    assert len(turn.operations) == 1
    assert turn.operations[0].kind == "sanityReward" and turn.operations[0].delivery == "manual"
    assert turn.operations[0].expression == "1D8"
    assert "eligible SAN奖励按原文骰式请求房间真实掷骰" not in INSTRUCTIONS


def test_already_paid_is_per_person_and_a_chat_claim_is_not_a_receipt():
    value = reward_context()
    request = build_economy_request(value)
    original = bind_economy_output(output([eligible(request)]), request)
    value["world"]["settlement"]["receipts"] = [{"ruleId": "survival", "characterId": "actor", "roomId": "room", "rollEventId": EVENT, "before": 40, "after": 45, "amount": 5}]
    guarded = guard_keeper_settlement(original, value)
    assert not any(op.kind == "sanityReward" for op in guarded.operations)
    assert "不再领取" in guarded.operations[0].text
    value["world"]["settlement"]["receipts"] = []
    value["recentPublicEvents"] = [{"type": "chat.message", "payload": {"message": "我已经领取奖励了。"}}]
    assert any(op.kind == "sanityReward" for op in guard_keeper_settlement(original, value).operations)


def test_next_turn_untyped_paid_or_repeat_claim_is_removed():
    value = reward_context()
    value["world"]["settlement"]["receipts"] = [{"ruleId": "survival", "characterId": "actor", "roomId": "room", "rollEventId": EVENT, "before": 40, "after": 45, "amount": 5}]
    turn = {"narration": "你再次获得本次奖励，理智再加5点。", "operations": []}
    guarded = guard_keeper_settlement(turn, value)
    assert "再次获得" not in guarded.narration and "再加5点" not in guarded.narration
    assert "不重复" in guarded.narration


def test_manual_notice_does_not_count_as_paid_and_blocks_automatic_switch():
    value = reward_context()
    request = build_economy_request(value)
    turn = bind_economy_output(output([eligible(request)]), request)
    value["world"]["settlement"]["manualNotices"] = [{"ruleId": "survival", "characterId": "actor", "roomId": "room", "expression": "1D8", "status": "notified"}]
    manual = guard_keeper_settlement(turn, value)
    assert manual.operations[0].delivery == "manual"
    with pytest.raises(Exception, match="reconciliation"):
        guard_keeper_settlement(turn, value, mode="automatic")


def test_ineligible_and_unknown_do_not_create_reward_operations():
    for status in ["ineligible", "unknown"]:
        request = build_economy_request(reward_context())
        action = eligible(request); action["detail"] = status; action["text"] = "尚无全员已脱险的事实，不能确认这一前提。"
        turn = bind_economy_output(output([action, call(request, "ending", text="调查员结束当前调查。")]), request)
        assert not any(op.kind == "sanityReward" for op in turn.operations)
        assert turn.operations[-1].rewardReview[0].status == status


def test_concrete_sanity_stages_keep_source_supplied_different_dice_not_generic_advice():
    value = scenario("ship")
    value["module"]["sources"] = [{"id": "stages", "text": "主持建议：角色的理智会在高潮前受到考验。\n初见尸体进行理智检定：成功损失2点，失败损失1D3点。\n" + "无关航海文字。" * 100 + "\n心智损失：看见遗体复苏进行检定，成功损失1点，失败损失1D8点。\n护甲为7点，每次吸收伤害时发出红光。每回合晕眩者承受一颗惩罚骰。"}]
    mechanism = concrete_mechanisms(value)
    assert any("1D3" in m["text"] for m in mechanism)
    assert any("1D8" in m["text"] for m in mechanism)
    original = value["module"]["sources"][0]["text"]
    assert all(original[m["start"]:m["end"]] == m["text"] for m in mechanism)
    changed = deepcopy(value)
    changed["module"]["sources"][0]["text"] = original.replace("1D8", "2D10")
    assert any("2D10" in m["text"] for m in concrete_mechanisms(changed))


def test_composable_guard_keeps_nonsettlement_output_exact():
    value = scenario("shrine")
    turn = {"narration": "门边有积雪。", "operations": []}
    assert guard_keeper_settlement(turn, value).model_dump(exclude_none=True) == turn


@pytest.mark.parametrize("object_name,visible,conditional", [
    ("收音机", "无需检定即可看到刻在外壳的频率17。", "成功电子学检定才能解开背板电路的用途。"),
    ("铜匣", "无需检定，查看匣底就获得一张封条道具。", "封条文字需要通过古文检定才能翻译。"),
    ("weather vane", "No check is needed to obtain the exposed ribbon.", "A successful History check is required to interpret its insignia.")
])
def test_other_module_objects_keep_appearance_free_product_and_interpretation_boundary(object_name, visible, conditional):
    value = scenario("shrine")
    text = "场景物件：" + object_name + "\n表面有一道明显裂痕。" + visible + conditional
    value["originalSourceText"] = text
    value["recentPublicEvents"] = [{"type": "chat.message", "sender": {"seatId": "human", "gameRole": "investigator"}, "payload": {"message": f"我靠近{object_name}，仔细查看它的外观。"}}]
    evidence = object_evidence(value)
    assert evidence and any(visible in e["text"] and conditional in e["text"] for e in evidence)
    for item in evidence:
        if item["source"] == "original":
            assert text[item["start"]:item["end"]] == item["text"]
