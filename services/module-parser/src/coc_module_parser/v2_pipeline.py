"""Compile keeper-only V2 module blueprints from passage-cited provider envelopes."""
from __future__ import annotations

import hashlib
import json
import re
import sys
from collections import defaultdict, deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Any, Protocol

from .client import CodexCliExtractor, DeepSeekResponsesExtractor
from .inputs import LoadedSource
from .passages import (
    CodePointUtf16Index, PassageBlockV2, format_passage, slice_source_to_passages,
)
from .text import infer_title
from .v2_models import merge_world_ontology, utf16_length, validate_row, validate_stage2_input


WORLD = ("scenes", "locations", "items", "npcs", "pregenCharacters")
MECHANICS = ("checks", "clues", "locationEdges", "sentinelRules", "endings")
CARRIER = {"scene": "scenes", "location": "locations", "item": "items", "npc": "npcs",
           "clue": "clues", "edge": "locationEdges"}
PARTICIPANT = {"tool_item": "items", "target_location": "locations",
               "target_npc": "npcs", "target_edge": "locationEdges"}
LIMITS = {"scenes": 2000, "locations": 2000, "items": 5000, "npcs": 5000,
          "checks": 5000, "clues": 5000}
PREFIX = {"locationEdges": "edge", "sentinelRules": "rule", "endings": "end",
          "checks": "check", "clues": "clue"}
_LIVE_WINDOW_UTF16 = 16_000
_MAX_EXTRACTION_WORKERS = 3
Row = dict[str, Any]


def _id(prefix: str, *parts: str) -> str:
    key = json.dumps(parts, ensure_ascii=False, separators=(",", ":"))
    return prefix + "-" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def _bounded(text: str, units: int) -> str:
    return text.encode("utf-16-le")[:units * 2].decode("utf-16-le", "ignore")


@dataclass(frozen=True)
class V2Window:
    scope: str
    prompt: str
    passage_ids: tuple[str, ...]
    blocks: tuple[tuple[PassageBlockV2, str], ...]
    heading_path: tuple[str, ...]


class V2StageProvider(Protocol):
    def extract_ontology(self, window: V2Window) -> Row: ...
    def extract_mechanics(self, window: V2Window, catalog: list[Row]) -> Row: ...


def _section_paths(passages: list[PassageBlockV2]):
    path: tuple[str, ...] = ()
    for passage in passages:
        # Table continuation labels enrich the prompt, but only source
        # headings define structural sections and generated scene names.
        if passage["kind"] == "heading":
            path = tuple(passage["headingPath"])
        yield passage, path


def _windows(passages: list[PassageBlockV2], index: CodePointUtf16Index,
             *, batch_sections: bool = False):
    blocks: list[tuple[PassageBlockV2, str]] = []
    lines: list[str] = []
    size = 0
    window_path: tuple[str, ...] = ()
    previous_context = None
    budget = _LIVE_WINDOW_UTF16 if batch_sections else 12_000

    def window():
        ids = tuple(block["passageId"] for block, _ in blocks)
        return V2Window(ids[0], "\n".join(lines), ids, tuple(blocks), window_path)

    for passage, path in _section_paths(passages):
        context = (passage.get("pageNumber"), passage["headingPath"])
        # Repeat the full page and heading only when context changes. Every
        # passage still carries its own citation handle and exact source body.
        compact = batch_sections and context == previous_context
        line = format_passage(passage, index.text, index, include_context=not compact)
        line_size = utf16_length(line) + 1
        starts_section = passage["kind"] == "heading" and not batch_sections
        if blocks and (starts_section or size + line_size > budget):
            yield window()
            blocks, lines, size = [], [], 0
            if compact:
                line = format_passage(passage, index.text, index)
                line_size = utf16_length(line) + 1
        if not blocks:
            window_path = path
        previous_context = context
        blocks.append((passage, index.passage_text(passage)))
        lines.append(line)
        size += line_size
    if blocks:
        yield window()


