from __future__ import annotations

import hashlib
import io
import json

import pytest

from coc_module_parser import cli as cli_module
from coc_module_parser.cli import run_stream
from coc_module_parser.models import (
    IssueSeverity,
    LocationV1,
    ModuleMetadataV1,
    ModulePackageV1,
    NPCV1,
    ParseResultV1,
    ParseIssueV1,
    ProviderUsageV1,
    SourceDocumentV1,
)


def events(stream: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


@pytest.mark.parametrize("value", ["false", 0, 1, None, {}, []])
def test_adjudication_rejects_non_boolean_before_parse(value):
    emitted = []
    cli_module.process_request({"action": "parse_module", "source_text": "text", "mock": True,
                                "enable_ai_adjudication": value}, emitted.append)
    assert len(emitted) == 1
    assert emitted[0]["error"]["code"] == "INVALID_REQUEST"


def test_adjudication_flag_reaches_compiler_on_both_paths(monkeypatch, tmp_path, capsys):
    from coc_module_parser import v2_pipeline
    calls = []
    original = v2_pipeline.compile_module_v2

    def record(*args, **kwargs):
        calls.append(kwargs["enable_ai_adjudication"])
        return original(*args, **kwargs)

    monkeypatch.setattr(v2_pipeline, "compile_module_v2", record)
    request = {"action": "parse_module", "source_text": "NPC: Ada", "mock": True}
    for option in ({}, {"enable_ai_adjudication": False}, {"payload": {"enable_ai_adjudication": False}}):
        emitted = []
        cli_module.process_request({**request, **option}, emitted.append)
        assert emitted[-1]["type"] == "result"
        assert emitted[-1]["usage"]["calls"] == 0
    cli_module.process_request({**request, "enable_ai_adjudication": False,
                                "payload": {"enable_ai_adjudication": True}}, emitted.append)
    assert emitted[-1]["error"]["code"] == "INVALID_REQUEST"
    source = tmp_path / "source.md"
    source.write_text("NPC: Ada", encoding="utf-8")
    for opts in ([], ["--no-ai-adjudication"]):
        assert cli_module.main(["parse-v2", str(source), *opts]) == 0
        assert json.loads(capsys.readouterr().out)["schemaVersion"] == 2
    assert calls == [True, False, False, True, False]


def test_default_mode_processes_one_line_and_exits() -> None:
    requests = (
        json.dumps({"id": "one", "source_text": "# One", "mock": True})
        + "\n"
        + json.dumps({"id": "two", "source_text": "# Two", "mock": True})
        + "\n"
    )
    output = io.StringIO()
    assert run_stream(io.StringIO(requests), output) == 0
    emitted = events(output)
    assert {event["request_id"] for event in emitted} == {"one"}
    assert emitted[-1]["type"] == "result"


def test_loop_mode_processes_multiple_tasks() -> None:
    requests = "\n".join(
        json.dumps({"id": value, "type": "ping"}) for value in ("one", "two")
    )
    output = io.StringIO()
    assert run_stream(io.StringIO(requests), output, loop=True) == 0
    assert [event["request_id"] for event in events(output)] == ["one", "two"]


def test_preview_digest_is_checked_against_the_bytes_actually_parsed(tmp_path) -> None:
    path = tmp_path / "原文.md"
    text = "# 雾中车站\n地点：𠀀"
    raw = text.encode("gb18030")
    path.write_bytes(raw)
    request = {"id": "picked", "action": "parse_module", "source_path": str(path),
               "expected_source_sha256": hashlib.sha256(raw).hexdigest(), "mock": True}

    def parse():
        output = io.StringIO()
        run_stream(io.StringIO(json.dumps(request) + "\n"), output)
        return events(output)

    assert parse()[-1]["normalizedText"] == text
    path.write_text("# 新文件", encoding="utf-8")
    changed = parse()
    assert [event["type"] for event in changed] == ["progress", "error"]
    assert changed[-1]["error"]["code"] == "SOURCE_CHANGED"


def test_flat_desktop_contract_and_progress_order() -> None:
    output = io.StringIO()
    request = {
        "id": "desktop",
        "api_key": "unused-secret",
        "source_text": "# Test\n## Scene",
        "model": "ignored-in-mock",
        "mock": True,
    }
    run_stream(io.StringIO(json.dumps(request) + "\n"), output)
    emitted = events(output)
    assert emitted[-1]["type"] == "result"
    assert emitted[-1]["module"]["metadata"]["title"] == "Test"
    assert emitted[-1]["module"]["schemaVersion"] == 1
    assert emitted[-1]["module"]["revision"] == 1
    assert [event["stage"] for event in emitted if event["type"] == "progress"] == [
        "prepare",
        "normalize",
        "segment",
        "segment",
        "extract",
        "extract",
        "extract",
        "resolve_references",
        "validate",
        "summarize",
        "summarize",
    ]


def test_parse_request_accepts_bounded_generation_settings() -> None:
    config, _loaded = cli_module._parse_config(
        {
            "source_text": "# Test",
            "provider": "codex",
            "mock": True,
            "codex_timeout_seconds": 7_200,
            "codex_heartbeat_seconds": 20,
            "max_chunk_chars": 60_000,
            "chunk_overlap_chars": 800,
            "max_retries": 5,
            "max_output_tokens": 64_000,
        }
    )

    assert config.codex_timeout_seconds == 7_200
    assert config.codex_heartbeat_seconds == 20
    assert config.max_chunk_chars == 60_000
    assert config.chunk_overlap_chars == 800
    assert config.max_retries == 5
    assert config.max_output_tokens == 64_000


def test_parse_request_ignores_removed_quota_settings() -> None:
    config, _loaded = cli_module._parse_config(
        {
            "source_text": "# Test",
            "provider": "codex",
            "mock": True,
            "max_codex_attempts": 1,
            "max_codex_chunks": 1,
            "codex_probe_first_chunk": True,
        }
    )

    assert config.max_chunk_chars == 30_000
    assert config.max_retries == 3


def test_sidecar_result_preserves_observed_codex_usage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    package = ModulePackageV1(
        module_id="module:usage",
        metadata=ModuleMetadataV1(title="Usage"),
        source=SourceDocumentV1(name="usage.md", sha256="a" * 64, char_count=6),
    )

    class StubParser:
        def parse(self, config: object, *, reporter: object) -> ParseResultV1:
            del config, reporter
            return ParseResultV1(
                status="ready_for_review",
                module=package,
                extraction_attempts=2,
                provider_usage=ProviderUsageV1(
                    completed_turns=2,
                    input_tokens=1_200,
                    cached_input_tokens=200,
                    output_tokens=300,
                    reasoning_output_tokens=40,
                ),
            )

    monkeypatch.setattr(cli_module, "ModuleParser", StubParser)
    output = io.StringIO()
    run_stream(
        io.StringIO(
            json.dumps({"id": "usage", "source_text": "# Test", "mock": True})
            + "\n"
        ),
        output,
    )

    assert events(output)[-1]["usage"] == {
        "calls": 2,
        "completedTurns": 2,
        "inputTokens": 1_200,
        "cachedInputTokens": 200,
        "outputTokens": 300,
        "reasoningOutputTokens": 40,
    }


def test_real_parse_refuses_an_empty_draft_when_no_fragment_validated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    package = ModulePackageV1(
        module_id="module:empty-provider-result",
        metadata=ModuleMetadataV1(title="Empty provider result"),
        source=SourceDocumentV1(name="empty.md", sha256="a" * 64, char_count=6),
    )

    class StubParser:
        def parse(self, config: object, *, reporter: object) -> ParseResultV1:
            del config, reporter
            return ParseResultV1(
                status="needs_review",
                module=package,
                extraction_attempts=1,
                validated_fragment_count=0,
                issues=[
                    ParseIssueV1(
                        severity=IssueSeverity.ERROR,
                        code="CODEX_NETWORK_UNAVAILABLE",
                        stage="extract",
                        message="private provider detail",
                        retryable=False,
                    )
                ],
            )

    monkeypatch.setattr(cli_module, "ModuleParser", StubParser)
    output = io.StringIO()
    run_stream(
        io.StringIO(
            json.dumps({"id": "empty", "source_text": "# Test", "provider": "codex"})
            + "\n"
        ),
        output,
    )

    final = events(output)[-1]
    assert final["type"] == "error"
    assert final["error"]["code"] == "CODEX_NETWORK_UNAVAILABLE"
    assert "module" not in final
    assert "private provider detail" not in json.dumps(final, ensure_ascii=False)


def test_sidecar_result_emits_player_descriptions_in_canonical_shape(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    package = ModulePackageV1(
        module_id="module:public-copy",
        metadata=ModuleMetadataV1(title="Public copy"),
        source=SourceDocumentV1(
            name="public-copy.md", sha256="a" * 64, char_count=6
        ),
        locations=[
            LocationV1(
                id="location:hall",
                name="Hall",
                description="Keeper-only trapdoor details.",
                player_description="Faded portraits line a cold stone hall.",
            )
        ],
        npcs=[
            NPCV1(
                id="npc:host",
                name="Host",
                description="Keeper-only cult allegiance.",
                player_description="A pale host waits beside the fireplace.",
            )
        ],
    )

    class StubParser:
        def parse(self, config: object, *, reporter: object) -> ParseResultV1:
            del config, reporter
            return ParseResultV1(
                status="ready_for_review",
                module=package,
                extraction_attempts=1,
            )

    monkeypatch.setattr(cli_module, "ModuleParser", StubParser)
    output = io.StringIO()
    run_stream(
        io.StringIO(
            json.dumps({"id": "public-copy", "source_text": "# Test", "mock": True})
            + "\n"
        ),
        output,
    )
    module = events(output)[-1]["module"]

    assert module["locations"][0]["description"] == "Keeper-only trapdoor details."
    assert module["locations"][0]["playerDescription"] == (
        "Faded portraits line a cold stone hall."
    )
    assert module["npcs"][0]["description"] == "Keeper-only cult allegiance."
    assert module["npcs"][0]["playerDescription"] == (
        "A pale host waits beside the fireplace."
    )


def test_errors_never_echo_api_key() -> None:
    secret = "DO-NOT-ECHO-THIS-KEY"
    output = io.StringIO()
    request = {"id": "bad", "api_key": secret, "source_text": "", "mock": False}
    run_stream(io.StringIO(json.dumps(request) + "\n"), output)
    assert secret not in output.getvalue()
    assert events(output)[-1]["type"] == "error"
