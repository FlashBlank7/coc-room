import json
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_turn_provider import (
    CodexKeeperTurnProvider, DeepSeekKeeperTurnProvider, GenerateKeeperTurnTask,
    KEEPER_TURN_INSTRUCTIONS, keeper_turn_output_schema, parse_keeper_turn_output,
)


CONTEXT = json.dumps({"module": {"sources": [{"text": "门开着，室内无人。"}]}, "world": {}, "recentPublicEvents": [], "trigger": {"id": "start", "kind": "start"}}, ensure_ascii=False)
OUTPUT = {"narration": "门开着，里面安静得听得见你的脚步。你准备怎么办？", "operations": []}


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
        assert payload["instructions"] == KEEPER_TURN_INSTRUCTIONS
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
