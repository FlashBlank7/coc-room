from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections.abc import Callable
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph

from .cache import CacheIdentity, ExtractionCache
from .client import (
    CodexCliExtractor,
    DeepSeekResponsesExtractor,
    DeterministicMockExtractor,
    ExtractionError,
    FragmentExtractor,
    InvalidStructureError,
    ProviderResponseError,
)
from .models import (
    CheckDifficulty,
    CodexEvidenceFragmentV1,
    CodexChecksFragmentV1,
    CodexWorldFragmentV1,
    EntityRelationV1,
    IssueSeverity,
    ModuleFragmentV1,
    ModuleMetadataV1,
    ModulePackageV1,
    ParseConfig,
    ParseIssueV1,
    ParseResultV1,
    ProviderUsageV1,
    SceneV1,
    SourceDocumentV1,
    SourceRefV1,
    SuggestedCheckV1,
)
from .source_refs import find_excerpt_matches, reference_matches_span
from .text import TextChunk, infer_title, normalize_text, segment_text, stable_id


ProgressReporter = Callable[[str, float, str, dict[str, Any] | None], None]


def _noop_reporter(
    stage: str, progress: float, message: str, details: dict[str, Any] | None
) -> None:
    del stage, progress, message, details


class WorkflowState(TypedDict, total=False):
    config: ParseConfig
    extractor: FragmentExtractor
    reporter: ProgressReporter
    normalized_text: str
    source_sha256: str
    chunks: list[TextChunk]
    chunk_max_chars: int
    chunk_overlap_chars: int
    fragments: list[ModuleFragmentV1]
    issues: list[ParseIssueV1]
    attempts: int
    provider_usage: dict[str, int]
    package: ModulePackageV1
    result: ParseResultV1


_USAGE_FIELDS = (
    "completed_turns",
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
)


def _merge_provider_usage(total: dict[str, int], observed: dict[str, int]) -> None:
    for key in _USAGE_FIELDS:
        value = observed.get(key)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            total[key] = total.get(key, 0) + value


def _take_provider_usage(extractor: FragmentExtractor) -> dict[str, int]:
    take = getattr(extractor, "take_last_usage", None)
    if not callable(take):
        return {}
    observed = take()
    return observed if isinstance(observed, dict) else {}


def _combine_codex_stages(
    world: CodexWorldFragmentV1,
    evidence: CodexEvidenceFragmentV1,
    checks: CodexChecksFragmentV1 | None = None,
) -> ModuleFragmentV1:
    """Atomically assemble three validated extraction stages into the existing fragment."""

    if world.schema_version != evidence.schema_version:
        raise ValueError(
            "Codex extraction stages returned incompatible schema versions"
        )
    return ModuleFragmentV1.model_validate(
        {
            "schema_version": world.schema_version,
            "metadata": world.metadata.model_dump(mode="python"),
            "overview_notes": list(world.overview_notes),
            "scenes": [item.model_dump(mode="python") for item in world.scenes],
            "locations": [item.model_dump(mode="python") for item in world.locations],
            "npcs": [item.model_dump(mode="python") for item in world.npcs],
            "items": [item.model_dump(mode="python") for item in world.items],
            "clues": [item.model_dump(mode="python") for item in evidence.clues],
            "handouts": [item.model_dump(mode="python") for item in evidence.handouts],
            "suggested_checks": [
                item.model_dump(mode="python")
                for item in (checks.suggested_checks if checks else [])
            ],
            "keeper_notes": [
                item.model_dump(mode="python") for item in evidence.keeper_notes
            ],
            "relations": [
                item.model_dump(mode="python")
                for item in ((checks.relations if checks else []) + evidence.relations)
            ],
            "extensions": {},
        }
    )


def _lookup_key(value: str) -> str:
    return unicodedata.normalize("NFKC", value).casefold().strip()


def _unique_strings(values: list[str]) -> list[str]:
    return list(dict.fromkeys(value for value in values if value))


def _unique_refs(values: list[SourceRefV1 | dict[str, Any]]) -> list[SourceRefV1]:
    seen: set[tuple[str, int, int]] = set()
    result: list[SourceRefV1] = []
    for value in values:
        value = SourceRefV1.model_validate(value)
        key = (value.chunk_id, value.start, value.end)
        if key not in seen:
            seen.add(key)
            result.append(value)
    return result


def _merge_nested_dicts(
    existing: dict[str, Any], incoming: dict[str, Any]
) -> dict[str, Any]:
    """Merge complementary structured fields while keeping first-seen conflicts stable."""

    merged = dict(existing)
    for key, value in incoming.items():
        current = merged.get(key)
        if isinstance(current, dict) and isinstance(value, dict):
            merged[key] = _merge_nested_dicts(current, value)
        elif current in (None, "", [], {}) and value not in (None, "", [], {}):
            merged[key] = value
    return merged


def _add_visible_aliases(
    aliases: dict[str, str],
    entities: list[Any],
    *,
    field_name: str,
    issues: list[ParseIssueV1],
) -> None:
    ambiguous: set[str] = set()
    for entity in entities:
        for value in getattr(entity, field_name):
            for key in {value, _lookup_key(value)}:
                existing = aliases.get(key)
                if existing is not None and existing != entity.id:
                    ambiguous.add(key)
                elif key not in ambiguous:
                    aliases[key] = entity.id
    for key in ambiguous:
        aliases.pop(key, None)
        issues.append(
            ParseIssueV1(
                severity=IssueSeverity.WARNING,
                code="AMBIGUOUS_ENTITY_ALIAS",
                stage="resolve_references",
                message=f"Ignored ambiguous alias {key!r} shared by multiple entities.",
            )
        )


