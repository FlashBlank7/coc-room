from __future__ import annotations

from copy import deepcopy

import pytest

from coc_module_parser.inputs import load_source_text
from coc_module_parser.v23_checks import normalize_skill, prepare_checks
from coc_module_parser.v2_pipeline import _Entry, _References
from coc_module_parser.v2_pipeline import compile_module_v2


def check(pid, key="a", **updates):
    row = {
        "id": key, "passageIds": [pid], "carrier": {"kind": "location", "entityId": "room"},
        "involvedEntities": [], "primarySkill": "偵察", "alternativeSkills": [],
        "difficulty": "regular", "triggerAction": "搜查书桌", "triggerKeywords": [],
        "onSuccess": {"narrative": "发现信件", "unlockedClueIds": [], "unlockedEdgeIds": []},
        "onFailure": {"narrative": "守卫察觉响声"}, "pushable": False,
    }
    row.update(updates)
    return row


class Provider:
    def __init__(self, rows):
        self.rows = rows

    def extract_ontology(self, window):
        return {"locations": [{"rawId": "room", "trueName": "书房", "aliases": ["study"],
                               "passageIds": [window.passage_ids[-1]]}]}

    def extract_mechanics(self, window, catalog):
        pid = window.passage_ids[-1]
        rows = self.rows(pid) if callable(self.rows) else self.rows
        return deepcopy(rows)


def compile_rows(rows, text="# 书房\n\n😀发现信件，搜查书桌可察觉机关。"):
    return compile_module_v2(load_source_text(text), Provider(rows))


def test_compile_normalizes_chinese_and_english_skill_duplicates():
    def rows(pid):
        return {"checks": [check(pid), check(pid, "b", primarySkill="Spot Hidden",
                            carrier={"kind": "location", "entityId": "study"})]}
    package = compile_rows(rows)
    assert len(package["checks"]) == 1
    assert package["checks"][0]["primarySkill"] == "侦查"
    assert not package["diagnostics"]["quarantinedItems"]


def test_empty_sanity_roll_completes_existing_narrative_without_erasing_it():
    package = compile_rows(lambda pid: {"checks": [
        check(pid, primarySkill="心智", triggerAction="看見加德納的屍體"),
        check(pid, "b", primarySkill="心智檢定（1/1D4心智損失）", triggerAction="",
              onSuccess={"narrative": "", "unlockedClueIds": [], "unlockedEdgeIds": []},
              onFailure={"narrative": ""}),
    ]})
    [roll] = package["checks"]
    assert roll["primarySkill"] == "理智" and roll["triggerAction"] == "看見加德納的屍體"
    assert roll["onSuccess"]["narrative"] == "发现信件；理智损失 1"
    assert roll["onFailure"]["narrative"] == "守卫察觉响声；理智损失 1D4"
    assert not package["diagnostics"]["quarantinedItems"]


@pytest.mark.parametrize("original, expected", [
    ("心智", "理智"), ("Sanity", "理智"), ("心智檢定（1/1D4心智損失）", "理智"),
    ("SAN check", "理智"), ("偵察", "侦查"), ("Spot Hidden", "侦查"),
    ("圖書館使用", "图书馆使用"), ("聆聽", "聆听"), ("心理學", "心理学"),
    ("說服", "说服"), ("話術", "话术"), ("魅惑", "取悦"), ("恐嚇", "恐吓"),
    ("信用評級", "信用评级"), ("閃避", "闪避"), ("格鬥", "斗殴"), ("鬥毆", "斗殴"),
    ("Fighting (Brawl)", "斗殴"), ("艺术（绘画）", "艺术(绘画)"),
    ("Spot_Hidden", "侦查"), ("圖書館利用", "图书馆使用"), ("取悅", "取悦"),
    ("電腦使用", "计算机使用"), ("Natural History", "博物学"), ("自訂秘術", "自訂秘術"),
])
def test_normalize_skill_aliases(original, expected):
    assert normalize_skill(original) == expected


@pytest.mark.parametrize("value", [None, 1, True, ["偵察"]])
def test_normalize_skill_requires_a_string(value):
    with pytest.raises(TypeError):
        normalize_skill(value)


def prepared(rows, scopes=None):
    entries = [_Entry("locations", "w", {"id": "room"}, "location-final", True)]
    entries.extend(_Entry("checks", "w", row, f"check-{i}", False) for i, row in enumerate(rows))
    refs = _References({"typedScopedReferences": {("locations", "w", "room"): "location-final",
                                                 ("locations", "w", "study"): "location-final"},
                        "typedReferences": {}}, entries)
    removed = prepare_checks(entries, refs, scopes or {"p": "w", "q": "w"})
    return [entry for entry in entries if entry.collection == "checks"], removed


