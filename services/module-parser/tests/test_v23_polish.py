"""公开标题、入场动机和跨窗口主持资料的回归边界。"""
import json
from datetime import datetime
from pathlib import Path

import pytest

from coc_module_parser.inputs import load_source_text
from coc_module_parser.passages import slice_source_to_passages
from coc_module_parser.v2_models import merge_world_ontology, validate_row
from coc_module_parser.v2_pipeline import compile_module_v2
from coc_module_parser.v23_routing import STAMP, SourceRouting, contextualize


@pytest.mark.parametrize("title", ["战斗", "戰鬥", "结局", "結局", "追逐", "调查"])
@pytest.mark.parametrize("safe", [False, True])
def test_generic_scene_titles_only_use_safe_public_names(title, safe):
    entities = {"locations": [{"id": "room", "trueName": "献祭密室", "safePublicName": "后屋" if safe else "未命名地点"}],
                "npcs": [{"id": "npc", "trueName": "奈亚拉托提普", "safePublicAlias": "戴帽的旅客" if safe else "未确认身份的人物"}],
                "items": [{"id": "item", "trueName": "邪教祭器", "publicName": "铜杯" if safe else "未辨认的物品"}],
                "clues": [{"id": "clue", "title": "凶手的真实身份"}],
                "scenes": [{"name": title, "locationIds": ["room"], "npcIds": ["npc"],
                            "itemIds": ["item"], "clueIds": ["clue"], "anchors": [{"passageId": "p"}]}]}
    contextualize(entities, {"p": {"headingPath": ["食尸鬼巢穴", title]}})
    assert entities["scenes"][0]["name"] == title + (" · 后屋" if safe else "")
    entities["scenes"][0]["name"] = title
    entities["scenes"][0]["locationIds"] = []
    contextualize(entities, {})
    assert entities["scenes"][0]["name"] == title + (" · 戴帽的旅客" if safe else "")
    entities["scenes"][0]["name"] = title
    entities["scenes"][0]["npcIds"] = []
    contextualize(entities, {})
    assert entities["scenes"][0]["name"] == title + (" · 铜杯" if safe else "")


