from __future__ import annotations

import hashlib
import io
import json
import shutil
import subprocess
from copy import deepcopy
from pathlib import Path
from threading import Barrier, Event, Lock

import httpx
import pytest
from pydantic import ValidationError
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, DecodedStreamObject

from coc_module_parser import cli, v2_pipeline
from coc_module_parser.client import (
    CodexCliExtractor, DeepSeekResponsesExtractor, InvalidStructureError,
)
from coc_module_parser.inputs import LoadedSource, load_source_text, pdf_to_markdown
from coc_module_parser.passages import (
    format_passage, slice_source_to_passages,
)
from coc_module_parser.v2_models import (
    CONDITION_ADAPTER, NpcCandidateV2, merge_world_ontology, utf16_length, validate_row,
    validate_stage2_input,
)
from coc_module_parser.v2_pipeline import compile_module_v2


def check_row(pid: str, *, key: str = "roll", carrier: str = "room", kind: str = "location") -> dict:
    return {
        "id": key, "passageIds": [pid], "carrier": {"kind": kind, "entityId": carrier},
        "involvedEntities": [], "primarySkill": "Spot Hidden", "alternativeSkills": [],
        "difficulty": "hard", "triggerAction": "Inspect the locked cabinet",
        "triggerKeywords": ["cabinet"], "onSuccess": {
            "narrative": "Read the letter", "unlockedClueIds": [], "unlockedEdgeIds": []},
        "onFailure": {"narrative": "The noise alerts the guard"}, "pushable": False,
    }


def clue_row(pid: str, *, key: str = "letter") -> dict:
    return {
        "id": key, "passageIds": [pid], "title": "Letter", "keeperTruth": "The guard lied",
        "publicDraft": "", "draftOrigin": "keeper_manual_needed", "isCore": True,
        "discoveryPaths": [{"id": "read", "method": "automatic", "description": "Read it"}],
    }


class GraphProvider:
    def extract_ontology(self, window):
        pid = window.passage_ids[-1]
        evidence = {"passageIds": [pid]}
        return {
            "scenes": [{**evidence, "rawId": "scene", "name": "Arrival"}],
            "locations": [{**evidence, "rawId": "room", "trueName": "Room", "aliases": ["study"],
                "keeperOverview": "PRIVATE ROOM SECRET"}],
            "items": [{**evidence, "rawId": "key", "trueName": "Key", "portable": True,
                "initialHolder": {"kind": "location", "locationId": "room"}}],
            "npcs": [{**evidence, "rawId": "guard", "trueName": "Guard"}],
        }

    def extract_mechanics(self, window, catalog):
        assert catalog
        assert all(set(row) == {"id", "kind", "name", "aliases"} for row in catalog)
        assert "PRIVATE ROOM SECRET" not in json.dumps(catalog)
        pid = window.passage_ids[-1]
        check = check_row(pid)
        check["onSuccess"]["unlockedClueIds"] = ["letter"]
        clue = clue_row(pid)
        clue["quote"] = "😀 café"
        clue["discoveryPaths"] = [{"id": "read", "method": "check", "checkId": "roll",
            "carrierEntityId": "room", "description": "Inspect the cabinet"}]
        return {"checks": [check], "clues": [clue]}


@pytest.fixture
def source():
    return load_source_text("# Arrival\n\nAn investigator sees 😀 cafe\u0301 beside the cabinet.", "source.md")


def test_compile_real_graph_preserves_cycle_carriers_and_source_evidence(source):
    package = compile_module_v2(source, GraphProvider(), keeper_guide=True)
    check, clue = package["checks"][0], package["clues"][0]
    assert check["carrier"]["entityId"] == package["locations"][0]["id"]
    assert check["onSuccess"]["unlockedClueIds"] == [clue["id"]]
    assert clue["discoveryPaths"][0]["checkId"] == check["id"]
    assert package["items"][0]["initialHolder"]["locationId"] == package["locations"][0]["id"]
    assert package["locations"][0]["safePublicName"] != "PRIVATE ROOM SECRET"
    assert not package["diagnostics"]["quarantinedItems"]
    assert package["keeperGuide"]["schemaVersion"] == 1
    assert package["chapters"][0]["sceneIds"] == [package["scenes"][0]["id"]]
    _, _, index = slice_source_to_passages(source, "source")
    for collection in ("locations", "items", "npcs", "checks", "clues"):
        for row in package[collection]:
            for anchor in row["anchors"]:
                assert index.text[index.utf16_to_cp(anchor["utf16Start"]):index.utf16_to_cp(anchor["utf16End"])]
    assert clue["anchors"][0]["exactQuote"] == "😀 café"


def test_utf16_quotes_nfc_and_surrogate_boundaries(source):
    _, [sample], example = slice_source_to_passages(load_source_text("A😀BC"), "sample")
    assert (example.cp_to_utf16(2), example.cp_to_utf16(3)) == (3, 4)
    assert example.resolve_quote_in_passage(sample, example.text, "B") == (3, 4)
    assert example.resolve_quote_in_passage(sample, example.text) == (0, 5)
    doc, blocks, index = slice_source_to_passages(source, "source")
    assert "café" in index.text and "cafe\u0301" not in index.text
    assert doc["utf16Length"] == len(index.text.encode("utf-16-le")) // 2
    passage = next(row for row in blocks if "😀" in index.passage_text(row))
    start, end = index.resolve_quote_in_passage(passage, index.text, "😀 cafe\u0301")
    assert index.text[index.utf16_to_cp(start):index.utf16_to_cp(end)] == "😀 café"
    with pytest.raises(ValueError):
        index.utf16_to_cp(start + 1)
    assert index.resolve_quote_in_passage(passage, index.text, "😀 ... café") is None
    assert "[P" in format_passage(passage, index.text, index)


@pytest.mark.parametrize("table_text", [
    "| Name | Day |\n| --- | --- |\n| Ada | 2 |",
    "Name | Day\n--- | ---\nAda | 2",
], ids=["bordered", "unbordered"])
def test_passage_kinds_tables_and_sentinel_fallback(table_text):
    loaded = load_source_text(
        "# Module\n\n## Read aloud\n\n> You hear a bell.\n\n## Records\n\n"
        f"{table_text}\n\n"
        "## Rules\n\nDay 3 timeline: leave the house. Revival occurs at dawn. "
        "Ending: recover SAN reward 1d6."
    )
    package = compile_module_v2(loaded)
    kinds = {row["kind"] for row in package["passages"]}
    assert {"heading", "read_aloud", "table"} <= kinds
    table = next(row for row in package["passages"] if row["kind"] == "table")
    assert table["extractionOrigin"] == "table_structured"
    assert {row["category"] for row in package["sentinelRules"]} == {
        "timeline", "leaving", "revival", "ending", "san_reward"}
    assert all(row["anchors"] for row in package["sentinelRules"])