def test_direct_merge_preserves_consequences_keywords_and_flag_types():
    first = check("p", onSuccess={"narrative": "发现信件", "unlockedClueIds": [],
                                "unlockedEdgeIds": [], "flagUpdates": {"seen": True}})
    second = check("p", "b", primarySkill="Spot Hidden", triggerKeywords=["书桌"],
                   onFailure={"narrative": "守卫察觉响声", "consequence": "耗时十分钟"},
                   onSuccess={"narrative": "发现信件", "unlockedClueIds": [],
                              "unlockedEdgeIds": [], "flagUpdates": {"opened": False}})
    [entry], removed = prepared([first, second])
    assert removed == {"check-1": "check-0"}
    assert entry.raw["onSuccess"]["flagUpdates"] == {"seen": True, "opened": False}
    assert entry.raw["onFailure"]["consequence"] == "耗时十分钟"
    assert entry.raw["triggerKeywords"] == ["书桌"]
    second["onSuccess"]["flagUpdates"] = {"seen": 1}
    assert len(prepared([first, second])[0]) == 2
    first["onSuccess"]["flagUpdates"] = {"state": ""}
    second["onSuccess"]["flagUpdates"] = {"state": "open"}
    assert len(prepared([first, second])[0]) == 2
    assert len(prepared([second, first])[0]) == 2


@pytest.mark.parametrize("field, value", [
    ("triggerAction", "撬开书桌"), ("difficulty", "hard"), ("passageIds", ["q"]),
    ("onFailure", {"narrative": "警报响起"}),
    ("onSuccess", {"narrative": "发现钥匙", "unlockedClueIds": [], "unlockedEdgeIds": []}),
    ("precondition", {"kind": "flag", "key": "night", "equals": True}),
    ("pushable", True), ("pushConsequence", "损失生命"),
])
def test_distinct_evidence_actions_and_consequences_do_not_merge(field, value):
    first, second = check("p"), check("p", "b")
    second[field] = value
    # 两份均有代价但内容冲突时不能靠拼接解决。
    if field == "pushConsequence":
        first[field] = "损失理智"
    entries, removed = prepared([first, second])
    assert len(entries) == 2 and removed == {}


def test_empty_action_can_only_join_one_unambiguous_action():
    [entry], removed = prepared([check("p", triggerAction=""), check("p", "b")])
    assert entry.raw["triggerAction"] == "搜查书桌"
    assert removed == {"check-0": "check-1"}
    rows = [check("p", triggerAction=""), check("p", "b"), check("p", "c", triggerAction="翻查柜子")]
    assert len(prepared(rows)[0]) == 3
    assert len(prepared([check("p", triggerAction=""), check("p", "b", triggerAction="")])[0]) == 2
    missing = check("p")
    del missing["triggerAction"]
    [entry], removed = prepared([missing, check("p", "b")])
    assert entry.raw["triggerAction"] == "搜查书桌" and removed


def test_quote_only_on_one_candidate_is_preserved_and_distinct_quotes_are_not_merged():
    [entry], _ = prepared([check("p"), check("p", "b", quote="😀发现信件")])
    assert entry.raw["quote"] == "😀发现信件"
    entries, removed = prepared([check("p", quote="发现信件"), check("p", "b", quote="察觉机关")])
    assert len(entries) == 2 and not removed


@pytest.mark.parametrize("patch", [
    {"primarySkill": 7}, {"alternativeSkills": [7]}, {"triggerAction": None},
    {"pushable": 0}, {"difficulty": 1}, {"unexpected": "must reject"},
    {"passageIds": ["outside"]}, {"onFailure": {"narrative": "无"}},
    {"carrier": {"kind": "location", "entityId": "missing"}},
])
def test_invalid_candidates_never_merge_or_get_repaired(patch):
    first, second = check("p"), check("p", "b", **patch)
    original = deepcopy(second)
    entries, removed = prepared([first, second])
    assert len(entries) == 2 and not removed
    assert entries[1].raw == original


def test_cross_window_evidence_and_duplicate_final_ids_stay_for_quarantine():
    first, second = check("p"), check("p", "b")
    entries, removed = prepared([first, second], {"p": "other"})
    assert len(entries) == 2 and not removed
    entries = [_Entry("checks", "w", first, "duplicate", False),
               _Entry("checks", "w", second, "duplicate", False)]
    assert prepare_checks(entries, _References({"typedReferences": {}, "typedScopedReferences": {}}, entries),
                          {"p": "w"}) == {}
    assert len(entries) == 2 and entries[0].raw["primarySkill"] == "偵察"


