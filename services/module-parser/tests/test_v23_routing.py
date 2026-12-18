"""用脱敏双栏样本、原 PDF（本机可用时）及严格协议回读验证 V2.3。"""
from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path

import pytest

from coc_module_parser import cli
from coc_module_parser.client import CodexCliExtractor
from coc_module_parser.inputs import LoadedSource, PDFPageMetadata, load_source_path, load_source_text
from coc_module_parser.v2_models import validate_row
from coc_module_parser.v2_pipeline import compile_module_v2
from coc_module_parser.v23_routing import SESSION_ZERO, STAMP
from test_v2_pipeline import parse_with_compiled_protocol

ROLES = ["公寓管理人", "书店主人", "爱八卦的邻居", "生意关系人", "硬汉/贵妇", "巡警"]


def _pdf(pages):
    # 每页仍用真实加载器的标记与偏移格式，扫描页没有可用数字文本。
    text, info = "", []
    for page, body in pages.items():
        marker = f"<!-- coc-room-pdf-page:{page} -->\n\n"
        start = len(text)
        text += marker + body
        scan = body.isdecimal()
        info.append(PDFPageMetadata(page, "scanned" if scan else "digital", len(body), start, len(text),
                                    start + len(marker), len(text), scan, "pending" if scan else "not_needed"))
        text += "\n\n"
    return LoadedSource(text.strip(), "sample.pdf", hashlib.sha256(text.encode()).hexdigest(),
                        "text/markdown", "application/pdf", tuple(info))


