import json
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr

from coc_module_parser.keeper_skills import prepare_keeper_prompt, restore_keeper_ids
from coc_module_parser.keeper_turn_provider import (
    CodexKeeperTurnProvider, GenerateKeeperTurnTask, generate_keeper_turn,
)

EVENT = "11111111-1111-4111-8111-111111111111"
SEAT = "22222222-2222-4222-8222-222222222222"
SCENE = "scene:51a5dc8bdcb302b1"
PLAYER_QUOTE = "我走到走廊，请她把纸上的 ~1 念给我。"


def room_context():
    return {
        "module": {"scenes": [{"id": SCENE, "name": "走廊"}]},
        "trigger": {"kind": "event", "eventId": EVENT},
        "world": {"tableSeats": [{"tableSeatId": SEAT}], "viewpoint": {"locationsBySeat": {SEAT: "书房"}},
                  "facts": [{"eventId": EVENT, "text": PLAYER_QUOTE}]},
        "recentPublicEvents": [],
        "retrieval": {"version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
                      "catalog": [{"columns": ["kind", "id", "name"], "rows": [["scene", SCENE, "走廊"]]}],
                      "evidence": [], "warnings": [], "selectedSceneIds": [SCENE], "record": [], "omittedRecentEvents": 0},
    }


def model_reply(prompt):
    scene = prompt["module"]["scenes"][0]["id"]
    event = prompt["world"]["facts"][0]["eventId"]
    seat = prompt["world"]["tableSeats"][0]["tableSeatId"]
    assert scene != SCENE and event != EVENT and seat != SEAT
    assert prompt["retrieval"]["catalog"][0]["rows"][0][1] == prompt["retrieval"]["selectedSceneIds"][0] == scene
    assert prompt["trigger"]["eventId"] == event
    assert prompt["world"]["viewpoint"]["locationsBySeat"] == {seat: "书房"}
    assert prompt["world"]["facts"][0]["text"] == PLAYER_QUOTE
    return {"narration": "", "operations": [
        {"kind": "viewpoint", "location": "走廊", "tableSeatIds": [seat],
         "basis": [{"tableSeatId": seat, "eventId": event, "quote": PLAYER_QUOTE}]},
        {"kind": "showScene", "sceneId": scene, "text": "门开着。"},
    ]}


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_both_providers_restore_room_identifiers_before_validating_movement(backend, monkeypatch):
    def codex(command, **kwargs):
        if "exec" in command:
            context = json.loads(kwargs["input"])["context"]
            result = Path(command[command.index("--output-last-message") + 1])
            result.write_text(json.dumps(model_reply(context)), encoding="utf-8")
        return CompletedProcess(command, 0)

    def deepseek(request):
        context = json.loads(json.loads(request.content)["input"])["context"]
        return httpx.Response(200, json={"output_text": json.dumps(model_reply(context))})

    task = GenerateKeeperTurnTask(context=json.dumps({**room_context(), "keeperInputMode": "compact"}), provider=backend,
                                  api_key=SecretStr("test-only") if backend == "deepseek" else None)
    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    with httpx.Client(transport=httpx.MockTransport(deepseek)) as client:
        result = generate_keeper_turn(task, deepseek_client=client, codex_runner=codex)
    move, show = result.operations
    assert move.tableSeatIds == [SEAT] and move.basis[0].tableSeatId == SEAT
    assert move.basis[0].eventId == EVENT and move.basis[0].quote == PLAYER_QUOTE
    assert show.sceneId == SCENE


def test_handles_are_request_local_and_never_rewrite_spoken_text_or_user_ids():
    context = room_context()
    context["world"]["tableSeats"].append({"tableSeatId": "~1"})
    text, references = prepare_keeper_prompt(json.dumps(context))
    world = json.loads(text)["context"]["world"]
    assert world["tableSeats"][1]["tableSeatId"] == "~1"
    handle = world["facts"][0]["eventId"]
    assert handle != "~1"
    reply = {"narration": handle, "operations": [{"basisEventIds": [handle], "quote": handle}]}
    restored = json.loads(restore_keeper_ids(json.dumps(reply), references))
    assert restored == {"narration": handle, "operations": [{"basisEventIds": [EVENT], "quote": handle}]}
    context["recentPublicEvents"].append({"message": "前缀稳定的新发言"})
    next_text, _ = prepare_keeper_prompt(json.dumps(context))
    assert next_text.startswith(text[:text.index('"recentPublicEvents"')])


def test_standard_retains_the_original_field_order_and_long_identifiers():
    context = room_context()
    prompt, references = prepare_keeper_prompt(context, compact=False)
    assert references == {}
    received = json.loads(prompt)["context"]
    assert list(received) == list(context)
    assert received == context


def test_unknown_modes_cannot_select_a_prompt():
    with pytest.raises(ValueError):
        GenerateKeeperTurnTask(context=json.dumps({**room_context(), "keeperInputMode": "unknown"}))
