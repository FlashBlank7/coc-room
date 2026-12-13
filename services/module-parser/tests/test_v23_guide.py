"""S02：全书分批、严格单批合同与失败续跑的离线回归。"""

import json
import re
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from coc_module_parser.client import InvalidStructureError, ProviderResponseError
from coc_module_parser.keeper_guide_batches import INPUT_LIMIT, generate_guide_batches
from coc_module_parser.keeper_guide_provider import (
    CodexKeeperGuideProvider, DeepSeekKeeperGuideProvider, GenerateKeeperGuideTaskV1,
    KeeperGuideAggregate, KeeperPreparation, generate_keeper_guide, keeper_guide_output_schema,
)


def note(text="保留本幕事实。", quote=None):
    return {"title": "主持依据", "text": text, "kind": "source" if quote else "advice",
            "sources": [quote] if quote else []}


def module(count=121, long_source=True):
    # 特殊字符同时覆盖 Python 字元计数、JSON 转义与末尾证据。
    text = "前文\\\"😀。" * 60_000 + "尾声：幕后人必须归还银钥匙。" if long_source else "幕后人必须归还银钥匙。"
    return {"title": "全书回归", "sourceDocuments": [{"id": "source-original"}],
            "sources": [{"sourceId": "source-original", "text": text}],
            "scenes": [{"id": f"scene-{index}", "name": f"第{index}幕", "npcIds": [f"npc-{index}"],
                        "sourceRefs": [{"sourceId": "source-original", "excerpt": "幕后人必须归还银钥匙。"}]}
                       for index in range(count)],
            "npcs": [{"id": f"npc-{index}", "name": f"人物{index}"} for index in range(count)],
            "blueprint": {"chapters": [{"id": f"chapter-{index}", "label": f"完整蓝图{index}"}
                                       for index in range(count)]}}


def output_for(payload):
    stage = payload.get("workflowStage")
    if stage == "extract":
        sources = payload.get("sources", [])
        quote = {"sourceId": sources[-1]["sourceId"], "excerpt": sources[-1]["text"][-20:]} if sources else None
        return {"facts": [{"id": "fact-1", "category": "truth", "sceneIds": [],
                           "note": note(quote["excerpt"] if quote else "结构资料。", quote)}]}
    evidence = payload.get("workflowEvidence", {}).get("facts", [])
    current = next((fact["note"] for fact in reversed(evidence) if fact["note"]["sources"]),
                   evidence[-1]["note"] if evidence else note())
    if payload.get("guideEvidenceCoverage"):
        current = {**current, "text": re.sub(r"【[^】]+】", "", current["text"])}
    if stage == "plan":
        return {"scenes": [{"sceneId": scene["id"], "purpose": "推进调查。", "factIds": [],
                            "alternativeRoutes": current} for scene in payload.get("scenes", [])]}
    if stage == "review":
        return {"checks": [{"factId": fact["id"], "verdict": "covered", "reason": "已检查。"}
                           for fact in evidence], "findings": []}
    return {"preparation": {"truth": current, "hook": current, "essentials": [current],
             "playerBriefing": current, "timeline": [], "endings": [], "publicClues": [],
             "cast": [{"npcId": value, "notes": [current]} for value in payload.get("preparationCastIds", [])],
             "scenes": [{"sceneId": scene["id"], "purpose": current, "openingDraft": "可见现场。",
                          "actions": [], "exits": [], "pitfalls": []} for scene in payload.get("scenes", [])]}}


