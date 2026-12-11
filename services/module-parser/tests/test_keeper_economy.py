import json
import subprocess
from copy import deepcopy
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr

from coc_module_parser.client import InvalidStructureError, ProviderResponseError
from coc_module_parser.keeper_economy import (ECONOMY_INSTRUCTIONS, build_economy_request,
    bind_economy_output, generate_economy_keeper_turn)
from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask

EVENT = "11111111-1111-4111-8111-111111111111"


def context():
    return {"module": {"name": "轨道温室", "scenes": [{"id": "airlock", "name": "气闸", "description": "气闸外有三盏灯。"}],
                       "locations": [{"id": "lab", "name": "温室", "description": "蕨叶覆盖走道。"}],
                       "npcs": [{"id": "bot", "name": "维修员", "description": "只知道温度故障。"}],
                       "sources": [{"id": "source-one", "text": "调查员由气闸开始。准备离开温室时，若冷却阀仍开着，警铃响起。维修员只知道温度故障。幸存者获得1D4理智奖励，由KP核定。"}]},
            "world": {"tableSeats": [{"tableSeatId": "table-a", "occupantSeatId": "human", "characterId": "actor", "gameRole": "investigator"}],
                      "investigators": [{"id": "actor", "name": "李", "derived": {"sanity": 45}, "allowedChecks": [{"skill": "spotHidden", "target": 55}]}],
                      "viewpoint": {"locationsBySeat": {"human": "气闸"}}, "facts": []},
            "recentPublicEvents": [], "trigger": {"id": "start", "kind": "start"}}


def proposal(request, *, kind=None, text="灯亮着。", detail="", at="气闸"):
    ref = next((ref for ref, value in request.bindings.items() if value["kind"] == kind), None)
    return json.dumps({"speech": [] if kind else [{"at": at, "text": text}],
                       "actions": [{"ref": ref, "text": text, "detail": detail}] if kind else []})


def test_generic_extractive_selection_does_not_mutate_or_require_named_module():
    value = context()
    original = deepcopy(value)
    request = build_economy_request(value)
    assert value == original
    prompt = json.loads(request.prompt)
    assert prompt["visibility"] == "keeper-only"
    assert prompt["coverage"].endswith("omitted=unknown")
    assert prompt["source"]
    for block in prompt["source"]:
        source = value["module"]["sources"][0]["text"]
        assert source[block["start"]:block["end"]] == block["text"]
    value["module"] = {"title": "雪山祠堂", "sources": [{"text": "祠堂门口的石像有积雪。如果调查员搬动石像，下面出现一条湿痕。"}]}
    other = build_economy_request(value)
    assert "祠堂" in other.prompt and "冷却阀" not in other.prompt


def test_sources_are_bounded_with_honest_omission_counts():
    value = context()
    value["originalSourceText"] = "".join(f"第{i}段无关长文。" for i in range(4000)) + "离开时若铃未响，就会触发警告。"
    request = build_economy_request(value, source_budget=1700)
    data = json.loads(request.prompt)
    assert sum(len(e["text"]) for e in data["source"]) <= 1700
    assert request.diagnostics["source_blocks_available"] > request.diagnostics["source_blocks_selected"]
    assert any("离开" in b["text"] for b in data["source"])


def test_real_target_and_skill_are_local_binding_never_model_fields():
    request = build_economy_request(context())
    output = bind_economy_output(proposal(request, kind="check", text="检查灯。", detail="hard"), request)
    op = output.operations[0]
    assert (op.characterId, op.skill, op.difficulty) == ("actor", "spotHidden", "hard")
    assert "target" not in op.model_dump()
    bad = json.loads(proposal(request, kind="check"))
    bad["actions"][0]["target"] = 99
    with pytest.raises(InvalidStructureError):
        bind_economy_output(json.dumps(bad), request)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(proposal(request, kind="check", detail="success"), request)


def test_outcome_is_unavailable_before_actual_roll_and_after_settlement():
    value = context()
    value["world"]["checkRequests"] = [{"requestId": "r", "characterId": "actor", "skillName": "spotHidden"}]
    value["world"]["checkAuthorizations"] = [{"requestId": "r", "target": 55}]
    assert not any(x["kind"] in {"check", "checkOutcome"} for x in build_economy_request(value).bindings.values())
    value["world"]["checkAuthorizations"][0].update(resolvedByEventId=EVENT, resolvedSuccess=True)
    request = build_economy_request(value)
    result = bind_economy_output(proposal(request, kind="checkOutcome"), request)
    assert result.operations[0].requestId == "r"
    value["world"]["checkOutcomes"] = [{"requestId": "r", "text": "Done"}]
    assert not any(x["kind"] == "checkOutcome" for x in build_economy_request(value).bindings.values())


def test_request_can_close_without_fabricated_roll():
    value = context()
    value["world"]["checkRequests"] = [{"requestId": "r", "characterId": "actor", "skillName": "spotHidden"}]
    request = build_economy_request(value)
    op = bind_economy_output(proposal(request, kind="closeCheck", text="直接可见。"), request).operations[0]
    assert op.outcome == "no-roll"


