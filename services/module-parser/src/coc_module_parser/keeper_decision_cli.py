"""Run a role's strict decision schema once, and account for that exact invocation."""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path

from .client import EmptyResponseError, ProviderResponseError, TruncatedResponseError, _codex_environment
from .economy_cli import game_cli_command
from .npc_provider import CodexNpcReplyProvider


def execute_decision(model, schema, instructions, prompt, usage, runner=None) -> str:
    adapter = CodexNpcReplyProvider(model=model)
    with tempfile.TemporaryDirectory(prefix="coc-room-decision-") as temporary:
        workdir = Path(temporary)
        definition, output = workdir / "format.json", workdir / "reply.json"
        definition.write_text(json.dumps(schema, ensure_ascii=False), encoding="utf-8")
        command = adapter._command(adapter._resolve_executable(), schema_path=definition, result_path=output, workdir=workdir)
        command = ["developer_instructions=" + json.dumps(instructions) if arg.startswith("developer_instructions=") else arg for arg in command]
        command.insert(2, "--json")
        try:
            done = (runner or subprocess.run)(game_cli_command(command, workdir), input=prompt, cwd=workdir,
                env=_codex_environment(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8",
                errors="replace", timeout=adapter.timeout_seconds, check=False,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except subprocess.TimeoutExpired as exc:
            if usage:
                usage.codex_events(exc.stdout)
            raise ProviderResponseError("Keeper timed out", code="CODEX_TIMEOUT") from exc
        except OSError as exc:
            raise ProviderResponseError("Keeper could not start", code="CODEX_EXEC_FAILED", retryable=False) from exc
        if usage:
            usage.codex_events(done.stdout)
        if done.returncode:
            raise ProviderResponseError("Keeper exited before delivering a decision", code="CODEX_EXEC_FAILED", retryable=False)
        if not output.is_file():
            raise EmptyResponseError("Keeper did not return a decision")
        if output.stat().st_size > 100_000:
            raise TruncatedResponseError("Keeper response exceeds the supported size")
        return output.read_text(encoding="utf-8")
