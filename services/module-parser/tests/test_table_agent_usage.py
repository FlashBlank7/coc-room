"""Seat identity and native receipts across the actual npc-reply sidecar route."""
import json
import subprocess
from pathlib import Path

import httpx
import pytest

from coc_module_parser import cli, npc_provider as npc
from coc_module_parser.client import ProviderResponseError
from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask, generate_keeper_turn


def task(seat="player-a", **extra):
    identity = {"roomId": "room-a", "seatId": seat, "tableSeatId": f"table-{seat}",
                "assignmentId": f"assignment-{seat}", "agentId": f"room-a:{seat}"}
    return npc.GenerateNpcReplyTaskV1.model_validate({"provider": "codex",
        "npcCard": {"id": "table-investigator", "name": "Investigator"},
        "pins": [{"id": "known-table", "title": "Visible context", "content": json.dumps({
            "identity": identity, "actor": {"seatId": seat}, "messages": [{"text": f"PRIVATE_{seat}"}]})}],
        "messages": [{"id": "turn", "role": "human", "content": "One attempted action"}], **extra})


def runner(events, *, fail=False, timeout=False, capture=None):
    def run(command, **kwargs):
        if "exec" not in command:
            return subprocess.CompletedProcess(command, 0)
        assert "--json" in command and kwargs["stdout"] == subprocess.PIPE
        for config in ("skills.bundled.enabled=false", "skills.include_instructions=false", "project_doc_max_bytes=0"):
            assert config in command
        for feature in ("memories", "hooks", "multi_agent_v2"):
            assert command[command.index(feature)-1] == "--disable"
        assert npc.TABLE_INVESTIGATOR_INSTRUCTIONS in " ".join(command)
        assert "keeperGuides" not in kwargs["input"]
        if capture is not None:
            capture.append((command, kwargs["input"], str(kwargs["cwd"])))
        raw = "\n".join(json.dumps(event) for event in events)
        if timeout:
            raise subprocess.TimeoutExpired(command, 1, output=raw.encode())
        Path(command[command.index("--output-last-message")+1]).write_text(
            json.dumps({"spokenText": "I wait.", "stageDirection": None, "emotion": None}), encoding="utf-8")
        return subprocess.CompletedProcess(command, 1 if fail else 0, stdout=raw)
    return run


def test_native_npc_cli_request_identity_separate_seat_memory_and_usage(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    events = [{"type": "thread.started", "thread_id": "native-thread-a"},
              {"type": "item.completed", "item": {"id": "m", "type": "agent_message", "text": "PRIVATE_REPLY"}},
              {"type": "turn.completed", "usage": {"input_tokens": 51, "cached_input_tokens": 20, "output_tokens": 7}}]
    capture = []
    original = npc.generate_npc_reply
    monkeypatch.setattr(cli, "generate_npc_reply", lambda t, **kw: original(t, codex_runner=runner(events, capture=capture), **kw))
    for seat in ("player-a", "player-b"):
        emitted = []
        cli.process_request({"id": f"request-{seat}", "action": "generate_npc_reply", **task(seat).model_dump(by_alias=True)}, emitted.append)
        assert emitted[-1]["type"] == "result"
    records = [json.loads(line) for line in (tmp_path / "npc-calls.jsonl").read_text().splitlines()]
    assert [r["request_id"] for r in records] == ["request-player-a", "request-player-b"]
    assert [r["seat_id"] for r in records] == ["player-a", "player-b"]
    assert len({r["agent_id"] for r in records}) == 2
    assert len({entry[2] for entry in capture}) == 2
    assert "PRIVATE_player-b" not in capture[0][1] and "PRIVATE_player-a" not in capture[1][1]
    for r in records:
        assert r["scope"] == "table_investigator" and r["role"] == "investigator"
        assert r["input_tokens"] == 51 and r["output_tokens"] == 7 and r["cached_input_tokens"] == 20
        assert r["native_thread_id"] == "native-thread-a" and r["session_mode"] == "ephemeral-event-reconstruction"
        assert r["native_tool_completed_events"] == 0 and r["native_item_counts"] == {"agent_message": 1}
    assert "PRIVATE" not in (tmp_path / "npc-calls.jsonl").read_text()


@pytest.mark.parametrize("timeout", [False, True])
def test_failed_npc_calls_keep_observed_counts_without_story(tmp_path, monkeypatch, timeout):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    events = [{"type": "turn.completed", "usage": {"input_tokens": 12, "output_tokens": 5}},
              {"type": "error", "message": "PRIVATE_ERROR"}]
    with pytest.raises(ProviderResponseError):
        npc.generate_npc_reply(task(), codex_runner=runner(events, fail=True, timeout=timeout), request_id="failed")
    record = json.loads((tmp_path / "npc-calls.jsonl").read_text())
    assert record["status"] == "error" and record["input_tokens"] == 12
    assert record["error_code"] == ("CODEX_TIMEOUT" if timeout else "CODEX_EXEC_FAILED")
    assert "PRIVATE" not in (tmp_path / "npc-calls.jsonl").read_text()


def test_npc_deepseek_native_usage_and_unknown_tool_reporting(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    body = {"output_text": json.dumps({"spokenText": "I wait."}), "usage": {"input_tokens": 30, "output_tokens": 9}}
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=body))) as client:
        npc.generate_npc_reply(task(provider="deepseek", apiKey="PRIVATE_KEY"), deepseek_client=client)
    record = json.loads((tmp_path / "npc-calls.jsonl").read_text())
    assert record["usage_source"] == "deepseek.responses.usage" and record["input_tokens"] == 30
    assert record["native_tool_completed_events"] is None