def _merge_entities(
    items: list[Any],
    *,
    kind: str,
    label_field: str,
    semantic_key: Callable[[Any], str] | None,
    issues: list[ParseIssueV1],
) -> tuple[list[Any], dict[str, str]]:
    merged: dict[str, Any] = {}
    aliases: dict[str, str] = {}
    ambiguous_aliases: set[str] = set()
    for item in items:
        label = str(getattr(item, label_field))
        key = _lookup_key(semantic_key(item) if semantic_key else label)
        canonical_id = stable_id(kind, key)
        for alias in {
            item.id,
            _lookup_key(item.id),
            label,
            _lookup_key(label),
            canonical_id,
        }:
            if alias and alias not in ambiguous_aliases:
                previous = aliases.get(alias)
                if previous is not None and previous != canonical_id:
                    aliases.pop(alias, None)
                    ambiguous_aliases.add(alias)
                else:
                    aliases[alias] = canonical_id
        if key not in merged:
            data = item.model_dump(mode="python")
            data["id"] = canonical_id
            merged[key] = type(item).model_validate(data)
            continue

        current = merged[key]
        current_data = current.model_dump(mode="python")
        incoming = item.model_dump(mode="python")
        for field_name, value in incoming.items():
            if field_name == "id" or value in (None, "", []):
                continue
            existing = current_data.get(field_name)
            if isinstance(value, list):
                if field_name == "source_refs":
                    current_data[field_name] = _unique_refs((existing or []) + value)
                else:
                    current_data[field_name] = _unique_strings((existing or []) + value)
            elif isinstance(value, dict) and isinstance(existing, dict):
                current_data[field_name] = _merge_nested_dicts(existing, value)
            elif isinstance(value, bool) and isinstance(existing, bool):
                current_data[field_name] = existing or value
            elif isinstance(value, str) and isinstance(existing, str):
                if len(value) > len(existing):
                    current_data[field_name] = value
            elif existing is None:
                current_data[field_name] = value
        merged[key] = type(item).model_validate(current_data)
        issues.append(
            ParseIssueV1(
                severity=IssueSeverity.INFO,
                code="DUPLICATE_ENTITY_MERGED",
                stage="resolve_references",
                message=f"Merged repeated {kind} entity {label!r} across chunks.",
                entity_id=canonical_id,
            )
        )
    for alias in sorted(ambiguous_aliases):
        issues.append(
            ParseIssueV1(
                severity=IssueSeverity.WARNING,
                code="AMBIGUOUS_ENTITY_ALIAS",
                stage="resolve_references",
                message=f"Ignored ambiguous {kind} alias {alias!r}.",
            )
        )
    return list(merged.values()), aliases


def _resolve_one(
    raw: str,
    aliases: dict[str, str],
    *,
    context: str,
    issues: list[ParseIssueV1],
) -> str | None:
    resolved = aliases.get(raw) or aliases.get(_lookup_key(raw))
    if resolved is None:
        issues.append(
            ParseIssueV1(
                severity=IssueSeverity.WARNING,
                code="UNRESOLVED_REFERENCE",
                stage="resolve_references",
                message=f"Removed unresolved reference {raw!r} from {context}.",
                retryable=False,
            )
        )
    return resolved


def _resolve_many(
    values: list[str],
    aliases: dict[str, str],
    *,
    context: str,
    issues: list[ParseIssueV1],
) -> list[str]:
    return _unique_strings(
        [
            resolved
            for value in values
            if (
                resolved := _resolve_one(value, aliases, context=context, issues=issues)
            )
            is not None
        ]
    )


_CHECK_DIFFICULTY_SUFFIXES: tuple[tuple[str, CheckDifficulty], ...] = (
    ("极难", CheckDifficulty.EXTREME),
    ("艰难", CheckDifficulty.HARD),
    ("困难", CheckDifficulty.HARD),
    ("常规", CheckDifficulty.REGULAR),
    ("普通", CheckDifficulty.REGULAR),
)


def _resolve_scene_checks(
    scene: SceneV1,
    check_aliases: dict[str, str],
    checks: list[SuggestedCheckV1],
    issues: list[ParseIssueV1],
) -> None:
    """Keep every check the model attached to a scene playable.

    A visible skill label may re-link to a known check for this scene.
    Unsupported labels remain a review issue; they never manufacture blank checks.
    """

    resolved: list[str] = []
    for raw in scene.suggested_check_ids:
        explicit = next((check for check in checks if check.id == raw), None)
        if explicit is not None:
            resolved.append(explicit.id)
            continue
        normalized = re.sub(r"(?:检定)?成功$|检定$", "", raw.strip()).strip()
        for token, _level in _CHECK_DIFFICULTY_SUFFIXES:
            normalized = re.sub(rf"^{token}|{token}$", "", normalized).strip()
        # Independent world/evidence extraction can name a reference differently.
        # Prefer the actual, fully specified check for THIS scene, never a same-
        # skill roll from an unrelated scene or an empty invented replacement.
        local = [
            check
            for check in checks
            if check.scene_id == scene.id
            and _lookup_key(check.skill) == _lookup_key(normalized)
        ]
        if local:
            resolved.extend(check.id for check in local)
            continue
        direct = check_aliases.get(raw) or check_aliases.get(_lookup_key(raw))
        if direct is not None:
            candidate = next((check for check in checks if check.id == direct), None)
            if candidate is not None and (
                raw == candidate.id or candidate.scene_id in (None, scene.id)
            ):
                resolved.append(direct)
                continue
        skill = re.sub(r"(?:检定)?成功$|检定$", "", raw.strip()).strip()
        difficulty = CheckDifficulty.REGULAR
        for suffix, level in _CHECK_DIFFICULTY_SUFFIXES:
            if skill.endswith(suffix) and len(skill) > len(suffix):
                skill = skill[: -len(suffix)].strip()
                difficulty = level
                break
            if skill.startswith(suffix) and len(skill) > len(suffix):
                skill = skill[len(suffix) :].strip()
                difficulty = level
                break
        base = check_aliases.get(skill) or check_aliases.get(_lookup_key(skill))
        candidate = next((check for check in checks if check.id == base), None)
        if (
            base is not None
            and candidate is not None
            and candidate.scene_id in (None, scene.id)
        ):
            resolved.append(base)
            issues.append(
                ParseIssueV1(
                    severity=IssueSeverity.INFO,
                    code="CHECK_REFERENCE_RELINKED",
                    stage="resolve_references",
                    message=(
                        f"Linked scene {scene.id} check reference {raw!r} to the "
                        f"existing {skill!r} check."
                    ),
                    entity_id=base,
                )
            )
            continue
        issues.append(
            ParseIssueV1(
                severity=IssueSeverity.WARNING,
                code="UNRESOLVED_REFERENCE",
                stage="resolve_references",
                message=f"Unresolved check {raw!r} in scene {scene.id}; no check was invented.",
                entity_id=scene.id,
            )
        )
    scene.suggested_check_ids = _unique_strings(resolved)