def test_long_table_continuations_keep_header_and_first_passage_without_changing_spans():
    header = "| Investigator 😀 | Finding |"
    rows = [f"|Row-{number:04d}|Evidence-from-the-station|" for number in range(600)]
    table = "\n".join([header, "| --- | --- |", *rows])
    text = f"# Records\n\n{table}"
    _, passages, _ = slice_source_to_passages(load_source_text(text), "records")
    first, *continuations = [p for p in passages if p["kind"] == "table"]
    assert continuations
    encoded = text.encode("utf-16-le")
    chunks = [encoded[2 * p["utf16Start"]:2 * p["utf16End"]].decode("utf-16-le")
              for p in [first, *continuations]]
    assert "\n".join(chunks) == table
    for passage in continuations:
        path = passage["headingPath"]
        assert path[0] == "Records" and len(path) <= 16
        assert any("Investigator 😀" in label and "Finding" in label and first["passageId"] in label
                   for label in path)
        assert all(len(label.encode("utf-16-le")) // 2 <= 240 for label in path)
    package = compile_module_v2(load_source_text(text))
    assert {scene["name"] for scene in package["scenes"]} == {"Records"}
    assert [chapter["title"] for chapter in package["chapters"]] == ["Records"]


@pytest.mark.parametrize("bordered", [False, True], ids=["unbordered", "bordered"])
@pytest.mark.parametrize("separator", [False, True], ids=["inferred-header", "marked-header"])
@pytest.mark.parametrize("rows", [
    ["Name | Note", "Bea |", "Cal | Lost"],
    ["Name | Note", "Bea |", "| Lost", "|", "Cal | Lost"],
    ["Name | Note | Day", "Bea | | 2", "| Lost |", "| |", "Cal | Lost | 3"],
], ids=["reported-trailing-empty", "two-columns", "three-columns"])
def test_pipe_tables_preserve_empty_cells_and_exact_spans(rows, separator, bordered):
    rows = list(rows)
    if separator:
        rows.insert(1, " | ".join(["---"] * (rows[0].count("|") + 1)))
    if bordered:
        rows = [f"| {row} |" for row in rows]
    text = "\n".join(rows)
    _, passages, index = slice_source_to_passages(load_source_text(text), "records")
    [table] = passages
    assert table["kind"] == "table" and table["extractionOrigin"] == "table_structured"
    assert index.passage_text(table) == text
    assert (table["utf16Start"], table["utf16End"]) == (0, index.utf16_length)
    assert ("table_header_uncertain" in table["layoutWarnings"]) == (not separator)


def test_pipe_tables_accept_optional_edge_borders_at_the_known_width():
    text = "Name | Note\nBea |\nCal | Lost |\n| Dee | Found\nEd | Safe"
    _, passages, index = slice_source_to_passages(load_source_text(text), "records")
    [table] = passages
    assert table["kind"] == "table"
    assert index.passage_text(table) == text
    assert "table_header_uncertain" in table["layoutWarnings"]


def test_unbordered_pipe_tables_keep_distinct_widths_separate():
    rows = ["Name | Note", "Bea |", "Name | Note | Day", "Cal | Lost | 3"]
    _, passages, index = slice_source_to_passages(load_source_text("\n".join(rows)), "records")
    assert [p["kind"] for p in passages] == ["table", "table"]
    assert [index.passage_text(p) for p in passages] == ["\n".join(rows[:2]), "\n".join(rows[2:])]


def test_compiled_scenes_and_keeper_guide_follow_chapter_order():
    source = load_source_text("# Arrival\n\nThe train arrives.\n\n# Ending\n\nThe train leaves.")
    package = compile_module_v2(source, keeper_guide=True)
    scenes = package["scenes"]
    assert [scene["name"] for scene in scenes] == ["Arrival", "Ending"]
    ids = [scene["id"] for scene in scenes]
    assert [sid for chapter in package["chapters"] for sid in chapter["sceneIds"]] == ids
    assert [row["sceneId"] for row in package["keeperGuide"]["clueTrail"]] == ids


def test_ontology_order_scope_ambiguity_and_explicit_coreference():
    pids = {"p1": {}, "p2": {}, "p3": {}}
    rows = [
        {"rawId": "a", "scope": "s1", "passageIds": ["p1"], "trueName": "Ada", "aliases": ["doctor"]},
        {"rawId": "b", "scope": "s2", "passageIds": ["p2"], "trueName": "Ada", "aliases": ["doctor"]},
    ]
    first = merge_world_ontology({"npcs": rows}, pids)
    reverse = merge_world_ontology({"npcs": list(reversed(rows))}, pids)
    assert first == reverse
    assert len(first["npcs"]) == 2
    assert "doctor" not in first["references"]
    assert first["scopedReferences"]["s1", "doctor"] != first["scopedReferences"]["s2", "doctor"]
    supported = deepcopy(rows)
    supported[1].update(sameAs=["a"], coReferenceEvidencePassageIds=["p3"])
    merged = merge_world_ontology({"npcs": supported}, pids)
    assert len(merged["npcs"]) == 1
    assert merged["npcs"][0]["mergeEvidencePassageIds"] == ["p3"]
    unsupported = deepcopy(rows)
    unsupported[1]["sameAs"] = ["a"]
    assert len(merge_world_ontology({"npcs": unsupported}, pids)["npcs"]) == 2
    ambiguous = merge_world_ontology({"npcs": [*rows, {
        "rawId": "c", "scope": "s1", "passageIds": ["p3"],
        "trueName": "Bob", "aliases": ["doctor"]}]}, pids)
    assert ambiguous["scopedReferences"]["s1", "doctor"] is None


def test_ontology_parent_and_child_never_collapse():
    result = merge_world_ontology({"locations": [
        {"rawId": "building", "trueName": "Building", "scope": "s", "passageIds": ["p"]},
        {"rawId": "room", "trueName": "Room", "scope": "s", "passageIds": ["p"],
         "parentLocationId": "building", "sameAs": ["building"], "coReferenceEvidencePassageIds": ["p"]},
    ]}, {"p": {}})
    assert len(result["locations"]) == 2
    assert any("空间层级" in warning for warning in result["warnings"])


def test_distinct_locations_with_normalized_shared_alias_report_ambiguity():
    rows = [
        {"rawId": "east", "trueName": "Library", "scope": "house", "aliases": [" Study "], "passageIds": ["p2"]},
        {"rawId": "west", "trueName": "Office", "scope": "house", "aliases": ["STUDY"], "passageIds": ["p1"]},
    ]
    ontology = merge_world_ontology({"locations": rows}, {"p1": {}, "p2": {}})
    [ambiguity] = ontology["ambiguousAliases"]
    assert ambiguity["alias"].strip().casefold() == "study"
    assert ambiguity["scope"] == "house"
    assert ambiguity["candidateEntityIds"] == sorted(e["id"] for e in ontology["locations"])
    assert ambiguity["passageIds"] == ["p1", "p2"]


def test_storerooms_with_different_handles_need_evidence_to_merge():
    rows = [
        {"rawId": key, "scope": "depot", "trueName": "Storeroom", "passageIds": [pid]}
        for key, pid in (("east", "p1"), ("west", "p2"))
    ]
    passages = {"p1": {}, "p2": {}}
    separate = merge_world_ontology({"locations": rows}, passages)
    assert len(separate["locations"]) == 2
    [ambiguity] = separate["ambiguousAliases"]
    assert ambiguity["alias"].casefold() == "storeroom"
    assert ambiguity["candidateEntityIds"] == sorted(loc["id"] for loc in separate["locations"])
    assert ambiguity["passageIds"] == ["p1", "p2"]
    assert separate["scopedReferences"]["depot", "Storeroom"] is None

    linked = {**rows[1], "sameAs": ["east"], "coReferenceEvidencePassageIds": ["p2"]}
    merged = merge_world_ontology({"locations": [rows[0], linked]}, passages)
    assert len(merged["locations"]) == 1
    assert merged["ambiguousAliases"] == []


@pytest.mark.parametrize("reverse", [False, True])
def test_merged_npc_keeps_first_public_alias_in_document_order(reverse):
    class Provider:
        def extract_ontology(self, window):
            early, late = window.passage_ids[-2:]
            mentions = [
                {"rawId": "stranger", "trueName": "Grey coat", "safePublicAlias": "Grey coat",
                 "passageIds": [early]},
                {"rawId": "director", "trueName": "Director Fox", "safePublicAlias": "Director Fox",
                 "coreTruthConstraint": "The director was the stranger in the grey coat.",
                 "passageIds": [late], "sameAs": ["stranger"], "coReferenceEvidencePassageIds": [late]},
            ]
            return {"npcs": mentions[::-1] if reverse else mentions}

        def extract_mechanics(self, window, catalog):
            return {}

    source = load_source_text("# Station\n\nGrey coat waits.\n\nThe stranger is Director Fox.")
    package = compile_module_v2(source, Provider())
    [npc] = package["npcs"]
    assert npc["safePublicAlias"] == "Grey coat"
    assert npc["trueName"] == "Director Fox"
    assert npc["mergeEvidencePassageIds"] == [package["passages"][-1]["passageId"]]


@pytest.mark.parametrize(("collection", "private_field", "name_field", "name"), [
    ("npcs", "coreTruthConstraint", "trueName", "Guard"),
    ("items", "keeperTruth", "trueName", "Guard"),
    ("pregenCharacters", "secretHook", "name", "Alex"),
    ("scenes", "synopsis", "name", "Interlude"),
])
def test_same_chapter_namesakes_remain_separate_and_report_both_passages(collection, private_field, name_field, name):
    class Provider:
        def __init__(self, reverse=False):
            self.reverse = reverse

        def extract_ontology(self, window):
            first, second = window.passage_ids[-2:]
            rows = [
                {"rawId": "north", name_field: name, private_field: "North history", "passageIds": [first]},
                {"rawId": "south", name_field: name, private_field: "South history", "passageIds": [second]},
            ]
            return {collection: rows[::-1] if self.reverse else rows}

        def extract_mechanics(self, window, catalog):
            return {}

    source = load_source_text("# Gate\n\nNorth history\n\nSouth history")
    package = compile_module_v2(source, Provider())
    first, second = package["passages"][-2:]
    entities = package[collection]
    assert len(entities) == len({entity["id"] for entity in entities}) == 2
    assert {e[private_field]: [a["passageId"] for a in e["anchors"]] for e in entities} == {
        "North history": [first["passageId"]], "South history": [second["passageId"]],
    }
    if collection == "npcs":
        assert all(e["mergeEvidencePassageIds"] == [] for e in entities)
    [ambiguity] = package["diagnostics"]["ambiguousAliases"]
    assert ambiguity["alias"].casefold() == name.casefold()
    assert ambiguity["candidateEntityIds"] == sorted(e["id"] for e in entities)
    assert ambiguity["passageIds"] == sorted([first["passageId"], second["passageId"]])
    reordered = compile_module_v2(source, Provider(reverse=True))
    assert reordered[collection] == entities
    assert reordered["diagnostics"]["ambiguousAliases"] == [ambiguity]


@pytest.mark.parametrize("collection", ["npcs", "items", "locations"])
def test_exact_raw_id_controls_identity_even_with_coincident_passages(collection):
    rows = [{"rawId": key, "trueName": name, "scope": "gate", "passageIds": ["p"]}
            for key, name in [("watch", "Guard"), ("watch", "Porter"), ("Watch", "GUARD")]]
    ontology = merge_world_ontology({collection: rows}, {"p": {}})
    assert len({e["id"] for e in ontology[collection]}) == len(ontology[collection]) == 2
    [ambiguity] = ontology["ambiguousAliases"]
    assert ambiguity["alias"].casefold() == "guard"
    assert ambiguity["scope"] == "gate"
    assert ambiguity["candidateEntityIds"] == sorted(e["id"] for e in ontology[collection])
    assert ambiguity["passageIds"] == ["p"]
    assert ontology["scopedReferences"]["gate", "watch"] != ontology["scopedReferences"]["gate", "Watch"]
    assert all(ontology["scopedReferences"]["gate", name] is None for name in ("Guard", "GUARD"))
    assert ontology == merge_world_ontology({collection: rows[::-1]}, {"p": {}})


@pytest.mark.parametrize("evidence", [[], ["absent"], ["proof"]])
def test_explicit_item_link_requires_known_evidence(evidence):
    rows = [
        {"rawId": "key1", "trueName": "Key", "passageIds": ["p1"]},
        {"rawId": "key2", "trueName": "Key", "passageIds": ["p2"],
         "sameAs": ["key1"], "coReferenceEvidencePassageIds": evidence},
    ]
    result = merge_world_ontology({"items": rows}, {"p1": {}, "p2": {}, "proof": {}})
    if evidence == ["proof"]:
        [item] = result["items"]
        assert item["passageIds"] == ["p1", "p2", "proof"]
        assert result["ambiguousAliases"] == []
    else:
        assert len(result["items"]) == 2
        assert any(a["alias"].casefold() == "key" for a in result["ambiguousAliases"])


@pytest.mark.parametrize("ambiguous", [False, True])
def test_evidenced_same_as_name_needs_one_other_candidate(ambiguous):
    rows = [
        {"rawId": "first", "trueName": "Guard", "passageIds": ["p1"]},
        {"rawId": "second", "trueName": "Guard", "passageIds": ["p2"],
         "sameAs": ["Guard"], "coReferenceEvidencePassageIds": ["proof"]},
    ]
    if ambiguous:
        rows.append({"rawId": "third", "trueName": "Guard", "passageIds": ["p3"]})
    result = merge_world_ontology({"npcs": rows}, {p: {} for p in ("p1", "p2", "p3", "proof")})
    if ambiguous:
        assert len(result["npcs"]) == 3
        assert all(npc["mergeEvidencePassageIds"] == [] for npc in result["npcs"])
        assert any(entry["alias"] == "Guard" for entry in result["ambiguousAliases"])
    else:
        [npc] = result["npcs"]
        assert npc["mergeEvidencePassageIds"] == ["proof"]


def test_stage1_quotes_survive_merge_and_missing_quote_uses_whole_passage(source):
    class Provider:
        def extract_ontology(self, window):
            pid = window.passage_ids[-1]
            return {"npcs": [
                {"rawId": "first", "trueName": "Ada", "passageIds": [pid], "quote": "😀 cafe\u0301"},
                {"rawId": "second", "trueName": "Ada", "passageIds": [pid], "quote": "cabinet",
                 "sameAs": ["first"], "coReferenceEvidencePassageIds": [pid]},
                {"rawId": "bad", "trueName": "Ada", "passageIds": [pid], "quote": "fabricated",
                 "coreTruthConstraint": "保留段落证据"},
            ]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(source, Provider())
    assert len(package["npcs"]) == 2
    merged, fallback = sorted(package["npcs"], key=lambda row: row["coreTruthConstraint"])
    assert {anchor["exactQuote"] for anchor in merged["anchors"]} == {"😀 café", "cabinet"}
    assert fallback["coreTruthConstraint"] == "保留段落证据"
    assert "exactQuote" not in fallback["anchors"][0]
    assert not package["diagnostics"]["quarantinedItems"]


def test_candidate_normalization_keeps_private_text_out_of_public_fields(source):
    raw = dict(trueName="Ada", passageIds=["p"], secret="三", keeperNotes=" 二 ",
               coreTruthConstraint="一", keeperTruth="二", commentary="旁注", confidence=0.9)
    npc = NpcCandidateV2.model_validate(raw)
    assert npc.coreTruthConstraint == "一\n\n二\n\n三"
    assert npc.safePublicAlias == "未确认身份的人物" and npc.publicAppearance is None
    assert "secret" in raw
    assert validate_stage2_input("clues", {**clue_row("p"), "reasoning": "旁注"}) == clue_row("p")
    with pytest.raises(ValidationError):
        NpcCandidateV2.model_validate({**raw, "secret": False})
    with pytest.raises(ValidationError):
        validate_stage2_input("clues", {**clue_row("p"), "injected": True})
    compiled = compile_module_v2(source, GraphProvider())
    with pytest.raises(ValidationError):
        validate_row("npcs", {**compiled["npcs"][0], "commentary": "旁注"})


def test_npc_truth_limit_is_utf16_safe_per_candidate_and_after_merge(source):
    raw = dict(trueName="Ada", passageIds=["p"], keeperTruth="甲" * 19_999 + "😀")
    assert NpcCandidateV2.model_validate(raw).coreTruthConstraint == "甲" * 19_999

    class Provider(GraphProvider):
        def extract_ontology(self, window):
            batch = super().extract_ontology(window)
            [row] = batch["npcs"]
            batch["npcs"] = [{**row, "secret": text, "role": text[:300]}
                             for text in ("A" * 11_001, "😀" * 6_000)]
            return batch

    package = compile_module_v2(source, Provider())
    [npc] = package["npcs"]
    assert 19_999 <= utf16_length(npc["coreTruthConstraint"]) <= 20_000
    assert not package["diagnostics"]["quarantinedItems"]
    parse_with_compiled_protocol(package)


def test_ambiguous_quotes_and_folded_whitespace_roundtrip_with_exact_utf16_slices():
    source = load_source_text("# 废品站\n\n😀 废品站在此，警察局与警察局。墙上   留有\t  🦋 标志。")

    class Provider:
        def extract_ontology(self, window):
            return {"scenes": [{"name": "废品站", "passageIds": list(window.passage_ids), "quote": "废品站"}],
                    "locations": [{"trueName": "警察局", "passageIds": [window.passage_ids[-1]], "quote": "警察局"}]}

        def extract_mechanics(self, window, catalog):
            return {"clues": [{**clue_row(window.passage_ids[-1]), "quote": "墙上 留有 🦋"}]}

    package = compile_module_v2(source, Provider())
    assert not package["diagnostics"]["quarantinedItems"]
    for kind in ("scenes", "locations"):
        for anchor in package[kind][0]["anchors"]:
            passage = next(p for p in package["passages"] if p["passageId"] == anchor["passageId"])
            assert "exactQuote" not in anchor and all(passage[k] == v for k, v in anchor.items())
    assert all("excerpt" not in ref for ref in package["scenes"][0]["sourceRefs"])
    _, _, index = slice_source_to_passages(source, "source")
    [anchor] = package["clues"][0]["anchors"]
    assert anchor["exactQuote"] == index.text[index.text.index("墙上"):index.text.index("🦋") + 1]
    parse_with_compiled_protocol(package, normalized_text=index.text)


def test_merged_subitems_resolve_local_clues_checks_and_conditions_in_their_own_windows():
    class Provider:
        def extract_ontology(self, window):
            label = window.heading_path[-1]
            pid = window.passage_ids[-1]

            def mention(key):
                link = {"sameAs": [key + "A"], "coReferenceEvidencePassageIds": [pid]} if label == "B" else {}
                return {"rawId": key + label, "passageIds": [pid], **link}

            return {
                "npcs": [{**mention("npc"), "trueName": "Ada", "dialogueTopics": [{
                    "topic": label, "triggerKeywords": [], "disclosure": "requires_check",
                    "checkId": "roll", "responseSummary": "", "revealedClueIds": ["key"]}]}],
                "locations": [{**mention("place"), "trueName": "Room", "conditionalVariants": [{
                    "id": "variant", "condition": {"kind": "has_clue", "clueId": "key"},
                    "publicText": label, "unlockedClueIds": ["key"]}]}],
                "scenes": [{**mention("scene"), "name": "Arrival",
                            "clueIds": ["key"], "suggestedCheckIds": ["roll"]}],
            }

        def extract_mechanics(self, window, catalog):
            label = window.heading_path[-1]
            pid = window.passage_ids[-1]
            return {"clues": [{**clue_row(pid, key="key"), "title": label}],
                    "checks": [{**check_row(pid, carrier="Room"), "triggerAction": label}]}

    package = compile_module_v2(load_source_text("# A\n\n第一段\n\n# B\n\n第二段"), Provider())
    assert not package["diagnostics"]["quarantinedItems"]
    clues = {row["title"]: row["id"] for row in package["clues"]}
    checks = {row["triggerAction"]: row["id"] for row in package["checks"]}
    [npc], [scene], [location] = package["npcs"], package["scenes"], package["locations"]
    assert set(scene["clueIds"]) == set(clues.values())
    assert set(scene["suggestedCheckIds"]) == set(checks.values())
    assert len(npc["dialogueTopics"]) == len({v["id"] for v in location["conditionalVariants"]}) == 2
    for topic in npc["dialogueTopics"]:
        assert topic["revealedClueIds"] == [clues[topic["topic"]]]
        assert topic["checkId"] == checks[topic["topic"]]
    for variant in location["conditionalVariants"]:
        assert variant["unlockedClueIds"] == [clues[variant["publicText"]]]
        assert variant["condition"]["clueId"] == clues[variant["publicText"]]
    assert "_subScopes" not in json.dumps(package)
    parse_with_compiled_protocol(package)


def test_read_only_context_is_bounded_and_cannot_supply_evidence():
    source = load_source_text("# A\n\n" + "😀" * 780 + "前文\n\n# B\n\n后文")
    seen = []

    class Provider:
        def extract_ontology(self, window):
            seen.append(window)
            row = {"trueName": "Ada", "rawId": window.heading_path[-1], "passageIds": [window.passage_ids[-1]]}
            if window.context_before:
                row.update(sameAs=["A"], coReferenceEvidencePassageIds=list(window.context_before_passage_ids))
                return {"npcs": [row, {"trueName": "前文", "passageIds": list(window.context_before_passage_ids)}]}
            return {"npcs": [row]}

        def extract_mechanics(self, window, catalog):
            return {"clues": [clue_row(window.context_before_passage_ids[-1])]} if window.context_before else {}

    package = compile_module_v2(source, Provider())
    [a, b] = seen
    assert not a.context_before and b.context_before.endswith("前文")
    assert 0 < utf16_length(b.context_before) <= 1200
    assert set(b.context_before_passage_ids) <= set(a.passage_ids)
    assert not set(b.passage_ids).intersection(a.passage_ids)
    assert "前文" not in b.prompt and all("前文" not in body for _, body in b.blocks)
    assert len(package["npcs"]) == 2 and not package["clues"]
    assert {q["rawKind"] for q in package["diagnostics"]["quarantinedItems"]} == {"npcs", "clues"}


ADJUDICATION_KEY = "org.coc-room.parser-adjudication.v1"


class TicketProvider:
    # 只替换测试中的模型响应，沿用编译器对真实适配器类型的判断。
    transport = CodexCliExtractor()

    def __init__(self, answer="same_entity"):
        self.answer = answer
        self.calls = []

    def extract_ontology(self, window):
        return {"locations": [{"rawId": f"yard{i}", "trueName": "废品站", "safePublicName": "院子",
                               "passageIds": [pid]} for i, pid in enumerate(window.passage_ids)]}

    def extract_mechanics(self, window, catalog):
        self.catalog = catalog
        return {"checks": [check_row(pid, key=f"roll{i}", carrier=f"yard{i}")
                           for i, pid in enumerate(window.passage_ids)]}

    def adjudicate_ambiguities(self, tickets):
        self.calls.append(tickets)
        return {"resolutions": [{"ticketId": ticket["ticketId"], "resolution": self.answer,
                                 "evidencePassageIds": [ticket["passages"][0]["passageId"]]}
                                for ticket in tickets]}


@pytest.mark.parametrize("answer", ["same_entity", "distinct_entities", "uncertain"])
def test_single_ticket_batch_rebuilds_references_and_keeps_decisions_out_of_warnings(answer):
    provider = TicketProvider(answer)
    package = compile_module_v2(load_source_text("# 废品站\n\n回到废品站"), provider)
    [[ticket]] = provider.calls
    assert len(ticket["candidates"]) == 2
    assert all("废品站" in p["text"] for p in ticket["passages"])
    assert len(provider.catalog) == len(package["locations"]) == (1 if answer == "same_entity" else 2)
    assert {check["carrier"]["entityId"] for check in package["checks"]} == {loc["id"] for loc in package["locations"]}
    assert all(loc["safePublicName"] == "院子" for loc in package["locations"])
    assert not package["diagnostics"]["warnings"] and not package["diagnostics"]["quarantinedItems"]
    assert bool(package["diagnostics"]["ambiguousAliases"]) == (answer == "uncertain")
    if answer == "uncertain":
        assert ADJUDICATION_KEY not in package["extensions"]
    else:
        report = package["extensions"][ADJUDICATION_KEY]
        assert report["version"] == 1 and len(report["entries"]) == 1
        assert ("已自动合并同名地点：废品站（2 处提及）" if answer == "same_entity" else "不同对象") in report["entries"][0]
        assert "v2_" not in str(report)
    parse_with_compiled_protocol(package)


@pytest.mark.parametrize("evidence", [None, [], ["P0001", "P0003"]], ids=["omitted", "empty", "foreign"])
def test_distinct_entities_without_verified_evidence_keeps_alias_ambiguous(evidence):
    class UnverifiedDistinct(TicketProvider):
        def adjudicate_ambiguities(self, tickets):
            batch = super().adjudicate_ambiguities(tickets)
            [answer] = batch["resolutions"]
            if evidence is None:
                del answer["evidencePassageIds"]
            else:
                answer["evidencePassageIds"] = evidence
            return batch

    source = load_source_text("# 废品站\n\n回到废品站")
    provider = UnverifiedDistinct("distinct_entities")
    package = compile_module_v2(source, provider)
    baseline = compile_module_v2(source, TicketProvider("uncertain"))
    assert len(provider.calls) == 1
    assert package["diagnostics"]["ambiguousAliases"] == baseline["diagnostics"]["ambiguousAliases"]
    assert package["diagnostics"]["ambiguousAliases"]
    assert ADJUDICATION_KEY not in package["extensions"]


@pytest.mark.parametrize("mode", ["offline", "disabled", "no-tickets"])
def test_adjudication_has_no_call_without_all_three_gates(mode):
    provider = TicketProvider()
    if mode == "offline":
        provider.transport = None
    source = load_source_text("废品站" if mode == "no-tickets" else "废品站\n\n回到废品站")
    package = compile_module_v2(source, provider, enable_ai_adjudication=mode != "disabled")
    assert not provider.calls and ADJUDICATION_KEY not in package["extensions"]
    assert bool(package["diagnostics"]["ambiguousAliases"]) == (mode != "no-tickets")
    with pytest.raises(ValueError):
        compile_module_v2(source, provider, enable_ai_adjudication="false")


@pytest.mark.parametrize("invalid", ["no-proof", "foreign-proof", "unknown-id", "duplicate", "extra", "failure"])
def test_invalid_adjudication_cannot_change_deterministic_result(invalid):
    class Invalid(TicketProvider):
        def adjudicate_ambiguities(self, tickets):
            batch = super().adjudicate_ambiguities(tickets)
            [answer] = batch["resolutions"]
            if invalid == "failure":
                raise RuntimeError("transport unavailable")
            if invalid == "duplicate":
                batch["resolutions"].append(answer)
            if invalid == "extra":
                answer["publicName"] = "改写公开名称"
            if invalid == "unknown-id":
                answer["ticketId"] = "invented"
            if invalid == "no-proof":
                answer["evidencePassageIds"] = []
            if invalid == "foreign-proof":
                answer["evidencePassageIds"] = ["P0003"]
            return batch

        def extract_ontology(self, window):
            return {"locations": super().extract_ontology(window)["locations"][:2]}

        def extract_mechanics(self, window, catalog):
            return {}

    source = load_source_text("# 废品站\n\n回到废品站\n\n无关段落")
    provider = Invalid()
    package = compile_module_v2(source, provider)
    baseline = compile_module_v2(source, provider, enable_ai_adjudication=False)
    assert len(provider.calls) == 1
    assert package["diagnostics"] == baseline["diagnostics"] and ADJUDICATION_KEY not in package["extensions"]
    assert package["locations"] == baseline["locations"]


@pytest.mark.parametrize("mode", ["closure", "contradiction", "mixed", "parent", "overflow"])
def test_whole_equivalence_class_is_verified_before_merging(mode):
    class Linked(TicketProvider):
        def extract_ontology(self, window):
            pid = window.passage_ids[0]
            rows = [{"rawId": name, "trueName": name, "passageIds": [pid], "aliases": aliases}
                    for name, aliases in (("Amy", ["ab", "ac"]), ("Bea", ["ab", "bc"]), ("Cara", ["bc", "ac"]))]
            if mode == "mixed":
                return {"npcs": rows[:1], "locations": rows[1:2]}
            if mode == "parent":
                rows[1]["parentLocationId"] = "Amy"
                return {"locations": rows[:2]}
            if mode == "overflow":
                for row in rows:
                    row["coreTruthConstraint"] = row["trueName"] + "😀" * 4_000
            return {"npcs": rows}

        def extract_mechanics(self, window, catalog):
            return {}

        def adjudicate_ambiguities(self, tickets):
            response = super().adjudicate_ambiguities(tickets)
            for ticket, answer in zip(tickets, response["resolutions"], strict=True):
                if ticket["alias"] == "ac":
                    answer["resolution"] = "distinct_entities" if mode == "contradiction" else "uncertain"
            return response

    provider = Linked()
    package = compile_module_v2(load_source_text("Amy Bea Cara"), provider)
    # 跨类型同名不再发起无意义的消歧，其他保护分支仍须实际走过裁决。
    assert len(provider.calls) == (0 if mode == "mixed" else 1)
    assert not package["diagnostics"]["quarantinedItems"]
    if mode == "closure":
        [npc] = package["npcs"]
        assert npc["mergeEvidencePassageIds"] == ["P0001"]
        assert not package["diagnostics"]["ambiguousAliases"]
    else:
        assert ADJUDICATION_KEY not in package["extensions"]
        assert bool(package["diagnostics"]["ambiguousAliases"]) == (mode != "mixed")
        assert len(package["npcs"] + package["locations"]) == (2 if mode in ("mixed", "parent") else 3)


def test_ticket_budget_does_not_split_groups_or_issue_second_call():
    class Many(TicketProvider):
        def extract_ontology(self, window):
            return {"locations": [{"rawId": f"place{i}", "trueName": f"站点{i // 2}",
                                   "passageIds": [window.passage_ids[0]]} for i in range(80)]}

        def extract_mechanics(self, window, catalog):
            return {}

    provider = Many()
    package = compile_module_v2(load_source_text("重复站点"), provider)
    [tickets] = provider.calls
    assert 0 < len(tickets) <= 16
    assert utf16_length(json.dumps(tickets, ensure_ascii=False, separators=(",", ":"))) <= 16_000
    assert len(package["diagnostics"]["ambiguousAliases"]) == 40 - len(tickets)


@pytest.mark.parametrize("answer", ["same_entity", "distinct_entities", "uncertain"])
def test_resolved_unsupported_claim_does_not_leave_a_stale_warning(answer):
    class Unsupported(TicketProvider):
        def extract_ontology(self, window):
            return {"npcs": [
                {"rawId": "a", "trueName": "Ada", "passageIds": [window.scope]},
                {"rawId": "b", "trueName": "Bea", "passageIds": [window.scope], "sameAs": ["a"]},
            ]}

        def extract_mechanics(self, window, catalog):
            return {}

    package = compile_module_v2(load_source_text("Ada 和 Bea"), Unsupported(answer))
    assert bool(package["diagnostics"]["warnings"]) == (answer == "uncertain")
    assert bool(package["diagnostics"]["ambiguousAliases"]) == (answer == "uncertain")


def test_deepseek_ticket_and_read_only_context_share_usage_and_strict_transport():
    seen = []

    def respond(request):
        body = json.loads(request.content)
        data = json.loads(body["input"])
        seen.append(data)
        result = {}
        if data["stage"] == "ontology":
            result = {"locations": [{"trueName": "废品站", "rawId": "yard",
                                     "passageIds": [data["passageIds"][0]]}]}
        elif data["stage"] == "adjudication":
            assert body["max_output_tokens"] <= 4096
            [ticket] = data["tickets"]
            result = {"resolutions": [{"ticketId": ticket["ticketId"], "resolution": "same_entity",
                                       "evidencePassageIds": [p["passageId"] for p in ticket["passages"]]}]}
        text = json.dumps({"payload_json": json.dumps(result)})
        return httpx.Response(200, json={"status": "completed", "output": [{"type": "message",
            "content": [{"type": "output_text", "text": text}]}]})

    source = load_source_text("\n\n".join(f"废品站{i}" + "甲" * 1800 for i in range(12)))
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        provider = cli.StructuredV2StageProvider(DeepSeekResponsesExtractor(api_key="test", client=client),
                                                 observe_usage=True)
        package = compile_module_v2(source, provider)
    assert len(package["locations"]) == 1
    assert provider.calls == 5
    assert [item["stage"] for item in seen] == ["ontology", "ontology", "adjudication", "mechanics", "mechanics"]
    for first, second in ((seen[0], seen[1]), (seen[3], seen[4])):
        assert not first["context_before"] and 0 < utf16_length(second["context_before"]) <= 1200
        assert not set(first["passageIds"]).intersection(second["passageIds"])
        assert utf16_length(second["context_before"] + second["source_window"]) <= 16_000


def test_sidecar_adjudication_uses_structured_transport_and_no_review_banner(monkeypatch):
    stages = []

    def respond(self, **kwargs):
        request = json.loads(kwargs["prompt"])
        stages.append(request["stage"])
        if request["stage"] == "adjudication":
            [ticket] = request["tickets"]
            data = {"resolutions": [{"ticketId": ticket["ticketId"], "resolution": "same_entity",
                                     "evidencePassageIds": [ticket["passages"][0]["passageId"]]}]}
        else:
            assert "context_before" in request and "read-only" in kwargs["developer_instructions"]
            data = {"locations": [{"trueName": "废品站", "passageIds": [pid], "rawId": pid}
                                  for pid in request["passageIds"]]} if request["stage"] == "ontology" else {}
        return json.dumps({"payload_json": json.dumps(data)})

    monkeypatch.setattr(CodexCliExtractor, "_run_json_task", respond)
    emitted = []
    cli.process_request({"action": "parse_module", "source_text": "# 废品站\n\n回到废品站",
                         "provider": "codex", "model": ""}, emitted.append)
    result = emitted[-1]
    assert stages == ["ontology", "adjudication", "mechanics"]
    assert result["type"] == "result" and result["usage"]["calls"] == 3
    assert result["parseStatus"] == "ready_for_review" and result["warnings"] == []
    assert result["module"]["extensions"][ADJUDICATION_KEY]["entries"]


def test_catalog_is_local_and_compact():
    catalogs = []

    class Provider:
        def extract_ontology(self, window):
            place = "Alpha" if "Alpha" in window.prompt else "Beta"
            return {"locations": [{"rawId": place, "trueName": place,
                "safePublicName": place, "passageIds": [window.passage_ids[-1]],
                "keeperOverview": "private material " * 500}]}

        def extract_mechanics(self, window, catalog):
            catalogs.append(catalog)
            return {}

    compile_module_v2(load_source_text("# Alpha\n\nQuiet.\n\n# Beta\n\nEmpty."), Provider())
    assert [[row["name"] for row in catalog] for catalog in catalogs] == [["Alpha"], ["Beta"]]
    assert all(set(row) == {"id", "kind", "name", "aliases"} for cat in catalogs for row in cat)
    assert len(json.dumps(catalogs)) < 1000


def test_bad_rows_are_local_and_required_dependents_cascade(source):
    class Provider(GraphProvider):
        def extract_mechanics(self, window, catalog):
            pid = window.passage_ids[-1]
            bad = check_row(pid, key="bad")
            bad["difficulty"] = "impossible"
            depends = clue_row(pid, key="depends")
            depends["discoveryPaths"][0].update(method="check", checkId="bad")
            preserved = clue_row(pid, key="good")
            wrong_quote = clue_row(pid, key="quote")
            wrong_quote["quote"] = "fabricated quotation"
            return {"checks": [bad, False], "clues": [depends, preserved, wrong_quote],
                    "locationEdges": "wrong envelope field"}

    package = compile_module_v2(source, Provider())
    assert not package["checks"]
    assert len(package["clues"]) == 2
    assert "exactQuote" not in package["clues"][1]["anchors"][0]
    assert len(package["locations"]) == 1
    quarantined = package["diagnostics"]["quarantinedItems"]
    assert {row.get("rawId") for row in quarantined} >= {"bad", "depends"}
    assert any("关联条目" in row["reason"] for row in quarantined)
    assert any("缺少可读取的内容" in row["reason"] for row in quarantined)
    assert any("列表格式" in row["reason"] for row in quarantined)


def broken_condition():
    return {"kind": "all", "items": [
        {"kind": "day_range", "minDay": 1, "maxDay": 5},
        {"kind": "not", "item": {"kind": "has_clue", "clueId": "missing"}},
        {"kind": "any", "items": [{"kind": "holds_item", "itemId": "missing-item"},
                                  {"kind": "at_location", "locationId": "missing-location"}]},
    ]}


class ConditionProvider(GraphProvider):
    def extract_ontology(self, window):
        batch = super().extract_ontology(window)
        batch["locations"][0]["conditionalVariants"] = [{"id": "variant",
            "condition": broken_condition(), "publicText": "", "unlockedClueIds": []}]
        return batch

    def extract_mechanics(self, window, catalog):
        pid = window.passage_ids[-1]
        checks = []
        for kind, carrier in (("location", "room"), ("item", "key"), ("npc", "guard"), ("scene", "scene")):
            check = check_row(pid, key=kind, carrier=carrier, kind=kind)
            check["precondition"] = broken_condition()
            checks.append(check)
        clue = clue_row(pid)
        clue["discoveryPaths"][0]["condition"] = broken_condition()
        return {"checks": checks, "clues": [clue], "sentinelRules": [{
            "id": "rule", "passageIds": [pid], "category": "timeline", "title": "Wait",
            "summary": "Wait until day three", "triggerCondition": broken_condition()}],
            "endings": [{"id": "end", "passageIds": [pid], "title": "Escape",
            "condition": broken_condition(), "publicOutcomeDraft": "", "keeperEpilogueNotes": ""}]}


def test_broken_condition_leaves_survive_as_unknown_in_every_position(source):
    package = compile_module_v2(source, ConditionProvider())
    assert {row["carrier"]["kind"] for row in package["checks"]} == {"location", "item", "npc", "scene"}
    conditions = [row["precondition"] for row in package["checks"]] + [
        package["locations"][0]["conditionalVariants"][0]["condition"],
        package["clues"][0]["discoveryPaths"][0]["condition"],
        package["sentinelRules"][0]["triggerCondition"], package["endings"][0]["condition"]]
    for condition in conditions:
        assert condition["items"][1]["item"]["kind"] == "quarantined_ref"
        assert condition["items"][1]["item"]["rawRef"] == "missing"
        assert all(leaf["kind"] == "quarantined_ref" for leaf in condition["items"][2]["items"])
        CONDITION_ADAPTER.validate_python(condition)
    assert not package["diagnostics"]["quarantinedItems"]


@pytest.mark.parametrize("invalid", [
    {"kind": "all", "items": []}, {"kind": "day_range", "minDay": 3, "maxDay": 1},
    {"kind": "day_range", "maxDay": 10**550},
    {"kind": "flag", "key": "x", "equals": float("nan")},
    {"kind": "has_clue", "clueId": 1}, {"kind": "not", "item": {"kind": "invented"}},
])
def test_condition_ast_rejects_invalid_shapes(invalid):
    with pytest.raises(ValidationError):
        CONDITION_ADAPTER.validate_python(invalid)


def test_parallel_windows_keep_a_quarantined_local_reference_unknown():
    both_windows = Barrier(2)

    class Provider:
        def extract_ontology(self, window):
            first = "First" in window.prompt
            return {"items": [{"trueName": "Key", "rawId": "key",
                               "passageIds": [window.passage_ids[0] if first else "missing"]}]}

        def extract_mechanics(self, window, catalog):
            both_windows.wait(timeout=5)
            pid = window.passage_ids[0]
            clue = clue_row(pid, key="lead")
            if "First" in window.prompt:
                return {"clues": [clue]}
            # A clue with this local handle exists in both windows. A reference
            # in Second must retain its own rejected target, even though First
            # produced a valid clue with the same handle.
            clue["passageIds"] = ["missing"]
            return {"clues": [clue], "endings": [{
                "id": "escape", "title": "Escape", "passageIds": [pid],
                "condition": {"kind": "all", "items": [
                    {"kind": "not", "item": {"kind": "has_clue", "clueId": "lead"}},
                    {"kind": "holds_item", "itemId": "key"},
                ]},
                "publicOutcomeDraft": "", "keeperEpilogueNotes": "",
            }]}

    package = compile_module_v2(load_source_text("# First\n\n# Second"), Provider(), workers=2)
    assert len(package["clues"]) == 1
    assert len(package["items"]) == 1
    first, second = package["endings"][0]["condition"]["items"]
    assert (first["item"]["kind"], first["item"]["rawRef"]) == ("quarantined_ref", "lead")
    assert (second["kind"], second["rawRef"]) == ("quarantined_ref", "key")
    assert [q["rawId"] for q in package["diagnostics"]["quarantinedItems"]] == ["key", "lead"]


def pdf_bytes(lines, *, rectangles=()):
    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"),
        NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"):
        DictionaryObject({NameObject("/F1"): writer._add_object(font)})})
    commands = [f"{x} {y} {width} {height} re S" for x, y, width, height in rectangles]
    for text, x, y, rotated in lines:
        matrix = f"0 1 -1 0 {x} {y}" if rotated else f"1 0 0 1 {x} {y}"
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        commands.append(f"BT /F1 12 Tf {matrix} Tm ({escaped}) Tj ET")
    stream = DecodedStreamObject()
    stream.set_data("\n".join(commands).encode("ascii"))
    page[NameObject("/Contents")] = writer._add_object(stream)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def load_pdf(data):
    text, pages = pdf_to_markdown(data)
    return LoadedSource(text=text, name="columns.pdf", sha256=hashlib.sha256(data).hexdigest(),
        media_type="text/markdown", input_media_type="application/pdf", pdf_pages=pages)


