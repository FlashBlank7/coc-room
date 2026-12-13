"""本体确定性合并的类型边界、空间身份与协议容量回归。"""
import pytest

from coc_module_parser.v2_models import merge_world_ontology


def location(key, name, *, aliases=(), parent=None, scope="s", pid="p1", **extra):
    row = {"rawId": key, "trueName": name, "aliases": list(aliases),
           "scope": scope, "passageIds": [pid], **extra}
    if parent:
        row["parentLocationId"] = parent
    return row


def test_typed_names_do_not_make_npc_and_pregen_ambiguous():
    result = merge_world_ontology({
        "npcs": [{"rawId": "person", "scope": "s", "trueName": "林医生", "passageIds": ["p1"]}],
        "pregenCharacters": [{"rawId": "person", "scope": "s", "name": "林医生", "passageIds": ["p1"]}],
    }, {"p1": {}})
    assert not result["ambiguousAliases"]
    for kind in ("npcs", "pregenCharacters"):
        entity_id = result[kind][0]["id"]
        assert result["typedReferences"][kind, "林医生"] == entity_id
        assert result["typedScopedReferences"][kind, "s", "person"] == entity_id
    assert result["scopedReferences"]["s", "person"] is None


def test_over_capacity_aliases_keep_both_mentions_and_reserve_the_duplicate_handle():
    rows = [{"rawId": "sam", "scope": "s", "trueName": "老陈", "passageIds": ["p1"],
             "aliases": [f"{letter}{i}" for i in range(30)]} for letter in "ab"]
    world = merge_world_ontology({"npcs": rows}, {"p1": {}})
    assert len({row["id"] for row in world["npcs"]}) == 2
    assert all(len(row["aliases"]) == 30 for row in world["npcs"])
    assert not world["quarantinedItems"]
    assert world["typedScopedReferences"]["npcs", "s", "sam"] is None
    assert any("上限" in warning for warning in world["warnings"])


def test_unverified_sheet_values_keep_only_agreed_scores():
    cards = [{"rawId": "pc", "scope": "s", "name": "书店主人", "passageIds": ["p1"],
              "characteristics": {"str": strength, "con": 55}, "skills": {"侦查": 40}}
             for strength in (35, 70)]
    result = merge_world_ontology({"pregenCharacters": cards}, {"p1": {}})
    [card] = result["pregenCharacters"]
    assert card["characteristics"] == {"con": 55} and card["skills"] == {"侦查": 40}
    assert any("不同读数" in w for w in result["warnings"])


def test_invalid_local_handle_and_case_sensitivity_stay_type_isolated():
    result = merge_world_ontology({"npcs": [
        {"rawId": "Watch", "scope": "s", "trueName": "Guard", "passageIds": ["p1"]},
        {"rawId": "watch", "scope": "s", "trueName": "GUARD", "passageIds": ["p1"]},
    ], "pregenCharacters": [{"rawId": "Watch", "scope": "s", "name": "Guard", "passageIds": ["p1"]}]},
        {"p1": {}}, declared_handles={("npcs", "other", "Watch")})
    typed = result["typedScopedReferences"]
    assert typed["npcs", "s", "Watch"] != typed["npcs", "s", "watch"]
    assert typed["npcs", "s", "Guard"] is None
    assert typed["npcs", "other", "Watch"] is None
    assert typed["pregenCharacters", "s", "Guard"] == result["pregenCharacters"][0]["id"]


@pytest.mark.parametrize("shared", [False, True])
def test_specific_place_names_and_shared_aliases_merge_without_ai(shared):
    names = ("馬-香克斯的供膳寄宿公寓", "馬香克斯寄宿公寓") if shared else ("馬-香克斯的寄宿公寓", "馬香克斯寄宿公寓")
    rows = [location(str(i), name, aliases=["馬-香克斯的寄宿公寓"] if shared else [], pid=f"p{i + 1}")
            for i, name in enumerate(names)]
    result = merge_world_ontology({"locations": rows}, {"p1": {}, "p2": {}})
    assert len(result["locations"]) == 1
    assert not result["ambiguousAliases"]
    assert result == merge_world_ontology({"locations": rows[::-1]}, {"p1": {}, "p2": {}})


