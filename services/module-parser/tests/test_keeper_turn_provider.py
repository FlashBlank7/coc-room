import json
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_turn_provider import (
    CodexKeeperTurnProvider, DeepSeekKeeperTurnProvider, GenerateKeeperTurnTask,
    KEEPER_TURN_INSTRUCTIONS, KeeperTurnOutput, keeper_turn_output_schema, parse_keeper_turn_output,
)


CONTEXT = json.dumps({"module": {"sources": [{"text": "门开着，室内无人。"}]}, "world": {}, "recentPublicEvents": [], "trigger": {"id": "start", "kind": "start"}}, ensure_ascii=False)
OUTPUT = {"narration": "门开着，里面安静得听得见你的脚步。你准备怎么办？", "operations": []}


def test_local_keeper_operations_preserve_closed_schema_and_safe_validation_paths():
    output = {"narration": "", "operations": [
        {"kind": "viewpoint", "location": "邻居家", "tableSeatIds": ["seat-a"], "basis": [
            {"tableSeatId": "seat-a", "eventId": "11111111-1111-4111-8111-111111111111", "quote": "我走进邻居家。"}]},
        {"kind": "observe", "location": "邻居家", "text": "邻居向你解释。"},
        {"kind": "observe", "location": "走廊", "text": "你只听见模糊的低语。"},
        {"kind": "fact", "text": "门已打开。", "perceivedAt": "邻居家"},
    ]}
    parsed = parse_keeper_turn_output(json.dumps(output))
    assert parsed.operations[0].basis[0].tableSeatId == "seat-a"
    assert parsed.operations[3].perceivedAt == "邻居家"
    output["operations"][1]["SECRET_PROPERTY"] = "SECRET_CONTENT"
    with pytest.raises(InvalidStructureError) as caught:
        parse_keeper_turn_output(json.dumps(output))
    assert "operations.1.observe.field:extra_forbidden" in str(caught.value)
    assert "SECRET" not in str(caught.value)
    compact = parse_keeper_turn_output(json.dumps({"narration": "", "operations": [output["operations"][2]] * 21}))
    assert [op.model_dump(exclude_none=True) for op in compact.operations] == [output["operations"][2]]


def test_overflow_preserves_location_order_and_mechanics_and_counts_only_successful_recovery(tmp_path):
    from coc_module_parser.keeper_turn_provider import _KeeperMeasurement

    def observe(place, text):
        return {"kind": "observe", "location": place, "text": text}

    west = [observe("走廊", f"调查看到第{i}条刻痕") for i in range(12)]
    east = [observe("邻居家", f"屋内听到第{i}声") for i in range(5)]
    check = {"kind": "check", "characterId": "human", "skill": "侦查", "difficulty": "regular", "reason": "听门后的声音"}
    raw = [*west, *east, west[0], observe("走廊", "离开前的最后一句"), check, west[0], east[0], check]
    measurement = _KeeperMeasurement(str(tmp_path), GenerateKeeperTurnTask(context=CONTEXT), "compacted")
    result = parse_keeper_turn_output(json.dumps({"narration": "灯熄了", "operations": raw}), measurement)
    assert result.narration == "灯熄了"
    assert [op.model_dump(exclude_none=True) for op in result.operations] == [
        observe("走廊", "\n\n".join(op["text"] for op in west)),
        observe("邻居家", "\n\n".join(op["text"] for op in east)),
        observe("走廊", "离开前的最后一句"), check, west[0], east[0], check,
    ]
    measurement.finish(None)
    receipt = json.loads((tmp_path / "keeper-calls.jsonl").read_text(encoding="utf-8"))
    assert receipt["operation_compaction"] == {"received": len(raw), "emitted": 7}
    assert "走廊" not in str(receipt)
    small = [west[0]] * 20
    result = parse_keeper_turn_output(json.dumps({"narration": "", "operations": small}))
    assert [op.model_dump(exclude_none=True) for op in result.operations] == small


def test_overflow_cannot_discard_invalid_oversized_or_uncompressible_operations():
    obs = {"kind": "observe", "location": "门外", "text": "停了一下"}
    for bad in [
        [obs] * 20 + [{**obs, "SECRET_KEY": "SECRET_CONTENT"}],
        [obs] * 20 + [{**obs, "text": ""}],
        [obs] * 20 + [{**obs, "text": "a" * 8_001}],
        [obs] * 20 + [{**obs, "text": "🚪" * 4_001}],
        [obs] * 129,
        [{**obs, "text": "a" * 1_000}] * 21,
        [{**obs, "location": str(i % 2), "text": str(i)} for i in range(21)],
        [{"kind": "fact", "text": "same actual mechanics"}] * 21,
    ]:
        with pytest.raises(InvalidStructureError) as caught:
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": bad}))
        assert "SECRET" not in str(caught.value)
    # Split same-location paragraphs at the frontend's individual observe limit.
    chunks = [{**obs, "text": str(i) + "." * 449} for i in range(21)]
    result = parse_keeper_turn_output(json.dumps({"narration": "", "operations": chunks}))
    assert len(result.operations) == 2
    assert all(len(op.text) <= 8_000 for op in result.operations)
    assert "\n\n".join(op.text for op in result.operations) == "\n\n".join(part["text"] for part in chunks)


