"""按实跑故障构造小样本，不依赖私有模组或外部模型。"""
import pytest

from coc_module_parser.inputs import load_source_text
from coc_module_parser.v2_pipeline import _index_scene_mechanics, compile_module_v2
from coc_module_parser.v23_checks import normalize_skill
from test_v2_pipeline import check_row, clue_row, parse_with_compiled_protocol
from test_v23_routing import _pdf


class NoMechanics:
    def extract_mechanics(self, window, catalog):
        return {}


@pytest.mark.parametrize("proof, count", [(["P0001"], 2), (["P0002"], 2), (["P9999"], 2),
                                           (["P0003"], 1), (["P0001", "P0003"], 1)])
def test_only_primary_window_evidence_supports_identity(proof, count):
    class Provider(NoMechanics):
        def extract_ontology(self, window):
            pid, = window.passage_ids
            if pid == "P0002":
                return {}
            row = {"trueName": window.heading_path[-1], "passageIds": [pid], "rawId": pid}
            if pid == "P0003":
                row.update(sameAs=["P0001"], coReferenceEvidencePassageIds=proof)
            return {"npcs": [row]}

    pkg = compile_module_v2(load_source_text("# Alice\n\n# Betty\n\n# Carol"), Provider())
    assert len(pkg["npcs"]) == count
    assert not pkg["diagnostics"]["quarantinedItems"]
    if count == 2:
        assert pkg["diagnostics"]["warnings"]
    else:
        assert pkg["npcs"][0]["mergeEvidencePassageIds"] == ["P0003"]


def test_scene_index_extends_explicit_links_with_validated_evidence_and_carriers():
    class Provider:
        def extract_ontology(self, window):
            a, b, c = window.passage_ids
            return {"scenes": [{"rawId": "entry", "name": "门厅", "passageIds": [a],
                                "locationIds": ["hall"], "clueIds": ["explicit"],
                                "suggestedCheckIds": ["manual"]},
                               {"rawId": "exit", "name": "出口", "passageIds": [b]}],
                    "locations": [{"rawId": "hall", "trueName": "门厅", "passageIds": [c]}]}

        def extract_mechanics(self, window, catalog):
            a, b, c = window.passage_ids
            clues = [clue_row(c, key="explicit"), clue_row(a), clue_row(b, key="route"),
                     clue_row(c, key="unrelated")]
            clues[2]["discoveryPaths"][0]["carrierEntityId"] = "hall"
            return {"clues": clues, "checks": [
                check_row(c, key="manual", kind="scene", carrier="exit"),
                check_row(a, kind="scene", carrier="entry"), check_row(b, key="place", carrier="hall"),
                check_row(a, key="bad", carrier="missing")]}

    source = load_source_text("到达。\n\n返回。\n\n附录。")
    pkg = compile_module_v2(source, Provider(), keeper_guide=True)
    first, second = pkg["scenes"]
    clues = [c["id"] for c in pkg["clues"]]
    checks = [c["id"] for c in pkg["checks"]]
    assert len(checks) == 3 and len(pkg["diagnostics"]["quarantinedItems"]) == 1
    assert first["clueIds"] == clues[:3]
    assert first["suggestedCheckIds"] == checks
    assert second["clueIds"] == [clues[2]]
    assert set(second["suggestedCheckIds"]) == {checks[0], checks[2]}
    assert [c["clueId"] for c in pkg["keeperGuide"]["clueTrail"][0]["keyClues"]] == clues[:3]
    parse_with_compiled_protocol(pkg, normalized_text=source.text)


def test_large_scene_retains_manual_links_and_global_mechanics():
    anchors = [{"passageId": "p"}]
    scene = {"id": "scene", "anchors": anchors, "locationIds": [],
             "clueIds": ["c200"], "suggestedCheckIds": ["k100"]}
    entities = {"scenes": [scene],
                "clues": [{"id": f"c{i}", "anchors": anchors, "discoveryPaths": []} for i in range(201)],
                "checks": [{"id": f"k{i}", "anchors": anchors, "carrier": {"entityId": "scene"}}
                           for i in range(101)]}
    warnings = []
    _index_scene_mechanics(entities, warnings)
    assert scene["clueIds"] == ["c200", *(f"c{i}" for i in range(199))]
    assert scene["suggestedCheckIds"] == ["k100", *(f"k{i}" for i in range(99))]
    assert len(entities["clues"]) == 201 and len(entities["checks"]) == 101
    assert len(warnings) == 2


def test_named_text_card_joins_across_windows_and_preserves_local_item_handles():
    class Provider(NoMechanics):
        def extract_ontology(self, window):
            first = window.heading_path[-1] == "名册"
            pid = window.passage_ids[-1]
            return {"items": [{"rawId": "key", "trueName": "信封" if first else "钥匙", "passageIds": [pid]}],
                    "pregenCharacters": [{"name": "硬漢" if first else "贵妇", "passageIds": [pid],
                                          "initialItemIds": ["key"], "skills": {"識破" if first else "開車": 40},
                                          "secretHook": "还债" if first else "寻亲"}]}

    pkg = compile_module_v2(load_source_text("# 名册\n\n预设调查员：硬漢／貴婦\n\n# 附录\n\n贵妇也能开车。"), Provider())
    card, = pkg["pregenCharacters"]
    assert card["name"] == "硬汉/贵妇"
    assert card["skills"] == {"侦查": 40, "汽车驾驶": 40}
    assert set(card["initialItemIds"]) == {item["id"] for item in pkg["items"]}
    assert "还债" in card["secretHook"] and "寻亲" in card["secretHook"]