def table_pdf(*pages, margins=False):
    writer = PdfWriter()
    for rows in pages:
        lines = [(row, 40, 700 - 22 * i, False) for i, row in enumerate(rows)]
        if margins:
            lines = [("Keeper notes", 40, 775, False), *lines, ("Station", 40, 20, False)]
        writer.append(io.BytesIO(pdf_bytes(lines)))
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


@pytest.mark.parametrize("bordered", [True, False], ids=["bordered", "unbordered"])
@pytest.mark.parametrize("separator", [True, False], ids=["marked-header", "inferred-header"])
def test_pdf_table_continuation_keeps_header_and_exact_page_spans(bordered, separator):
    def row(cells):
        return f"| {cells} |" if bordered else cells

    header = row("Name | Outcome")
    first_rows = [header]
    if separator:
        first_rows.append(row("--- | ---"))
    first_rows.append(row("Ada | Open"))
    second_rows = [row("Bea | Shut"), row("Cal | Lost")]
    data = table_pdf(first_rows, second_rows)
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    first, second = passages
    assert [(p["passageId"], p["pageNumber"], p["kind"]) for p in passages] == [
        ("P0001", 1, "table"), ("P0002", 2, "table")]
    assert second["headingPath"] == [f"表头：{header}（续自 P0001）"]
    assert "table_header_uncertain" in second["layoutWarnings"]
    assert index.passage_text(first).splitlines() == first_rows
    assert index.passage_text(second).splitlines() == second_rows


