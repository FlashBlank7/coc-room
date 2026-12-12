"""将真实检定台账编入请求，只允许引用本轮可用的行动与地点。

模型负责选项取舍，既有骰点和动作权限仍以本地记录为准。"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from . import capability_binding, settlement_evidence
from ..client import EmptyResponseError, ProviderResponseError, TruncatedResponseError, _codex_environment
from ..economy_cli import game_cli_command
from ..keeper_check_ledger import prepare_roll_view
from ..keeper_turn_provider import GenerateKeeperTurnTask, KeeperTurnOutput, _KeeperMeasurement
from ..table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV


def build_economy_request(context: dict | str) -> capability_binding.EconomyRequestV2:
    return prepare_roll_view(settlement_evidence.build_economy_request(context))


def decision_schema(request: capability_binding.EconomyRequestV2) -> dict:
    schema = capability_binding.economy_output_schema()
    fields = schema["properties"]
    # 只替换行动和地点字段的 schema，避免改到其他字段共享的字符串定义。
    fields["actions"]["items"]["properties"]["ref"] = {"type": "string", "enum": list(request.bindings)}
    fields["speech"]["items"]["properties"]["at"] = {"type": "string", "enum": list(request.locations)}
    return schema


def generate_economy_keeper_turn(task: GenerateKeeperTurnTask, *, codex_runner: Any = None,
                                request_id: str | None = None, **kwargs) -> KeeperTurnOutput:
    if task.provider != "codex":
        raise ProviderResponseError("This experiment uses Codex.", retryable=False)
    directory = os.environ.get(KEEPER_METRICS_DIRECTORY_ENV)
    usage = _KeeperMeasurement(directory, task, request_id) if directory else None
    failure = None
    try:
        request = build_economy_request(task.context)
        if usage:
            usage.record.update(keeper_input_mode="economy-v4-candidate", economy_selection=request.diagnostics,
                                request_utf8_bytes=len(request.prompt.encode()), requested_reasoning_effort="low")
        provider = capability_binding.EconomyCodexProviderV2(model=task.model or "gpt-6.2-sol")
        with tempfile.TemporaryDirectory(prefix="coc-room-economy-v4-") as directory_name:
            workdir = Path(directory_name)
            schema_file, output = workdir / "schema.json", workdir / "result.json"
            schema_file.write_text(capability_binding._dump(decision_schema(request)), encoding="utf-8")
            command = provider._command(provider._resolve_executable(), schema_path=schema_file, result_path=output, workdir=workdir)
            for index, arg in enumerate(command):
                if arg.startswith("developer_instructions="):
                    command[index] = "developer_instructions=" + json.dumps(settlement_evidence.INSTRUCTIONS)
            command[2:2] = ["--json"]
            settings = {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}
            try:
                result = (codex_runner or subprocess.run)(game_cli_command(command, workdir), input=request.prompt,
                    cwd=workdir, env=_codex_environment(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    text=True, encoding="utf-8", errors="replace", timeout=provider.timeout_seconds, check=False, **settings)
            except subprocess.TimeoutExpired as exc:
                if usage:
                    usage.codex_events(exc.stdout)
                raise ProviderResponseError("Keeper timed out", code="CODEX_TIMEOUT") from exc
            except OSError as exc:
                raise ProviderResponseError("Keeper could not start", code="CODEX_EXEC_FAILED", retryable=False) from exc
            if usage:
                usage.codex_events(result.stdout)
            if result.returncode:
                raise ProviderResponseError("Keeper execution failed", code="CODEX_EXEC_FAILED", retryable=False)
            if not output.is_file():
                raise EmptyResponseError("Keeper did not return a decision")
            if output.stat().st_size > 100_000:
                raise TruncatedResponseError("Keeper response exceeds the supported size")
            return settlement_evidence.bind_economy_output(output.read_text(encoding="utf-8"), request)
    except BaseException as exc:
        failure = exc
        raise
    finally:
        if usage:
            usage.finish(failure)