def test_keeper_identity_is_in_receipt_and_reserved_role_validates(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    context = {"module": {}, "world": {}, "recentPublicEvents": [], "trigger": {}, "tableRole": {
        "mode": "multiplayer", "displayName": "Keeper", "seatId": "kp", "roomId": "room-a",
        "agentId": "room-a:kp", "tableSeatId": "table-kp", "assignmentId": "assignment-kp"}}
    def run(command, **kwargs):
        if "exec" in command:
            assert "keeperGuides" in kwargs["input"]
            Path(command[command.index("--output-last-message")+1]).write_text('{"narration":"Wait.","operations":[]}', encoding="utf-8")
        return subprocess.CompletedProcess(command, 0, stdout="")
    generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context)), codex_runner=run, request_id="kp-request")
    r = json.loads((tmp_path / "keeper-calls.jsonl").read_text())
    assert r["seat_id"] == "kp" and r["agent_id"] == "room-a:kp" and r["role"] == "keeper"
    assert r["native_tool_reporting"] is None


def test_native_tool_counts_do_not_count_messages_or_retain_tool_arguments(tmp_path, monkeypatch):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    events = [{"type": "item.started", "item": {"type": "mcp_tool_call", "arguments": "PRIVATE_ARGS"}},
              {"type": "item.completed", "item": {"type": "mcp_tool_call", "result": "PRIVATE_RESULT"}},
              {"type": "item.completed", "item": {"type": "command_execution", "command": "PRIVATE_COMMAND"}},
              {"type": "item.completed", "item": {"type": "agent_message", "text": "PRIVATE_TEXT"}}]
    npc.generate_npc_reply(task(), codex_runner=runner(events))
    r = json.loads((tmp_path / "npc-calls.jsonl").read_text())
    assert r["native_tool_started_events"] == 1 and r["native_tool_completed_events"] == 2
    assert "PRIVATE" not in (tmp_path / "npc-calls.jsonl").read_text()


@pytest.mark.parametrize("events", [
    [{"type": "turn.completed", "usage": {"input_tokens": 10}}],
    [{"type": "item.completed", "item": {"type": "PRIVATE_NEW_TYPE", "text": "PRIVATE_ARGS"}}],
])
def test_absent_or_unknown_item_reporting_cannot_prove_zero_tools(tmp_path, monkeypatch, events):
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    npc.generate_npc_reply(task(), codex_runner=runner(events))
    r = json.loads((tmp_path / "npc-calls.jsonl").read_text())
    assert r["native_tool_completed_events"] is None
    assert "PRIVATE" not in (tmp_path / "npc-calls.jsonl").read_text()