def test_single_unbordered_pipe_line_stays_prose():
    text = "Keeper notes | private\n# Name | Outcome\n\nUse either route."
    _, passages, index = slice_source_to_passages(load_source_text(text), "notes")
    assert [(p["kind"], index.passage_text(p)) for p in passages] == [
        ("prose", "Keeper notes | private"), ("heading", "# Name | Outcome"), ("prose", "Use either route."),
    ]


@pytest.mark.parametrize("text", [
    "Bea |", "| Lost", "|", "|\n|", "Keep \\| notes", "Name | Note\nA | B | C",
])
def test_isolated_or_mismatched_unbordered_pipe_lines_stay_prose(text):
    _, passages, index = slice_source_to_passages(load_source_text(text), "notes")
    [prose] = passages
    assert prose["kind"] == "prose" and prose["extractionOrigin"] == "digital_text"
    assert index.passage_text(prose) == text


def test_fully_bordered_single_column_table_keeps_empty_rows():
    text = "| Name |\n| --- |\n| Bea |\n| |"
    _, passages, index = slice_source_to_passages(load_source_text(text), "records")
    [table] = passages
    assert table["kind"] == "table" and table["layoutWarnings"] == []
    assert index.passage_text(table) == text


@pytest.mark.parametrize("bordered", [False, True], ids=["unbordered", "bordered"])
@pytest.mark.parametrize("separator", [False, True], ids=["inferred-prior-header", "marked-prior-header"])
def test_pdf_unmarked_distinct_table_header_is_uncertain_and_keeps_exact_spans(bordered, separator):
    first_rows = ["Name | Outcome", "Ada | Open"]
    if separator:
        first_rows.insert(1, "--- | ---")
    second_rows = ["Tool | Price", "Key | 2"]
    if bordered:
        first_rows = [f"| {row} |" for row in first_rows]
        second_rows = [f"| {row} |" for row in second_rows]
    data = table_pdf(first_rows, second_rows)
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    first, second = passages
    assert [p["kind"] for p in passages] == ["table", "table"]
    assert [p["pageNumber"] for p in passages] == [1, 2]
    assert "table_header_uncertain" in second["layoutWarnings"]
    assert index.passage_text(first).splitlines() == first_rows
    assert index.passage_text(second).splitlines() == second_rows