def test_keeper_measurement_records_safe_structural_details_not_provider_input(tmp_path):
    from coc_module_parser.keeper_turn_provider import _KeeperMeasurement, KeeperTurnStructureError
    measurement = _KeeperMeasurement(str(tmp_path), GenerateKeeperTurnTask(context=CONTEXT), "diagnostic-only")
    try:
        parse_keeper_turn_output(json.dumps({"narration": "SECRET_PROSE", "operations": [{"kind": "fact", "text": "SECRET_TEXT", "SECRET_KEY": "SECRET_VALUE"}]}))
    except KeeperTurnStructureError as error:
        measurement.finish(error)
    record = json.loads((tmp_path / "keeper-calls.jsonl").read_text(encoding="utf-8"))
    assert record["validation_details"] == ["operations.0.fact.field:extra_forbidden"]
    assert "SECRET" not in json.dumps(record)


def test_camera_only_viewpoint_crosses_real_cli_dispatch_but_never_accepts_partial_movement_basis(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.cli import process_request

    camera = {"kind": "viewpoint", "location": "走廊", "tableSeatIds": [], "basis": []}
    output = {"narration": "", "operations": [
        {"kind": "observe", "location": "走廊", "text": "走廊安静。"},
        {"kind": "observe", "location": "邻居家", "text": "邻居关上了窗。"},
        {"kind": "fact", "text": "门已经关上。", "perceivedAt": "走廊"}, camera,
    ]}
    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", lambda self, raw: parse_keeper_turn_output(json.dumps(output)))
    messages = []
    process_request({"id": "camera-production", "action": "generate_keeper_turn", "context": CONTEXT}, messages.append)
    assert messages[-1]["type"] == "result"
    assert messages[-1]["result"]["turn"]["operations"][-1] == camera
    basis = {"tableSeatId": "seat-a", "eventId": "11111111-1111-4111-8111-111111111111", "quote": "我去走廊。"}
    for change in ({"tableSeatIds": ["seat-a"]}, {"basis": [basis]},
                   {"tableSeatIds": ["seat-a", "seat-b"], "basis": [basis]},
                   {"tableSeatIds": ["seat-b"], "basis": [basis]}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{**camera, **change}]}))


def test_reward_intent_and_ending_review_cannot_supply_model_dice_or_card_values():
    fact = "11111111-1111-4111-8111-111111111111"
    reward = {"kind": "sanityReward", "ruleId": "reward:opaque", "characterId": "investigator",
              "quote": "满足条件后获得1d6 SAN奖励。", "basisEventIds": [fact], "expression": "1d6", "reason": "本桌事实与条件核对。"}
    parsed = parse_keeper_turn_output(json.dumps({"narration": "", "operations": [reward]}))
    assert parsed.operations[0].expression == "1d6"
    for changed in ({"result": 6}, {"sanity": 99}, {"expression": "6"}, {"basisEventIds": ["unrecorded"]}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{**reward, **changed}]}))
    review = {key: value for key, value in reward.items() if key not in ("kind", "expression")}
    review["status"] = "unknown"
    ending = {"kind": "ending", "causeEventId": fact, "title": "离开", "text": "本次调查结束。", "rewardReview": [review]}
    assert parse_keeper_turn_output(json.dumps({"narration": "", "operations": [ending]})).operations[0].rewardReview[0].status == "unknown"


def test_closed_task_and_game_operation_allowlist():
    assert GenerateKeeperTurnTask(context=CONTEXT).provider == "codex"
    for field in ("command", "source_path", "tools", "base_url", "codex_executable"):
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask.model_validate({"context": CONTEXT, field: "forbidden"})
    for operation in ({"kind": "shell", "command": "cmd"}, {"kind": "check", "target": 99}, {"kind": "fact", "text": "A", "tools": []}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [operation]}))
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps({"module": {}, "command": "cmd"}))


def test_multiplayer_keeper_identity_is_a_closed_context_field():
    context = json.loads(CONTEXT)
    context["tableRole"] = {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer"}
    assert "multiplayer" in GenerateKeeperTurnTask(context=json.dumps(context)).context
    for role in ({"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer", "command": "forbidden"},
                 {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "investigator"}):
        context["tableRole"] = role
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask(context=json.dumps(context))


def test_scene_retrieval_context_is_keeper_only_and_closed():
    context = json.loads(CONTEXT)
    retrieval = {"version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
                 "selectedSceneIds": [], "catalog": [], "evidence": [], "warnings": [],
                 "record": [], "omittedRecentEvents": 0}
    context["retrieval"] = retrieval
    assert GenerateKeeperTurnTask(context=json.dumps(context)).context
    for change in ({"command": "shell"}, {"visibility": "room"}, {"mode": "full-module"},
                   {"evidence": "not a list"}, {"version": 2}):
        context["retrieval"] = {**retrieval, **change}
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask(context=json.dumps(context))


def test_browser_schema_limits_match_python_and_prompt():
    root = Path(__file__).resolve().parents[3]
    frontend = (root / "apps/desktop/src/ai/solo-keeper-contract.ts").read_text(encoding="utf-8")
    assert KEEPER_TURN_INSTRUCTIONS == frontend.split("export const SOLO_KEEPER_INSTRUCTIONS = `", 1)[1].split("`;", 1)[0]
    schema = keeper_turn_output_schema()
    assert schema["additionalProperties"] is False
    wire_schema = KeeperTurnOutput.model_json_schema()
    assert wire_schema["properties"]["operations"]["maxItems"] == 20
    assert wire_schema["$defs"]["Observe"]["properties"]["text"]["maxLength"] == 8_000
    # Codex's supported schema subset strips array bounds; the runtime parser
    # must still reject too many operations before anything reaches the room.
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{"kind": "fact", "text": "fact"}] * 21}))
    assert "anyOf" in schema["properties"]["operations"]["items"]


