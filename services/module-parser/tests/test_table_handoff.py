import json
from uuid import uuid4

import pytest
import httpx
from pydantic import SecretStr, ValidationError

from coc_module_parser.keeper_turn_provider import KeeperTurnOutput, keeper_turn_output_schema, parse_keeper_turn_output
from coc_module_parser.npc_context import NpcContextSelectionV1
from coc_module_parser.client import InvalidStructureError
from coc_module_parser.npc_provider import GenerateNpcReplyTaskV1, NpcReplyRunResultV1, _parse_npc_reply_output, generate_npc_reply, npc_provider_output_schema


def test_optional_single_keeper_handoff_and_legacy_output():
    assert KeeperTurnOutput(narration="旧版回应", operations=[]).next is None
    for next_hint in [
        {"kind": "seat", "tableSeatId": "human-seat", "quote": "周文，你怎么看？"},
        {"kind": "action", "eventId": str(uuid4())},
    ]:
        turn = parse_keeper_turn_output(json.dumps({"narration": "周文，你怎么看？", "operations": [], "next": next_hint}))
        assert turn.model_dump()["next"] == next_hint
    with pytest.raises(ValidationError):
        KeeperTurnOutput(narration="回应", operations=[], next=[{"kind": "seat", "tableSeatId": "other", "quote": "提到他"}])
    schema = keeper_turn_output_schema()
    assert "next" in schema["properties"]


def test_investigator_sleep_survives_result_serialization_without_changing_npc_schema():
    sleep = {"plan": "留在老人身边等周文问完", "basis": {"eventId": str(uuid4()), "quote": "老人坐在桌边。"}}
    reply = _parse_npc_reply_output(json.dumps({"spokenText": "我留在老人旁边。", "sleep": sleep}), "mock", investigator=True)
    result = NpcReplyRunResultV1(provider="codex", model="mock", reply=reply, selection=NpcContextSelectionV1(
        available_message_count=1, selected_message_count=1, omitted_message_count=0, message_char_count=10, truncated_newest_message=False))
    assert result.model_dump(mode="json", by_alias=True)["reply"]["sleep"] == sleep
    assert "sleep" in npc_provider_output_schema(investigator=True, handoff=True)["properties"]
    assert "sleep" not in npc_provider_output_schema(investigator=True)["properties"]
    assert "sleep" not in npc_provider_output_schema()["properties"]
    assert _parse_npc_reply_output('{"spokenText":"旧调查员回应"}', "mock", investigator=True).sleep is None


def test_fragment_compaction_preserves_next_hint():
    next_hint = {"kind": "seat", "tableSeatId": "human-seat", "quote": "周文，你怎么看？"}
    turn = parse_keeper_turn_output(json.dumps({"narration": "周文，你怎么看？", "next": next_hint,
        "operations": [{"kind": "observe", "location": "同桌", "text": "一段相同观察。"} for _ in range(21)]}))
    assert turn.next.model_dump() == next_hint
    assert len(turn.operations) == 1


def test_silent_voluntary_wait_requires_explicitly_supported_investigator_and_evidence():
    sleep = {"plan": "留在门口等周文", "basis": {"eventId": str(uuid4()), "quote": "有事就叫我。"}}
    raw = json.dumps({"spokenText": "", "stageDirection": None, "emotion": None, "sleep": sleep})
    reply = _parse_npc_reply_output(raw, "local", investigator=True, allow_silent_wait=True)
    assert reply.sleep.basis.quote == sleep["basis"]["quote"]
    for investigator, enabled in [(True, False), (False, True)]:
        with pytest.raises(InvalidStructureError):
            _parse_npc_reply_output(raw, "local", investigator=investigator, allow_silent_wait=enabled)
    with pytest.raises(InvalidStructureError):
        _parse_npc_reply_output('{"spokenText":"","sleep":null}', "local", investigator=True, allow_silent_wait=True)


@pytest.mark.parametrize("enabled", [False, True])
def test_real_provider_boundary_only_offers_sleep_for_the_opt_in_pin(enabled):
    sleep = {"plan": "等问题问完", "basis": {"eventId": str(uuid4()), "quote": "周文，你想问什么？"}}

    def handler(request):
        body = json.loads(request.content)
        assert ("sleep" in body["text"]["format"]["schema"]["properties"]) is enabled
        assert ("voluntarily add sleep" in body["instructions"]) is enabled
        reply = {"spokenText": "我在旁边等候。", **({"sleep": sleep} if enabled else {})}
        return httpx.Response(200, json={"status": "completed", "output": [{"type": "message", "status": "completed", "content": [{"type": "output_text", "text": json.dumps(reply)}]}]})

    task = GenerateNpcReplyTaskV1(provider="deepseek", api_key=SecretStr("test-only"), npcCard={"id": "table-investigator", "name": "调查员", "description": "本人席位"},
        pins=[{"id": "known-table", "title": "本席可见", "content": json.dumps({"turnHandoff": {"enabled": enabled}})}],
        messages=[{"id": "now", "role": "human", "content": "本人行动"}])
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = generate_npc_reply(task, deepseek_client=client)
    assert result.model_dump(mode="json", by_alias=True)["reply"]["sleep"] == (sleep if enabled else None)