def test_complementary_empty_success_failure_branches_require_one_completion():
    first = check("p", onSuccess={"narrative": "", "unlockedClueIds": [], "unlockedEdgeIds": []})
    second = check("p", "b", onFailure={"narrative": ""})
    [entry], removed = prepared([first, second])
    assert removed and entry.raw["onSuccess"]["narrative"] == "发现信件"
    assert entry.raw["onFailure"]["narrative"] == "守卫察觉响声"
    ambiguous = check("p", "c", onFailure={"narrative": "不同的失败后果"})
    entries, _ = prepared([check("p", onFailure={"narrative": ""}), check("p", "b"), ambiguous])
    assert len(entries) == 3


@pytest.mark.parametrize("skill", ["心智檢定（1/1D4心智損失）", "心智檢定（1/1D4）", "Sanity（損失1 / 1D4）"])
def test_sanity_loss_comes_only_from_explicit_formula_and_keeps_quote(skill):
    def rows(pid):
        return {"checks": [check(pid, primarySkill=skill, quote="😀发现信件")]}
    package = compile_rows(rows)
    [row] = package["checks"]
    assert row["primarySkill"] == "理智"
    assert "理智损失 1" in row["onSuccess"]["narrative"]
    assert "理智损失 1D4" in row["onFailure"]["narrative"]
    [anchor] = row["anchors"]
    assert anchor["exactQuote"] == "😀发现信件"
    assert anchor["utf16End"] - anchor["utf16Start"] == 6
    [entry], _ = prepared([check("p", primarySkill="Sanity")])
    assert entry.raw["onSuccess"]["narrative"] == "发现信件"
    assert entry.raw["onFailure"]["narrative"] == "守卫察觉响声"


def test_compile_alias_references_cycles_unlocks_and_exact_utf16_quote_survive_merge():
    def rows(pid):
        success = {"narrative": "发现信件", "unlockedClueIds": ["letter"], "unlockedEdgeIds": []}
        return {"checks": [check(pid, quote="😀发现信件", onSuccess=success),
                           check(pid, "b", quote="😀发现信件", primarySkill="Spot Hidden")],
                "clues": [{"id": "letter", "passageIds": [pid], "title": "信件", "keeperTruth": "原文真相",
                           "publicDraft": "", "draftOrigin": "keeper_manual_needed", "isCore": True,
                           "discoveryPaths": [{"id": "read", "method": "check", "checkId": "b",
                                               "carrierEntityId": "room", "description": "搜查书桌"}]}]}
    package = compile_rows(rows)
    [row], [clue] = package["checks"], package["clues"]
    assert clue["discoveryPaths"][0]["checkId"] == row["id"]
    assert row["onSuccess"]["unlockedClueIds"] == [clue["id"]]
    assert row["anchors"][0]["exactQuote"] == "😀发现信件"
    assert not package["diagnostics"]["quarantinedItems"]


def test_compile_duplicate_ids_are_quarantined_without_accidental_salvage():
    package = compile_rows(lambda pid: {"checks": [check(pid), check(pid)]})
    assert package["checks"] == []
    assert len([item for item in package["diagnostics"]["quarantinedItems"] if item["rawKind"] == "checks"]) == 2


def test_compile_complementary_branches_and_missing_action_reach_strict_final_blueprint():
    def rows(pid):
        first = check(pid, onSuccess={"narrative": "", "unlockedClueIds": [], "unlockedEdgeIds": []})
        del first["triggerAction"]
        return {"checks": [first, check(pid, "b", onFailure={"narrative": ""}, quote="😀发现信件")]}
    package = compile_rows(rows)
    [row] = package["checks"]
    assert row["triggerAction"] == "搜查书桌"
    assert row["onSuccess"]["narrative"] == "发现信件"
    assert row["onFailure"]["narrative"] == "守卫察觉响声"
    assert row["anchors"][0]["exactQuote"] == "😀发现信件"
    assert not package["diagnostics"]["quarantinedItems"]


def test_unpaired_empty_branches_and_actions_remain_quarantined():
    for patch in ({"triggerAction": ""}, {"onFailure": {"narrative": ""}},
                  {"onSuccess": {"narrative": "", "unlockedClueIds": [], "unlockedEdgeIds": []}}):
        package = compile_rows(lambda pid: {"checks": [check(pid, **patch)]})
        assert package["checks"] == []
        assert any(row["rawKind"] == "checks" for row in package["diagnostics"]["quarantinedItems"])


def test_sanity_formula_conflicts_and_number_prefixes_cannot_be_hidden_by_normalization():
    first = check("p", primarySkill="心智檢定（1/1D4）", onSuccess={
        "narrative": "理智损失 1D4", "unlockedClueIds": [], "unlockedEdgeIds": []})
    second = check("p", "b", primarySkill="心智檢定（1D4/1D4）", onSuccess=deepcopy(first["onSuccess"]))
    entries, removed = prepared([first, second])
    assert len(entries) == 2 and not removed
    assert entries[0].raw["onSuccess"]["narrative"].endswith("；理智损失 1")