def _extract_windows(windows, extract, *, workers: int, stage: str | None = None,
                     completed: Callable[[int, V2Window], None] | None = None):
    total = len(windows)
    output_lock = Lock()

    def run(task):
        number, window = task
        if stage is None:
            result = extract(window)
            with output_lock:
                if completed is not None:
                    completed(number, window)
            return result
        label = f"parse-v2: {stage} chunk {number}/{total} ({window.scope})"
        started = monotonic()
        with output_lock:
            print(f"{label} started ({len(window.passage_ids)} passages, "
                  f"{utf16_length(window.prompt)} UTF-16 units)", file=sys.stderr, flush=True)
        result = extract(window)
        with output_lock:
            print(f"{label} completed in {monotonic() - started:.1f}s", file=sys.stderr, flush=True)
            if completed is not None:
                completed(number, window)
        return result

    tasks = enumerate(windows, 1)
    if workers == 1 or total < 2:
        yield from map(run, tasks)
    else:
        with ThreadPoolExecutor(max_workers=min(workers, total, _MAX_EXTRACTION_WORKERS)) as pool:
            futures = {pool.submit(run, task): number for number, task in enumerate(tasks)}
            results = [None] * total
            try:
                # Observe failures promptly, including a later source window
                # failing before the first window returns. Cancel work that has
                # not started; the context still joins bounded running calls.
                for future in as_completed(futures):
                    results[futures[future]] = future.result()
            except BaseException:
                for future in futures:
                    future.cancel()
                raise
            # Only the caller merges envelopes, always in source order.
            yield from results


# Offline extraction deliberately uses explicit source labels. Public copy stays
# empty/generic unless a human or a provider supplied separate player-safe text.
_LABEL = re.compile(
    r"^\s*(?:[-*]\s*)?(地点|子地点|物品|道具|NPC|人物|线索|检定|"
    r"Location|Item|Clue|Check)\s*[:：]\s*(.+)", re.I
)


class DeterministicV2RuleExtractor:
    @staticmethod
    def _labels(window: V2Window):
        for passage, body in window.blocks:
            for i, line in enumerate(body.splitlines()):
                match = _LABEL.match(line)
                if match:
                    yield match[1].casefold(), match[2].strip(), passage["passageId"], i

    def extract_ontology(self, window: V2Window) -> Row:
        rows: Row = defaultdict(list)
        first = window.blocks[0][0]
        scene = window.heading_path[-1] if window.heading_path else "场景"
        scene_row = {"name": scene, "rawId": "scene", "passageIds": [first["passageId"]],
                     "locationIds": [], "itemIds": [], "npcIds": []}
        rows["scenes"].append(scene_row)
        for kind, value, pid, i in self._labels(window):
            raw = {"rawId": f"{pid}-{i}", "passageIds": [pid]}
            if kind in ("地点", "子地点", "location"):
                # Explicit hierarchy, e.g. 地点：公寓301 > 暗室.
                parent = None
                for depth, name in enumerate(re.split(r"\s*[>＞]\s*", value)):
                    row = {**raw, "rawId": f"{pid}-{i}-{depth}", "trueName": name,
                           "safePublicName": "地点"}
                    if parent:
                        row["parentLocationId"] = parent
                    rows["locations"].append(row)
                    parent = row["rawId"]
                    scene_row["locationIds"].append(parent)
            elif kind in ("物品", "道具", "item"):
                rows["items"].append({**raw, "trueName": value, "publicName": "物品",
                                      "portable": True, "initialHolder": {"kind": "unplaced"}})
                scene_row["itemIds"].append(raw["rawId"])
            elif kind in ("npc", "人物"):
                rows["npcs"].append({**raw, "trueName": value, "safePublicAlias": "人物"})
                scene_row["npcIds"].append(raw["rawId"])
        return dict(rows)

    def extract_mechanics(self, window: V2Window, catalog: list[Row]) -> Row:
        rows: Row = defaultdict(list)
        scene = next((entry["id"] for entry in catalog if entry["kind"] == "scene"), None)
        for kind, value, pid, i in self._labels(window):
            raw = {"id": f"{pid}-{i}", "passageIds": [pid]}
            if kind in ("线索", "clue"):
                rows["clues"].append({**raw, "title": f"线索 {pid}-{i + 1}", "keeperTruth": value,
                    "publicDraft": "", "draftOrigin": "keeper_manual_needed", "isCore": False,
                    "discoveryPaths": [{"id": "discovery", "method": "automatic",
                                        **({"carrierEntityId": scene} if scene else {}),
                                        "description": "由主持人按原文安排发现。"}]})
            elif kind in ("检定", "check") and scene:
                # Require source-provided action, success and failure narratives.
                fields = [part.strip() for part in value.split("|")]
                if len(fields) != 4:
                    rows["checks"].append({**raw, "primarySkill": fields[0]})
                    continue
                skill, action, success, failure = fields
                rows["checks"].append({**raw, "primarySkill": skill,
                    "carrier": {"kind": "scene", "entityId": scene}, "involvedEntities": [],
                    "alternativeSkills": [], "difficulty": "regular", "triggerAction": action,
                    "triggerKeywords": [], "onSuccess": {"narrative": success,
                    "unlockedClueIds": [], "unlockedEdgeIds": []},
                    "onFailure": {"narrative": failure}, "pushable": False})
        return dict(rows)