def test_large_book_keeps_source_tail_blueprint_and_every_scene_and_npc():
    original = module()
    calls, progress = [], []

    def once(raw):
        assert len(raw) <= INPUT_LIMIT
        payload = json.loads(raw)
        calls.append(payload)
        return output_for(payload)

    digest = json.dumps(original, ensure_ascii=False)
    assert len(digest) > INPUT_LIMIT
    assert GenerateKeeperGuideTaskV1(provider="codex", digest=digest).digest == digest
    result = generate_guide_batches(digest, once, on_progress=progress.append)
    assert isinstance(result, KeeperGuideAggregate)
    assert [scene.sceneId for scene in result.preparation.scenes] == [scene["id"] for scene in original["scenes"]]
    assert [npc.npcId for npc in result.preparation.cast] == [npc["id"] for npc in original["npcs"]]
    assert "尾声" in result.preparation.truth.sources[0].excerpt
    assert result.preparation.truth.sources[0].excerpt in original["sources"][0]["text"]
    extracts = [payload for payload in calls if payload.get("workflowStage") == "extract"]
    source_parts = [source["text"] for payload in extracts for source in payload.get("sources", [])]
    # 拼回完整全文，重叠部分之外的任何缺字、顺序错乱都会使这个断言失败。
    text, end = original["sources"][0]["text"], 0
    for index, part in enumerate(source_parts):
        start = index * 8_000
        assert part == text[start:start + len(part)]
        assert start <= end
        end = start + len(part)
    assert end == len(text)
    assert any("尾声" in fact["note"]["text"] for payload in calls
               for fact in payload.get("workflowEvidence", {}).get("facts", []))
    blueprint = [chapter for payload in extracts for chapter in payload.get("blueprint", {}).get("chapters", [])]
    assert blueprint == original["blueprint"]["chapters"]
    assert all(len(payload.get("scenes", [])) <= 100 for payload in calls)
    assert [event["fraction"] for event in progress] == sorted(event["fraction"] for event in progress)
    assert progress[-1]["fraction"] == 1
    assert all(event["fraction"] < 1 for event in progress[:-1])
    assert all(0 <= event["completedBatches"] <= event["batchCount"] for event in progress)


def test_single_batch_schema_stays_bounded_and_strict():
    # Codex 传输 schema 会移除不支持的 maxItems，Pydantic 单批模型仍强制数量。
    schema = KeeperPreparation.model_json_schema()
    assert schema["properties"]["scenes"]["maxItems"] == 100
    assert schema["properties"]["cast"]["maxItems"] == 100
    valid = output_for({"scenes": [{"id": f"scene-{index}"} for index in range(101)]})["preparation"]
    with pytest.raises(ValidationError):
        KeeperPreparation.model_validate(valid)
    valid["scenes"] = []
    valid["truth"]["text"] = 4
    with pytest.raises(ValidationError):
        KeeperPreparation.model_validate(valid)


def test_checkpoint_resumes_completed_batches_and_rejects_changed_input():
    digest = json.dumps(module(105, False), ensure_ascii=False)
    checkpoint, progress, calls = {}, [], []
    should_fail = True

    def once(raw):
        nonlocal should_fail
        payload = json.loads(raw)
        calls.append(raw)
        if len(calls) == 4 and should_fail:
            raise ProviderResponseError("offline failure")
        return output_for(payload)

    with pytest.raises(ProviderResponseError):
        generate_guide_batches(digest, once, checkpoint=checkpoint, on_progress=progress.append)
    assert checkpoint["batches"]
    assert all(event["fraction"] < 1 for event in progress)
    successful = set(checkpoint["batches"])
    before = len(calls)
    should_fail = False
    result = generate_guide_batches(digest, once, checkpoint=checkpoint, on_progress=progress.append)
    assert len(result.preparation.scenes) == 105
    assert any(event["status"] == "reused" for event in progress)
    assert len(calls) - before < len(calls[:before]) + 14
    assert successful <= checkpoint["batches"].keys()
    with pytest.raises(InvalidStructureError, match="different input"):
        generate_guide_batches(digest + " ", once, checkpoint=checkpoint)


@pytest.mark.parametrize("provider", ["deepseek", "codex", "task"])
def test_all_public_python_entrypoints_batch_large_books(provider, monkeypatch):
    digest = json.dumps(module(102, True), ensure_ascii=False)
    calls, progress = [], []

    def handle(request):
        payload = json.loads(json.loads(request.content)["input"])
        calls.append(payload)
        return httpx.Response(200, json={"output_text": json.dumps(output_for(payload))})

    def runner(command, **options):
        if "exec" in command:
            payload = json.loads(options["input"])
            calls.append(payload)
            Path(command[command.index("--output-last-message") + 1]).write_text(
                json.dumps(output_for(payload)), encoding="utf-8")
        return CompletedProcess(command, 0)

    monkeypatch.setattr(CodexKeeperGuideProvider, "_resolve_executable", lambda self: "codex")
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        if provider == "deepseek":
            result = DeepSeekKeeperGuideProvider(SecretStr("offline-only"), client=client).generate(digest, on_progress=progress.append)
        elif provider == "codex":
            result = CodexKeeperGuideProvider(runner=runner).generate_guide(digest, on_progress=progress.append)
        else:
            result = generate_keeper_guide(GenerateKeeperGuideTaskV1(provider="deepseek", api_key="offline-only", digest=digest),
                                           deepseek_client=client, on_progress=progress.append).guide
    assert len(result.preparation.scenes) == len(result.preparation.cast) == 102
    assert len(calls) > 1
    assert progress[-1]["fraction"] == 1


