"""场景行动超量只折叠主持资料，不放宽合同或丢弃条件。"""

import json
from copy import deepcopy
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_guide_batches import _Run
from coc_module_parser.keeper_guide_provider import (
    CodexKeeperGuideProvider, DeepSeekKeeperGuideProvider, KeeperGuideOutputV1, _parse_keeper_guide_output,
)


def note(text="原文条件。", kind="source"):
    return {"title": "主持依据", "text": text, "kind": kind,
            "sources": [{"sourceId": "source-1", "excerpt": "原文条件。"}] if kind == "source" else []}


def output(count=15):
    return {"preparation": {"truth": note(), "hook": note(), "essentials": [note()],
        "playerBriefing": note("安全简介。", "advice"), "cast": [], "timeline": [], "endings": [],
        "publicClues": [], "scenes": [{"sceneId": "scene-1", "purpose": note(),
            "openingDraft": "可见现场。", "publicEntities": [], "actions": [
                {"intent": f"行动{index}", "response": note(f"秘密条件{index}。"), "checkId": f"check-{index}"}
                for index in range(count)], "exits": [], "pitfalls": []}]}}


def digest():
    return json.dumps({"scenes": [{"id": "scene-1"}], "npcs": [], "preparationCastIds": [],
        "sources": [{"sourceId": "source-1", "text": "原文条件。"}],
        "checks": [{"id": f"check-{index}"} for index in range(40)]})


def assert_preserved(result, count=15):
    scene = result.preparation.scenes[0]
    assert len(scene.actions) == 12
    keeper_text = json.dumps([action.model_dump() for action in scene.actions] +
                             [item.model_dump() for item in scene.pitfalls + scene.exits], ensure_ascii=False)
    for index in range(count):
        assert f"行动{index}" in keeper_text
        assert f"秘密条件{index}。" in keeper_text
        assert f"check-{index}" in keeper_text
    assert scene.openingDraft == "可见现场。"
    assert scene.publicEntities == []
    assert result.preparation.playerBriefing.text == "安全简介。"


def test_parser_folds_overflow_without_mutating_raw_or_weakening_schema():
    raw = output()
    before = deepcopy(raw)
    assert_preserved(_parse_keeper_guide_output(json.dumps(raw), "offline"))
    assert raw == before
    assert KeeperGuideOutputV1.model_json_schema()["$defs"]["GuideScene"]["properties"]["actions"]["maxItems"] == 12


@pytest.mark.parametrize("provider", ["deepseek", "codex", "batch"])
@pytest.mark.parametrize("stage", [None, "draft", "repair"])
def test_actual_provider_paths_fold_and_checkpoint_overflow(provider, stage, monkeypatch):
    calls = []
    checkpoint = {}
    payload = json.loads(digest())
    if stage is not None:
        payload["workflowStage"] = stage
    provider_input = json.dumps(payload)

    def handle(request):
        assert "at most 10 concise actions" in json.loads(request.content)["instructions"]
        calls.append(request)
        return httpx.Response(200, json={"output_text": json.dumps(output())})

    def runner(command, **options):
        if "exec" in command:
            assert any("at most 10 concise actions" in arg for arg in command)
            calls.append(command)
            Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(output()), encoding="utf-8")
        return CompletedProcess(command, 0)

    monkeypatch.setattr(CodexKeeperGuideProvider, "_resolve_executable", lambda self: "codex")
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        if provider == "deepseek":
            generate = DeepSeekKeeperGuideProvider(SecretStr("offline-only"), client=client).generate
        elif provider == "codex":
            generate = CodexKeeperGuideProvider(runner=runner).generate_guide
        else:
            def once(raw):
                calls.append(raw)
                return output()
            run = _Run(payload, once, None, checkpoint)
            generate = lambda raw, **kwargs: run.call(json.loads(raw), 1, 1)
        if provider == "batch":
            assert_preserved(generate(provider_input, checkpoint=checkpoint))
            assert len(calls) == 1
        assert_preserved(generate(provider_input, checkpoint=checkpoint))
        assert len(calls) == 1


@pytest.mark.parametrize("change", ["type", "extra", "check", "quote", "kind", "length"])
def test_invalid_overflow_still_fails(change):
    raw = output()
    tail = raw["preparation"]["scenes"][0]["actions"][-1]
    if change == "type":
        tail["intent"] = 123
    elif change == "extra":
        tail["unexpected"] = True
    elif change == "check":
        tail["checkId"] = "check-unknown"
    elif change == "quote":
        tail["response"]["sources"][0]["excerpt"] = "伪造引文。"
    elif change == "kind":
        tail["response"]["kind"] = "made-up"
    else:
        tail["response"]["text"] = "x" * 8_001
    with pytest.raises(InvalidStructureError):
        _Run(json.loads(digest()), lambda _: raw, None, {}).call(json.loads(digest()), 1, 1)


def test_mixed_note_kinds_and_full_last_action_keep_evidence_separate():
    raw = output(16)
    actions = raw["preparation"]["scenes"][0]["actions"]
    actions[11]["response"]["text"] = "长" * 8_000
    actions[12]["response"] = note("秘密条件12。", "advice")
    actions[13]["response"] = note("秘密条件13。", "uncertain")
    result = _Run(json.loads(digest()), lambda _: raw, None, {}).call(json.loads(digest()), 1, 1)
    scene = result.preparation.scenes[0]
    assert len(scene.actions) == 12
    kinds = {item.kind for item in scene.pitfalls + scene.exits}
    assert {"advice", "uncertain", "source"} <= kinds
    assert scene.actions[11].response.text == "长" * 8_000
    assert any(item.sources for item in scene.pitfalls + scene.exits if item.kind == "source")


@pytest.mark.parametrize("count", [0, 10, 12])
def test_within_schema_limit_is_unchanged(count):
    raw = output(count)
    parsed = _parse_keeper_guide_output(json.dumps(raw), "offline")
    assert parsed.preparation.model_dump(exclude_defaults=True) == KeeperGuideOutputV1.model_validate(raw).preparation.model_dump(exclude_defaults=True)


def test_full_length_overflow_is_paged_without_losing_unicode_or_reference():
    raw = output(13)
    tail = raw["preparation"]["scenes"][0]["actions"][-1]
    tail["intent"] = "调查😀" * 100
    tail["response"]["text"] = "😀" * 4_000
    result = _Run(json.loads(digest()), lambda _: raw, None, {}).call(json.loads(digest()), 1, 1)
    scene = result.preparation.scenes[0]
    text = "".join(item.text for item in scene.pitfalls + scene.exits)
    assert tail["intent"] in text
    assert "check-12" in text
    assert tail["response"]["text"] in text
    assert all(len(item.text.encode("utf-16-le")) <= 16_000 for item in scene.pitfalls + scene.exits)


def test_no_space_for_lossless_fold_is_rejected_without_changing_input():
    raw = output(13)
    scene = raw["preparation"]["scenes"][0]
    scene["actions"][11]["response"]["text"] = "长" * 8_000
    scene["pitfalls"] = [note("满" * 8_000) for _ in range(8)]
    scene["exits"] = [note("满" * 8_000) for _ in range(12)]
    before = deepcopy(raw)
    with pytest.raises(InvalidStructureError, match="lossless scene-note capacity"):
        _parse_keeper_guide_output(json.dumps(raw), "offline")
    assert raw == before