@pytest.mark.parametrize("separator", [False, True], ids=["unmarked-repeat", "marked-repeat"])
def test_pdf_repeated_matching_header_preserves_certain_continuation(separator):
    first_rows = ["Name | Outcome", "--- | ---", "Ada | Open"]
    second_rows = ["Name | Outcome", "Bea | Shut"]
    if separator:
        second_rows.insert(1, "--- | ---")
    data = table_pdf(first_rows, second_rows)
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    first, second = passages
    assert second["headingPath"] == ["表头：Name | Outcome（续自 P0001）"]
    assert "table_header_uncertain" not in second["layoutWarnings"]
    assert index.passage_text(first).splitlines() == first_rows
    assert index.passage_text(second).splitlines() == second_rows


@pytest.mark.parametrize("bordered", [True, False], ids=["bordered", "unbordered"])
def test_pdf_table_continues_past_page_margins_but_stops_at_body_gap(bordered):
    rows = [
        ["Name | Outcome", "--- | ---", "Ada | Open"],
        ["Bea | Shut"],
        ["Cal | Lost"],
        [],
        ["Ed | Safe", "Fay | Found"],
    ]
    if bordered:
        rows = [[f"| {row} |" for row in page] for page in rows]
    data = table_pdf(*rows, margins=True)
    _, passages, _ = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    tables = [p for p in passages if p["kind"] == "table"]
    assert [p["pageNumber"] for p in tables] == [1, 2, 3, 5]
    expected = f"表头：{rows[0][0]}（续自 {tables[0]['passageId']}）"
    assert all(expected in table["headingPath"] for table in tables[1:3])
    assert expected not in tables[-1]["headingPath"]