def _quarantine(diagnostics: Row, collection: str, raw: Any, stage: str, reason: str):
    entries = diagnostics["quarantinedItems"]
    if len(entries) >= 1000:
        warning = "Further quarantine entries exceed the protocol limit of 1000."
        if warning not in diagnostics["warnings"]:
            diagnostics["warnings"].append(warning)
        return
    raw = raw if isinstance(raw, dict) else {}
    ids = raw.get("passageIds")
    record = {"rawKind": collection, "stage": stage, "reason": reason,
              "passageIds": [pid for pid in ids if isinstance(pid, str)] if isinstance(ids, list) else []}
    key = raw.get("rawId", raw.get("id"))
    if isinstance(key, str):
        record["rawId"] = key
    entries.append(record)


def _envelope(envelope: Row, collections: tuple[str, ...], window: V2Window,
              diagnostics: Row, stage: str, declared_handles=None):
    if not isinstance(envelope, dict):
        raise ValueError(f"{stage}: expected a JSON object for window {window.scope}")
    for unexpected in sorted(set(envelope) - set(collections)):
        _quarantine(diagnostics, str(unexpected), {}, stage, "unknown collection in stage envelope")
    for collection in collections:
        entries = envelope.get(collection, [])
        if not isinstance(entries, list):
            _quarantine(diagnostics, collection, {}, stage, "expected an array")
            continue
        for raw in entries:
            if not isinstance(raw, dict):
                _quarantine(diagnostics, collection, raw, stage, "expected an object")
                continue
            if declared_handles is not None and isinstance(raw.get("rawId"), str):
                declared_handles.add((collection, window.scope, raw["rawId"]))
            ids = raw.get("passageIds")
            if stage == "stage1" and (not isinstance(ids, list) or not ids or not all(
                isinstance(pid, str) and pid in window.passage_ids for pid in ids
            )):
                _quarantine(diagnostics, collection, raw, stage, "expected evidence in the current window")
                continue
            yield collection, raw


def _anchors(raw: Row, passages: dict[str, PassageBlockV2], index: CodePointUtf16Index,
             *, merged: bool = False) -> list[Row]:
    result: list[Row] = []
    quote = raw.get("quote")
    if "quote" in raw and (not isinstance(quote, str) or not quote):
        raise ValueError("quote must be a nonempty string")
    matches = 0
    quotes_by_passage = defaultdict(set)
    if merged:
        for citation in raw.get("evidenceQuotes", []):
            quotes_by_passage[citation["passageId"]].add(citation["quote"])
    for pid in dict.fromkeys(raw["passageIds"]):
        passage = passages[pid]
        anchor = {"sourceId": passage["sourceId"], "passageId": pid,
                  "utf16Start": passage["utf16Start"], "utf16End": passage["utf16End"]}
        candidates = (quote,) if quote else sorted(quotes_by_passage[pid])
        exact = []
        for candidate in candidates:
            span = index.resolve_quote_in_passage(passage, index.text, candidate)
            if span:
                exact.append({**anchor, "utf16Start": span[0], "utf16End": span[1],
                              "exactQuote": candidate})
        matches += len(exact)
        result.extend(exact or [anchor])
    if quote is not None and matches != 1:
        raise ValueError("quote must match uniquely in the cited passages")
    return result