@pytest.mark.parametrize("message,allowed", [("我走进温室。", True), ("如果我走进温室。", False), ("我准备走进温室。", False), ("建议你走进温室。", False)])
def test_movement_requires_actual_own_speaker_declaration(message, allowed):
    value = context()
    value["trigger"] = {"kind": "event", "id": "trigger", "eventId": EVENT}
    value["recentPublicEvents"] = [{"eventId": EVENT, "type": "chat.message", "sender": {"seatId": "human", "gameRole": "investigator"}, "payload": {"message": message}}]
    request = build_economy_request(value)
    assert any(x["kind"] == "viewpoint" for x in request.bindings.values()) == allowed
    if allowed:
        op = bind_economy_output(proposal(request, kind="viewpoint"), request).operations[0]
        assert op.basis[0].quote == message and op.basis[0].tableSeatId == "table-a"
        # Merely offering movement does not make the destination occupied.
        with pytest.raises(InvalidStructureError):
            bind_economy_output(proposal(request, at="温室"), request)


def test_unscoped_split_changes_and_forged_capabilities_are_rejected():
    value = context()
    value["world"]["tableSeats"].append({"tableSeatId": "table-b", "occupantSeatId": "ai-b", "characterId": "other", "gameRole": "investigator"})
    value["world"]["viewpoint"]["locationsBySeat"]["ai-b"] = "温室"
    request = build_economy_request(value)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(proposal(request, kind="fact"), request)
    with pytest.raises(InvalidStructureError):
        bind_economy_output('{"speech":[],"actions":[{"ref":"invented","text":"SECRET","detail":""}]}', request)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(proposal(request, at="秘密地点"), request)


def test_endings_require_preexisting_fact_and_preserve_manual_rewards():
    value = context()
    assert not any(x["kind"] == "ending" for x in build_economy_request(value).bindings.values())
    value["world"]["facts"] = [{"eventId": EVENT, "text": "李已安全离开。"}]
    value["world"]["settlement"] = {"rules": [{"id": "survival", "clause": "幸存者获得1D4理智。", "requiresOutcomeEvidence": True, "outcomeContext": "成功离开后，幸存者获得1D4理智。"}], "receipts": []}
    request = build_economy_request(value)
    op = bind_economy_output(proposal(request, kind="ending", text="本次调查结束。"), request).operations[0]
    assert op.causeEventId == EVENT
    assert op.rewardReview[0].status == "unknown"
    assert "尚未结算" in op.text
    assert not any(x["kind"] == "sanityReward" for x in request.bindings.values())


def test_deepseek_receipt_and_short_protocol(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    def respond(req):
        payload = json.loads(req.content)
        assert payload["instructions"] == ECONOMY_INSTRUCTIONS
        assert "keeperGuides" not in payload["input"]
        assert payload["text"]["format"]["schema"]["additionalProperties"] is False
        assert req.headers["authorization"] == "Bearer private-test"
        return httpx.Response(200, json={"model": "deepseek", "output_text": '{"speech":[{"at":"气闸","text":"灯闪烁了一下。"}],"actions":[]}', "usage": {"input_tokens": 100, "output_tokens": 20}})
    task = GenerateKeeperTurnTask(provider="deepseek", api_key=SecretStr("private-test"), context=json.dumps(context()))
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        result = generate_economy_keeper_turn(task, client=client)
    assert result.operations[0].location == "气闸"
    receipt_text = (tmp_path / "keeper-calls.jsonl").read_text()
    receipt = json.loads(receipt_text)
    assert receipt["keeper_input_mode"] == "economy" and receipt["input_tokens"] == 100
    assert "private-test" not in receipt_text and "温室" not in receipt_text


def test_game_cli_replaces_inherited_effort_options(tmp_path):
    from coc_module_parser.economy_cli import game_cli_command

    base = ["codex", "exec", "-c", 'model_reasoning_effort="low"',
            "--config", 'model_reasoning_effort="medium"', '--config=model_reasoning_effort="high"',
            '-cmodel_reasoning_effort="high"', "--config", 'web_search="disabled"', "-"]
    command = game_cli_command(base, tmp_path)
    assert [arg for arg in command if "model_reasoning_effort" in arg] == ['model_reasoning_effort="low"']
    assert command[command.index('model_reasoning_effort="low"') - 1] == "--config"
    assert command[:4] == ["codex", "exec", "--config", 'web_search="disabled"']
    assert command[-1] == "-"


def test_codex_uses_official_cli_short_schema_and_low_reasoning(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    from coc_module_parser.keeper_economy import EconomyCodexProvider
    monkeypatch.setattr(EconomyCodexProvider, "_resolve_executable", lambda self: "codex")
    def runner(command, **kwargs):
        assert command[0:2] == ["codex", "exec"]
        assert any('model_reasoning_effort="low"' == item for item in command)
        assert any(item.startswith("model_instructions_file=") for item in command)
        assert "keeperGuides" not in kwargs["input"]
        from pathlib import Path
        schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text())
        assert set(schema["properties"]) == {"speech", "actions"}
        Path(command[command.index("--output-last-message") + 1]).write_text('{"speech":[{"at":"气闸","text":"三盏灯亮着。"}],"actions":[]}', encoding="utf-8")
        return CompletedProcess(command, 0, stdout='{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":30}}')
    result = generate_economy_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context())), codex_runner=runner)
    assert result.operations[0].text == "三盏灯亮着。"
    receipt = json.loads((tmp_path / "keeper-calls.jsonl").read_text())
    assert receipt["input_tokens"] == 120


