"""Opt-in KP metering must preserve native counts without retaining story text."""
import json
import subprocess
from pathlib import Path

import httpx
import pytest
from pydantic import SecretStr

from coc_module_parser import keeper_turn_provider as keeper
from coc_module_parser.client import ProviderResponseError


CONTEXT = json.dumps({"module": {"private": "PRIVATE_STORY"}, "world": {},
                      "recentPublicEvents": [], "trigger": {"id": "trigger-1", "kind": "start"}})
OUTPUT = {"narration": "PRIVATE_RESPONSE", "operations": []}


@pytest.fixture
def sink(tmp_path, monkeypatch):
    monkeypatch.setenv(keeper.KEEPER_METRICS_DIRECTORY_ENV, str(tmp_path))
    return tmp_path / "keeper-calls.jsonl"


def codex_runner(events, *, returncode=0, timeout=False):
    def run(command, **kwargs):
        if "exec" not in command:
            return subprocess.CompletedProcess(command, 0)
        assert "--json" in command
        assert kwargs["stdout"] == subprocess.PIPE
        assert kwargs["stderr"] == subprocess.DEVNULL
        assert 'web_search="disabled"' in command
        for feature in ("shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "browser_use", "computer_use", "image_generation"):
            assert command[command.index(feature) - 1] == "--disable"
        raw = "\n".join(json.dumps(event) for event in events)
        if timeout:
            raise subprocess.TimeoutExpired(command, 1, output=raw.encode())
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(OUTPUT), encoding="utf-8")
        return subprocess.CompletedProcess(command, returncode, stdout=raw)
    return run


def test_codex_native_usage_request_and_public_turn_correlation(sink, monkeypatch):
    from coc_module_parser import cli
    events = [{"type": "item.completed", "item": {"text": "PRIVATE_STDOUT"}},
              {"type": "error", "message": "PRIVATE_RETRY_ERROR"},
              {"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 80, "output_tokens": 20}}]
    original = keeper.generate_keeper_turn
    monkeypatch.setattr(cli, "generate_keeper_turn", lambda task, **kwargs: original(task, codex_runner=codex_runner(events), **kwargs))
    emitted = []
    cli.process_request({"id": "public-turn-request-1", "action": "generate_keeper_turn", "context": CONTEXT}, emitted.append)
    assert emitted[0]["result"]["turn"] == OUTPUT
    record = json.loads(sink.read_text())
    assert record["request_id"] == emitted[0]["request_id"] == "public-turn-request-1"
    assert record["trigger_id"] == "trigger-1" and record["trigger_kind"] == "start"
    assert record["scope"] == "keeper_turn" and record["status"] == "ok"
    assert record["input_tokens"] == 100 and record["cached_input_tokens"] == 80
    assert record["output_tokens"] == 20 and record["reasoning_tokens"] is None
    assert record["native_error_events"] == 1 and record["native_completed_events"] == 1
    assert record["usage_source"] == "codex.exec.turn.completed"
    assert record["actual_model"] is None and record["service_tier"] is None
    assert record["elapsed_seconds"] >= 0
    assert "PRIVATE" not in sink.read_text()
    assert "call_id" not in emitted[0]["result"]["turn"]


@pytest.mark.parametrize("timeout", [False, True])
def test_codex_failures_keep_observed_usage_and_safe_errors(sink, timeout):
    events = [{"type": "turn.completed", "usage": {"input_tokens": 5, "output_tokens": 2}},
              {"type": "turn.failed", "error": {"message": "PRIVATE_SECRET"}}]
    with pytest.raises(ProviderResponseError):
        keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT),
                                    codex_runner=codex_runner(events, returncode=1, timeout=timeout), request_id="failed-1")
    record = json.loads(sink.read_text())
    assert record["status"] == "error" and record["input_tokens"] == 5
    assert record["error_code"] == ("CODEX_TIMEOUT" if timeout else "CODEX_EXEC_FAILED")
    assert record["retryable"] == timeout
    assert "PRIVATE" not in sink.read_text()


