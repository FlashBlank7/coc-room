from __future__ import annotations

import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest

from coc_module_parser.canonical import CanonicalModulePackageV1, to_canonical_package
from coc_module_parser.client import CodexCliExtractor, DeepSeekResponsesExtractor
from coc_module_parser.models import (
    ClueV1,
    CodexChecksFragmentV1,
    CodexEvidenceFragmentV1,
    CodexWorldFragmentV1,
    ItemV1,
    LocationV1,
    NPCV1,
    ParseConfig,
    SceneV1,
    SourceRefV1,
    SuggestedCheckV1,
)
from coc_module_parser.workflow import ModuleParser


SOURCE = "Archive and cellar. Inspect the key. A coded mark."
REF = SourceRefV1(chunk_id="chunk-0001", start=0, end=len(SOURCE), excerpt=SOURCE)


def stage_data():
    return {
        "world": CodexWorldFragmentV1(
            locations=[
                LocationV1(id="archive", name="Archive", source_refs=[REF]),
                LocationV1(id="cellar", name="Cellar", source_refs=[REF]),
            ],
            items=[
                ItemV1(
                    id="key", name="Key", location_ids=["archive"], source_refs=[REF]
                )
            ],
            npcs=[NPCV1(id="keeper", name="Keeper", source_refs=[REF])],
            scenes=[
                SceneV1(
                    id="visit",
                    title="Visit",
                    location_ids=["archive", "cellar"],
                    item_ids=["key"],
                    suggested_check_ids=["roll", "phantom"],
                    source_refs=[REF],
                )
            ],
        ),
        "checks": CodexChecksFragmentV1(
            suggested_checks=[
                SuggestedCheckV1(
                    id="roll",
                    skill="Spot Hidden",
                    scene_id="visit",
                    location_ids=["archive"],
                    item_ids=["key"],
                    npc_ids=["keeper"],
                    purpose="Inspect the key",
                    success="A coded mark",
                    source_refs=[REF],
                )
            ]
        ),
        "evidence": CodexEvidenceFragmentV1(
            clues=[
                ClueV1(
                    id="mark",
                    title="Mark",
                    content="A coded mark",
                    location_ids=["archive"],
                    item_ids=["key"],
                    check_ids=["roll"],
                    scene_ids=["visit"],
                    source_refs=[REF],
                )
            ]
        ),
    }


@pytest.mark.parametrize("provider", ["codex", "deepseek"])
def test_real_provider_paths_pass_exact_context_then_emit_evidenced_edges(
    provider, tmp_path
):
    data = stage_data()
    observed = []

    def response_for(stage, context):
        observed.append(stage)
        if stage == "world":
            assert context == {}
        else:
            assert context["world"]["locations"][0]["id"] == "archive"
            assert context["world"]["items"][0]["id"] == "key"
        if stage == "evidence":
            assert context["checks"]["suggested_checks"][0]["id"] == "roll"
        payload = data[stage].model_dump(mode="json")
        if stage == "evidence":
            payload.pop("suggested_checks", None)
        return payload

    if provider == "codex":

        def runner(command, **options):
            if command[1:] == ["login", "status"]:
                return subprocess.CompletedProcess(command, 0)
            prompt = json.loads(options["input"])
            payload = response_for(prompt["extraction_stage"], prompt["known_context"])
            Path(command[command.index("--output-last-message") + 1]).write_text(
                json.dumps({"payload_json": json.dumps(payload)}), encoding="utf-8"
            )
            return subprocess.CompletedProcess(command, 0)

        extractor = CodexCliExtractor(executable="codex-test-double", runner=runner)
    else:

        def handler(request):
            wire = json.loads(request.content)
            schema = wire["text"]["format"]["schema"]["properties"]
            stage = (
                "world"
                if "locations" in schema
                else "checks"
                if "suggested_checks" in schema
                else "evidence"
            )
            context = json.loads(
                wire["input"].split("\n", 1)[0].removeprefix("KNOWN_CONTEXT=")
            )
            payload = response_for(stage, context)
            return httpx.Response(
                200,
                json={
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "content": [
                                {"type": "output_text", "text": json.dumps(payload)}
                            ],
                        }
                    ],
                },
            )

        extractor = DeepSeekResponsesExtractor(
            api_key="test-only",
            client=httpx.Client(transport=httpx.MockTransport(handler)),
        )
    config = ParseConfig(
        source_text=SOURCE,
        provider=provider,
        model="test",
        api_key="test-only",
        max_retries=0,
        cache_dir=tmp_path,
    )
    result = ModuleParser(extractor).parse(config)
    assert observed == ["world", "checks", "evidence"]
    assert (
        len(result.module.suggested_checks) == 1
    )  # phantom scene labels never create rolls
    assert any(issue.code == "UNRESOLVED_REFERENCE" for issue in result.issues)
    canonical = to_canonical_package(
        result.module,
        normalized_text=SOURCE,
        source_media_type="text/plain",
        generated_at=datetime.now(timezone.utc),
    )
    item, clue, check = (
        canonical.items[0],
        canonical.clues[0],
        canonical.suggestedChecks[0],
    )
    archive, cellar = canonical.locations
    assert canonical.scenes[0].itemIds == [item.id]
    edges = {
        (edge.fromEntityId, edge.toEntityId, edge.kind) for edge in canonical.relations
    }
    assert (clue.id, archive.id, "located_at") in edges
    assert (check.id, archive.id, "located_at") in edges
    assert (item.id, archive.id, "located_at") in edges
    assert (check.id, item.id, "examines") in edges
    assert (check.id, canonical.npcs[0].id, "examines") in edges
    assert (check.id, clue.id, "reveals") in edges
    assert (clue.id, item.id, "about") in edges
    assert not any(target == cellar.id for _, target, _ in edges)
    assert all(edge.sourceRefs[0].excerpt == SOURCE for edge in canonical.relations)
    # A complete replay makes no provider requests, with the same context-derived cache keys.
    replay = ModuleParser(extractor).parse(config)
    assert observed == ["world", "checks", "evidence"]
    assert replay.extraction_attempts == 0
    assert replay.module == result.module
    cache = [json.loads(path.read_text("utf-8")) for path in tmp_path.rglob("*.json")]
    assert {entry["stage"] for entry in cache} == {"world", "checks", "evidence"}
    assert len({entry["identity"]["context_sha256"] for entry in cache}) == 3