def _catalog(world: Row, window: V2Window, scopes: dict[str, str]) -> list[Row]:
    entries = []
    direct_refs = set()
    kinds = {**{v: k for k, v in CARRIER.items()}, "pregenCharacters": "pregen"}
    for collection in WORLD:
        for row in world[collection]:
            name = row.get("trueName") or row.get("name")
            aliases = set(row.get("aliases", []))
            aliases.update(row[field] for field in ("publicName", "safePublicName", "safePublicAlias")
                           if field in row)
            evidence = {scopes[p] for p in row["passageIds"]}
            local = window.scope in evidence
            recurring = len(evidence) > 1 and collection in ("items", "npcs")
            if local:
                keys = [row.get("parentLocationId")]
                for field in ("locationIds", "npcIds", "itemIds", "initialItemIds"):
                    keys.extend(row.get(field, []))
                keys.extend(v for k, v in row.get("initialHolder", {}).items() if k != "kind")
                for key in filter(None, keys):
                    direct_refs.add(world["scopedReferences"].get(
                        (row["scope"], key), world["references"].get(key, key)))
            # Public placeholders such as "地点" occur throughout Chinese modules.
            # Use actual ontology names and evidenced aliases for text matching.
            mentioned = any(s and s in window.prompt for s in (name, *row.get("aliases", ())))
            entries.append((local, recurring or mentioned, {
                "id": row["id"], "kind": kinds[collection],
                "name": name, "aliases": sorted(aliases - {name})}))
    entries.sort(key=lambda e: not e[0])
    return [data for local, referenced, data in entries
            if local or referenced or data["id"] in direct_refs]


@dataclass
class _Entry:
    collection: str
    scope: str
    raw: Row
    id: str
    world: bool


class _References:
    def __init__(self, world: Row, entries: list[_Entry]):
        self.world = world
        self.kinds = {e.id: e.collection for e in entries}
        self.scoped: dict[tuple[str, str], set[str]] = defaultdict(set)
        self.global_ids: dict[str, set[str]] = defaultdict(set)
        for entry in entries:
            if not entry.world:
                key = entry.raw["id"]
                self.scoped[(entry.scope, key)].add(entry.id)
                self.global_ids[key].add(entry.id)

    def resolve(self, key: str, kinds: tuple[str, ...], scope: str) -> str:
        if not isinstance(key, str) or not key:
            raise ValueError("reference must be a nonempty string")
        if key in self.kinds:
            options = {key}
        else:
            scoped_key = (scope, key)
            options = set(self.scoped.get(scoped_key, ()))
            world_refs = self.world["scopedReferences"]
            if scoped_key in world_refs:
                options.add(world_refs[scoped_key])
            if not options:
                options.update(self.global_ids.get(key, ()))
                options.add(self.world["references"].get(key))
        matches = [v for v in options if self.kinds.get(v) in kinds]
        if len(matches) != 1:
            raise ValueError(f"unknown or ambiguous {'/'.join(kinds)} reference: {key}")
        return matches[0]


def _condition(expr: Row, resolve) -> Row:
    if not isinstance(expr, dict):
        raise ValueError("expected a condition object")
    kind = expr.get("kind")
    if kind in ("all", "any") and isinstance(expr.get("items"), list):
        return {**expr, "items": [_condition(child, resolve) for child in expr["items"]]}
    if kind == "not" and "item" in expr:
        return {**expr, "item": _condition(expr["item"], resolve)}
    leaf = {"at_location": ("locationId", "locations"), "has_clue": ("clueId", "clues"),
            "holds_item": ("itemId", "items")}.get(kind)
    if leaf:
        field, collection = leaf
        if set(expr) == {"kind", field} and isinstance(expr[field], str):
            try:
                return {"kind": kind, field: resolve(expr[field], (collection,))}
            except ValueError as error:
                return {"kind": "quarantined_ref", "rawRef": expr[field], "reason": str(error)}
    return expr