def test_six_scans_and_private_backstories_with_bounded_vision(monkeypatch):
    pages = {7: "本書提供六名預設調查員。\n" + "\n".join("角色扮演準則：扮演" + role for role in ROLES),
             8: "NPC：梅太太\n準備開始\n請玩家挑選角色紙。\n守密人須知：密封提示不要朗讀。",
             9: "開幕場景\n調查員來到公寓門前。"}
    for i, role in enumerate(ROLES):
        pages[21 + 2 * i] = str(21 + 2 * i)
        pages[22 + 2 * i] = f"個人背景\n角色扮演準則：私人目标{i}"
    loaded = _pdf(pages)
    batches = []

    def render(path, numbers):
        batches.append(numbers)
        return tuple({"pageNumber": n, "byteLength": 2, "width": 200, "height": 300, "sha256": "a" * 64}
                     for n in numbers)

    class Vision:
        def extract_pdf_visual_pages(self, images, *, progress):
            progress("waiting", {})
            return tuple({"pageNumber": img["pageNumber"], "visualDescription": "调查员卡表格",
                          "visibleText": f"職業：{ROLES[i]}\nSTR {60+i} 30 12\n技能：偵察 {40+i}%"}
                         for img in images for i in [(img["pageNumber"] - 21) // 2])

        def take_last_usage(self):
            return {"input_tokens": 80, "output_tokens": 15}

    monkeypatch.setattr(cli, "render_pdf_path_selection", render)
    events = []
    enriched, visual, usage, calls = cli._read_visual_batches(
        loaded, "sample.pdf", tuple(range(21, 32, 2)), Vision(), cli._V2Progress(lambda *args: events.append(args)))
    assert batches == [[21, 23, 25, 27], [29, 31]]
    assert calls == 2 and len(visual) == 6 and usage == {"input_tokens": 160, "output_tokens": 30}
    assert events[-1][3]["batchCompleted"] == 2
    package = compile_module_v2(enriched, keeper_guide=True)
    assert [s["name"] for s in package["scenes"]] == ["開幕場景"]
    assert [npc["trueName"] for npc in package["npcs"]] == ["梅太太"]
    assert "請玩家挑選" in str(package["extensions"][SESSION_ZERO]["kpPacingNotes"])
    assert len(package["pregenCharacters"]) == 6
    by_pid = {p["passageId"]: p["pageNumber"] for p in package["passages"]}
    for card in package["pregenCharacters"]:
        i = ROLES.index(card["name"])
        assert {7, 21 + i * 2, 22 + i * 2} <= {by_pid[a["passageId"]] for a in card["anchors"]}
        assert card["characteristics"] == {"str": 60 + i}
        assert card["skills"] == {"侦查": 40 + i}
        assert f"私人目标{i}" in card["secretHook"] and not card["publicBackstory"]
    assert not package["diagnostics"]["ambiguousAliases"]
    parse_with_compiled_protocol(package, normalized_text=enriched.text)


def test_installed_pdf_offline_card_evidence_and_curtain():
    # 私有原件不随仓库分发，CI 仍运行上面的等价页面结构样本。
    path = Path(__file__).resolve().parents[3] / "local-modules/死去的房客-繁體中文.pdf"
    if not path.exists():
        pytest.skip("本机没有私有 PDF")
    loaded = load_source_path(path)
    package = compile_module_v2(loaded, source_path=path)
    page = {p["passageId"]: p["pageNumber"] for p in package["passages"]}
    assert package["scenes"][0]["name"] == "開幕場景"
    assert page[package["scenes"][0]["anchors"][0]["passageId"]] == 9
    assert all(page[s["anchors"][0]["passageId"]] < 21 for s in package["scenes"])
    assert set(n["trueName"] for n in package["npcs"]) == {
        "洛蕾塔-馬-香克斯", "斯科蓋拉家族", "小湯米", "馬德拉太太", "詹姆斯-加德納"}
    assert sorted(c["name"] for c in package["pregenCharacters"]) == sorted(ROLES)
    for card in package["pregenCharacters"]:
        i = ROLES.index(card["name"])
        assert {page[a["passageId"]] for a in card["anchors"]} == {7, 21 + i * 2, 22 + i * 2}
        assert "角色扮演準則" in card["secretHook"]
        assert not card["characteristics"] and not card["skills"]
    assert not package["diagnostics"]["ambiguousAliases"]
    notes = "\n".join(note["content"] for note in package["keeperNotes"])
    assert "準備開始" in notes and "角色紙" in notes and "90分鐘" in notes
    assert package["extensions"][SESSION_ZERO]["eraSetting"].startswith("1931")
    assert package["extensions"][STAMP]["sourceKind"] == "pdf"
    assert any("21、23、25、27、29、31 页的预设卡数值未读全" in w for w in package["diagnostics"]["warnings"])
    parse_with_compiled_protocol(package, normalized_text=loaded.text)


def test_mixed_setup_preserves_actual_arrival_and_utf16_evidence():
    source = load_source_text("# 準備開始\n先分發角色紙。調查員抵達😀旅館。\n\n# 战斗\n地点：加德納的房間")
    package = compile_module_v2(source, keeper_guide=True)
    opening, battle = package["scenes"]
    assert opening["name"] == "开幕场景"
    assert battle["name"] == "战斗"
    anchor = opening["anchors"][0]
    raw = source.text.encode("utf-16-le")
    assert raw[2 * anchor["utf16Start"]:2 * anchor["utf16End"]].decode("utf-16-le") == "調查員抵達😀旅館。"
    assert "調查員抵達" not in str(package["keeperNotes"])
    assert package["keeperGuide"]["clueTrail"][0]["sceneId"] == opening["id"]
    parse_with_compiled_protocol(package, normalized_text=source.text)


def test_entry_fields_are_sparse_and_private_material_stays_private():
    source = load_source_text("时代背景：1920年代\n公示信息：受邀参加展览\n车卡要求：购点460；推荐技能：偵察、聆聽；力量上限80\n"
                              "调查员动机：帮朋友寻人\n内容预警：密闭空间、黑暗\n带团建议：秘密只给主持人\n"
                              "开幕场景\n调查员抵达美术馆。")
    package = compile_module_v2(source)
    setup = package["extensions"][SESSION_ZERO]
    assert setup["publicPitch"] == "受邀参加展览" and setup["eraSetting"] == "1920年代"
    assert setup["charCreationRules"]["pointBuyBudget"] == 460
    assert setup["charCreationRules"]["attributeCaps"] == {"力量": 80}
    assert setup["charCreationRules"]["recommendedSkills"] == ["侦查", "聆听"]
    assert setup["investigatorHooks"][0]["summary"] == "帮朋友寻人"
    assert setup["contentWarnings"] == ["密闭空间", "黑暗"]
    assert "秘密" in setup["kpPacingNotes"][0]
    assert "秘密" not in str({k: v for k, v in setup.items() if k != "kpPacingNotes"})
    for note in package["keeperNotes"]:
        validate_row("keeperNotes", note)
    plain = compile_module_v2(load_source_text("# 候车室\n你们抵达车站。"))
    assert SESSION_ZERO not in plain["extensions"]
    stamp = plain["extensions"][STAMP]
    assert stamp["parserEngineVersion"] == "v2.3.0" and stamp["sourceKind"] == "text"
    assert datetime.fromisoformat(stamp["parsedAt"]).utcoffset().total_seconds() == 0
    parse_with_compiled_protocol(package, normalized_text=source.text)


def test_pregen_duplicate_npc_removed_without_dropping_real_namesake_or_scene():
    class Provider:
        def extract_ontology(self, window):
            a, b = window.passage_ids[-2:]
            return {"scenes": [{"name": "调查", "npcIds": ["fake", "real"], "passageIds": [b]}],
                    "pregenCharacters": [{"name": "書店主人", "rawId": "card", "passageIds": [a]}],
                    "npcs": [{"trueName": "书店主人", "rawId": "fake", "passageIds": [a]},
                             {"trueName": "书店主人", "rawId": "real", "passageIds": [b]}]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(load_source_text("书店主人是玩家。\n\n同名的书店主人是另一人。"), Provider())
    [npc], [scene] = package["npcs"], package["scenes"]
    assert scene["npcIds"] == [npc["id"]]
    assert scene["name"] == "调查"
    assert not any(package["diagnostics"].values())
    assert len(package["pregenCharacters"]) == 1


def test_role_fragments_share_one_card_and_private_bio_never_becomes_a_pitch():
    class Provider:
        def extract_ontology(self, window):
            result = {"setupCandidates": [], "pregenCharacters": []}
            for block, text in window.blocks:
                pid = block["passageId"]
                if "開幕" in text:
                    result["scenes"] = [{"passageIds": [pid], "npcIds": ["硬漢", "貴婦"], "name": "開幕"}]
                elif "STR" in text:
                    result["items"] = [{"passageIds": [pid], "trueName": "名片", "rawId": "business-card"}]
                    result["pregenCharacters"].append({"name": "硬汉", "rawId": "pc1", "passageIds": [pid],
                        "initialItemIds": ["business-card"], "characteristics": {"力量": 70, "體質": 55}})
                elif "真实身份" in text:
                    result["pregenCharacters"].append({"name": "貴婦", "rawId": "pc2", "passageIds": [pid],
                                                       "publicBackstory": "真实身份"})
                    result["setupCandidates"].append({"kind": "pitch", "content": "真实身份", "passageIds": [pid]})
                elif "名冊" in text:
                    result["pregenCharacters"].append({"name": "硬漢／貴婦", "rawId": "directory",
                                                       "publicBackstory": "旅客", "passageIds": [pid]})
            return result

        def extract_mechanics(self, window, catalog):
            return {}

    loaded = _pdf({7: "本書提供一名預設調查員。名冊", 9: "開幕場景", 29: "職業：硬漢／貴婦\nSTR 70 CON 55",
                   30: "個人背景：真实身份"})
    package = compile_module_v2(loaded, Provider())
    [card] = package["pregenCharacters"]
    assert card["characteristics"] == {"str": 70, "con": 55}
    assert card["initialItemIds"] == [package["items"][0]["id"]]
    assert card["publicBackstory"] == "旅客" and "真实身份" in card["secretHook"]
    assert package["scenes"][0]["npcIds"] == []
    assert "真实身份" not in str(package["extensions"].get(SESSION_ZERO))
    assert not package["diagnostics"]["quarantinedItems"]


def test_cli_large_guide_is_complete_before_the_final_progress_event(monkeypatch):
    from coc_module_parser.keeper_guide_provider import CodexKeeperGuideProvider
    from test_v23_guide import module, output_for

    monkeypatch.setattr(CodexKeeperGuideProvider, "_generate_once", lambda self, raw: output_for(json.loads(raw)))
    events = []
    cli.process_request({"action": "generate_keeper_guide", "provider": "codex",
                         "digest": json.dumps(module(121), ensure_ascii=False)}, events.append)
    assert events[-1]["type"] == "result"
    guide = events[-1]["result"]["guide"]["preparation"]
    assert len(guide["scenes"]) == len(guide["cast"]) == 121
    details = [e["details"] for e in events[:-1]]
    assert all(e["fraction"] == e["details"]["fraction"] and e["stageLabel"] for e in events[:-1])
    fractions = [event["fraction"] for event in details]
    assert fractions == sorted(fractions) and fractions[-1] == 1 and fractions[-2] < 1
    assert all(e["elapsedMs"] >= 0 and 0 <= e["batchCompleted"] <= e["batchTotal"] for e in details)


def test_small_guide_preserves_legacy_single_response_and_accepts_progress_opt_in(monkeypatch):
    from coc_module_parser.keeper_guide_provider import CodexKeeperGuideProvider, KeeperGuideOutputV1
    from test_v23_guide import module, output_for

    monkeypatch.setattr(CodexKeeperGuideProvider, "_generate_once",
                        lambda self, raw: KeeperGuideOutputV1.model_validate(output_for(json.loads(raw))))
    request = {"action": "generate_keeper_guide", "provider": "codex", "id": "small",
               "digest": json.dumps(module(2, False))}
    events = []
    cli.process_request(request, events.append)
    assert [e["type"] for e in events] == ["result"]
    events.clear()
    cli.process_request({**request, "stream_progress": True}, events.append)
    assert [e["type"] for e in events] == ["progress", "progress", "result"]
    assert [e["fraction"] for e in events[:-1]] == [0, 1]
    events.clear()
    cli.process_request({**request, "stream_progress": "true"}, events.append)
    assert [e["type"] for e in events] == ["error"]


def test_missing_scan_numbers_do_not_gain_invented_scores_from_roster():
    class Provider:
        def extract_ontology(self, window):
            return {"pregenCharacters": [
                {"name": "巡警", "passageIds": [block["passageId"]], "characteristics": {"STR": 50},
                 "skills": {"聆聽": 50}}
                for block, text in window.blocks if "提供" in text]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(_pdf({7: "本書提供一名預設調查員。", 9: "開幕場景", 31: "31",
                                      32: "你是聯邦山的巡警。\n個人背景"}), Provider())
    [card] = package["pregenCharacters"]
    assert not card["characteristics"] and not card["skills"]
    assert any("31 页的预设卡数值未读全" in warning for warning in package["diagnostics"]["warnings"])


def test_vision_does_not_mix_another_render_into_a_previously_loaded_source(monkeypatch):
    from dataclasses import replace
    from coc_module_parser.client import InvalidStructureError

    loaded = _pdf({21: "21"})
    loaded = replace(loaded, pdf_pages=(replace(loaded.pdf_pages[0], render_sha256="a" * 64),))
    monkeypatch.setattr(cli, "render_pdf_path_selection", lambda *_: [{"pageNumber": 21, "sha256": "b" * 64}])
    with pytest.raises(InvalidStructureError, match="扫描页在解析期间发生变化"):
        cli._read_visual_batches(loaded, "card.pdf", (21,), object())


def test_large_offline_guide_keeps_the_last_scene_and_its_cast():
    source = load_source_text("\n\n".join(f"# 第{i}站\nNPC：旅客{i}" for i in range(101)))
    package = compile_module_v2(source, keeper_guide=True)
    trail = package["keeperGuide"]["clueTrail"]
    assert len(trail) == len(package["scenes"]) == len(package["npcs"]) == 101
    assert [step["sceneId"] for step in trail] == [scene["id"] for scene in package["scenes"]]
    assert package["scenes"][-1]["npcIds"] == [next(n["id"] for n in package["npcs"] if n["trueName"] == "旅客100")]
    parse_with_compiled_protocol(package, normalized_text=source.text)


def test_setup_topics_and_ending_branches_keep_original_evidence():
    class Provider:
        def extract_ontology(self, window):
            a, b, c = window.passage_ids[:3]
            return {"setupCandidates": [
                {"kind": "pacing", "content": "午夜前安排马车抵达，然后出发。", "passageIds": [a]},
                {"kind": "keeper", "content": "次日中午再检查病情。", "passageIds": [b]},
                {"kind": "keeper", "title": "车站接应", "content": "等待调查员。", "passageIds": [c]},
            ]}

        def extract_mechanics(self, window, catalog):
            a, b, c = window.passage_ids[3:]
            base = {"title": "HE：归家", "condition": {"kind": "flag", "key": "escaped", "equals": True},
                    "publicOutcomeDraft": "调查员回到家中。", "keeperEpilogueNotes": "", "passageIds": [a]}
            return {"endings": [
                {**base, "id": "first"},
                {**base, "id": "copy", "title": "he : 归家", "passageIds": [b], "keeperEpilogueNotes": "保留日记。"},
                {**base, "id": "other", "condition": {"kind": "day_range", "minDay": 2}},
                {**base, "id": "reward", "sanRewardFormula": "1d6"},
                {**base, "id": "branch", "publicOutcomeDraft": "调查员永远留在镇上。"},
                {**base, "id": "bad", "title": "BE：归家", "passageIds": [c]},
            ]}

    source = _pdf({3: "车站。", 5: "在走廊", 8: "在花园", 9: "回家。", 10: "日记。", 11: "留在镇上。"})
    pkg = compile_module_v2(source, Provider(), keeper_guide=True)
    assert [n["title"] for n in pkg["keeperNotes"]] == ["午夜前安排马车抵达", "次日中午再检查病情", "车站接应"]
    assert len(pkg["endings"]) == len(pkg["keeperGuide"]["endings"]) == 5
    assert len(pkg["endings"][0]["anchors"]) == 2
    assert pkg["endings"][0]["keeperEpilogueNotes"] == "保留日记。"
    parse_with_compiled_protocol(pkg, normalized_text=source.text)


@pytest.mark.parametrize("public_outcome", ["调查员终于回到家中。", ""], ids=["public-text", "no-public-text"])
def test_ending_guide_outcome_never_uses_private_epilogue(public_outcome):
    private_epilogue = "幕后主使仍在暗中监视调查员，勿向玩家透露。"

    class Provider:
        def extract_ontology(self, window):
            return {}

        def extract_mechanics(self, window, catalog):
            return {"endings": [{
                "id": "home", "title": "归家",
                "condition": {"kind": "flag", "key": "escaped", "equals": True},
                "publicOutcomeDraft": public_outcome, "keeperEpilogueNotes": private_epilogue,
                "passageIds": [window.passage_ids[0]],
            }]}

    source = load_source_text("调查员终于回到家中。幕后主使仍在暗中监视调查员，勿向玩家透露。")
    package = compile_module_v2(source, Provider(), keeper_guide=True)
    [ending] = package["endings"]
    assert ending["publicOutcomeDraft"] == public_outcome
    assert ending["keeperEpilogueNotes"] == private_epilogue
    [guide_ending] = package["keeperGuide"]["endings"]
    assert guide_ending["outcome"] == public_outcome
    assert private_epilogue not in guide_ending["outcome"]
    parse_with_compiled_protocol(package, normalized_text=source.text)


def test_incomplete_quotes_are_not_rules_but_short_reminders_survive():
    source = load_source_text("🚪前厅。\n\n地点。医学成功的话莫蒂会在第二天中午醒来。但他也\n\n"
                              "年了，经常为了研究长时间离开学校外出探险。\n\n，第三天离开。\n\n第二天中午车夫从旅馆出发。")
    pkg = compile_module_v2(source, keeper_guide=True)
    [rule] = pkg["sentinelRules"]
    assert rule["summary"] == "第二天中午车夫从旅馆出发。"
    assert rule["title"] != rule["summary"]
    assert len(pkg["keeperGuide"]["timeline"]) == 1
    assert len(pkg["passages"]) == 5
    anchor = rule["anchors"][0]
    assert source.text.encode("utf-16-le")[anchor["utf16Start"]*2:anchor["utf16End"]*2].decode("utf-16-le") == rule["summary"]
    parse_with_compiled_protocol(pkg, normalized_text=source.text)


def test_typed_setup_and_ambiguity_context_do_not_change_original_names():
    class Provider:
        def extract_ontology(self, window):
            a, b, c = window.passage_ids
            return {"setupCandidates": [{"kind": "pacing", "passageIds": [a], "content": "分发卡片。"},
                                        {"kind": "creation", "passageIds": [a], "content": "车卡",
                                         "charCreationRules": {"pointBuyBudget": True}}],
                    "scenes": [{"name": "教学", "passageIds": [a]}, {"name": "门厅", "passageIds": [b]}],
                    "npcs": [{"rawId": str(i), "trueName": "老陈", "passageIds": [pid]} for i, pid in enumerate([b, c])]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(_pdf({3: "发卡。", 5: "在走廊", 8: "在花园"}), Provider())
    assert [s["name"] for s in package["scenes"]] == ["门厅"]
    assert "charCreationRules" not in package["extensions"][SESSION_ZERO]
    diagnostics = package["diagnostics"]
    assert len(diagnostics["quarantinedItems"]) == 1 and len(diagnostics["ambiguousAliases"]) == 1
    [context] = package["extensions"]["org.coc-room.parser-context.v1"]["ambiguousAliases"]
    labels = [row["label"] for row in context["candidates"]]
    assert any("第 5 页「在走廊」" in label for label in labels)
    assert any("第 8 页「在花园」" in label for label in labels)
    assert {npc["trueName"] for npc in package["npcs"]} == {"老陈"}


def test_v2_heartbeat_is_timer_only_and_validation_finishes_last(monkeypatch):
    def run(self, *, prompt, progress, developer_instructions, **kwargs):
        for _ in range(3):
            progress("waiting", {"cli_phase": "sensitive"})
        assert "Simplified Chinese" in developer_instructions
        body = json.loads(prompt)
        output = {}
        if body["stage"] == "ontology":
            assert "setupCandidates" in body["target_schema"]["properties"]
            output = {"scenes": [{"name": "入场", "passageIds": [body["passageIds"][-1]]}]}
        return json.dumps({"payload_json": json.dumps(output)})

    monkeypatch.setattr(CodexCliExtractor, "_run_json_task", run)
    events = []
    cli.process_request({"action": "parse_module", "source_text": "抵达旅馆", "provider": "codex"}, events.append)
    assert events[-1]["type"] == "result"
    steps = events[:-1]
    assert [e["progress"] for e in steps] == sorted(e["progress"] for e in steps)
    assert {e["details"]["stageIndex"] for e in steps} == {1, 2, 3, 4}
    assert all(e["progress"] == e["details"]["fraction"] for e in steps)
    assert steps[-1]["progress"] == 1 and all(e["progress"] < 1 for e in steps[:-1])
    beats = [e for e in steps if e["details"]["phase"] == "heartbeat"]
    assert beats and all(e["message"] == "" for e in beats)
    assert "waiting" not in str(steps) and "sensitive" not in str(steps)
    for step in steps:
        details = step["details"]
        for field in ("stageIndex", "stageTotal", "batchCompleted", "batchTotal", "elapsedMs",
                      "stageLabel", "fraction", "phase"):
            assert step[field] == details[field]
        assert details["elapsedMs"] >= 0 and details["stageTotal"] == 4 and details["stageLabel"]
        assert 0 <= details["batchCompleted"] <= details["batchTotal"]
