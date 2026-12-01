from __future__ import annotations

import json
import subprocess
from pathlib import Path

import httpx
import pytest

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.npc_provider import GenerateNpcReplyTaskV1, generate_npc_reply


@pytest.mark.parametrize("provider", ["codex", "deepseek"])
@pytest.mark.parametrize("investigator", [False, True])
@pytest.mark.parametrize("direction", ["我留在门外，试着观察呼吸。", " \n ", 42, "动" * 2_001], ids=["visible-action", "blank", "wrong-type", "oversized"])
def test_only_explicit_table_investigator_accepts_action_only_reply(
    provider: str, investigator: bool, direction: object,
) -> None:
    reply = {"spokenText": "", "stageDirection": direction, "emotion": None}
    schemas: list[dict] = []

    def runner(command: list[str], **_options: object) -> subprocess.CompletedProcess[str]:
        if command[1:] == ["login", "status"]:
            return subprocess.CompletedProcess(command, 0)
        schemas.append(json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8")))
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(reply, ensure_ascii=False), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)

    def handler(request: httpx.Request) -> httpx.Response:
        schemas.append(json.loads(request.content)["text"]["format"]["schema"])
        return httpx.Response(200, json={"status": "completed", "output_text": json.dumps(reply, ensure_ascii=False)})

    task = GenerateNpcReplyTaskV1.model_validate({
        "provider": provider, "apiKey": "test-key" if provider == "deepseek" else None,
        "npcCard": {"id": "table-investigator" if investigator else "ordinary-npc", "name": "陈雨"},
        "pins": [], "messages": [{"id": "turn", "role": "human", "content": "本席行动。"}],
    })
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        if investigator and direction == "我留在门外，试着观察呼吸。":
            result = generate_npc_reply(task, deepseek_client=client, codex_runner=runner)
            # The sidecar serializes a nullable handoff field for investigators.
            assert result.model_dump(mode="json", by_alias=True)["reply"] == {**reply, "sleep": None}
        else:
            with pytest.raises(InvalidStructureError):
                generate_npc_reply(task, deepseek_client=client, codex_runner=runner)
    assert set(schemas[0]["properties"]) == {"spokenText", "stageDirection", "emotion"}
    assert schemas[0]["required"] == ["spokenText", "stageDirection", "emotion"]