def test_invalid_batch_retries_locally_and_does_not_cache_missing_scene():
    digest = json.dumps(module(101, False), ensure_ascii=False)
    checkpoint, calls = {}, []

    def once(raw):
        payload = json.loads(raw)
        calls.append(payload)
        value = output_for(payload)
        if payload.get("workflowStage") != "extract":
            value["preparation"]["scenes"] = []
        return value

    with pytest.raises(InvalidStructureError, match="requested scene"):
        generate_guide_batches(digest, once, checkpoint=checkpoint)
    assert calls[-1]["outputRetry"] is True
    assert all("preparation" not in value for value in checkpoint["batches"].values())


@pytest.mark.parametrize("stage", ["extract", "plan", "review"])
def test_large_workflow_stages_preserve_their_typed_outputs(stage):
    original = module(105, False)
    original["workflowStage"] = stage
    if stage in {"plan", "review"}:
        original["workflowEvidence"] = {"facts": [{"id": f"fact-{index}", "category": "truth", "sceneIds": [],
                                                   "note": note()} for index in range(305)]}
    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), lambda raw: output_for(json.loads(raw)))
    assert len(result.facts if stage == "extract" else result.scenes if stage == "plan" else result.checks) >= (1 if stage == "extract" else 105 if stage == "plan" else 305)


def test_fabricated_quote_fails_without_claiming_completion():
    progress = []

    def once(raw):
        value = output_for(json.loads(raw))
        if "facts" in value:
            value["facts"][0]["note"] = note("伪造。", {"sourceId": "source-original", "excerpt": "原文根本没有这一句"})
        return value

    original = module(101, False)
    # 错误的实体摘录不能给缺席于已知全文的引文背书。
    original["scenes"][0]["sourceRefs"][0]["excerpt"] = "原文根本没有这一句"
    with pytest.raises(InvalidStructureError, match="original evidence"):
        generate_guide_batches(json.dumps(original, ensure_ascii=False), once, on_progress=progress.append)
    assert all(event["fraction"] < 1 for event in progress)


def test_review_and_patch_map_local_candidate_indices_back_to_the_whole_book():
    original = module(105, False)
    original["workflowEvidence"] = {"facts": [{"id": "fact-existing", "category": "truth", "sceneIds": [], "note": note()}]}
    original["candidate"] = output_for({"scenes": original["scenes"],
                                        "preparationCastIds": [npc["id"] for npc in original["npcs"]]})
    original["workflowStage"] = "review"
    calls = []

    def review(raw):
        payload = json.loads(raw)
        calls.append(payload)
        value = output_for(payload)
        candidate_scene = payload["candidate"]["preparation"]["scenes"][0]
        value["findings"] = [{"severity": "error", "sceneIds": [candidate_scene["sceneId"]],
                              "field": "preparation.scenes[0].openingDraft", "note": note()}]
        return value

    report = generate_guide_batches(json.dumps(original, ensure_ascii=False), review)
    assert report.findings[-1].field == "preparation.scenes[104].openingDraft"
    assert len(report.checks) == 1
    assert all(len(payload["candidate"]["preparation"]["scenes"]) <= 8 for payload in calls)
    original["workflowStage"] = "patch"
    original["review"] = {"checks": [], "findings": [report.findings[-1].model_dump(mode="json")]}
    calls.clear()

    def patch(raw):
        payload = json.loads(raw)
        calls.append(payload)
        assert payload["review"]["findings"][0]["field"] == "preparation.scenes[0].openingDraft"
        return {"edits": [{"op": "replace", "path": "/scenes/0/openingDraft", "value": "修复尾幕。"}]}

    edits = generate_guide_batches(json.dumps(original, ensure_ascii=False), patch)
    assert edits.edits[0].path == "/scenes/104/openingDraft"
    assert len(calls) == 1