@pytest.mark.parametrize("explicit", [False, True])
def test_pipeline_never_backfills_public_names_from_keeper_identity(explicit):
    class Provider:
        def extract_ontology(self, window):
            pid = window.passage_ids[-1]
            return {"scenes": [{"name": "战斗", "locationIds": ["room"], "npcIds": ["npc"], "passageIds": [pid]}],
                    "locations": [{"rawId": "room", "trueName": "食尸鬼巢穴", "passageIds": [pid],
                                   **({"safePublicName": "旧仓库"} if explicit else {})}],
                    "npcs": [{"rawId": "npc", "trueName": "黑山羊幼崽", "passageIds": [pid]}]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(load_source_text("调查员进入仓库。"), Provider())
    assert package["scenes"][0]["name"] == "战斗" + (" · 旧仓库" if explicit else "")
    assert package["npcs"][0]["safePublicAlias"] == "未确认身份的人物"
    for kind in ("locations", "npcs", "scenes"):
        validate_row(kind, package[kind][0])
    offline = compile_module_v2(load_source_text("# 战斗\n地点：献祭密室\nNPC：邪神化身"))
    assert offline["scenes"][0]["name"] == "战斗"


def test_hooks_deduplicate_normalized_titles_and_keep_richer_summary():
    _, blocks, index = slice_source_to_passages(load_source_text("调查员听到消息。"), "source")
    routing = SourceRouting({p["passageId"]: p for p in blocks}, index)
    pid = blocks[0]["passageId"]
    for title, content, occupations in [("  寻人： 旧友  ", "寻找朋友。", ["记者"]),
                                         ("寻人:   旧友", "寻找失散的朋友，并调查最后的来信。", ["医生"]),
                                         ("寻人旧友", "寻找朋友。", ["记者"]),
                                         ("调查旧宅", "受邀访问旧宅。", [])]:
        routing.add_setup({"kind": "hook", "title": title, "content": content,
                           "recommendedOccupations": occupations, "passageIds": [pid]})
    _, setup = routing.materialize()
    assert len(setup["investigatorHooks"]) == 2
    hook = setup["investigatorHooks"][0]
    assert hook["summary"] == "寻找失散的朋友，并调查最后的来信。"
    assert set(hook["recommendedOccupations"]) == {"记者", "医生"}
    assert setup["investigatorHooks"][1]["title"] == "调查旧宅"


@pytest.mark.parametrize("kind,field", [("locations", "publicName"), ("npcs", "publicAlias"),
                                        ("npcs", "safePublicName"), ("items", "safePublicName"),
                                        ("items", "publicAlias")])
def test_contextualize_accepts_explicit_public_aliases_without_true_name_fallback(kind, field):
    entities = {k: [] for k in ("locations", "npcs", "items", "clues", "scenes")}
    entities[kind] = [{"id": "entity", "trueName": "隐藏真实身份", field: "戴帽的旅客"}]
    scene = {"name": "结局", "locationIds": [], "npcIds": [], "itemIds": []}
    scene[{"locations": "locationIds", "npcs": "npcIds", "items": "itemIds"}[kind]] = ["entity"]
    entities["scenes"] = [scene]
    contextualize(entities, {})
    assert scene["name"] == "结局 · 戴帽的旅客"


@pytest.mark.parametrize("kind,field", [("locations", "keeperOverview"), ("npcs", "coreTruthConstraint"), ("npcs", "role")])
def test_cross_window_keeper_notes_deduplicate_sentences_and_clauses(kind, field):
    first = {"rawId": "first", "scope": "a", "trueName": "林医生" if kind == "npcs" else "林医生诊室",
             "passageIds": ["p1"], field: "他守着门；钥匙藏在抽屉。雨夜会离开。"}
    second = {"rawId": "second", "scope": "b", "trueName": first["trueName"], "passageIds": ["p2"],
              "sameAs": ["first"], "coReferenceEvidencePassageIds": ["p1", "p2"],
              field: "钥匙藏在抽屉；雨夜会离开。地下室有脚印。"}
    result = merge_world_ontology([{kind: [first]}, {kind: [second]}], {"p1": {}, "p2": {}})
    [row] = result[kind]
    text = row[field]
    for sentence in ("他守着门", "钥匙藏在抽屉", "雨夜会离开", "地下室有脚印"):
        assert text.count(sentence) == 1
    assert result == merge_world_ontology([{kind: [second]}, {kind: [first]}], {"p1": {}, "p2": {}})


def test_parser_stamp_records_app_version_and_preserves_engine_timestamp():
    package = compile_module_v2(load_source_text("调查员抵达车站。"))
    stamp = package["extensions"][STAMP]
    metadata = json.loads((Path(__file__).resolve().parents[3] / "package.json").read_text(encoding="utf-8"))
    assert stamp["appVersion"] == metadata["version"]
    assert stamp["parserEngineVersion"] == "v2.3.0"
    assert datetime.fromisoformat(stamp["parsedAt"]).utcoffset().total_seconds() == 0


def test_repeated_clause_already_in_a_single_window_is_not_repeated_in_the_final_note():
    row = {"rawId": "son", "scope": "s", "trueName": "小林", "passageIds": ["p1"],
           "coreTruthConstraint": "公寓管理人11岁的儿子。" * 3 + "\n喜欢读书。"}
    [npc] = merge_world_ontology({"npcs": [row]}, {"p1": {}})["npcs"]
    assert npc["coreTruthConstraint"] == "公寓管理人11岁的儿子。\n喜欢读书。"


def test_note_deduplication_preserves_conditions_distinct_facts_and_line_breaks():
    rows = [{"rawId": "guard", "scope": "s", "trueName": "守卫", "passageIds": [pid],
             "coreTruthConstraint": text} for pid, text in [
                 ("p1", "若持有钥匙，门可打开。若无钥匙，门可打开。\n第一行\n第二行。"),
                 ("p2", "若持有钥匙，门可打开。门后有脚印。")]]
    [npc] = merge_world_ontology({"npcs": rows}, {"p1": {}, "p2": {}})["npcs"]
    text = npc["coreTruthConstraint"]
    assert text.count("若持有钥匙，门可打开") == 1
    assert "若无钥匙，门可打开" in text and "门后有脚印" in text
    assert "第一行\n第二行" in text
