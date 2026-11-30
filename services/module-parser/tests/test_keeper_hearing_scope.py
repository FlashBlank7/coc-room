import pytest
from pydantic import ValidationError
from coc_module_parser.keeper_turn_provider import KeeperTurnOutput


def private_op(kind="observe"):
    value = {"kind": kind, "text": "只有提问者听见暗号蓝鸟", "heardBy": ["human-table"],
             "hearingBasis": {"eventId": "12345678-1234-4234-9234-123456789abc", "quote": "我在门边低声问看守。"}}
    if kind == "observe":
        value["location"] = "同桌"
    return value


def test_scoped_observation_and_fact_share_one_explicit_basis():
    result = KeeperTurnOutput.model_validate({"narration": "", "operations": [private_op(), private_op("fact")]})
    assert result.operations[0].heardBy == ["human-table"]


@pytest.mark.parametrize("change", ["narration", "fact", "empty", "missing_basis", "duplicate"])
def test_scope_side_channels_are_rejected(change):
    output = {"narration": "", "operations": [private_op()]}
    if change == "narration":
        output["narration"] = "暗号蓝鸟"
    elif change == "fact":
        output["operations"].append({"kind": "fact", "text": "暗号蓝鸟"})
    elif change == "empty":
        output["operations"][0]["heardBy"] = []
    elif change == "missing_basis":
        del output["operations"][0]["hearingBasis"]
    else:
        output["operations"][0]["heardBy"] *= 2
    with pytest.raises(ValidationError):
        KeeperTurnOutput.model_validate(output)


def test_ordinary_public_output_is_unchanged():
    assert KeeperTurnOutput.model_validate({"narration": "你们都听见钟响。", "operations": []}).narration


def test_fragment_compaction_keeps_hearing_basis_and_does_not_publish_private_lines():
    import json
    from coc_module_parser.keeper_turn_provider import parse_keeper_turn_output
    operations = [dict(private_op(), text=f"私语第{i}句") for i in range(21)]
    turn = parse_keeper_turn_output(json.dumps({"narration": "", "operations": operations}))
    assert len(turn.operations) == 1
    assert turn.operations[0].heardBy == ["human-table"]
    assert turn.operations[0].hearingBasis.quote == "我在门边低声问看守。"