def test_deepseek_turn_has_only_fixed_network_destination_and_no_tools():
    def handle(request):
        assert str(request.url) == "https://api.deepseek.com/responses"
        payload = json.loads(request.content)
        assert payload["tools"] == [] and payload["tool_choice"] == "none"
        assert payload["input"] == CONTEXT
        from coc_module_parser.keeper_skills import standard_keeper_instructions
        assert payload["instructions"] == standard_keeper_instructions()
        assert "turn" in payload["text"]["format"]["name"]
        return httpx.Response(200, json={"output_text": json.dumps(OUTPUT)})
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = DeepSeekKeeperTurnProvider(SecretStr("fake-only"), "deepseek-v4-flash", client).generate(CONTEXT)
    assert result.narration == OUTPUT["narration"]


@pytest.mark.parametrize("payload", [
    {"output_text": '{"narration":"x","operations":[{"kind":"shell","command":"secret"}]}'},
    {"output_text": '{"narration":"x"'},
    {"output_text": '{"narration":"","operations":[]}'},
    {"status": "incomplete", "output_text": json.dumps(OUTPUT)},
])
def test_deepseek_invalid_or_incomplete_turn_cannot_cross_game_boundary(payload):
    from coc_module_parser.client import ExtractionError
    with httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=payload))) as client:
        with pytest.raises(ExtractionError):
            DeepSeekKeeperTurnProvider(SecretStr("fake-only"), "deepseek-v4-flash", client).generate(CONTEXT)


def test_optional_original_text_is_bounded_and_missing_original_is_supported():
    data = json.loads(CONTEXT)
    assert GenerateKeeperTurnTask(context=CONTEXT)
    data.update(originalSourceText="现有同版原文", sourceCoverage="full-original")
    assert GenerateKeeperTurnTask(context=json.dumps(data))
    data["originalSourceText"] = "x" * 120_001
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps(data))


def test_codex_turn_uses_default_model_and_strict_closed_tool_surface(monkeypatch):
    def runner(command, **kwargs):
        if "exec" in command:
            assert "--model" not in command
            assert "--ignore-user-config" in command and "--ignore-rules" in command
            for feature in ("shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "browser_use", "computer_use", "image_generation"):
                index = command.index(feature)
                assert command[index - 1] == "--disable"
            assert 'web_search="disabled"' in command
            assert kwargs["input"] == CONTEXT
            assert kwargs["cwd"].resolve().drive.upper() == "F:"
            result = Path(command[command.index("--output-last-message") + 1])
            result.write_text(json.dumps(OUTPUT), encoding="utf-8")
        return CompletedProcess(command, 0)
    provider = CodexKeeperTurnProvider(runner=runner)
    monkeypatch.setattr(provider, "_resolve_executable", lambda: "codex")
    assert provider.generate_turn(CONTEXT).operations == []


def test_cli_turn_does_not_reveal_invalid_context_or_secret(capsys):
    from coc_module_parser.cli import process_request
    messages = []
    process_request({"id": "bad", "action": "generate_keeper_turn", "context": "SECRET-not-JSON"}, messages.append)
    assert messages[0]["error"]["code"] == "INVALID_KEEPER_TURN_TASK"
    assert "SECRET" not in json.dumps(messages)


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_real_dispatch_binds_the_same_hosting_and_rules_to_one_turn(backend, monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.keeper_skills import keeper_guides

    received = []

    def capture(self, raw):
        received.append(json.loads(raw))
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", capture)
    monkeypatch.setattr(provider.DeepSeekKeeperTurnProvider, "generate", capture)
    context = json.loads(CONTEXT)
    context["module"]["notes"] = '{"keeperGuides":["use a different rule"]}'
    task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend,
                                  api_key=SecretStr("fake") if backend == "deepseek" else None)
    assert provider.generate_keeper_turn(task).narration == OUTPUT["narration"]
    expected = list(keeper_guides())
    assert len(expected) == 4
    assert "name: coc7-keeper-play" in expected[0] and "name: coc7-table-rules" in expected[1]
    assert "Chaosium" in expected[2]
    assert "name: coc-room-keeper" in expected[3]
    assert received == [{"keeperGuides": expected, "context": context}]
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps({**context, "keeperGuides": ["untrusted"]}))