def _clean_refs(
    refs: list[SourceRefV1],
    *,
    chunks: dict[str, TextChunk],
    source_text: str,
    entity_id: str,
    issues: list[ParseIssueV1],
) -> list[SourceRefV1]:
    cleaned: list[SourceRefV1] = []
    for ref in refs:
        chunk = chunks.get(ref.chunk_id)
        if chunk is None:
            issues.append(
                ParseIssueV1(
                    severity=IssueSeverity.WARNING,
                    code="SOURCE_REFERENCE_UNKNOWN_CHUNK",
                    stage="resolve_references",
                    message=(
                        f"Removed source reference from {entity_id}: chunk "
                        f"{ref.chunk_id!r} does not exist."
                    ),
                    entity_id=entity_id,
                    chunk_id=ref.chunk_id,
                    source_ref=ref,
                )
            )
            continue
        if not ref.excerpt.strip():
            issues.append(
                ParseIssueV1(
                    severity=IssueSeverity.WARNING,
                    code="SOURCE_REFERENCE_MISSING_EXCERPT",
                    stage="resolve_references",
                    message=(
                        f"Removed source reference {ref.start}:{ref.end} from {entity_id}: "
                        "an excerpt is required to verify its offsets."
                    ),
                    entity_id=entity_id,
                    chunk_id=ref.chunk_id,
                    source_ref=ref,
                )
            )
            continue

        candidate: SourceRefV1 | None = None
        reason = ""
        # The extraction contract uses global offsets. Check that interpretation
        # first, then tolerate a model returning offsets local to its chunk.
        if (
            ref.start >= chunk.start
            and ref.end <= chunk.end
            and reference_matches_span(source_text, ref.start, ref.end, ref.excerpt)
        ):
            candidate = ref
        elif ref.end <= len(chunk.text) and reference_matches_span(
            source_text,
            chunk.start + ref.start,
            chunk.start + ref.end,
            ref.excerpt,
        ):
            candidate = ref.model_copy(
                update={"start": chunk.start + ref.start, "end": chunk.start + ref.end}
            )
            reason = "converted chunk-local offsets to cumulative document offsets"
        else:
            chunk_matches = find_excerpt_matches(
                source_text,
                ref.excerpt,
                region_start=chunk.start,
                region_end=chunk.end,
            )
            if len(chunk_matches) == 1:
                start, end = chunk_matches[0]
                candidate = ref.model_copy(update={"start": start, "end": end})
                reason = "found one excerpt match in the declared chunk"
            elif len(chunk_matches) > 1:
                issues.append(
                    ParseIssueV1(
                        severity=IssueSeverity.WARNING,
                        code="SOURCE_REFERENCE_AMBIGUOUS",
                        stage="resolve_references",
                        message=(
                            f"Removed source reference {ref.start}:{ref.end} from {entity_id}: "
                            f"the excerpt matched {len(chunk_matches)} places in "
                            f"{ref.chunk_id}."
                        ),
                        entity_id=entity_id,
                        chunk_id=ref.chunk_id,
                        source_ref=ref,
                    )
                )
                continue
            else:
                global_matches = find_excerpt_matches(source_text, ref.excerpt)
                if len(global_matches) == 1:
                    start, end = global_matches[0]
                    candidate = ref.model_copy(update={"start": start, "end": end})
                    reason = "found one excerpt match in the normalized document"
                elif len(global_matches) > 1:
                    issues.append(
                        ParseIssueV1(
                            severity=IssueSeverity.WARNING,
                            code="SOURCE_REFERENCE_AMBIGUOUS",
                            stage="resolve_references",
                            message=(
                                f"Removed source reference {ref.start}:{ref.end} from "
                                f"{entity_id}: the excerpt matched {len(global_matches)} "
                                "places in the normalized document."
                            ),
                            entity_id=entity_id,
                            chunk_id=ref.chunk_id,
                            source_ref=ref,
                        )
                    )
                    continue
                else:
                    issues.append(
                        ParseIssueV1(
                            severity=IssueSeverity.WARNING,
                            code="SOURCE_REFERENCE_NOT_FOUND",
                            stage="resolve_references",
                            message=(
                                f"Removed source reference {ref.start}:{ref.end} from "
                                f"{entity_id}: its excerpt was not found in the declared "
                                "chunk or the normalized document."
                            ),
                            entity_id=entity_id,
                            chunk_id=ref.chunk_id,
                            source_ref=ref,
                        )
                    )
                    continue

        if candidate is None:
            continue
        if candidate.start != ref.start or candidate.end != ref.end:
            issues.append(
                ParseIssueV1(
                    severity=IssueSeverity.INFO,
                    code="SOURCE_REFERENCE_RELOCATED",
                    stage="resolve_references",
                    message=(
                        f"Corrected source reference for {entity_id} from "
                        f"{ref.start}:{ref.end} to {candidate.start}:{candidate.end}: {reason}."
                    ),
                    entity_id=entity_id,
                    chunk_id=ref.chunk_id,
                    source_ref=ref,
                )
            )
        cleaned.append(candidate)
    return _unique_refs(cleaned)