def _references_in_row(collection: str, row: Row, resolve, soft_resolve):
    def ref(obj, field, *kinds):
        if field in obj:
            obj[field] = resolve(obj[field], kinds)

    def many(obj, field, kind):
        if field in obj:
            if not isinstance(obj[field], list):
                raise ValueError(f"{field} must be an array")
            obj[field] = [resolve(value, (kind,)) for value in obj[field]]

    def cond(obj, field):
        if field in obj:
            obj[field] = _condition(obj[field], soft_resolve)

    if collection == "scenes":
        for field, target in (("locationIds", "locations"), ("npcIds", "npcs"),
                              ("itemIds", "items"), ("clueIds", "clues"),
                              ("handoutIds", "handouts"), ("suggestedCheckIds", "checks")):
            many(row, field, target)
    elif collection == "locations":
        ref(row, "parentLocationId", "locations")
        for variant in row.get("conditionalVariants", []):
            cond(variant, "condition")
            many(variant, "unlockedClueIds", "clues")
    elif collection == "locationEdges":
        ref(row, "fromLocationId", "locations")
        ref(row, "toLocationId", "locations")
        ref(row, "discoveryCheckId", "checks")
        ref(row, "unlockItemId", "items")
    elif collection == "items":
        holder = row["initialHolder"]
        kind = holder["kind"]
        if kind != "unplaced":
            ref(holder, kind + "Id", CARRIER[kind])
    elif collection == "npcs":
        for topic in row.get("dialogueTopics", []):
            ref(topic, "checkId", "checks")
            many(topic, "revealedClueIds", "clues")
    elif collection == "pregenCharacters":
        many(row, "initialItemIds", "items")
    elif collection == "checks":
        carrier = row["carrier"]
        ref(carrier, "entityId", CARRIER[carrier["kind"]])
        for participant in row["involvedEntities"]:
            ref(participant, "entityId", PARTICIPANT[participant["role"]])
        many(row["onSuccess"], "unlockedClueIds", "clues")
        many(row["onSuccess"], "unlockedEdgeIds", "locationEdges")
        cond(row, "precondition")
    elif collection == "clues":
        for path in row["discoveryPaths"]:
            carriers = {"ask_npc": ("npcs",), "inspect_item": ("items",)}.get(
                path["method"], tuple(CARRIER.values()))
            ref(path, "carrierEntityId", *carriers)
            ref(path, "checkId", "checks")
            cond(path, "condition")
    elif collection == "endings":
        cond(row, "condition")
    elif collection == "sentinelRules":
        cond(row, "triggerCondition")


def _compile_entries(entries: list[_Entry], world: Row, passages, index, scopes, diagnostics):
    refs = _References(world, entries)
    by_id = {}
    duplicates = set()
    for entry in entries:
        if entry.id in by_id:
            duplicates.add(entry.id)
        by_id[entry.id] = entry

    rows: dict[str, Row] = {}
    dependents: dict[str, set[str]] = defaultdict(set)
    soft_links: dict[str, set[str]] = defaultdict(set)
    counts: dict[str, int] = defaultdict(int)

    def build(entry, surviving=None):
        raw = entry.raw if entry.world else validate_stage2_input(entry.collection, entry.raw)
        if not entry.world and any(scopes.get(pid) != entry.scope for pid in raw["passageIds"]):
            raise ValueError("expected evidence in the current window")
        evidence = _anchors(raw, passages, index, merged=entry.world)
        row = deepcopy(raw)
        for key in ("passageIds", "quote"):
            row.pop(key, None)
        if entry.world:
            row.pop("scope", None)
            row.pop("evidenceQuotes", None)
        if "anchors" in row or "sourceRefs" in row:
            raise ValueError("provide passageIds and optional quote for evidence")
        row["id"] = entry.id
        row["anchors"] = evidence
        if entry.collection == "scenes":
            row["sourceRefs"] = [
                {"sourceId": a["sourceId"], "start": a["utf16Start"], "end": a["utf16End"],
                 **({"excerpt": a["exactQuote"]} if "exactQuote" in a else {})} for a in evidence
            ]
        for field, prefix in (("conditionalVariants", "variant"), ("discoveryPaths", "path")):
            for child in row.get(field, []):
                child["id"] = _id(prefix, entry.id, child["id"])
        hard_links = set()

        def hard(key, kinds):
            target = refs.resolve(key, kinds, entry.scope)
            hard_links.add(target)
            return target

        def soft(key, kinds):
            target = refs.resolve(key, kinds, entry.scope)
            soft_links[entry.id].add(target)
            if surviving is not None and target not in surviving:
                raise ValueError(f"quarantined {'/'.join(kinds)} reference: {key}")
            return target

        _references_in_row(entry.collection, row, hard, soft)
        row = validate_row(entry.collection, row)
        if entry.collection == "checks" and not row["onSuccess"]["narrative"].strip():
            raise ValueError("check needs a success narrative")
        return row, hard_links

    def reject(entry, reason):
        _quarantine(diagnostics, entry.collection, entry.raw, "stage4", reason)

    for entry in entries:
        try:
            if entry.id in duplicates:
                raise ValueError("duplicate item id in the same scope")
            if entry.collection in LIMITS and counts[entry.collection] >= LIMITS[entry.collection]:
                raise ValueError("collection exceeds the package limit")
            row, links = build(entry)
            rows[entry.id] = row
            counts[entry.collection] += 1
            for target in links:
                dependents[target].add(entry.id)
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError) as error:
            reject(entry, str(error))

    # Removing a hard target also invalidates its dependents. Valid reference
    # cycles (notably clue <-> check) survive because this starts at failures.
    queue = deque(by_id.keys() - rows.keys())
    while queue:
        missing = queue.popleft()
        for entity_id in sorted(dependents[missing]):
            if entity_id in rows:
                del rows[entity_id]
                reject(by_id[entity_id], f"required target was quarantined: {missing}")
                queue.append(entity_id)

    result = {key: [] for key in (*WORLD, *MECHANICS)}
    rejected_ids = by_id.keys() - rows.keys()
    for entity_id, final in rows.items():
        entry = by_id[entity_id]
        # Re-evaluate soft leaves against the surviving graph, preserving the
        # provider's original spelling in diagnostics even for removed targets.
        if soft_links[entity_id] & rejected_ids:
            final, _ = build(entry, rows)
        result[entry.collection].append(final)
    return result