@pytest.mark.parametrize("next_rows", [
    ["| Tool | Price |", "| --- | --- |", "| Key | 2 |"],
    ["| Key | 2 | Blue |", "| Box | 3 | Red |"],
    ["Equipment", "| Key | 2 |", "| Box | 3 |"],
], ids=["new-header", "new-width", "intervening-body"])
def test_pdf_independent_tables_do_not_inherit_previous_header(next_rows):
    first_rows = ["| Name | Outcome |", "| --- | --- |", "| Ada | Open |"]
    data = table_pdf(first_rows, next_rows)
    _, passages, _ = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    [table] = [p for p in passages if p["pageNumber"] == 2 and p["kind"] == "table"]
    assert not any("P0001" in label for label in table["headingPath"])


@pytest.mark.parametrize("boxed", [False, True])
def test_sparse_real_pdf_reads_left_column_before_single_right_block(boxed):
    data = pdf_bytes([
        ("LEFT A", 40, 700, False), ("RIGHT A", 330, 670, False), ("LEFT B", 40, 640, False),
    ], rectangles=[(320, 650, 120, 40)] if boxed else [])
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    assert [index.passage_text(p) for p in passages] == ["LEFT A", "LEFT B", "RIGHT A"]
    assert [p["kind"] for p in passages] == ["prose", "prose", "keeper_box" if boxed else "prose"]
    assert all("column_interleave_risk" not in p["layoutWarnings"] for p in passages)


@pytest.mark.parametrize(("right_x", "expected_risk"), [(330, False), (328, True)])
def test_sparse_pdf_gutter_tolerates_four_points_at_different_heights(right_x, expected_risk):
    # In 12pt Helvetica the last W ends at x=334.4; R starts at right_x + 0.95.
    long_left = "W" * 26
    data = pdf_bytes([
        (long_left, 40, 700, False), ("RIGHT A", right_x, 670, False),
        ("LEFT B", 40, 640, False),
    ])
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    assert any("column_interleave_risk" in p["layoutWarnings"] for p in passages) == expected_risk
    if not expected_risk:
        assert [index.passage_text(p) for p in passages] == [long_left, "LEFT B", "RIGHT A"]


def test_sparse_pdf_preserves_vertical_order_for_separate_body_regions():
    data = pdf_bytes([
        ("Page header", 40, 780, False), ("An upper paragraph", 330, 660, False),
        ("A lower paragraph", 40, 250, False), ("Page footer", 330, 24, False),
    ])
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    assert [index.passage_text(p) for p in passages] == [
        "Page header", "An upper paragraph", "A lower paragraph", "Page footer"]
    assert not any("column_interleave_risk" in p["layoutWarnings"] for p in passages)


@pytest.mark.parametrize("marker", [
    "[KP框]", "[守秘人框]", "Keeper Box:", "> [!WARNING]", "> [!CAUTION]", "[!IMPORTANT]",
])
def test_keeper_box_markers_do_not_become_read_aloud(marker):
    secret = "> Private instruction" if marker.startswith(">") else "Private instruction"
    source = load_source_text(f"{marker}\n{secret}\n\n> A public sound.")
    _, passages, index = slice_source_to_passages(source, "source")
    assert [p["kind"] for p in passages if "Private" in index.passage_text(p)] == ["keeper_box"]
    assert passages[-1]["kind"] == "read_aloud"


@pytest.mark.parametrize("heading_x", [40, 230])
def test_real_pdf_columns_with_full_width_or_centered_heading(heading_x):
    data = pdf_bytes([
        ("# Page header", 40, 780, False),
        ("LEFT A paragraph", 40, 700, False), ("RIGHT A paragraph", 330, 700, False),
        ("LEFT B paragraph", 40, 670, False), ("RIGHT B paragraph", 330, 670, False),
        ("## Middle section", heading_x, 600, False),
        ("LEFT C paragraph", 40, 550, False), ("RIGHT C paragraph", 330, 550, False),
        ("LEFT D paragraph", 40, 520, False), ("RIGHT D paragraph", 330, 520, False),
    ])
    loaded = load_pdf(data)
    _, passages, index = slice_source_to_passages(loaded, "pdf", pdf_path=data)
    values = [index.passage_text(p) for p in passages]
    for earlier, later in (("LEFT A", "LEFT B"), ("LEFT B", "RIGHT A"),
                           ("RIGHT B", "Middle section"), ("Middle section", "LEFT C"),
                           ("LEFT D", "RIGHT C")):
        assert next(i for i, text in enumerate(values) if earlier in text) < next(
            i for i, text in enumerate(values) if later in text), values
    assert all(p["pageNumber"] == 1 for p in passages)
    assert not any("column_interleave_risk" in p["layoutWarnings"] for p in passages)
    assert any(a["utf16Start"] > b["utf16Start"] for a, b in zip(passages, passages[1:]))
    _, fallback, _ = slice_source_to_passages(loaded, "pdf")
    assert any("column_interleave_risk" in p["layoutWarnings"] for p in fallback)


def test_real_pdf_rotated_sidebox_reports_uncertain_layout():
    data = pdf_bytes([("LEFT one", 40, 700, False), ("RIGHT one", 330, 700, False),
        ("LEFT two", 40, 650, False), ("RIGHT two", 330, 650, False),
        ("Rotated sidebar note", 570, 400, True)])
    _, passages, index = slice_source_to_passages(load_pdf(data), "pdf", pdf_path=data)
    assert any("Rotated sidebar" in index.passage_text(p) for p in passages)
    assert any("column_interleave_risk" in p["layoutWarnings"] for p in passages)


def test_scan_only_pdf_has_diagnostics_without_implicit_ocr():
    loaded = load_pdf(pdf_bytes([]))
    assert loaded.pdf_pages[0].needs_vision
    package = compile_module_v2(loaded)
    assert package["sourceDocuments"][0]["mediaType"] == "application/pdf"
    assert not package["locations"] and not package["npcs"]
    assert any("可读取的文字较少" in warning for warning in package["diagnostics"]["warnings"])
    assert not any(p["extractionOrigin"] == "ocr_or_vision" for p in package["passages"])


@pytest.mark.parametrize("mode", [False, True])
def test_parse_v2_cli_offline_labels_and_output_protection(tmp_path, capsys, monkeypatch, mode):
    path = tmp_path / "module.md"
    text = "# House\n\n地点：House > Cellar\n\n物品：Key\n\nNPC：Guard\n\n线索：A letter\n\n检定：侦查|搜查书桌|找到信|守卫听见响声"
    path.write_text(text, encoding="utf-8")
    output = tmp_path / "package.json"
    monkeypatch.setattr(cli.StructuredV2StageProvider, "__init__", lambda *_: pytest.fail("offline model call"))
    args = ["parse-v2", str(path), "--output", str(output)]
    if mode:
        args.append("--keeper-guide")
    assert cli.main(args) == 0
    package = json.loads(output.read_text(encoding="utf-8"))
    assert package["schemaVersion"] == 2
    assert len(package["locations"]) == 2 and len(package["checks"]) == 1
    assert bool(package.get("keeperGuide")) == mode
    assert cli.main(["parse-v2", str(path), "--output", str(path)]) == 1
    assert path.read_text(encoding="utf-8") == text
    before = output.read_bytes()
    monkeypatch.setattr(cli, "load_source_path", lambda *_: (_ for _ in ()).throw(ValueError("failed")))
    assert cli.main(args) == 1
    assert output.read_bytes() == before
    assert "validation failed" in capsys.readouterr().err


@pytest.mark.parametrize("transport_name", ["codex", "deepseek"])
def test_live_provider_adapters_mocked_end_to_end(source, transport_name):
    requests = []

    def answer(payload):
        requests.append(payload)
        pid = payload["passageIds"][-1]
        batch = ({"locations": [{"rawId": "room", "trueName": "Room", "passageIds": [pid]}]}
                 if payload["stage"] == "ontology" else {"clues": [clue_row(pid), False]})
        return json.dumps({"payload_json": json.dumps(batch)})

    if transport_name == "codex":
        class FakeCodex(CodexCliExtractor):
            def _run_json_task(self, **kwargs):
                assert set(kwargs["schema"]["properties"]) == {"payload_json"}
                return answer(json.loads(kwargs["prompt"]))
        transport = FakeCodex()
        package = compile_module_v2(source, cli.StructuredV2StageProvider(transport))
    else:
        def respond(request):
            body = json.loads(request.content)
            assert body["text"]["format"]["type"] == "json_schema"
            return httpx.Response(200, json={"status": "completed", "output": [{"type": "message",
                "content": [{"type": "output_text", "text": answer(json.loads(body["input"]))}]}]})
        with httpx.Client(transport=httpx.MockTransport(respond)) as client:
            transport = DeepSeekResponsesExtractor(api_key="test", client=client)
            package = compile_module_v2(source, cli.StructuredV2StageProvider(transport))
    assert len(package["clues"]) == 1
    assert any("缺少可读取的内容" in q["reason"] for q in package["diagnostics"]["quarantinedItems"])
    assert [r["stage"] for r in requests] == ["ontology", "mechanics"]
    assert set(requests[1]["catalog"][0]) == {"id", "kind", "name", "aliases"}