@pytest.mark.parametrize("rows", [
    [location("a", "客厅"), location("b", "客厅")],
    [location("a", "星光旅馆", parent="east"), location("b", "星光旅馆", parent="west")],
    [location("a", "星光旅馆"), location("b", "星光旅馆客厅", aliases=["星光旅馆"], parent="a")],
    [location("a", "星光旅馆"), location("b", "星光旅馆客厅", aliases=["星光旅馆"])],
    [location("a", "星光旅馆一楼", aliases=["星光旅馆大厅"]), location("b", "星光旅馆二楼", aliases=["星光旅馆大厅"])],
])
def test_location_identity_guards_keep_distinct_places(rows):
    result = merge_world_ontology({"locations": rows}, {"p1": {}})
    assert len(result["locations"]) == 2


def test_transitive_alias_bridge_checks_every_member():
    rows = [location("a", "星光旅馆一楼", aliases=["星光旅馆东厅"]),
            location("b", "星光旅馆东厅", aliases=["星光旅馆西厅"]),
            location("c", "星光旅馆二楼", aliases=["星光旅馆西厅"])]
    result = merge_world_ontology({"locations": rows}, {"p1": {}})
    assert len(result["locations"]) >= 2
    assert all(not {"星光旅馆一楼", "星光旅馆二楼"}.issubset({row["trueName"], *row["aliases"]})
               for row in result["locations"])


def test_location_ancestor_cannot_collapse_into_descendant():
    rows = [location("a", "星光旅馆"), location("b", "中间空间", parent="a"),
            location("c", "星光旅馆", parent="b")]
    result = merge_world_ontology({"locations": rows}, {"p1": {}})
    assert len(result["locations"]) == 3


def test_location_conflicting_conditions_need_explicit_evidence():
    rows = [location(str(i), "星光旅馆", conditionalVariants=[{
        "id": "state", "condition": {"kind": "flag", "key": f"flag{i}", "equals": True},
        "publicText": "门开着", "unlockedClueIds": []}]) for i in range(2)]
    result = merge_world_ontology({"locations": rows}, {"p1": {}})
    assert not result["quarantinedItems"]
    assert len(result["locations"]) == 2


@pytest.mark.parametrize("field", ["keeperOverview", "conditionalVariants", "passageIds"])
def test_other_merged_location_limits_preserve_legal_candidates(field):
    rows = [location(str(i), "星光旅馆") for i in range(2)]
    passages = {"p1": {}}
    if field == "keeperOverview":
        for i, row in enumerate(rows):
            row[field] = str(i) * 60_000
    elif field == "conditionalVariants":
        for i, row in enumerate(rows):
            row[field] = [{"id": f"v{i}_{j}", "condition": {"kind": "has_clue", "clueId": "clue"},
                           "publicText": "门开着", "unlockedClueIds": []} for j in range(20)]
    else:
        for i, row in enumerate(rows):
            row[field] = [f"p{i}_{j}" for j in range(60)]
            passages.update({pid: {} for pid in row[field]})
    result = merge_world_ontology({"locations": rows}, passages)
    assert len(result["locations"]) == 2
    assert not result["quarantinedItems"]
    assert any("上限" in warning for warning in result["warnings"])


def test_legal_location_aliases_cannot_overflow_and_disappear_after_merge():
    rows = [location(str(i), "星光旅馆", aliases=[f"别称{i}-{j}" for j in range(30)]) for i in range(2)]
    result = merge_world_ontology({"locations": rows}, {"p1": {}})
    assert len(result["locations"]) == 2
    assert all(len(row["aliases"]) <= 50 for row in result["locations"])
    assert not result["quarantinedItems"]
    assert any("上限" in warning for warning in result["warnings"])


def test_conflicting_initial_holders_keep_unplaced_and_show_source_pages():
    rows = [{"rawId": "key", "scope": "s", "trueName": "铜钥匙", "passageIds": [pid],
             "initialHolder": {"kind": "location", "locationId": holder}}
            for pid, holder in (("p1", "east"), ("p2", "west"))]
    result = merge_world_ontology({"items": rows}, {"p1": {"pageNumber": 3}, "p2": {"pageNumber": 8}})
    assert result["items"][0]["initialHolder"] == {"kind": "unplaced"}
    assert any("初始持有人" in warning and "3" in warning and "8" in warning for warning in result["warnings"])
    without_pages = merge_world_ontology({"items": rows}, {"p1": {}, "p2": {}})
    assert any("来源第 1、2 段" in warning for warning in without_pages["warnings"])
    assert all("p1" not in warning and "p2" not in warning for warning in without_pages["warnings"])