def test_legacy_canonical_without_items_remains_valid():
    # Existing stored packages have neither of the new optional item fields.
    from coc_module_parser.models import (
        ModulePackageV1,
        ModuleMetadataV1,
        SourceDocumentV1,
    )

    internal = ModulePackageV1(
        module_id="legacy",
        metadata=ModuleMetadataV1(title="Legacy"),
        source=SourceDocumentV1(name="legacy.txt", sha256="a" * 64, char_count=1),
    )
    canonical = to_canonical_package(
        internal,
        normalized_text="x",
        source_media_type="text/plain",
        generated_at=datetime.now(timezone.utc),
    ).model_dump(mode="json")
    canonical.pop("items")
    assert CanonicalModulePackageV1.model_validate(canonical).items == []


def test_same_named_objects_in_distinct_rooms_are_not_merged():
    from coc_module_parser.client import SequenceExtractor
    from coc_module_parser.models import ModuleFragmentV1

    fragment = ModuleFragmentV1(
        locations=[
            LocationV1(id="a", name="Archive"),
            LocationV1(id="b", name="Cellar"),
        ],
        items=[
            ItemV1(id="desk-a", name="Desk", location_ids=["a"]),
            ItemV1(id="desk-b", name="Desk", location_ids=["b"]),
        ],
        suggested_checks=[
            SuggestedCheckV1(
                id="roll-a",
                skill="Spot Hidden",
                item_ids=["desk-a"],
                location_ids=["a"],
            ),
            SuggestedCheckV1(
                id="roll-b",
                skill="Spot Hidden",
                item_ids=["desk-b"],
                location_ids=["b"],
            ),
        ],
    )
    result = ModuleParser(SequenceExtractor([fragment])).parse(
        ParseConfig(source_text="test", mock=True)
    )
    assert len(result.module.items) == 2
    first, second = result.module.suggested_checks
    assert first.item_ids != second.item_ids
    assert first.location_ids != second.location_ids
    assert any(issue.code == "AMBIGUOUS_ENTITY_ALIAS" for issue in result.issues)