def test_codex_cli_batches_both_passes_with_bounded_parallelism(tmp_path, capsys, monkeypatch):
    text = "# Scenario\n\n" + "\n\n".join(
        f"## Area {number}\n\n" + "😀 Evidence. " * 180 for number in range(24)
    )
    source, output = tmp_path / "scenario.md", tmp_path / "package.json"
    source.write_text(text, encoding="utf-8")
    _, passages, index = slice_source_to_passages(load_source_text(text), "source")
    windows = list(v2_pipeline._windows(passages, index, batch_sections=True))
    assert 4 <= len(windows) <= 5
    assert all(utf16_length(window.prompt) <= 16_000 for window in windows)
    assert [pid for window in windows for pid in window.passage_ids] == [p["passageId"] for p in passages]
    assert "## Area 0" in windows[0].prompt and "## Area 1" in windows[0].prompt
    for window in windows:
        assert window.prompt.startswith(f"[{window.scope} | P.- | ")
        for passage, body in window.blocks:
            assert body == index.passage_text(passage)
            if passage["kind"] == "prose" and passage["passageId"] != window.scope:
                assert f"[{passage['passageId']}] {body}" in window.prompt
    ordinals = {window.scope: number for number, window in enumerate(windows)}
    second_area = next(p["passageId"] for p in passages if index.passage_text(p) == "## Area 1")
    stages = ("ontology", "mechanics")
    barriers = {stage: Barrier(3) for stage in stages}
    second_finished = {stage: Event() for stage in stages}
    completed = {stage: [] for stage in stages}
    worker_limits = []
    real_executor = v2_pipeline.ThreadPoolExecutor

    def executor(*, max_workers):
        worker_limits.append(max_workers)
        return real_executor(max_workers=max_workers)

    class FakeCodex(CodexCliExtractor):
        def _run_json_task(self, **kwargs):
            request = json.loads(kwargs["prompt"])
            stage = request["stage"]
            number = ordinals[request["scope"]]
            if number < 3:
                barriers[stage].wait(timeout=5)
            if number == 0:
                assert second_finished[stage].wait(timeout=5)
            pid = request["passageIds"][0]
            if stage == "ontology":
                rows = {"scenes": [{"rawId": "scene", "name": "Second area",
                                   "passageIds": [second_area]}]} if number == 0 else {}
            else:
                assert len(completed["ontology"]) == len(windows)
                clue = clue_row(pid)
                clue["title"] = f"Lead {number}"
                rows = {"clues": [clue]}
            completed[stage].append(number)
            if number == 1:
                second_finished[stage].set()
            return json.dumps({"payload_json": json.dumps(rows)})

    monkeypatch.setattr(cli, "CodexCliExtractor", FakeCodex)
    monkeypatch.setattr(v2_pipeline, "ThreadPoolExecutor", executor)
    assert cli.main(["parse-v2", str(source), "--provider", "codex", "--output", str(output)]) == 0
    assert worker_limits == [3, 3]
    package = json.loads(output.read_text(encoding="utf-8"))
    assert [clue["title"] for clue in package["clues"]] == [f"Lead {i}" for i in range(len(windows))]
    assert [chapter["title"] for chapter in package["chapters"]] == ["Area 1"]
    stdout, stderr = capsys.readouterr()
    assert not stdout
    for stage in stages:
        assert completed[stage].index(1) < completed[stage].index(0)
        assert stderr.count(f"parse-v2: {stage} chunk ") == 2 * len(windows)


@pytest.mark.parametrize("provider_name", ["codex", "deepseek"])
def test_sidecar_three_workers_report_real_completion_and_exact_isolated_usage(monkeypatch, provider_name):
    text = "# Scenario\n\n" + "\n\n".join(
        f"## Area {number}\n\n" + "Evidence. " * 240 for number in range(24)
    )
    loaded = load_source_text(text)
    _, passages, index = slice_source_to_passages(loaded, v2_pipeline._id("src", loaded.sha256))
    windows = list(v2_pipeline._windows(passages, index, batch_sections=True))
    count = len(windows)
    assert count >= 3
    ordinals = {window.scope: number for number, window in enumerate(windows)}
    stages = ("ontology", "mechanics")
    barriers = {stage: Barrier(3) for stage in stages}
    reported_second = {stage: Event() for stage in stages}
    instances = []
    worker_limits = []
    requests = []
    record_lock = Lock()
    real_executor = v2_pipeline.ThreadPoolExecutor

    def executor(*, max_workers):
        worker_limits.append(max_workers)
        return real_executor(max_workers=max_workers)

    def answer(request):
        stage = request["stage"]
        number = ordinals[request["scope"]]
        with record_lock:
            requests.append((stage, number))
        if number < 3:
            barriers[stage].wait(timeout=5)
        if number == 0:
            # Completion must be reported before source-ordered map yields
            # the first result. This would time out if progress followed merge.
            assert reported_second[stage].wait(timeout=5)
        pid = request["passageIds"][0]
        clue = clue_row(pid)
        clue["title"] = f"Lead {number}"
        rows = ({"scenes": [{"rawId": "scene", "name": f"Scene {number}", "passageIds": [pid]}]}
                if stage == "ontology" else {"clues": [clue]})
        return json.dumps({"payload_json": json.dumps(rows)}), number

    if provider_name == "codex":
        class FakeCodex(CodexCliExtractor):
            def _run_json_task(self, **kwargs):
                with record_lock:
                    instances.append(self)
                self._last_usage = {}
                # Simulate a charged initial attempt plus a charged retry;
                # per-window usage must retain both turns exactly once.
                self._capture_usage_event({"type": "turn.completed", "usage": {
                    "input_tokens": 7, "output_tokens": 2,
                }})
                raw, number = answer(json.loads(kwargs["prompt"]))
                self._capture_usage_event({"type": "turn.completed", "usage": {
                    "input_tokens": 100 + number, "output_tokens": 10 + number,
                    "cached_input_tokens": 3, "reasoning_output_tokens": True,
                }})
                return raw

        monkeypatch.setattr(cli, "CodexCliExtractor", FakeCodex)
    else:
        def respond(request):
            raw, number = answer(json.loads(json.loads(request.content)["input"]))
            return httpx.Response(200, json={"status": "completed", "usage": {
                "input_tokens": 100 + number, "output_tokens": 10 + number,
                "input_tokens_details": {"cached_tokens": 3},
                "total_tokens": True,
            }, "output": [{"type": "message", "content": [{"type": "output_text", "text": raw}]}]})

        class FakeDeepSeek(DeepSeekResponsesExtractor):
            def __init__(self, **kwargs):
                super().__init__(**kwargs, client=httpx.Client(transport=httpx.MockTransport(respond)))

        monkeypatch.setattr(cli, "DeepSeekResponsesExtractor", FakeDeepSeek)

    monkeypatch.setattr(v2_pipeline, "ThreadPoolExecutor", executor)
    events = []

    def emit(event):
        events.append(event)
        details = event.get("details", {})
        if details.get("window_index") == 2:
            reported_second[details["stage"]].set()

    def read_source(path):
        assert events and events[0]["stage"] == "prepare"
        assert events[0]["message"] == "正在读取与提取文档正文..."
        return loaded

    monkeypatch.setattr(cli, "load_source_path", read_source)
    cli.process_request({"action": "parse_module", "provider": provider_name,
                         "mock": False, "api_key": "test", "source_path": "scenario.md"}, emit)
    result = events[-1]
    assert result["type"] == "result", result
    assert worker_limits == [3, 3]
    assert len(requests) == 2 * count
    if provider_name == "codex":
        assert len({id(instance) for instance in instances}) == 2 * count
    assert [c["title"] for c in result["module"]["clues"]] == [f"Lead {i}" for i in range(count)]
    assert [s["name"] for s in result["module"]["scenes"]] == [f"Scene {i}" for i in range(count)]
    progress = [event for event in events if "stage_completed" in event.get("details", {})]
    assert [event["details"]["completed"] for event in progress] == list(range(1, 2 * count + 1))
    # 切分和最终引用校验各占一成，最后一个抽取窗口完成时不得提前报满。
    assert [event["progress"] for event in progress] == [round(0.1 + 0.8 * k / (2 * count), 4) for k in range(1, 2 * count + 1)]
    assert events[-2]["stage"] == "validate" and events[-2]["progress"] == 1.0
    for stage in stages:
        current = [event for event in progress if event["details"]["stage"] == stage]
        assert [event["details"]["stage_completed"] for event in current] == list(range(1, count + 1))
        assert current[0]["details"]["window_index"] != 1
        label = "正在抽取场景与要素" if stage == "ontology" else "正在抽取线索、物品与检定"
        assert [event["message"] for event in current] == [
            f"{label}（已完成 {k}/{count} 批）..." for k in range(1, count + 1)
        ]
    expected = {"calls": 2 * count, "inputTokens": 2 * sum(100 + i for i in range(count)),
                "outputTokens": 2 * sum(10 + i for i in range(count)), "cachedInputTokens": 6 * count}
    if provider_name == "codex":
        expected.update(completedTurns=4 * count,
                        inputTokens=expected["inputTokens"] + 14 * count,
                        outputTokens=expected["outputTokens"] + 4 * count)
    assert result["usage"] == expected


def test_jsonl_emitter_serializes_concurrent_writes():
    from concurrent.futures import ThreadPoolExecutor
    from time import sleep

    class SplittingStream(io.StringIO):
        def write(self, value):
            midpoint = len(value) // 2
            super().write(value[:midpoint])
            sleep(0.001)
            return super().write(value[midpoint:])

    stream = SplittingStream()
    emit = cli._json_emitter(stream)
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda i: emit({"type": "progress", "index": i, "message": "中文"}), range(60)))
    rows = [json.loads(line) for line in stream.getvalue().splitlines()]
    assert sorted(row["index"] for row in rows) == list(range(60))
    assert all(row["message"] == "中文" for row in rows)


def test_parallel_extraction_cancels_pending_windows_when_later_source_window_fails(monkeypatch):
    from concurrent.futures import Future

    futures = []

    class Executor:
        def __init__(self, *, max_workers):
            assert max_workers == 3

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def submit(self, function, task):
            future = Future()
            futures.append(future)
            if len(futures) == 2:
                future.set_exception(RuntimeError("window failed"))
            return future

    monkeypatch.setattr(v2_pipeline, "ThreadPoolExecutor", Executor)
    with pytest.raises(RuntimeError, match="window failed"):
        list(v2_pipeline._extract_windows([object()] * 4, lambda _: {}, workers=3))
    assert [future.cancelled() for future in futures] == [True, False, True, True]


@pytest.mark.parametrize("raw", ["[]", '{"x":1,"x":2}', '{"x":NaN}', '{"x":Infinity}'])
def test_provider_json_boundary_rejects_ambiguous_or_non_json_values(raw):
    with pytest.raises(InvalidStructureError):
        cli._v2_json_object(raw)