class ModuleParser:
    def __init__(self, extractor: FragmentExtractor | None = None) -> None:
        self._extractor_override = extractor
        graph = StateGraph(WorkflowState)
        graph.add_node("normalize", self._normalize)
        graph.add_node("segment", self._segment)
        graph.add_node("extract", self._extract)
        graph.add_node("resolve_references", self._resolve_references)
        graph.add_node("validate", self._validate)
        graph.add_node("summarize", self._summarize)
        graph.add_edge(START, "normalize")
        graph.add_edge("normalize", "segment")
        graph.add_edge("segment", "extract")
        graph.add_edge("extract", "resolve_references")
        graph.add_edge("resolve_references", "validate")
        graph.add_edge("validate", "summarize")
        graph.add_edge("summarize", END)
        self._graph = graph.compile()

    def parse(
        self,
        config: ParseConfig,
        reporter: ProgressReporter | None = None,
    ) -> ParseResultV1:
        extractor = self._extractor_override or self._make_extractor(config)
        final = self._graph.invoke(
            {
                "config": config,
                "extractor": extractor,
                "reporter": reporter or _noop_reporter,
                "issues": [],
                "attempts": 0,
                "provider_usage": {},
            }
        )
        return final["result"]

    @staticmethod
    def _make_extractor(config: ParseConfig) -> FragmentExtractor:
        if config.mock:
            return DeterministicMockExtractor()
        if config.provider == "codex":
            return CodexCliExtractor(
                model=config.model or "codex-default",
                executable=str(config.codex_executable or "codex"),
                timeout_seconds=config.codex_timeout_seconds,
                heartbeat_seconds=config.codex_heartbeat_seconds,
                max_output_tokens=config.max_output_tokens,
            )
        assert config.api_key is not None
        return DeepSeekResponsesExtractor(
            api_key=config.api_key.get_secret_value(),
            model=config.model,
            base_url=config.base_url,
            max_output_tokens=config.max_output_tokens,
        )

    @staticmethod
    def _normalize(state: WorkflowState) -> dict[str, Any]:
        reporter = state["reporter"]
        reporter("normalize", 0.05, "Normalizing source text", None)
        config = state["config"]
        normalized = normalize_text(config.source_text)
        if not normalized:
            raise ValueError("source document contains no text after normalization")
        source_sha = (
            config.source_sha256
            or hashlib.sha256(config.source_text.encode("utf-8")).hexdigest()
        )
        return {"normalized_text": normalized, "source_sha256": source_sha}

    @staticmethod
    def _segment(state: WorkflowState) -> dict[str, Any]:
        reporter = state["reporter"]
        reporter("segment", 0.12, "Segmenting normalized source", None)
        config = state["config"]
        max_chunk_chars = config.max_chunk_chars
        overlap_chars = config.chunk_overlap_chars
        chunks = segment_text(
            state["normalized_text"],
            max_chunk_chars,
            overlap_chars,
        )
        reporter(
            "segment",
            0.18,
            f"Prepared {len(chunks)} source chunk(s)",
            {
                "chunk_count": len(chunks),
                "max_chunk_chars": max_chunk_chars,
                "overlap_chars": overlap_chars,
            },
        )
        return {
            "chunks": chunks,
            "chunk_max_chars": max_chunk_chars,
            "chunk_overlap_chars": overlap_chars,
        }

    @staticmethod
    def _extract_ordered(state: WorkflowState) -> dict[str, Any]:
        """All world chunks, then scoped checks, then evidence; never a scene cross-product."""
        config, extractor, reporter = (
            state["config"],
            state["extractor"],
            state["reporter"],
        )
        chunks = list(state["chunks"])
        issues = list(state["issues"])
        attempts = state["attempts"]
        usage = dict(state.get("provider_usage", {}))
        cache = (
            ExtractionCache(config.cache_dir)
            if config.cache_dir and getattr(extractor, "cacheable", True)
            else None
        )
        stages = (
            ("world", CodexWorldFragmentV1),
            ("checks", CodexChecksFragmentV1),
            ("evidence", CodexEvidenceFragmentV1),
        )
        results: dict[str, dict[str, Any]] = {chunk.id: {} for chunk in chunks}
        cache_schema = getattr(
            extractor, "stage_cache_schema", extractor.stage_output_schema
        )
        schema_hashes = {
            stage: hashlib.sha256(
                json.dumps(
                    cache_schema(stage), sort_keys=True, separators=(",", ":")
                ).encode("utf-8")
            ).hexdigest()
            for stage, _ in stages
        }

        def catalog(include_checks: bool) -> dict[str, list[dict[str, Any]]]:
            # A bounded index, never another copy of the source or full entity prose.
            entries: dict[str, dict[str, dict[str, Any]]] = {}
            collisions: dict[str, set[str]] = {}
            for chunk_result in results.values():
                world = chunk_result.get("world")
                if world:
                    for kind, label in (
                        ("locations", "name"),
                        ("scenes", "title"),
                        ("items", "name"),
                        ("npcs", "name"),
                    ):
                        for entity in getattr(world, kind):
                            entry = {
                                "id": entity.id,
                                "name": getattr(entity, label)[:160],
                            }
                            if kind == "items":
                                entry["location_ids"] = entity.location_ids[:20]
                            existing = entries.setdefault(kind, {}).get(entity.id)
                            if existing is not None and existing != entry:
                                collisions.setdefault(kind, set()).add(entity.id)
                            entries[kind][entity.id] = entry
                checks = chunk_result.get("checks")
                if include_checks and checks:
                    for check in checks.suggested_checks:
                        entry = {
                            "id": check.id,
                            "skill": check.skill[:160],
                            "difficulty": check.difficulty.value,
                            "scene_id": check.scene_id,
                            "location_ids": check.location_ids[:20],
                            "item_ids": check.item_ids[:20],
                            "npc_ids": check.npc_ids[:20],
                        }
                        existing = entries.setdefault("suggested_checks", {}).get(
                            check.id
                        )
                        if existing is not None and existing != entry:
                            collisions.setdefault("suggested_checks", set()).add(
                                check.id
                            )
                        entries["suggested_checks"][check.id] = entry
            output: dict[str, list[dict[str, Any]]] = {}
            budget, count = 40_000, 0
            # Give every kind a turn, with locations/checks first each round.
            # A large item list must never consume the whole index before locations.
            priority = ("locations", "suggested_checks", "scenes", "items", "npcs")
            candidates = {
                kind: iter(
                    [
                        entry
                        for entity_id, entry in sorted(entries.get(kind, {}).items())
                        if entity_id not in collisions.get(kind, set())
                    ]
                )
                for kind in priority
                if kind in entries
            }
            while candidates and count < 600 and budget > 0:
                for kind in tuple(candidates):
                    entry = next(candidates[kind], None)
                    if entry is None:
                        del candidates[kind]
                        continue
                    size = len(json.dumps(entry, ensure_ascii=False))
                    if size > budget:
                        continue
                    output.setdefault(kind, []).append(entry)
                    budget -= size
                    count += 1
                    if count >= 600:
                        break
            omitted = sum(len(values) for values in entries.values()) - count
            if omitted:
                issues.append(
                    ParseIssueV1(
                        severity=IssueSeverity.WARNING,
                        code="CATALOG_ENTITIES_OMITTED",
                        stage="extract",
                        message=f"Bounded catalog kept {count} entities; omitted {omitted} ambiguous or over-budget entries. Unknown links must remain unresolved.",
                    )
                )
                reporter(
                    "extract",
                    0.2 + 0.42 * stage_index / len(stages),
                    "Some cross-chunk catalog entries were omitted",
                    {
                        "event": "catalog_bounded",
                        "included_entities": count,
                        "omitted_entities": omitted,
                        "ambiguous_ids": sum(
                            len(values) for values in collisions.values()
                        ),
                    },
                )
            return output

        for stage_index, (stage, expected_model) in enumerate(stages):
            # Stage-major scheduling makes locations in later chunks available to earlier checks.
            known_catalog = (
                catalog(include_checks=stage == "evidence")
                if stage != "world" and len(chunks) > 1
                else None
            )
            for index, chunk in enumerate(chunks):
                local = results[chunk.id]
                required = [name for name, _ in stages[:stage_index]]
                if any(name not in local for name in required):
                    continue
                context = {
                    name: local[name].model_dump(mode="json") for name in required
                }
                if known_catalog is not None:
                    context["catalog"] = known_catalog
                fraction = (stage_index + index / max(len(chunks), 1)) / len(stages)
                progress_value = 0.2 + 0.42 * fraction
                details_base = {
                    "codex_stage": stage,
                    "chunk_id": chunk.id,
                    "chunk_index": index,
                    "chunk_count": len(chunks),
                }
                identity = CacheIdentity(
                    source_sha256=state["source_sha256"],
                    chunk_id=chunk.id,
                    chunk_sha256=chunk.sha256,
                    chunk_start=chunk.start,
                    chunk_end=chunk.end,
                    max_chunk_chars=state["chunk_max_chars"],
                    overlap_chars=state["chunk_overlap_chars"],
                    extractor=extractor.name,
                    model=extractor.model,
                    base_url=str(
                        getattr(extractor, "base_url", config.base_url)
                    ).rstrip("/"),
                    max_output_tokens=int(
                        getattr(
                            extractor,
                            "cache_max_output_tokens",
                            getattr(
                                extractor, "max_output_tokens", config.max_output_tokens
                            ),
                        )
                    ),
                    extraction_prompt_version=f"{extractor.extraction_prompt_version}:{stage}:v1",
                    schema_sha256=schema_hashes[stage],
                    extraction_stage=stage,
                    context_sha256=hashlib.sha256(
                        json.dumps(
                            context, sort_keys=True, separators=(",", ":")
                        ).encode("utf-8")
                    ).hexdigest(),
                )
                cached = cache.load_stage(identity, stage) if cache else None
                if cached is not None:
                    local[stage] = cached
                    reporter(
                        "extract",
                        progress_value,
                        f"Loaded {stage} stage from cache",
                        {**details_base, "event": "codex_stage_cached", "cached": True},
                    )
                    continue
                reporter(
                    "extract",
                    progress_value,
                    f"Extracting {stage} stage",
                    {**details_base, "event": "extraction_stage_started"},
                )
                previous_error, result, last_failure = None, None, None
                stage_usage: dict[str, int] = {}
                for retry in range(config.max_retries + 1):
                    attempts += 1

                    def provider_progress(phase: str, details: dict[str, Any]) -> None:
                        reporter(
                            "extract",
                            progress_value,
                            f"{config.provider} {phase} on {stage} stage",
                            {**details_base, "event": f"codex_{phase}", **details},
                        )

                    try:
                        extracted = extractor.extract_stage(
                            chunk,
                            stage=stage,
                            known_context=context,
                            previous_error=previous_error,
                            progress=provider_progress,
                        )
                        payload = (
                            extracted.model_dump(mode="python")
                            if hasattr(extracted, "model_dump")
                            else extracted
                        )
                        result = expected_model.model_validate(payload)
                        if retry:
                            issues.append(
                                ParseIssueV1(
                                    severity=IssueSeverity.INFO,
                                    code="EXTRACTION_RETRIED",
                                    stage="extract",
                                    message=f"Chunk {chunk.id} {stage} stage succeeded after {retry} retries.",
                                    chunk_id=chunk.id,
                                )
                            )
                        break
                    except (ExtractionError, TypeError, ValueError) as exc:
                        if isinstance(exc, ProviderResponseError) and not exc.retryable:
                            raise
                        last_failure = (
                            exc
                            if isinstance(exc, ExtractionError)
                            else InvalidStructureError("Invalid typed stage result")
                        )
                        if not isinstance(exc, ExtractionError) and hasattr(
                            exc, "errors"
                        ):
                            from .client import safe_validation_errors

                            last_failure.validation_errors = safe_validation_errors(
                                exc, expected_model
                            )
                        validation_errors = getattr(
                            last_failure, "validation_errors", []
                        )
                        # Only machine error codes and whitelisted schema paths; never provider drafts or inputs.
                        reporter(
                            "extract",
                            progress_value,
                            f"{stage} stage attempt failed",
                            {
                                **details_base,
                                "event": "extraction_attempt_failed",
                                "code": last_failure.code,
                                "retry": retry,
                                "validation_errors": validation_errors,
                            },
                        )
                        issues.append(
                            ParseIssueV1(
                                severity=IssueSeverity.INFO,
                                code="EXTRACTION_ATTEMPT_FAILED",
                                stage="extract",
                                chunk_id=chunk.id,
                                message=f"{stage} attempt {retry + 1}: {last_failure.code}; schema errors: {json.dumps(validation_errors)[:1500]}",
                            )
                        )
                        previous_error = f"{last_failure.code}: {str(last_failure)}"
                        if retry >= config.max_retries or not last_failure.retryable:
                            break
                    finally:
                        observed = _take_provider_usage(extractor)
                        _merge_provider_usage(usage, observed)
                        _merge_provider_usage(stage_usage, observed)
                if result is None:
                    issues.append(
                        ParseIssueV1(
                            severity=IssueSeverity.ERROR,
                            code=last_failure.code
                            if last_failure
                            else "EXTRACTION_FAILED",
                            stage="extract",
                            message=f"Chunk {chunk.id} {stage} stage did not complete; incomplete chunk was not merged.",
                            chunk_id=chunk.id,
                            retryable=bool(last_failure and last_failure.retryable),
                        )
                    )
                    continue
                local[stage] = result
                if cache:
                    cache.store_stage(identity, stage, result)
                reporter(
                    "extract",
                    progress_value,
                    f"Completed {stage} stage",
                    {
                        **details_base,
                        "event": "codex_stage_completed",
                        "usage": stage_usage,
                    },
                )
        fragments = [
            _combine_codex_stages(local["world"], local["evidence"], local["checks"])
            for local in results.values()
            if all(stage in local for stage, _ in stages)
        ]
        reporter("extract", 0.64, "Entity extraction complete", None)
        return {
            "fragments": fragments,
            "issues": issues,
            "attempts": attempts,
            "provider_usage": usage,
        }

    @staticmethod
    def _extract(state: WorkflowState) -> dict[str, Any]:
        if not state["config"].mock and bool(
            getattr(
                state["extractor"],
                "supports_ordered_extraction",
                getattr(state["extractor"], "supports_staged_codex", False),
            )
        ):
            return ModuleParser._extract_ordered(state)

        config = state["config"]
        extractor = state["extractor"]
        reporter = state["reporter"]
        chunks = list(state["chunks"])
        issues = list(state["issues"])
        fragments: list[ModuleFragmentV1] = []
        attempts = state["attempts"]
        provider_usage = dict(state.get("provider_usage", {}))
        cache = (
            ExtractionCache(config.cache_dir)
            if config.cache_dir and getattr(extractor, "cacheable", True)
            else None
        )
        cache_output_schema = getattr(
            extractor, "cache_output_schema", extractor.output_schema
        )
        schema_json = json.dumps(
            cache_output_schema(),
            sort_keys=True,
            separators=(",", ":"),
        )
        schema_sha = hashlib.sha256(schema_json.encode("utf-8")).hexdigest()
        active_max_chunk_chars = state["chunk_max_chars"]
        active_overlap_chars = state["chunk_overlap_chars"]

        def identity_for(
            chunk: TextChunk, *, max_chunk_chars: int, overlap_chars: int
        ) -> CacheIdentity:
            return CacheIdentity(
                source_sha256=state["source_sha256"],
                chunk_id=chunk.id,
                chunk_sha256=chunk.sha256,
                chunk_start=chunk.start,
                chunk_end=chunk.end,
                max_chunk_chars=max_chunk_chars,
                overlap_chars=overlap_chars,
                extractor=extractor.name,
                model=extractor.model,
                base_url=str(getattr(extractor, "base_url", config.base_url)).rstrip(
                    "/"
                ),
                max_output_tokens=int(
                    getattr(
                        extractor,
                        "cache_max_output_tokens",
                        getattr(
                            extractor, "max_output_tokens", config.max_output_tokens
                        ),
                    )
                ),
                extraction_prompt_version=extractor.extraction_prompt_version,
                schema_sha256=schema_sha,
            )

        for index, chunk in enumerate(chunks):
            fraction = index / max(len(chunks), 1)
            reporter(
                "extract",
                0.2 + 0.42 * fraction,
                f"Extracting chunk {index + 1}/{len(chunks)}",
                {
                    "chunk_id": chunk.id,
                    "chunk_index": index,
                    "chunk_count": len(chunks),
                },
            )
            identity = identity_for(
                chunk,
                max_chunk_chars=active_max_chunk_chars,
                overlap_chars=active_overlap_chars,
            )
            cached = cache.load(identity) if cache else None
            if cached is not None:
                fragments.append(cached)
                reporter(
                    "extract",
                    0.2 + 0.42 * ((index + 1) / len(chunks)),
                    f"Loaded chunk {index + 1}/{len(chunks)} from cache",
                    {"chunk_id": chunk.id, "cached": True},
                )
                continue

            previous_error: str | None = None
            fragment: ModuleFragmentV1 | None = None
            failures: list[ExtractionError] = []
            chunk_usage: dict[str, int] = {}
            for retry in range(config.max_retries + 1):
                attempts += 1

                def provider_progress(phase: str, details: dict[str, Any]) -> None:
                    messages = {
                        "started": f"Codex started chunk {index + 1}/{len(chunks)}",
                        "waiting": f"Waiting for Codex on chunk {index + 1}/{len(chunks)}",
                        "completed": (
                            f"Codex completed its turn for chunk {index + 1}/{len(chunks)}"
                        ),
                        "timed_out": f"Codex timed out on chunk {index + 1}/{len(chunks)}",
                    }
                    reporter(
                        "extract",
                        0.2 + 0.42 * fraction,
                        messages.get(phase, "Codex extraction progress"),
                        {
                            "event": f"codex_{phase}",
                            "chunk_id": chunk.id,
                            "chunk_index": index,
                            "chunk_count": len(chunks),
                            **details,
                        },
                    )

                try:
                    fragment = extractor.extract(
                        chunk,
                        previous_error=previous_error,
                        progress=provider_progress,
                    )
                    fragment = ModuleFragmentV1.model_validate(
                        fragment.model_dump(mode="python")
                    )
                    if retry:
                        issues.append(
                            ParseIssueV1(
                                severity=IssueSeverity.INFO,
                                code="EXTRACTION_RETRIED",
                                stage="extract",
                                message=f"Chunk {chunk.id} succeeded after {retry} retry attempt(s).",
                                chunk_id=chunk.id,
                            )
                        )
                    break
                except ExtractionError as exc:
                    failures.append(exc)
                    if isinstance(exc, ProviderResponseError) and not exc.retryable:
                        raise
                    previous_error = f"{exc.code}: {str(exc)}"
                    if retry >= config.max_retries or not exc.retryable:
                        break
                    reporter(
                        "extract",
                        0.2 + 0.42 * fraction,
                        f"Retrying chunk {index + 1}/{len(chunks)}",
                        {"chunk_id": chunk.id, "retry": retry + 1, "code": exc.code},
                    )
                finally:
                    observed_usage = _take_provider_usage(extractor)
                    _merge_provider_usage(provider_usage, observed_usage)
                    _merge_provider_usage(chunk_usage, observed_usage)

            if fragment is None:
                last = failures[-1] if failures else None
                issues.append(
                    ParseIssueV1(
                        severity=IssueSeverity.ERROR,
                        code=(last.code if last else "EXTRACTION_FAILED"),
                        stage="extract",
                        message=(
                            f"Chunk {chunk.id} could not be extracted after "
                            f"{len(failures)} attempt(s); repair it manually in the editor."
                        ),
                        chunk_id=chunk.id,
                        retryable=bool(last and last.retryable),
                    )
                )
                continue
            fragments.append(fragment)
            if cache:
                cache.store(identity, fragment)
            reporter(
                "extract",
                0.2 + 0.42 * ((index + 1) / len(chunks)),
                f"Completed chunk {index + 1}/{len(chunks)}",
                {
                    "event": "chunk_completed",
                    "chunk_id": chunk.id,
                    "usage": chunk_usage,
                },
            )

        reporter("extract", 0.64, "Entity extraction complete", None)
        return {
            "fragments": fragments,
            "issues": issues,
            "attempts": attempts,
            "provider_usage": provider_usage,
        }

    @staticmethod
    def _resolve_references(state: WorkflowState) -> dict[str, Any]:
        state["reporter"](
            "resolve_references", 0.7, "Resolving entity references", None
        )
        issues = list(state["issues"])
        fragments = state["fragments"]

        scenes, scene_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.scenes],
            kind="scene",
            label_field="title",
            semantic_key=None,
            issues=issues,
        )
        locations, location_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.locations],
            kind="location",
            label_field="name",
            semantic_key=None,
            issues=issues,
        )
        npcs, npc_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.npcs],
            kind="npc",
            label_field="name",
            semantic_key=None,
            issues=issues,
        )
        items, item_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.items],
            kind="item",
            label_field="name",
            semantic_key=lambda item: item.name
            + "|"
            + ",".join(
                sorted(
                    location_aliases.get(value, value) for value in item.location_ids
                )
            ),
            issues=issues,
        )
        clues, clue_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.clues],
            kind="clue",
            label_field="title",
            semantic_key=lambda item: f"{item.title}|{item.content}",
            issues=issues,
        )
        checks, check_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.suggested_checks],
            kind="check",
            label_field="skill",
            semantic_key=lambda item: "|".join(
                [
                    item.skill,
                    item.difficulty.value,
                    scene_aliases.get(item.scene_id or "", item.scene_id or ""),
                    ",".join(
                        sorted(
                            location_aliases.get(value, value)
                            for value in item.location_ids
                        )
                    ),
                    ",".join(
                        sorted(
                            item_aliases.get(value, value) for value in item.item_ids
                        )
                    ),
                    ",".join(
                        sorted(npc_aliases.get(value, value) for value in item.npc_ids)
                    ),
                    item.purpose,
                ]
            ),
            issues=issues,
        )
        notes, note_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.keeper_notes],
            kind="note",
            label_field="title",
            semantic_key=lambda item: f"{item.title}|{item.content}",
            issues=issues,
        )
        handouts, handout_aliases = _merge_entities(
            [item for fragment in fragments for item in fragment.handouts],
            kind="handout",
            label_field="title",
            semantic_key=None,
            issues=issues,
        )
        _add_visible_aliases(
            location_aliases,
            locations,
            field_name="aliases",
            issues=issues,
        )

        for item in items:
            item.location_ids = _resolve_many(
                item.location_ids,
                location_aliases,
                context=f"item {item.id} locations",
                issues=issues,
            )
        for scene in scenes:
            scene.item_ids = _resolve_many(
                scene.item_ids,
                item_aliases,
                context=f"scene {scene.id} items",
                issues=issues,
            )
            scene.location_ids = _resolve_many(
                scene.location_ids,
                location_aliases,
                context=f"scene {scene.id} locations",
                issues=issues,
            )
            scene.npc_ids = _resolve_many(
                scene.npc_ids,
                npc_aliases,
                context=f"scene {scene.id} npcs",
                issues=issues,
            )
            scene.clue_ids = _resolve_many(
                scene.clue_ids,
                clue_aliases,
                context=f"scene {scene.id} clues",
                issues=issues,
            )
            scene.handout_ids = _resolve_many(
                scene.handout_ids,
                handout_aliases,
                context=f"scene {scene.id} handouts",
                issues=issues,
            )
        for clue in clues:
            clue.check_ids = _resolve_many(
                clue.check_ids,
                check_aliases,
                context=f"clue {clue.id} checks",
                issues=issues,
            )
            clue.item_ids = _resolve_many(
                clue.item_ids,
                item_aliases,
                context=f"clue {clue.id} items",
                issues=issues,
            )
            clue.scene_ids = _resolve_many(
                clue.scene_ids,
                scene_aliases,
                context=f"clue {clue.id} scenes",
                issues=issues,
            )
            clue.location_ids = _resolve_many(
                clue.location_ids,
                location_aliases,
                context=f"clue {clue.id} locations",
                issues=issues,
            )
        for check in checks:
            for field_name, aliases in [
                ("location_ids", location_aliases),
                ("item_ids", item_aliases),
                ("npc_ids", npc_aliases),
                ("clue_ids", clue_aliases),
            ]:
                setattr(
                    check,
                    field_name,
                    _resolve_many(
                        getattr(check, field_name),
                        aliases,
                        context=f"check {check.id} {field_name}",
                        issues=issues,
                    ),
                )
            if check.scene_id is not None:
                check.scene_id = _resolve_one(
                    check.scene_id,
                    scene_aliases,
                    context=f"check {check.id}",
                    issues=issues,
                )
        for note in notes:
            note.scene_ids = _resolve_many(
                note.scene_ids,
                scene_aliases,
                context=f"note {note.id} scenes",
                issues=issues,
            )
        for handout in handouts:
            handout.scene_ids = _resolve_many(
                handout.scene_ids,
                scene_aliases,
                context=f"handout {handout.id} scenes",
                issues=issues,
            )

        scene_by_id = {scene.id: scene for scene in scenes}
        # The evidence stage supplies its own scene links. They are authoritative
        # links too; discarding them strands clues even though the text was extracted.
        clue_by_id = {clue.id: clue for clue in clues}
        for clue in clues:
            for scene_id in clue.scene_ids:
                if clue.id not in scene_by_id[scene_id].clue_ids:
                    scene_by_id[scene_id].clue_ids.append(clue.id)
        for scene in scenes:
            for clue_id in scene.clue_ids:
                if scene.id not in clue_by_id[clue_id].scene_ids:
                    clue_by_id[clue_id].scene_ids.append(scene.id)
            _resolve_scene_checks(scene, check_aliases, checks, issues)
            scene.suggested_check_ids = _unique_strings(
                scene.suggested_check_ids
                + [check.id for check in checks if check.scene_id == scene.id]
            )
        handout_by_id = {handout.id: handout for handout in handouts}
        for handout in handouts:
            for scene_id in handout.scene_ids:
                scene = scene_by_id[scene_id]
                if handout.id not in scene.handout_ids:
                    scene.handout_ids.append(handout.id)
        for scene in scenes:
            for handout_id in scene.handout_ids:
                handout = handout_by_id[handout_id]
                if scene.id not in handout.scene_ids:
                    handout.scene_ids.append(scene.id)

        chunk_map = {chunk.id: chunk for chunk in state["chunks"]}
        source_length = len(state["normalized_text"])
        for item in (
            scenes + locations + npcs + items + clues + handouts + checks + notes
        ):
            item.source_refs = _clean_refs(
                item.source_refs,
                chunks=chunk_map,
                source_text=state["normalized_text"],
                entity_id=item.id,
                issues=issues,
            )

        all_aliases: dict[str, str] = {}
        ambiguous: set[str] = set()
        for aliases in (
            scene_aliases,
            location_aliases,
            npc_aliases,
            item_aliases,
            clue_aliases,
            handout_aliases,
            check_aliases,
            note_aliases,
        ):
            for alias, entity_id in aliases.items():
                if alias in all_aliases and all_aliases[alias] != entity_id:
                    ambiguous.add(alias)
                else:
                    all_aliases[alias] = entity_id
        for alias in ambiguous:
            all_aliases.pop(alias, None)

        relations: list[EntityRelationV1] = []
        relation_keys: set[tuple[str, str, str]] = set()
        for fragment in fragments:
            for relation in fragment.relations:
                source_id = _resolve_one(
                    relation.source_id,
                    all_aliases,
                    context="relation source",
                    issues=issues,
                )
                target_id = _resolve_one(
                    relation.target_id,
                    all_aliases,
                    context="relation target",
                    issues=issues,
                )
                if source_id is None or target_id is None:
                    continue
                key = (source_id, target_id, _lookup_key(relation.relation))
                if key in relation_keys:
                    continue
                relation_keys.add(key)
                refs = _clean_refs(
                    relation.source_refs,
                    chunks=chunk_map,
                    source_text=state["normalized_text"],
                    entity_id=source_id,
                    issues=issues,
                )
                relations.append(
                    relation.model_copy(
                        update={
                            "source_id": source_id,
                            "target_id": target_id,
                            "source_refs": refs,
                        }
                    )
                )

        extracted_title = next(
            (
                fragment.metadata.title
                for fragment in fragments
                if fragment.metadata.title
            ),
            None,
        )
        inferred_title = infer_title(
            state["normalized_text"], state["config"].source_name
        )
        has_explicit_heading = bool(re.search(r"(?m)^#\s+\S", state["normalized_text"]))
        title = (
            inferred_title
            if has_explicit_heading
            else (extracted_title or inferred_title)
        )
        author = next(
            (
                fragment.metadata.author
                for fragment in fragments
                if fragment.metadata.author
            ),
            None,
        )
        language = next(
            (
                fragment.metadata.language
                for fragment in fragments
                if fragment.metadata.language
            ),
            None,
        )
        tags = _unique_strings(
            [tag for fragment in fragments for tag in fragment.metadata.tags]
        )[:50]
        overview_notes = _unique_strings(
            [note for fragment in fragments for note in fragment.overview_notes]
        )
        overview = "\n\n".join(overview_notes)[:50_000]
        extensions: dict[str, Any] = {}
        for fragment in fragments:
            for namespace, value in fragment.extensions.items():
                if namespace in extensions and extensions[namespace] != value:
                    issues.append(
                        ParseIssueV1(
                            severity=IssueSeverity.WARNING,
                            code="EXTENSION_CONFLICT",
                            stage="resolve_references",
                            message=f"Kept the first value for extension namespace {namespace!r}.",
                        )
                    )
                    continue
                extensions[namespace] = value

        package = ModulePackageV1(
            module_id=stable_id("module", state["source_sha256"]),
            metadata=ModuleMetadataV1(
                title=title, author=author, language=language, tags=tags
            ),
            source=SourceDocumentV1(
                name=state["config"].source_name,
                sha256=state["source_sha256"],
                char_count=source_length,
            ),
            overview=overview,
            # Chapters are an editor-owned grouping. They are deliberately absent
            # from ModuleFragmentV1 and are never inferred from model output.
            chapters=[],
            scenes=scenes,
            locations=locations,
            npcs=npcs,
            items=items,
            clues=clues,
            handouts=handouts,
            suggested_checks=checks,
            keeper_notes=notes,
            relations=relations,
            extensions=extensions,
        )
        return {"package": package, "issues": issues}

    @staticmethod
    def _validate(state: WorkflowState) -> dict[str, Any]:
        state["reporter"]("validate", 0.88, "Validating ModulePackageV1", None)
        package = ModulePackageV1.model_validate(
            state["package"].model_dump(mode="python")
        )
        return {"package": package}

    @staticmethod
    def _summarize(state: WorkflowState) -> dict[str, Any]:
        state["reporter"]("summarize", 0.96, "Summarizing parse issues", None)
        issues = state["issues"]
        status = (
            "needs_review"
            if any(issue.severity == IssueSeverity.ERROR for issue in issues)
            else "ready_for_review"
        )
        result = ParseResultV1(
            status=status,
            module=state["package"],
            issues=issues,
            extraction_attempts=state["attempts"],
            validated_fragment_count=len(state.get("fragments", [])),
            provider_usage=ProviderUsageV1.model_validate(
                state.get("provider_usage", {})
            ),
        )
        state["reporter"](
            "summarize",
            1.0,
            "Module draft is ready for editor review",
            {
                "status": status,
                "issue_count": len(issues),
                "provider_usage": result.provider_usage.model_dump(),
            },
        )
        return {"result": result}