def test_stage_major_cross_chunk_catalog_resolves_later_locations_without_guessing(
    tmp_path,
):
    from coc_module_parser.client import CodexCliExtractor

    class Extractor:
        name = "stage-major-test"
        model = "test"
        base_url = "local://test"
        max_output_tokens = 1000
        extraction_prompt_version = "test-v1"
        supports_ordered_extraction = True
        cacheable = True
        stage_output_schema = staticmethod(CodexCliExtractor.stage_target_schema)

        def __init__(self):
            self.calls = []

        def extract_stage(self, chunk, *, stage, known_context, **kwargs):
            self.calls.append((stage, chunk.id))
            second = chunk.id == "chunk-0002"
            ref = SourceRefV1(
                chunk_id=chunk.id,
                start=chunk.start,
                end=chunk.start + 4,
                excerpt=chunk.text[:4],
            )
            if stage == "world":
                assert known_context == {}
                return CodexWorldFragmentV1(
                    locations=[
                        LocationV1(
                            id="late",
                            name="Later room",
                            description="SECRET_LOCATION_DETAILS",
                            source_refs=[ref],
                        ),
                        LocationV1(id="other", name="Other room", source_refs=[ref]),
                    ]
                    if second
                    else [],
                    scenes=[
                        SceneV1(
                            id="s2" if second else "s1",
                            title="Visit two" if second else "Visit one",
                            source_refs=[ref],
                        )
                    ],
                    items=[
                        ItemV1(
                            id="desk2" if second else "desk1",
                            name="Desk",
                            location_ids=["other" if second else "late"],
                            source_refs=[ref],
                        )
                    ],
                )
            catalog = known_context["catalog"]
            assert {e["id"] for e in catalog["locations"]} == {"late", "other"}
            assert len(catalog["items"]) == 2
            assert "SECRET_LOCATION_DETAILS" not in json.dumps(catalog)
            if stage == "checks":
                return CodexChecksFragmentV1(
                    suggested_checks=[
                        SuggestedCheckV1(
                            id="c2" if second else "c1",
                            skill="Spot Hidden",
                            purpose="Inspect desk",
                            location_ids=["other" if second else "late"],
                            item_ids=["desk2" if second else "desk1"],
                            scene_id="s2" if second else "s1",
                            source_refs=[ref],
                        )
                    ]
                )
            assert {e["id"] for e in catalog["suggested_checks"]} == {"c1", "c2"}
            return CodexEvidenceFragmentV1(
                clues=[
                    ClueV1(
                        id="e2" if second else "e1",
                        title="Clue two" if second else "Clue one",
                        content="Evidence",
                        scene_ids=["s2" if second else "s1"],
                        location_ids=["other" if second else "late"],
                        item_ids=["desk2" if second else "desk1"],
                        check_ids=[] if second else ["c1"],
                        source_refs=[ref],
                    )
                ]
            )

    config = ParseConfig(
        source_text="x" * 1000 + "y" * 300,
        provider="codex",
        model="test",
        max_chunk_chars=1000,
        chunk_overlap_chars=0,
        max_retries=0,
        cache_dir=tmp_path,
    )
    extractor = Extractor()
    result = ModuleParser(extractor).parse(config)
    assert extractor.calls == [
        (stage, chunk)
        for stage in ["world", "checks", "evidence"]
        for chunk in ["chunk-0001", "chunk-0002"]
    ]
    assert len(result.module.items) == 2
    assert len(result.module.suggested_checks) == 2
    assert not any(issue.code == "UNRESOLVED_REFERENCE" for issue in result.issues)
    first, second = result.module.clues
    assert first.check_ids == [result.module.suggested_checks[0].id]
    assert second.check_ids == []
    assert first.location_ids != second.location_ids
    assert result.module.items[0].location_ids != result.module.items[1].location_ids
    # No owner relation has been invented for either desk.
    assert not any("owner" in relation.relation for relation in result.module.relations)
    replay = Extractor()
    ModuleParser(replay).parse(config)
    assert replay.calls == []


def test_schema_retry_diagnostics_hide_unknown_keys_and_provider_values():
    from coc_module_parser.client import _parse_model_output, InvalidStructureError

    secret = "PRIVATE-DRAFT-OR-CREDENTIAL"
    events = []

    class Extractor:
        name = "diagnostic-test"
        model = "test"
        extraction_prompt_version = "test"
        supports_ordered_extraction = True
        cacheable = False
        stage_output_schema = staticmethod(CodexCliExtractor.stage_target_schema)
        calls = 0

        def extract_stage(self, chunk, *, stage, **kwargs):
            if stage == "world":
                self.calls += 1
                if self.calls == 1:
                    return _parse_model_output(
                        json.dumps(
                            {"locations": [{"id": "room", "name": 7, secret: secret}]}
                        ),
                        "test",
                        CodexWorldFragmentV1,
                    )
                return CodexWorldFragmentV1()
            return (
                CodexChecksFragmentV1()
                if stage == "checks"
                else CodexEvidenceFragmentV1()
            )

    result = ModuleParser(Extractor()).parse(
        ParseConfig(source_text="test", provider="codex", model="test", max_retries=1),
        reporter=lambda stage, fraction, message, details: events.append(details),
    )
    failed = next(
        event
        for event in events
        if event and event.get("event") == "extraction_attempt_failed"
    )
    assert failed["code"] == "INVALID_STRUCTURE"
    assert {tuple(error["path"]) for error in failed["validation_errors"]} == {
        ("locations", 0, "name"),
        ("locations", 0, "<unknown-field>"),
    }
    assert secret not in json.dumps(events)
    assert secret not in result.model_dump_json()
    assert any(issue.code == "EXTRACTION_RETRIED" for issue in result.issues)