def test_retries_are_separate_calls_and_unknown_usage_stays_null(sink):
    context = json.loads(CONTEXT)
    context["correction"] = {"reason": "PRIVATE_VALIDATION"}
    for request_id, raw_context in (("first", CONTEXT), ("repair", json.dumps(context))):
        keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=raw_context),
                                    codex_runner=codex_runner([]), request_id=request_id)
    records = [json.loads(line) for line in sink.read_text().splitlines()]
    assert len(records) == 2 and records[0]["call_id"] != records[1]["call_id"]
    assert [row["correction_present"] for row in records] == [False, True]
    assert [row["request_id"] for row in records] == ["first", "repair"]
    assert all(row["trigger_id"] == "trigger-1" and row["input_tokens"] is None and row["usage_source"] is None for row in records)


def test_malformed_native_counts_are_unknown_and_untrusted_fields_are_ignored(sink):
    events = [{"type": "turn.completed", "usage": {"input_tokens": True, "cached_input_tokens": -1,
                "output_tokens": "20", "reasoning_tokens": 4, "secret": "PRIVATE_SECRET"}}]
    keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT), codex_runner=codex_runner(events))
    record = json.loads(sink.read_text())
    assert all(record[key] is None for key in ("input_tokens", "cached_input_tokens", "output_tokens"))
    assert record["reasoning_tokens"] == 4 and "PRIVATE" not in sink.read_text()


def test_multiple_completed_events_only_sum_fully_known_fields(sink):
    events = [{"type": "turn.completed", "usage": {"input_tokens": 5, "cached_input_tokens": 0, "output_tokens": 2}},
              {"type": "turn.completed", "usage": {"input_tokens": 7, "output_tokens": 3}}]
    keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT), codex_runner=codex_runner(events))
    record = json.loads(sink.read_text())
    assert record["native_completed_events"] == 2
    assert record["input_tokens"] == 12 and record["output_tokens"] == 5
    assert record["cached_input_tokens"] is None


def test_deepseek_official_response_usage(sink):
    body = {"model": "deepseek-fixture", "output_text": json.dumps(OUTPUT),
            "usage": {"input_tokens": 90, "input_tokens_details": {"cached_tokens": 30},
                      "output_tokens": 20, "output_tokens_details": {"reasoning_tokens": 4}}}
    with httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body))) as client:
        keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT, provider="deepseek", api_key=SecretStr("PRIVATE_KEY")),
                                    deepseek_client=client, request_id="deepseek-1")
    record = json.loads(sink.read_text())
    assert record["usage_source"] == "deepseek.responses.usage"
    assert [record[key] for key in ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_tokens")] == [90, 30, 20, 4]
    assert record["actual_model"] == "deepseek-fixture"
    assert "PRIVATE" not in sink.read_text()


def test_deepseek_failure_has_null_usage_and_no_credentials(sink):
    with httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(429, text="PRIVATE_KEY"))) as client:
        with pytest.raises(ProviderResponseError):
            keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT, provider="deepseek", api_key=SecretStr("PRIVATE_KEY")), deepseek_client=client)
    record = json.loads(sink.read_text())
    assert record["status"] == "error" and record["retryable"] is True
    assert record["input_tokens"] is None and "PRIVATE" not in sink.read_text()


def test_absent_opt_in_preserves_original_cli_surface(monkeypatch):
    monkeypatch.delenv(keeper.KEEPER_METRICS_DIRECTORY_ENV, raising=False)
    def runner(command, **kwargs):
        if "exec" in command:
            assert "--json" not in command and kwargs["stdout"] == subprocess.DEVNULL
            Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(OUTPUT), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)
    assert keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT), codex_runner=runner).narration == OUTPUT["narration"]


def test_relative_sink_rejected_before_provider_is_called(monkeypatch):
    monkeypatch.setenv(keeper.KEEPER_METRICS_DIRECTORY_ENV, "relative")
    with pytest.raises(ProviderResponseError, match="absolute"):
        keeper.generate_keeper_turn(keeper.GenerateKeeperTurnTask(context=CONTEXT), codex_runner=lambda *args, **kwargs: pytest.fail("must not call provider"))