def test_multiple_people_in_a_back_page_list_do_not_inherit_the_owners_card():
    class Provider(NoMechanics):
        def extract_ontology(self, window):
            return {"pregenCharacters": [{"name": "访客", "passageIds": [window.passage_ids[-1]],
                                           "secretHook": "访客的私人目标"}]}

    pkg = compile_module_v2(_pdf({21: "職業：店主\nSTR 60", 22: "個人背景：店主\n访客（玩家角色）"}), Provider())
    assert len(pkg["pregenCharacters"]) == 2
    assert "访客的私人目标" not in next(c for c in pkg["pregenCharacters"] if c["name"] == "店主")["secretHook"]


def test_role_mentioned_in_a_different_bio_remains_the_same_player():
    class Provider(NoMechanics):
        def extract_ontology(self, window):
            return {"pregenCharacters": [{"name": "店主", "passageIds": [window.passage_ids[-1]],
                                           "secretHook": "暗中寻找旧书"}]}

    pkg = compile_module_v2(_pdf({21: "職業：店主\nSTR 60", 22: "個人背景：店主",
                                  23: "職業：巡警\nSTR 40", 24: "個人背景：你认识店主。"}), Provider())
    assert len(pkg["pregenCharacters"]) == 2
    assert all(("暗中寻找旧书" in c["secretHook"]) == (c["name"] == "店主") for c in pkg["pregenCharacters"])


@pytest.mark.parametrize("traditional,simplified,expected", [
    ("識破", "识破", "侦查"), ("神祕學", "神祕学", "神秘学"), ("鑑定", "鉴定", "估价"),
    ("偽裝", "伪装", "乔装"), ("開車", "开车", "汽车驾驶"), ("電器維修", "电器维修", "电气维修"),
])
def test_taiwanese_skills_in_checks_and_on_cards(traditional, simplified, expected):
    assert normalize_skill(traditional) == normalize_skill(simplified) == expected
    pkg = compile_module_v2(_pdf({23: f"職業：店主\nSTR 55\n技能：{traditional} 40%", 24: "個人背景"}))
    assert pkg["pregenCharacters"][0]["skills"] == {expected: 40}


def test_large_paired_cards_consolidate_without_merging_another_owner():
    class Provider(NoMechanics):
        def extract_ontology(self, window):
            cards = []
            for page in (7, 9, 23, 24, 25, 26):
                ids = [p["passageId"] for p, _ in window.blocks if p.get("pageNumber") == page]
                if not ids:
                    continue
                data = {
                    7: dict(name="書店主人", publicBackstory="在街口開店"),
                    9: dict(name="书店主人调查员", occupation="书店主人", secretHook="寻找旧书"),
                    23: dict(name="珍稀书商", occupation="珍稀書商", characteristics={"敏捷": 60},
                             skills={"識破": 55}, publicBackstory="售卖珍本", quote="最后一格"),
                    24: dict(name="珍稀書商", publicBackstory="藏有欠条", secretHook="躲避债主"),
                    25: dict(name="另一位店主", occupation="珍稀书商", skills={"開車": 70}),
                    26: dict(name="另一位店主", secretHook="另一个秘密"),
                }[page]
                cards.append({"rawId": f"pc-{page}", "passageIds": ids, **data})
            return {"pregenCharacters": cards}

    source = _pdf({7: "本書提供兩名預設調查員。", 9: "開幕場景\n書店主人來了。",
                   23: "職業：書店主人\nSTR 55\n" + "\n".join(f"测试格{i}" for i in range(55)) + "\n最后一格",
                   24: "個人背景：追查下落", 25: "職業：另一位店主\nSTR 45", 26: "個人背景：另一个秘密"})
    pkg = compile_module_v2(source, Provider())
    assert len(pkg["pregenCharacters"]) == 2
    card = next(c for c in pkg["pregenCharacters"] if c["name"] == "书店主人")
    assert card["characteristics"] == {"str": 55, "dex": 60}
    assert card["skills"] == {"侦查": 55}
    assert all(s in card["publicBackstory"] for s in ["在街口開店", "售卖珍本"])
    assert "欠条" not in card["publicBackstory"] and "另一个秘密" not in str(card)
    assert all(s in card["secretHook"] for s in ["追查下落", "躲避债主", "藏有欠条", "寻找旧书"])
    assert len(card["anchors"]) <= 50
    assert any(a.get("exactQuote") == "最后一格" for a in card["anchors"])
    assert not pkg["diagnostics"]["quarantinedItems"]
    parse_with_compiled_protocol(pkg, normalized_text=source.text)