def test_large_catalog_does_not_starve_locations_or_checks():
    class Extractor:
        name = "budget-test"
        model = "test"
        extraction_prompt_version = "test"
        supports_ordered_extraction = True
        cacheable = False
        stage_output_schema = staticmethod(CodexCliExtractor.stage_target_schema)

        def extract_stage(self, chunk, *, stage, known_context, **kwargs):
            if stage == "world":
                return CodexWorldFragmentV1(
                    locations=[LocationV1(id=chunk.id + "-room", name=chunk.id)],
                    items=[
                        ItemV1(
                            id=f"{chunk.id}-item-{i}",
                            name=f"Object {i}",
                            description="SECRET",
                        )
                        for i in range(700)
                    ],
                )
            catalog = known_context["catalog"]
            assert len(catalog["locations"]) == 2
            assert sum(map(len, catalog.values())) <= 600
            assert len(json.dumps(catalog)) < 42_000
            assert "SECRET" not in json.dumps(catalog)
            if stage == "checks":
                return CodexChecksFragmentV1(
                    suggested_checks=[
                        SuggestedCheckV1(id=chunk.id + "-roll", skill="Spot Hidden")
                    ]
                )
            assert len(catalog["suggested_checks"]) == 2
            return CodexEvidenceFragmentV1()

    result = ModuleParser(Extractor()).parse(
        ParseConfig(
            source_text="x" * 1300,
            provider="codex",
            model="test",
            max_chunk_chars=1000,
            chunk_overlap_chars=0,
            max_retries=0,
        )
    )
    assert any(issue.code == "CATALOG_ENTITIES_OMITTED" for issue in result.issues)


def test_failed_chunk_does_not_block_other_chunk_and_keeps_successful_caches(tmp_path):
    from coc_module_parser.client import ProviderResponseError

    class Extractor:
        name = "partial-test"
        model = "test"
        extraction_prompt_version = "test"
        supports_ordered_extraction = True
        cacheable = True
        stage_output_schema = staticmethod(CodexCliExtractor.stage_target_schema)

        def __init__(self):
            self.calls = []

        def extract_stage(self, chunk, *, stage, **kwargs):
            self.calls.append((stage, chunk.id))
            if stage == "world" and chunk.id == "chunk-0001":
                raise ProviderResponseError(
                    "safe test failure", retryable=True, code="CODEX_TIMEOUT"
                )
            return {
                "world": CodexWorldFragmentV1,
                "checks": CodexChecksFragmentV1,
                "evidence": CodexEvidenceFragmentV1,
            }[stage]()

    config = ParseConfig(
        source_text="x" * 1300,
        provider="codex",
        model="test",
        max_chunk_chars=1000,
        chunk_overlap_chars=0,
        max_retries=0,
        cache_dir=tmp_path,
    )
    first = Extractor()
    result = ModuleParser(first).parse(config)
    assert first.calls == [
        ("world", "chunk-0001"),
        ("world", "chunk-0002"),
        ("checks", "chunk-0002"),
        ("evidence", "chunk-0002"),
    ]
    assert result.validated_fragment_count == 1
    assert result.status == "needs_review"
    replay = Extractor()
    ModuleParser(replay).parse(config)
    assert replay.calls == [("world", "chunk-0001")]


def test_catalog_omits_colliding_raw_ids_in_the_correct_entity_kind():
    class Extractor:
        name = "collision-test"
        model = "test"
        extraction_prompt_version = "test"
        supports_ordered_extraction = True
        cacheable = False
        stage_output_schema = staticmethod(CodexCliExtractor.stage_target_schema)

        def extract_stage(self, chunk, *, stage, known_context, **kwargs):
            if stage == "world":
                return CodexWorldFragmentV1(
                    locations=[LocationV1(id="ambiguous-room", name=chunk.id)],
                    npcs=[NPCV1(id=chunk.id + "-npc", name=chunk.id)],
                )
            assert known_context["catalog"].get("locations", []) == []
            assert len(known_context["catalog"]["npcs"]) == 2
            return (
                CodexChecksFragmentV1()
                if stage == "checks"
                else CodexEvidenceFragmentV1()
            )

    result = ModuleParser(Extractor()).parse(
        ParseConfig(
            source_text="x" * 1300,
            provider="codex",
            model="test",
            max_chunk_chars=1000,
            chunk_overlap_chars=0,
            max_retries=0,
        )
    )
    assert any(issue.code == "CATALOG_ENTITIES_OMITTED" for issue in result.issues)