def parse_with_compiled_protocol(package, *, normalized_text=None):
    protocol = Path(__file__).resolve().parents[3] / "packages" / "protocol"
    script = r"""
import { readFileSync } from 'node:fs';
import { asModulePackageV1View, modulePackageV2Schema, validateModulePackageV2TextSpans } from '@coc-room/protocol';
const { pkg, text } = JSON.parse(readFileSync(0, 'utf8'));
const parsed = modulePackageV2Schema.parse(pkg);
if (text !== null) {
  const result = validateModulePackageV2TextSpans(parsed, text);
  if (!result.ok) throw new Error(result.errors.join('\n'));
}
process.stdout.write(JSON.stringify(asModulePackageV1View(parsed).clues));
"""
    result = subprocess.run(["node", "--input-type=module", "-e", script], cwd=protocol,
        input=json.dumps({"pkg": package, "text": normalized_text}), text=True, encoding="utf-8",
        capture_output=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def test_compiled_scene_anchors_and_source_refs_match_normalized_utf16_text(source):
    class Provider(GraphProvider):
        def extract_ontology(self, window):
            batch = super().extract_ontology(window)
            batch["scenes"][0]["quote"] = "😀 café"
            return batch

    package = compile_module_v2(source, Provider())
    [scene] = package["scenes"]
    passage = package["passages"][-1]
    [anchor] = scene["anchors"]
    [ref] = scene["sourceRefs"]
    assert anchor == {"passageId": passage["passageId"], "sourceId": passage["sourceId"],
                      "utf16Start": ref["start"], "utf16End": ref["end"], "exactQuote": "😀 café"}
    assert ref["sourceId"] == anchor["sourceId"] and ref["excerpt"] == anchor["exactQuote"]
    _, _, index = slice_source_to_passages(source, "source")
    parse_with_compiled_protocol(package, normalized_text=index.text)


@pytest.mark.parametrize("extract_clue", [False, True], ids=["empty-stages", "clue-only"])
def test_non_mock_parse_module_reviews_empty_extraction(monkeypatch, extract_clue):
    stages = []

    def stage_response(self, *, prompt, **kwargs):
        request = json.loads(prompt)
        stages.append(request["stage"])
        batch = {}
        if extract_clue and request["stage"] == "mechanics":
            batch["clues"] = [clue_row(request["passageIds"][-1])]
        return json.dumps({"payload_json": json.dumps(batch)})

    monkeypatch.setattr(CodexCliExtractor, "_run_json_task", stage_response)
    events = []
    cli.process_request({"action": "parse_module", "mock": False, "provider": "codex",
                         "source_text": "# Station\n\nLocation: Office\n\nClue: A letter."}, events.append)
    result = events[-1]
    assert stages == ["ontology", "mechanics"]
    assert result["type"] == "result"
    assert all(result["module"][k] == [] for k in ("scenes", "locations", "npcs", "items", "checks"))
    assert len(result["module"]["clues"]) == int(extract_clue)
    assert result["warnings"] == result["module"]["diagnostics"]["warnings"]
    if extract_clue:
        assert result["parseStatus"] == "ready_for_review" and result["warnings"] == []
    else:
        assert result["parseStatus"] == "needs_review"
        assert any("未能从原文抽取" in warning for warning in result["warnings"])


@pytest.mark.parametrize("selector", [{}, {"schema_version": 2}, {"schemaVersion": 2}],
                         ids=["client-default", "snake-case", "camel-case"])
def test_parse_module_jsonl_compiles_v2_and_validates_against_protocol(selector):
    source = "# Arrival\n\nClue: The manager was here.\n\n# Ending\n\nThe train leaves."
    request = {"id": "round-two", "action": "parse_module", **selector,
               "source_text": source, "source_name": "station.md", "mock": True}
    output = io.StringIO()
    assert cli.run_stream(io.StringIO(json.dumps(request) + "\n"), output) == 0
    event = json.loads(output.getvalue().splitlines()[-1])
    assert (event["type"], event["request_id"]) == ("result", "round-two")
    package = event["module"]
    assert package["schemaVersion"] == 2
    assert [scene["name"] for scene in package["scenes"]] == ["Arrival", "Ending"]
    [document] = package["sourceDocuments"]
    assert document["normalizedTextSha256"] == hashlib.sha256(event["normalizedText"].encode()).hexdigest()
    [clue] = package["clues"]
    assert clue["keeperTruth"] == "The manager was here."
    assert clue["anchors"][0]["sourceId"] == document["id"]
    assert len(parse_with_compiled_protocol(package)) == 1


def test_explicit_version_one_overrides_parse_module_client_default():
    events = []
    cli.process_request({"action": "parse_module", "schemaVersion": 1,
                         "source_text": "# Station", "mock": True}, events.append)
    assert events[-1]["type"] == "result"
    assert events[-1]["module"]["schemaVersion"] == 1


@pytest.mark.parametrize("selector", [
    {"schemaVersion": True}, {"schema_version": "2"}, {"schemaVersion": 3},
    {"schemaVersion": 2, "schema_version": 1},
])
def test_parse_module_rejects_invalid_or_conflicting_versions(selector):
    events = []
    cli.process_request({"action": "parse_module", "source_text": "# Test",
                         "mock": True, **selector}, events.append)
    [event] = events
    assert event["type"] == "error" and event["error"]["code"] == "INVALID_REQUEST"


def test_offline_clue_is_spoiler_free_in_package_and_compiled_v1_view():
    truth = "The manager killed Jo."
    package = compile_module_v2(load_source_text(f"Clue: {truth}"))
    [clue] = package["clues"]
    assert (clue["keeperTruth"], clue["draftOrigin"], clue["publicDraft"]) == (truth, "keeper_manual_needed", "")
    assert clue["title"].strip() and truth not in clue["title"]
    assert truth not in clue.get("publicTitle", "")
    [projected] = parse_with_compiled_protocol(package)
    assert projected["name"].strip() and truth not in projected["name"]
    assert projected["revealText"] == ""


def test_stage4_quarantines_hollow_failures_and_unlinked_discovery_paths(source):
    class Provider(GraphProvider):
        def extract_mechanics(self, window, catalog):
            pid = window.passage_ids[-1]
            checks = []
            for key, failure in [
                ("hollow", {"narrative": "Nothing happens"}),
                ("all-hollow", {"narrative": "Nothing happens", "consequence": "None"}),
                ("hollow-hint", {"narrative": "", "failForwardHint": "N/A!", "consequence": "无"}),
                ("punctuated", {"narrative": "  无事发生。！ ", "consequence": " "}),
                ("blank", {"narrative": " ", "failForwardHint": "Try the window"}),
                ("fallback", {"narrative": "None.", "consequence": "The guard returns"}),
            ]:
                checks.append({**check_row(pid, key=key), "onFailure": failure})
            clues = []
            for method in ("check", "inspect_item", "ask_npc"):
                clue = clue_row(pid, key=method)
                clue["discoveryPaths"][0]["method"] = method
                clues.append(clue)
            clues.append({**clue_row(pid, key="spoiler"), "publicTitle": "  The guard lied "})
            clues.append({**clue_row(pid, key="fallback-spoiler"), "title": " The guard lied ",
                          "draftOrigin": "safe_paraphrase", "publicDraft": "A folded letter."})
            clues.append({**clue_row(pid, key="manual"), "publicDraft": "Private history"})
            clues.append({**clue_row(pid, key="private-title"), "title": "The guard lied"})
            clues.append({**clue_row(pid, key="public-title"), "title": "The guard lied",
                          "publicTitle": "A letter", "draftOrigin": "safe_paraphrase"})
            return {"checks": checks, "clues": clues}

    package = compile_module_v2(source, Provider())
    assert len(package["checks"]) == 2
    assert {c["onFailure"].get("failForwardHint") or c["onFailure"].get("consequence")
            for c in package["checks"]} == {"Try the window", "The guard returns"}
    assert {c["draftOrigin"] for c in package["clues"]} == {"keeper_manual_needed", "safe_paraphrase"}
    assert all(c["name"] != "The guard lied" for c in parse_with_compiled_protocol(package))
    rejected = package["diagnostics"]["quarantinedItems"]
    assert {(q["rawId"], q["stage"]) for q in rejected} == {
        (key, "stage4") for key in ("hollow", "all-hollow", "hollow-hint", "punctuated", "check",
                                    "inspect_item", "ask_npc", "spoiler", "fallback-spoiler", "manual")}


def test_clue_and_edge_check_carriers_resolve_and_pass_compiled_protocol(source):
    class Provider(GraphProvider):
        def extract_ontology(self, window):
            batch = super().extract_ontology(window)
            batch["locations"].append({"rawId": "yard", "trueName": "Yard", "passageIds": [window.passage_ids[-1]]})
            return batch

        def extract_mechanics(self, window, catalog):
            pid = window.passage_ids[-1]
            return {
                "clues": [{**clue_row(pid, key=origin), "draftOrigin": origin, "publicTitle": "Letter"}
                          for origin in ("llm_synthesized", "source_verbatim")],
                "locationEdges": [{"id": kind, "passageIds": [pid], "kind": kind, "fromLocationId": "room",
                                   "toLocationId": "yard", "locked": False, "hiddenUntilDiscovered": False,
                                   "bidirectional": False} for kind in ("one_way", "conditional")],
                "checks": [check_row(pid, key="read", carrier="source_verbatim", kind="clue"),
                           check_row(pid, key="open", carrier="conditional", kind="edge")],
            }

    package = compile_module_v2(source, Provider())
    assert package["diagnostics"]["quarantinedItems"] == []
    assert {row["carrier"]["kind"]: row["carrier"]["entityId"] for row in package["checks"]} == {
        "clue": next(c["id"] for c in package["clues"] if c["draftOrigin"] == "source_verbatim"),
        "edge": next(e["id"] for e in package["locationEdges"] if e["kind"] == "conditional"),
    }
    assert [clue["name"] for clue in parse_with_compiled_protocol(package)] == ["Letter", "Letter"]


def test_frozen_typescript_package_and_three_valued_conditions(source):
    node = shutil.which("node")
    repo = Path(__file__).resolve().parents[3]
    if node is None:
        pytest.skip("Node 24 is required for frozen protocol cross-validation")
    version = subprocess.run([node, "--version"], text=True, capture_output=True, timeout=10)
    if version.returncode != 0 or int(version.stdout.strip().lstrip("v").split(".")[0]) < 24:
        pytest.skip("Node 24 is required for native TypeScript loading")
    package = compile_module_v2(source, ConditionProvider(), keeper_guide=True)
    unknown = {"kind": "quarantined_ref", "rawRef": "missing", "reason": "not found"}
    cases = [
        [unknown, "unknown"], [{"kind": "not", "item": unknown}, "unknown"],
        [{"kind": "all", "items": [unknown, {"kind": "day_range", "maxDay": 1}]}, "false"],
        [{"kind": "any", "items": [unknown, {"kind": "day_range", "minDay": 1}]}, "true"],
        [{"kind": "has_clue", "clueId": "unknown"}, "unknown"],
        [package["checks"][0]["precondition"], "unknown"],
        [{"kind": "has_clue", "clueId": package["clues"][0]["id"]}, "false"],
    ]
    script = r"""
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
registerHooks({resolve(specifier,context,next) {
  if(context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && specifier.endsWith('.js'))
    return next(specifier.slice(0,-3)+'.ts',context);
  return next(specifier,context);
}});
const {modulePackageV2Schema,evaluateModuleConditionTriState} = await import('./packages/protocol/src/schemas/module-v2.ts');
const input = JSON.parse(readFileSync(0,'utf8'));
const result = modulePackageV2Schema.safeParse(input.package);
if (!result.success) throw new Error(JSON.stringify(result.error.issues));
const ids=Object.values(input.package).filter(Array.isArray).flat().filter(x=>x?.id).map(x=>x.id);
const facts={clueIds:new Set(),heldItemIds:new Set(),locationIds:new Set(),day:3,flags:{},validEntityIds:new Set(ids)};
for(const [condition,expected] of input.cases) {
  const actual=evaluateModuleConditionTriState(condition,facts);
  if(actual!==expected) throw new Error(`${JSON.stringify(condition)}: ${actual} != ${expected}`);
}
console.log('Frozen TS validation and three-valued conditions passed');
"""
    result = subprocess.run([node, "--input-type=module", "-e", script],
        input=json.dumps({"package": package, "cases": cases}), cwd=repo,
        text=True, encoding="utf-8", capture_output=True, check=False, timeout=60)
    assert result.returncode == 0, result.stderr
    assert "Frozen TS validation" in result.stdout