@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(None, 180), (1, 5), (45, 45), (600, 180)])
@pytest.mark.parametrize("times_out", [False, True], ids=["success", "exec-timeout"])
def test_public_economy_keeper_bounds_exec_and_sets_one_low_effort(
    monkeypatch, requested_timeout, expected_timeout, times_out,
):
    from coc_module_parser.keeper_economy import EconomyCodexProvider
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    monkeypatch.delenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", raising=False)
    monkeypatch.setattr(EconomyCodexProvider, "_resolve_executable", lambda self: "codex")
    calls = []

    def runner(command, **options):
        calls.append(command)
        assert command[:2] == ["codex", "exec"]
        assert options["timeout"] == expected_timeout
        effort = [value for value in command if value.startswith("model_reasoning_effort=")]
        assert effort == ['model_reasoning_effort="low"']
        assert command[command.index(effort[0]) - 1] == "--config"
        if times_out:
            raise subprocess.TimeoutExpired(command, options["timeout"])
        from pathlib import Path
        Path(command[command.index("--output-last-message") + 1]).write_text(
            '{"speech":[{"at":"气闸","text":"三盏灯亮着。"}],"actions":[]}', encoding="utf-8",
        )
        return CompletedProcess(command, 0)

    value = {**context(), "keeperInputMode": "economy"}
    updates = {"timeoutSeconds": requested_timeout} if requested_timeout is not None else {}
    task = GenerateKeeperTurnTask(context=json.dumps(value), **updates)
    if times_out:
        with pytest.raises(ProviderResponseError) as caught:
            generate_keeper_turn(task, codex_runner=runner)
        assert caught.value.code == "CODEX_TIMEOUT"
        assert caught.value.retryable is True
    else:
        assert generate_keeper_turn(task, codex_runner=runner).operations[0].text == "三盏灯亮着。"
    assert len(calls) == 1


@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(45, 45), (600, 180)])
def test_economy_keeper_honors_smaller_caller_timeout_and_caps_larger_one(monkeypatch, requested_timeout, expected_timeout):
    from coc_module_parser.keeper_economy import EconomyCodexProvider

    monkeypatch.setattr(EconomyCodexProvider, "_resolve_executable", lambda self: "codex")
    calls = []

    def runner(command, **options):
        calls.append(command)
        assert options["timeout"] == expected_timeout
        effort = [value for value in command if value.startswith("model_reasoning_effort=")]
        assert effort == ['model_reasoning_effort="low"']
        assert command[command.index(effort[0]) - 1] == "--config"
        from pathlib import Path
        Path(command[command.index("--output-last-message") + 1]).write_text(
            '{"speech":[{"at":"气闸","text":"三盏灯亮着。"}],"actions":[]}', encoding="utf-8",
        )
        return CompletedProcess(command, 0)

    provider = EconomyCodexProvider(timeout_seconds=requested_timeout, runner=runner)
    assert provider.generate_economy(build_economy_request(context())).operations[0].text == "三盏灯亮着。"
    assert len(calls) == 1


@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(45, 45), (600, 180)])
def test_public_experimental_economy_keeper_bounds_exec_and_keeps_timeout_retryable(
    monkeypatch, requested_timeout, expected_timeout,
):
    from coc_module_parser.keeper_economy.capability_binding import EconomyCodexProviderV2
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    monkeypatch.setenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", "2")
    monkeypatch.setattr(EconomyCodexProviderV2, "_resolve_executable", lambda self: "codex")
    calls = []

    def runner(command, **options):
        calls.append(command)
        assert command[:2] == ["codex", "exec"]
        assert options["timeout"] == expected_timeout
        effort = [value for value in command if value.startswith("model_reasoning_effort=")]
        assert effort == ['model_reasoning_effort="low"']
        assert command[command.index(effort[0]) - 1] == "--config"
        raise subprocess.TimeoutExpired(command, options["timeout"])

    value = {**context(), "keeperInputMode": "economy"}
    task = GenerateKeeperTurnTask(context=json.dumps(value), timeout_seconds=requested_timeout)
    with pytest.raises(ProviderResponseError) as caught:
        generate_keeper_turn(task, codex_runner=runner)
    assert caught.value.code == "CODEX_TIMEOUT"
    assert caught.value.retryable is True
    assert len(calls) == 1