def _guide(package: Row) -> Row:
    scenes = package["scenes"]
    clues = {c["id"]: c for c in package["clues"]}
    trail = []
    for scene in scenes[:100]:
        key_clues = [{"clueId": key, "summary": _bounded(clues[key]["keeperTruth"], 2000),
                      "pointsTo": ""} for key in scene["clueIds"][:20]]
        trail.append({"sceneId": scene["id"], "title": scene["name"],
                      "goal": _bounded(scene["synopsis"], 4000), "leadIn": "",
                      "keyClues": key_clues, "ifStuck": ""})
    return {
        "schemaVersion": 1,
        "truth": _bounded("\n".join(c["keeperTruth"] for c in clues.values()), 20000),
        "hook": _bounded(scenes[0]["synopsis"], 10000) if scenes else "",
        "clueTrail": trail,
        "timeline": [{"when": rule["title"], "event": rule["summary"]}
                     for rule in package["sentinelRules"] if rule["category"] == "timeline"][:50],
        "endings": [{"title": ending["title"],
                     "condition": _bounded(json.dumps(ending["condition"], ensure_ascii=False), 4000),
                     "outcome": _bounded(ending["keeperEpilogueNotes"], 4000)}
                    for ending in package["endings"][:20]],
        "pacing": "",
    }