def test_repair_keeps_existing_fact_ids_and_scene_publications_keep_empty_cast():
    original = module(105, False)
    original["workflowStage"] = "repair"
    original["workflowEvidence"] = {"facts": [{"id": "fact-keep-id", "category": "truth", "sceneIds": [], "note": note()}]}
    original["preparationScope"] = "scene-publications"
    calls = []

    def once(raw):
        payload = json.loads(raw)
        calls.append(payload)
        assert payload["workflowEvidence"]["facts"][0]["id"] == "fact-keep-id"
        assert payload["preparationCastIds"] == []
        return output_for(payload)

    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), once)
    assert len(result.preparation.scenes) == 105
    assert result.preparation.cast == []
    assert all(payload["workflowStage"] == "repair" for payload in calls)


def test_deeply_nested_long_prose_is_not_overwritten_during_extraction():
    original = module(101, False)
    long_text = "".join(f"第{index}条细节。" for index in range(40_000))
    original["blueprint"] = {"background": {"hiddenTruth": long_text}}
    original["workflowStage"] = "extract"
    calls = []

    def once(raw):
        payload = json.loads(raw)
        calls.append(payload)
        return output_for(payload)

    generate_guide_batches(json.dumps(original, ensure_ascii=False), once)
    parts = [payload["blueprint"]["background"]["hiddenTruth"] for payload in calls if "blueprint" in payload]
    assert parts
    for index, part in enumerate(parts):
        assert part == long_text[index * 8_000:index * 8_000 + len(part)]
    assert parts[-1].endswith("第39999条细节。")


def test_checkpoint_cannot_be_reused_after_provider_model_changes():
    digest = json.dumps(module(101, False), ensure_ascii=False)
    checkpoint = {}
    once = lambda raw: output_for(json.loads(raw))
    generate_guide_batches(digest, once, checkpoint=checkpoint, identity="codex:first")
    with pytest.raises(InvalidStructureError, match="different input"):
        generate_guide_batches(digest, once, checkpoint=checkpoint, identity="codex:second")


@pytest.mark.parametrize("stage", [None, "plan"])
@pytest.mark.parametrize("count, chars", [(8, 70_000), (1, 400_000)])
def test_actual_serialized_size_drives_scene_batches_and_oversized_single_scene_compaction(stage, count, chars):
    original = module(count, False)
    for index, scene in enumerate(original["scenes"]):
        scene["description"] = f"第{index}幕" + "完整场景。" * (chars // 5) + f"场景尾证据{index}"
    original["blueprint"] = {"worldBlueprint": "完整世界蓝图。" * 60_000 + "世界蓝图尾证据"}
    if stage:
        original["workflowStage"] = stage
    calls, progress = [], []

    def once(raw):
        assert len(raw) < INPUT_LIMIT
        payload = json.loads(raw)
        calls.append(payload)
        return output_for(payload)

    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), once, on_progress=progress.append)
    assert len(result.scenes if stage == "plan" else result.preparation.scenes) == count
    extract_data = json.dumps([payload for payload in calls if payload.get("workflowStage") == "extract"], ensure_ascii=False)
    assert "世界蓝图尾证据" in extract_data
    assert all(f"场景尾证据{index}" in extract_data for index in range(count))
    writes = [payload for payload in calls if payload.get("workflowStage") != "extract"]
    assert len(writes) > 1 if count > 1 else any(payload.get("guideCompactedFields") for payload in writes)
    assert progress[-1]["fraction"] == 1


def test_v2_checks_and_v1_suggested_checks_are_both_valid_references():
    original = module(101, False)
    original["checks"] = [{"id": "check-v2"}]
    original["suggestedChecks"] = [{"id": "check-v1"}]
    for scene in original["scenes"]:
        scene["suggestedCheckIds"] = ["check-v1", "check-v2"]

    def once(raw):
        payload = json.loads(raw)
        value = output_for(payload)
        if "preparation" in value:
            assert [check["id"] for check in payload["checks"]] == ["check-v2"]
            for scene in value["preparation"]["scenes"]:
                scene["actions"] = [{"intent": "调查", "response": note(), "checkId": key}
                                    for key in ("check-v1", "check-v2")]
        return value

    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), once)
    assert {action.checkId for action in result.preparation.scenes[-1].actions} == {"check-v1", "check-v2"}