def compile_module_v2(loaded_source: LoadedSource, provider: V2StageProvider | None = None,
                      *, keeper_guide: bool = False, source_path: str | Path | None = None,
                      title: str | None = None, workers: int = 1,
                      progress: Callable[[Row], None] | None = None) -> Row:
    if type(workers) is not int or workers < 1:
        raise ValueError("workers must be a positive integer")
    provider = provider if provider is not None else DeterministicV2RuleExtractor()
    # Live adapters can extract many sections at once. Keep section-scoped
    # windows for the rule extractor and providers using that window contract.
    live = isinstance(getattr(provider, "transport", None), (CodexCliExtractor, DeepSeekResponsesExtractor))
    pdf = source_path if loaded_source.is_pdf else None
    doc, blocks, index = slice_source_to_passages(
        loaded_source, _id("src", loaded_source.sha256), pdf_path=pdf)
    passages = {block["passageId"]: block for block in blocks}
    windows = list(_windows(blocks, index, batch_sections=live))
    total = 2 * len(windows)
    completed_count = 0

    def stage_completion(stage: str):
        stage_completed = 0

        def completed(number: int, window: V2Window):
            # _extract_windows serializes this callback at actual completion,
            # independently from its deterministic source-ordered merge.
            nonlocal stage_completed, completed_count
            stage_completed += 1
            completed_count += 1
            if progress is not None:
                progress({"stage": stage, "completed": completed_count, "total": total,
                          "stage_completed": stage_completed, "stage_total": len(windows),
                          "window_index": number, "scope": window.scope})

        return completed

    scopes = {pid: w.scope for w in windows for pid in w.passage_ids}
    heading_paths = {p["passageId"]: path[:2] for p, path in _section_paths(blocks)}
    diagnostics = {"warnings": list(loaded_source.warnings), "quarantinedItems": [],
                   "ambiguousAliases": []}
    for page in loaded_source.pdf_pages:
        if page.needs_vision:
            diagnostics["warnings"].append(f"PDF page {page.page_number} has limited digital text.")
    batches = []
    handles: set[tuple[str, str, str]] = set()
    ontology = _extract_windows(windows, provider.extract_ontology, workers=workers if live else 1,
                                stage="ontology" if live else None,
                                completed=stage_completion("ontology"))
    for window, raw in zip(windows, ontology, strict=True):
        batch: Row = defaultdict(list)
        for collection, row in _envelope(raw, WORLD, window, diagnostics, "stage1", handles):
            if "quote" in row:
                try:
                    _anchors(row, passages, index)
                except ValueError as exc:
                    _quarantine(diagnostics, collection, row, "stage1", str(exc))
                    continue
            batch[collection].append({**row, "scope": window.scope})
        batches.append(dict(batch))
    world = merge_world_ontology(batches, blocks, declared_handles=handles)
    for key in diagnostics:
        diagnostics[key].extend(world.get(key, []))
    entries = [_Entry(k, row["scope"], row, row["id"], True)
               for k in WORLD for row in world[k]]

    def extract(window):
        return provider.extract_mechanics(window, _catalog(world, window, scopes))

    mechanics = _extract_windows(windows, extract, workers=workers, stage="mechanics" if live else None,
                                 completed=stage_completion("mechanics"))
    for window, envelope in zip(windows, mechanics, strict=True):
        for collection, raw in _envelope(envelope, MECHANICS, window, diagnostics, "stage2"):
            raw_id = raw.get("id")
            if not isinstance(raw_id, str) or not raw_id.strip():
                _quarantine(diagnostics, collection, raw, "stage2", "expected a nonempty item id")
                continue
            entries.append(_Entry(collection, window.scope, raw,
                                  _id(PREFIX[collection], window.scope, raw_id), False))
    entities = _compile_entries(entries, world, passages, index, scopes, diagnostics)
    covered = {(rule["category"], anchor["passageId"])
               for rule in entities["sentinelRules"] for anchor in rule["anchors"]}
    for block in blocks:
        pid = block["passageId"]
        for category in block["sentinelTags"]:
            if (category, pid) not in covered:
                summary = _bounded(index.passage_text(block), 500)
                entities["sentinelRules"].append({
                    "id": _id("sentinel", category, pid), "category": category,
                    "title": _bounded(summary, 240), "summary": summary,
                    "anchors": _anchors({"passageIds": [pid]}, passages, index),
                })

    # Chapter membership follows source section order, even when PDF geometry
    # makes the ordered evidence offsets non-monotonic.
    scene_groups: dict[tuple[str, ...], list[str]] = defaultdict(list)
    scene_paths = {scene["id"]: heading_paths[scene["passageIds"][0]] for scene in world["scenes"]}
    for scene in entities["scenes"]:
        scene_id = scene["id"]
        scene_groups[scene_paths[scene_id]].append(scene_id)
    module_title = _bounded(title or infer_title(index.text, doc["name"]), 240)
    chapters = []
    for path, ids in scene_groups.items():
        for offset in range(0, len(ids), 500):
            if len(chapters) >= 500:
                break
            chapters.append({"id": _id("ch", *path, str(offset)), "order": len(chapters),
                             "title": path[-1] if path else module_title,
                             "sceneIds": ids[offset:offset + 500], "notes": ""})
    timestamp = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    package = {"schemaVersion": 2, "moduleId": _id("module", doc["normalizedTextSha256"]),
               "revision": 1, "metadata": {"title": module_title, "authors": [],
               "language": "und", "summary": "", "createdAt": timestamp, "updatedAt": timestamp},
               "overview": "", "sourceDocuments": [doc], "passages": blocks,
               **entities, "chapters": chapters, "handouts": [], "keeperNotes": [], "extensions": {},
               "diagnostics": {"warnings": diagnostics["warnings"][:1000],
                               "ambiguousAliases": diagnostics["ambiguousAliases"][:500],
                               "quarantinedItems": diagnostics["quarantinedItems"][:1000]}}
    if keeper_guide:
        package["keeperGuide"] = _guide(package)
    return package