@pytest.mark.parametrize("field,value", [("scenes", None), ("npcs", "wrong"), ("workflowEvidence", [])])
def test_malformed_digest_collections_are_rejected_before_any_call(field, value):
    original = module(101, False)
    original[field] = value
    with pytest.raises(InvalidStructureError):
        generate_guide_batches(json.dumps(original), lambda raw: pytest.fail("invalid input reached provider"))


def test_tail_batch_global_essentials_timeline_and_endings_are_merged_once_in_order():
    original = module(105, False)

    def once(raw):
        payload = json.loads(raw)
        value = output_for(payload)
        if "preparation" in value:
            marker = payload["scenes"][-1]["id"]
            for key in ("essentials", "timeline", "endings"):
                value["preparation"][key] = [note("全书共同条件。"), note(f"{key}-{marker}")]
        return value

    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), once)
    for key, limit in (("essentials", 12), ("timeline", 50), ("endings", 20)):
        notes = getattr(result.preparation, key)
        # 合页后仍能按原顺序找回全部十五条，不能为了过协议而只保留前十二条。
        text = "\n".join(item.text for item in notes)
        assert text.startswith("全书共同条件。") and text.count("全书共同条件。") == 1
        assert re.findall(fr"{key}-scene-(\d+)", text) == [str(i) for i in range(7, 105, 8)] + ["104"]
        assert notes[-1].text == f"{key}-scene-104"
        assert len(notes) == min(15, limit)


@pytest.mark.parametrize("stage", ["draft", "plan"])
def test_global_fact_ledger_over_300k_is_paged_without_losing_fact_ids_or_tail(stage):
    original = module(9, False)
    original["workflowStage"] = stage
    original["workflowEvidence"] = {"facts": [{"id": f"fact-{index}", "category": "truth", "sceneIds": [],
                                               "note": note(f"独立条件{index}。" + "共同背景文字。" * 150)}
                                              for index in range(300)]}
    assert len(json.dumps(original["workflowEvidence"], ensure_ascii=False)) > INPUT_LIMIT
    calls, progress = [], []

    def once(raw):
        assert len(raw) < INPUT_LIMIT
        payload = json.loads(raw)
        calls.append(payload)
        if payload.get("guideEvidenceSummary"):
            text = "\n".join(f"【{fact['id']}】{fact['note']['text'].split('。')[0]}。"
                             for fact in payload["workflowEvidence"]["facts"])
            return {"facts": [{"id": "condensed", "category": "truth", "sceneIds": [], "note": note(text)}]}
        return output_for(payload)

    result = generate_guide_batches(json.dumps(original, ensure_ascii=False), once, on_progress=progress.append)
    expected = {fact["id"] for fact in original["workflowEvidence"]["facts"]}
    if stage == "draft":
        summaries = [payload for payload in calls if payload.get("guideEvidenceSummary")]
        assert len(summaries) > 1
        assert {fact["id"] for payload in summaries for fact in payload["workflowEvidence"]["facts"]} == expected
        assert "【fact-299】" not in result.preparation.truth.text
        assert "独立条件299" in result.preparation.truth.text
        assert any("guideEvidenceCoverage" in payload for payload in calls if payload.get("workflowStage") == "draft")
    else:
        assert not any(payload.get("guideEvidenceSummary") for payload in calls)
        assert all(set(scene.factIds) == expected for scene in result.scenes)
        assert "独立条件299" in result.scenes[-1].alternativeRoutes.text
    assert [event["fraction"] for event in progress] == sorted(event["fraction"] for event in progress)
    assert progress[-1]["fraction"] == 1


def test_summary_missing_fact_marker_is_retried_locally_and_never_completes():
    original = module(1, False)
    original["workflowStage"] = "draft"
    original["workflowEvidence"] = {"facts": [{"id": f"fact-{index}", "category": "truth", "sceneIds": [],
                                               "note": note("完整独立条件。" * 150)} for index in range(300)]}
    calls, progress = [], []

    def once(raw):
        payload = json.loads(raw)
        calls.append(payload)
        assert payload.get("guideEvidenceSummary")
        return {"facts": [{"id": "bad-summary", "category": "truth", "sceneIds": [], "note": note("遗漏了事实编号。")}]}

    with pytest.raises(InvalidStructureError, match="coverage marker"):
        generate_guide_batches(json.dumps(original, ensure_ascii=False), once, on_progress=progress.append)
    assert len(calls) == 2
    assert calls[-1]["outputRetry"] is True
    assert all(event["fraction"] < 1 for event in progress)
