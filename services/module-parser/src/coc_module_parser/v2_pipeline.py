"""Compile keeper-only V2 module blueprints from passage-cited provider envelopes."""
from __future__ import annotations

import hashlib
import json
import re
import sys
import unicodedata
from collections import Counter, defaultdict, deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Any, Protocol

from . import __version__
from .client import CodexCliExtractor, DeepSeekResponsesExtractor
from .inputs import LoadedSource
from .passages import (
    CodePointUtf16Index, PassageBlockV2, format_passage, slice_source_to_passages, sentinel_excerpt, truncated_source_fragment,
)
from .text import infer_title
from .v23_checks import prepare_checks
from .v23_pregens import check_card_coverage, route_pregens
from .v23_routing import SESSION_ZERO, STAMP, SourceRouting, contextualize, localize_diagnostics
from .v2_models import (
    AdjudicationBatchV2, merge_world_ontology, utf16_length, validate_row, validate_stage2_input,
)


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
_ADJUDICATION_KEY = "org.coc-room.parser-adjudication.v1"
_KIND_NAMES = {"locations": "地点", "npcs": "人物", "items": "物品",
               "scenes": "场景", "pregenCharacters": "预设调查员"}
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
    # 前文只供理解代词和承接关系，不属于本窗正文、证据或局部句柄空间。
    context_before: str = ""
    context_before_passage_ids: tuple[str, ...] = ()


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
             *, batch_sections: bool = False, opening: str | None = None):
    blocks: list[tuple[PassageBlockV2, str]] = []
    lines: list[str] = []
    size = 0
    window_path: tuple[str, ...] = ()
    previous_context = None
    budget = _LIVE_WINDOW_UTF16 if batch_sections else 12_000
    previous_blocks: list[tuple[PassageBlockV2, str]] = []

    def window():
        nonlocal previous_blocks
        ids = tuple(block["passageId"] for block, _ in blocks)
        prompt = "\n".join(lines)
        # 先按完整正文分窗，仅用剩余预算取上一窗末尾一至两段。裁掉前文时保留最近的字。
        remaining = min(1_200, budget - utf16_length(prompt))
        context = []
        context_ids = []
        for passage, body in reversed(previous_blocks):
            if remaining <= 0:
                break
            tail = body.encode("utf-16-le")[-2 * remaining:].decode("utf-16-le", "ignore")
            if not tail:
                break
            context.insert(0, tail)
            context_ids.insert(0, passage["passageId"])
            remaining -= utf16_length(tail) + 1
        previous_blocks = blocks[-2:]
        return V2Window(ids[0], prompt, ids, tuple(blocks), window_path,
                        "\n".join(context), tuple(context_ids))

    for passage, path in _section_paths(passages):
        context = (passage.get("pageNumber"), passage["headingPath"])
        # Repeat the full page and heading only when context changes. Every
        # passage still carries its own citation handle and exact source body.
        compact = batch_sections and context == previous_context
        line = format_passage(passage, index.text, index, include_context=not compact)
        line_size = utf16_length(line) + 1
        # 没有可读标题的 PDF 也要让真正的开幕从独立证据开始。
        starts_section = passage["passageId"] == opening or (passage["kind"] == "heading" and not batch_sections)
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
        warning = "待核对条目较多，已保留前 1000 项供查阅。"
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
    # 引文只用于缩小定位范围。重复、缺失或展开后过长时保留整段，不伪造 exactQuote。
    citations = raw["evidenceQuotes"] if merged else ([raw] if quote else [])
    spans = defaultdict(set)
    whole_passages = set()
    for citation in citations:
        cited = [passages[pid] for pid in dict.fromkeys(citation["passageIds"])]
        match = index.resolve_cited_quote(cited, citation["quote"])
        if match:
            pid, start, end = match
            if end - start <= 2_000:
                spans[pid].add((start, end))
                continue
        whole_passages.update(citation["passageIds"])
    for pid in dict.fromkeys(raw["passageIds"]):
        passage = passages[pid]
        anchor = {"sourceId": passage["sourceId"], "passageId": pid,
                  "utf16Start": passage["utf16Start"], "utf16End": passage["utf16End"]}
        if not spans[pid] or pid in whole_passages:
            result.append(anchor)
        for start, end in sorted(spans[pid]):
            # 始终回切索引原文，保证 JS 的 UTF-16 slice 与引文逐字一致。
            exact = index.text[index.utf16_to_cp(start):index.utf16_to_cp(end)]
            result.append({**anchor, "utf16Start": start, "utf16End": end, "exactQuote": exact})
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
        self.remap: dict[str, str] = {}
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
            # 只在目标类型内找句柄。被隔离的局部声明仍占位，不能退回异章同名项。
            options = {v for v in self.scoped.get(scoped_key, ()) if self.kinds[v] in kinds}
            world_refs = self.world["typedScopedReferences"]
            for kind in kinds:
                if (kind, scope, key) in world_refs:
                    options.add(world_refs[kind, scope, key])
            if not options:
                options.update(self.global_ids.get(key, ()))
                options.update(self.world["typedReferences"].get((kind, key)) for kind in kinds)
        # 去重前的局部句柄和最终编号均可指向同一检定，所有关联字段共用此入口。
        matches = {self.remap.get(v, v) for v in options if self.kinds.get(v) in kinds}
        if len(matches) != 1:
            raise ValueError(f"unknown or ambiguous {'/'.join(kinds)} reference: {key}")
        return next(iter(matches))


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
            except ValueError:
                return {"kind": "quarantined_ref", "rawRef": expr[field],
                        "reason": "条件涉及的对象尚未确认，暂按未知处理。"}
    return expr


def _references_in_row(collection: str, row: Row, resolve, soft_resolve, sub_scopes):
    # 先按来源窗口解析每个子项，再对最终 ID 去重。条件树内的软引用同样使用子项窗口。
    def ref(obj, field, *kinds, scope=None):
        if field in obj:
            obj[field] = resolve(obj[field], kinds, scope)

    def many(obj, field, kind, scope=None):
        if field in obj:
            if not isinstance(obj[field], list):
                raise ValueError(f"{field} must be an array")
            origins = sub_scopes.get(field) if obj is row else None
            obj[field] = list(dict.fromkeys(resolve(value, (kind,), origins[i] if origins else scope)
                                            for i, value in enumerate(obj[field])))

    def cond(obj, field, scope=None):
        if field in obj:
            obj[field] = _condition(obj[field], lambda key, kinds: soft_resolve(key, kinds, scope))

    if collection == "scenes":
        for field, target in (("locationIds", "locations"), ("npcIds", "npcs"),
                              ("itemIds", "items"), ("clueIds", "clues"),
                              ("handoutIds", "handouts"), ("suggestedCheckIds", "checks")):
            many(row, field, target)
    elif collection == "locations":
        ref(row, "parentLocationId", "locations", scope=sub_scopes.get("parentLocationId", [None])[0])
        for i, variant in enumerate(row.get("conditionalVariants", [])):
            origin = sub_scopes["conditionalVariants"][i]
            cond(variant, "condition", origin)
            many(variant, "unlockedClueIds", "clues", origin)
    elif collection == "locationEdges":
        ref(row, "fromLocationId", "locations")
        ref(row, "toLocationId", "locations")
        ref(row, "discoveryCheckId", "checks")
        ref(row, "unlockItemId", "items")
    elif collection == "items":
        holder = row["initialHolder"]
        kind = holder["kind"]
        if kind != "unplaced":
            ref(holder, kind + "Id", CARRIER[kind], scope=sub_scopes.get("initialHolder", [None])[0])
    elif collection == "npcs":
        for i, topic in enumerate(row.get("dialogueTopics", [])):
            origin = sub_scopes["dialogueTopics"][i]
            ref(topic, "checkId", "checks", scope=origin)
            many(topic, "revealedClueIds", "clues", origin)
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
    refs.remap = prepare_checks(entries, refs, scopes)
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
        # 来源窗口是编译器私有元数据，不能进入严格的最终蓝图。
        sub_scopes = row.pop("_subScopes") if entry.world else {}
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
            # 只有跨窗重名的变体才需要额外区分来源，保留其他子项的既有稳定 ID。
            origins = sub_scopes.get(field)
            repeated = Counter(child["id"] for child in row.get(field, []))
            for i, child in enumerate(row.get(field, [])):
                salt = [origins[i]] if origins and repeated[child["id"]] > 1 else []
                child["id"] = _id(prefix, entry.id, *salt, child["id"])
        hard_links = set()

        def hard(key, kinds, scope=None):
            target = refs.resolve(key, kinds, scope or entry.scope)
            hard_links.add(target)
            return target

        def soft(key, kinds, scope=None):
            target = refs.resolve(key, kinds, scope or entry.scope)
            soft_links[entry.id].add(target)
            if surviving is not None and target not in surviving:
                raise ValueError("条件指向了尚未确认的对象。")
            return target

        _references_in_row(entry.collection, row, hard, soft, sub_scopes)
        row = validate_row(entry.collection, row)
        if entry.collection == "checks":
            if not row["triggerAction"].strip() or not row["primarySkill"].strip():
                raise ValueError("检定缺少技能或触发动作，已留待核对。")
            if not row["onSuccess"]["narrative"].strip():
                raise ValueError("检定缺少成功后的结果，已留待核对。")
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


def _index_scene_mechanics(entities: Row, warnings: list[str]) -> None:
    """只索引校验后存活的条目，保留显式顺序，不改变发现条件或公开权限。"""
    by_passage: dict[str, set[int]] = defaultdict(set)
    by_carrier: dict[str, set[int]] = defaultdict(set)
    scenes = entities["scenes"]
    for i, scene in enumerate(scenes):
        for anchor in scene["anchors"]:
            by_passage[anchor["passageId"]].add(i)
        for key in (scene["id"], *scene["locationIds"]):
            by_carrier[key].add(i)

    for kind, field, limit in (("clues", "clueIds", 200), ("checks", "suggestedCheckIds", 100)):
        seen = [set(scene[field]) for scene in scenes]
        overflow = set()
        for row in entities[kind]:
            targets: set[int] = set()
            for anchor in row["anchors"]:
                targets.update(by_passage.get(anchor["passageId"], ()))
            if kind == "checks":
                targets.update(by_carrier.get(row["carrier"]["entityId"], ()))
            else:
                for path in row["discoveryPaths"]:
                    targets.update(by_carrier.get(path.get("carrierEntityId", ""), ()))
            for i in targets:
                if row["id"] in seen[i]:
                    continue
                if len(scenes[i][field]) >= limit:
                    overflow.add(i)
                    continue
                scenes[i][field].append(row["id"])
                seen[i].add(row["id"])
        if overflow:
            label = "线索" if kind == "clues" else "检定"
            warnings.append(f"{len(overflow)} 个场景的{label}索引已满，其他条目仍可在全局列表查阅。")


def _ambiguity_tickets(world: Row, entities: dict[str, tuple[str, Row]],
                       passages: dict[str, PassageBlockV2], index: CodePointUtf16Index) -> list[Row]:
    # 单次请求最多 16 票、每票 6 个对象，所有票据合计不超过 16,000 个 UTF-16 单元。
    # 不拆分大票，否则模型可能只看见一部分同名对象。
    tickets: list[Row] = []
    remaining = 16_000 - 2
    for ambiguity in world["ambiguousAliases"][:500]:
        ids = ambiguity["candidateEntityIds"]
        if not 2 <= len(ids) <= 6:
            continue
        candidates = []
        excerpts = {}
        for key in ids:
            kind, row = entities[key]
            pids = [pid for pid in row["passageIds"] if pid in ambiguity["passageIds"]][:2]
            if not pids:
                pids = row["passageIds"][:1]
            for pid in pids:
                excerpts[pid] = _bounded(index.passage_text(passages[pid]), 320)
            detail = next((row[field] for field in ("role", "coreTruthConstraint", "keeperOverview",
                           "keeperTruth", "synopsis", "occupation") if row.get(field)), "")
            candidates.append({"entityId": key, "collection": kind,
                               "name": row.get("trueName") or row["name"],
                               "summary": _bounded(detail, 160), "passageIds": pids})
        ticket = {"ticketId": f"ticket-{len(tickets) + 1}", "alias": _bounded(ambiguity["alias"], 240),
                  "candidates": candidates, "passages": [
                      {"passageId": pid, "text": text} for pid, text in excerpts.items()]}
        size = utf16_length(json.dumps(ticket, ensure_ascii=False, separators=(",", ":"))) + 1
        if size > remaining:
            break
        remaining -= size
        tickets.append(ticket)
        if len(tickets) == 16:
            break
    return tickets


def _compatible_group(ids: list[str], entities: dict[str, tuple[str, Row]], proof: set[str]) -> bool:
    # 验证整个等价类，不能只验证每张票的两端。未知父级、混合类型或跨父级一律不合并。
    if len({entities[key][0] for key in ids}) != 1:
        return False
    kind = entities[ids[0]][0]
    rows = [entities[key][1] for key in ids]
    # 合并不能使原本合规的候选因子项数量超限而被隔离。
    for field, limit in (("dialogueTopics", 60), ("conditionalVariants", 32), ("initialItemIds", 32),
                         ("locationIds", 100), ("suggestedCheckIds", 100), ("clueIds", 200),
                         ("npcIds", 200), ("itemIds", 200), ("handoutIds", 200)):
        if sum(len(row.get(field, ())) for row in rows) > limit:
            return False
    if len({pid for row in rows for pid in row["passageIds"]}) > (50 if kind == "pregenCharacters" else 100):
        return False
    if kind == "npcs":
        if len(proof.union(*(row["mergeEvidencePassageIds"] for row in rows))) > 50:
            return False
        if len({hook for row in rows for hook in row["roleplayHooks"]}) > 50:
            return False
    if "aliases" in rows[0]:
        aliases = {alias for row in rows for alias in row["aliases"]}
        if len(aliases | {row["trueName"] for row in rows}) > 51 or len(aliases) > 50:
            return False
    if kind == "locations":
        parents = {row.get("parentLocationId") for row in rows}
        if len(parents) != 1:
            return False
        parent = next(iter(parents))
        if parent and (parent in ids or parent not in entities or entities[parent][0] != "locations"):
            return False
    # 自动裁决不能靠截掉原有真相来满足长度限制。普通确定性合并仍有独立的截断保护。
    for field, limit in (("coreTruthConstraint", 20_000), ("role", 1_000),
                         ("keeperOverview", 100_000), ("keeperTruth", 100_000),
                         ("description", 100_000), ("synopsis", 100_000), ("keeperNotes", 100_000)):
        if field in rows[0]:
            parts = {row[field] for row in rows if row[field]}
            if sum(map(utf16_length, parts)) + 2 * max(0, len(parts) - 1) > limit:
                return False
    return True


def _adjudicate(world: Row, batches, handles, passages, index, adjudicate) -> tuple[Row, list[tuple[set[str], str]]]:
    entities = {row["id"]: (kind, row) for kind in WORLD for row in world[kind]}
    tickets = _ambiguity_tickets(world, entities, passages, index)
    if not tickets:
        return world, []
    # 仅此处允许一次额外模型调用。传输失败或结构不合规时沿用原始歧义，绝不重试。
    try:
        response = AdjudicationBatchV2.model_validate(adjudicate(deepcopy(tickets)))
    except (ValueError, TypeError, RuntimeError, OSError):
        return world, []
    counts = Counter(r.ticketId for r in response.resolutions)
    answers = {r.ticketId: r for r in response.resolutions if counts[r.ticketId] == 1}
    equal: dict[str, set[str]] = defaultdict(set)
    evidence: dict[str, set[str]] = defaultdict(set)
    distinct = []
    for ticket in tickets:
        answer = answers.get(ticket["ticketId"])
        if not answer or answer.resolution == "uncertain":
            continue
        proof = set(answer.evidencePassageIds)
        # 空集也是子集，合并和区分都必须有至少一条本票证据，且不能混入外部段落。
        if not proof or not proof.issubset(p["passageId"] for p in ticket["passages"]):
            continue
        ids = [candidate["entityId"] for candidate in ticket["candidates"]]
        if answer.resolution == "distinct_entities":
            distinct.append((ticket, ids))
        elif answer.resolution == "same_entity":
            for key in ids:
                equal[key].update(ids)
                evidence[key].update(proof)

    # 先求同一实体的传递闭包。若 A=B、B=C 与 A≠C 同时出现，整组退回人工复核。
    links = []
    conflicts: set[str] = set()
    seen: set[str] = set()
    for first in sorted(equal):
        if first in seen:
            continue
        component: set[str] = set()
        pending = [first]
        while pending:
            key = pending.pop()
            if key not in component:
                component.add(key)
                pending.extend(equal[key] - component)
        seen.update(component)
        ids = sorted(component)
        if any(len(component.intersection(group)) > 1 for _, group in distinct):
            conflicts.update(component)
            continue
        proof = set().union(*(evidence[key] for key in ids))
        if _compatible_group(ids, entities, proof):
            links.append((ids, sorted(proof)))

    # 由原始候选重新生成稳定 ID 和全部引用，模型返回值不直接修改蓝图。
    if links:
        try:
            revised = merge_world_ontology(batches, passages, declared_handles=handles, explicit_links=links)
        except ValueError:
            return world, []
    else:
        revised = world
    remap = revised.get("_remappedIds", {})
    final = {row["id"]: row for kind in WORLD for row in revised[kind]}
    entries = []
    for ids, _ in links:
        target = remap[ids[0]]
        kind = entities[ids[0]][0]
        row = final[target]
        name = row.get("trueName") or row["name"]
        names = {entities[key][1].get("trueName") or entities[key][1]["name"] for key in ids}
        qualifier = "同名" if len(names) == 1 else ""
        entries.append(({target}, f"已自动合并{qualifier}{_KIND_NAMES[kind]}：{name}（{len(ids)} 处提及）"))
    resolved = set()
    passage_numbers = {pid: number for number, pid in enumerate(passages, 1)}
    for ticket, ids in distinct:
        if conflicts.intersection(ids):
            continue
        targets = frozenset(remap.get(key, key) for key in ids)
        if targets in resolved:
            continue
        resolved.add(targets)
        # 区分依据只保存在 KP 的解析扩展中，不给公开名称追加序号或剧透。
        labels = []
        for candidate in ticket["candidates"]:
            pid = candidate["passageIds"][0]
            path = passages[pid]["headingPath"]
            where = f"{path[-1]}，" if path and path[-1] != candidate["name"] else ""
            labels.append(f"{candidate['name']}（{where}原文第 {passage_numbers[pid]} 段）")
        entries.append((set(targets), f"已确认「{ticket['alias']}」指向不同对象：{'、'.join(labels)}，请分别处理。"))
    if resolved:
        revised["ambiguousAliases"] = [
            a for a in revised["ambiguousAliases"] if frozenset(a["candidateEntityIds"]) not in resolved]
    # 原始 sameAs 缺证据的警告可能与已解决票据重复；任何未解的同名引用仍保留警告。
    def settled(keys: list[str]) -> bool:
        targets = frozenset(remap.get(key, key) for key in keys)
        return len(keys) > 1 and (len(targets) == 1 or targets in resolved)

    if entries:
        cleared = {warning for warning, claims in world["_claimWarnings"].items() if all(map(settled, claims))}
        revised["warnings"] = [warning for warning in revised["warnings"] if warning not in cleared]
    return revised, entries


def _merge_endings(endings: list[Row]) -> list[Row]:
    """同名不等于同分支。条件、奖励、公开结局与私密后记均不能相互覆盖。"""
    groups: dict[tuple[str, str, str], list[Row]] = defaultdict(list)
    result = []
    for row in endings:
        title = unicodedata.normalize("NFKC", row["title"]).casefold()
        title = re.sub(r"[\s:·【】\[\]（）()—-]", "", title)
        condition = json.dumps(row["condition"], ensure_ascii=False, sort_keys=True)
        key = (title, condition, (row.get("sanRewardFormula") or "").strip())
        fields = ("publicOutcomeDraft", "keeperEpilogueNotes")
        for previous in groups[key]:
            if any(previous[k].strip() and row[k].strip() and previous[k].strip() != row[k].strip()
                   for k in fields):
                continue
            anchors = list(previous["anchors"])
            for anchor in row["anchors"]:
                if anchor not in anchors:
                    anchors.append(anchor)
            if len(anchors) > 32:  # 不能为去重而丢掉原文证据
                continue
            previous["anchors"] = anchors
            for field in fields:
                if not previous[field].strip():
                    previous[field] = row[field]
            break
        else:
            groups[key].append(row)
            result.append(row)
    return result


_RULE_LABELS = {"timeline": "时间线", "leaving": "离场", "revival": "苏醒",
                "ending": "结局", "san_reward": "理智奖励"}


def _guide(package: Row) -> Row:
    scenes = package["scenes"]
    clues = {c["id"]: c for c in package["clues"]}
    trail = []
    for scene in scenes:
        key_clues = [{"clueId": key, "summary": _bounded(clues[key]["keeperTruth"], 2000),
                      "pointsTo": ""} for key in scene["clueIds"][:20]]
        trail.append({"sceneId": scene["id"], "title": scene["name"],
                      "goal": _bounded(scene["synopsis"], 4000), "leadIn": "",
                      "keyClues": key_clues, "ifStuck": ""})
    # 全书导引可容纳五千条，覆盖 V2 最多两千幕；单次模型的百幕限制不适用于离线汇总。
    return {
        "schemaVersion": 1,
        "truth": _bounded("\n".join(c["keeperTruth"] for c in clues.values()), 20000),
        "hook": _bounded(scenes[0]["synopsis"], 10000) if scenes else "",
        "clueTrail": trail,
        "timeline": [{"when": rule["title"], "event": rule["summary"]}
                     for rule in package["sentinelRules"] if rule["category"] == "timeline"][:50],
        "endings": [{"title": ending["title"],
                     "condition": _bounded(json.dumps(ending["condition"], ensure_ascii=False), 4000),
                     # outcome 会用于给玩家起草结局，不能回退到 KP 私密后记。
                     "outcome": _bounded(ending["publicOutcomeDraft"], 4000)}
                    for ending in package["endings"][:20]],
        "pacing": "",
    }


def compile_module_v2(loaded_source: LoadedSource, provider: V2StageProvider | None = None,
                      *, keeper_guide: bool = False, source_path: str | Path | None = None,
                      title: str | None = None, workers: int = 1,
                      enable_ai_adjudication: bool = True,
                      progress: Callable[[Row], None] | None = None) -> Row:
    if type(enable_ai_adjudication) is not bool:
        raise ValueError("enable_ai_adjudication must be a boolean")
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
    # 先按来源区域标记用途，模型仍可用同页的其他证据提取居民、地点和剧情。
    routing = SourceRouting(passages, index)
    windows = list(_windows(blocks, index, batch_sections=live,
                            opening=routing.opening[0] if routing.opening else None))
    total = 2 * len(windows)
    completed_count = 0

    def stage_completion(stage: str):
        stage_completed = 0
        if progress:
            progress({"stage": stage, "phase": "stage_start", "stage_total": len(windows)})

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
    scanned = [str(page.page_number) for page in loaded_source.pdf_pages if page.needs_vision
               and not any(passages[p]["extractionOrigin"] in ("ocr_or_vision", "table_structured")
                           for p in routing.pages.get(page.page_number, []))]
    if scanned:
        diagnostics["warnings"].append(f"第 {'、'.join(scanned)} 页可读取的文字较少，已保留原页，未猜测图中内容。")
    batches = []
    handles: set[tuple[str, str, str]] = set()
    ontology = _extract_windows(windows, provider.extract_ontology, workers=workers if live else 1,
                                stage="ontology" if live else None,
                                completed=stage_completion("ontology"))
    for window, raw in zip(windows, ontology, strict=True):
        batch: Row = defaultdict(list)
        owned = set(window.passage_ids)
        for collection, row in _envelope(raw, (*WORLD, "setupCandidates"), window, diagnostics, "stage1", handles):
            if collection == "setupCandidates":
                try:
                    routing.add_setup(row)
                except ValueError as exc:
                    _quarantine(diagnostics, collection, row, "stage1", str(exc))
                continue
            # 只有本窗正文能给 sameAs 背书。非法类型和超长列表仍交给严格模型隔离。
            evidence = row.get("coReferenceEvidencePassageIds")
            if isinstance(evidence, list) and len(evidence) <= 50 and all(isinstance(p, str) for p in evidence):
                local = [pid for pid in evidence if pid in owned]
                if len(local) != len(evidence):
                    diagnostics["warnings"].append("已忽略当前正文范围之外的同名合并依据。")
                    row = {**row, "coReferenceEvidencePassageIds": local}
            batch[collection].append({**row, "scope": window.scope})
        batches.append(dict(batch))
    route_pregens(batches, routing, scopes, diagnostics["warnings"], index)
    if isinstance(provider, DeterministicV2RuleExtractor):
        for batch, window in zip(batches, windows):
            routing.offline_ontology(batch, window.passage_ids)
    for batch in batches:
        if "scenes" in batch:
            batch["scenes"] = [scene for row in batch["scenes"] if (scene := routing.scene(row))]
    # 扫描标题可能缺失。开幕证据已明确且模型漏提时，只恢复原文可证实的开幕。
    if routing.opening:
        pid, name = routing.opening
        if not any(scopes[pid] == scene["scope"] for batch in batches for scene in batch.get("scenes", [])):
            batches.append({"scenes": [{"rawId": f"opening-{pid}", "scope": scopes[pid], "name": name,
                                         "passageIds": [pid]}]})
    world = merge_world_ontology(batches, blocks, declared_handles=handles)
    # 只有真实传输、用户允许且确定性合并仍有歧义时才进入快速消歧；离线或无票均零调用。
    summaries = []
    if enable_ai_adjudication is True and live and world["ambiguousAliases"]:
        adjudicate = getattr(provider, "adjudicate_ambiguities", None)
        if callable(adjudicate):
            world, summaries = _adjudicate(world, batches, handles, passages, index, adjudicate)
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
            # 角色纸上的技能表和教学示例不生成现场检定、线索或结局。
            evidence = raw.get("passageIds")
            if (isinstance(evidence, list) and evidence and
                    all(isinstance(p, str) and p in window.passage_ids
                        and routing.is_instruction(p) for p in evidence)):
                continue
            raw_id = raw.get("id")
            if not isinstance(raw_id, str) or not raw_id.strip():
                _quarantine(diagnostics, collection, raw, "stage2", "expected a nonempty item id")
                continue
            entries.append(_Entry(collection, window.scope, raw,
                                  _id(PREFIX[collection], window.scope, raw_id), False))
    if progress:
        progress({"stage": "validate", "phase": "stage_start", "stage_total": 1})
    entities = _compile_entries(entries, world, passages, index, scopes, diagnostics)
    entities["endings"] = _merge_endings(entities["endings"])
    # 带有触发条件的结构化规则必须保留。无条件的残缺引文仍可从原文段落定位。
    entities["sentinelRules"] = [
        rule for rule in entities["sentinelRules"]
        if rule.get("triggerCondition") or not truncated_source_fragment(rule["summary"])
    ]
    check_card_coverage(entities["pregenCharacters"], routing, diagnostics["warnings"])
    contextualize(entities, passages)
    _index_scene_mechanics(entities, diagnostics["warnings"])
    covered = {(rule["category"], anchor["passageId"])
               for rule in entities["sentinelRules"] for anchor in rule["anchors"]}
    for block in blocks:
        pid = block["passageId"]
        if routing.is_instruction(pid):
            continue
        for category in block["sentinelTags"]:
            if (category, pid) not in covered:
                summary = sentinel_excerpt(index.passage_text(block), category)
                if not summary:
                    continue
                # 取时间或首短语作索引，不把整句去掉句号再抄到标题里。
                topic = re.split(r"[，,。！？；;：:\n]", summary, 1)[0]
                when = re.search(r"第[零一二三四五六七八九十百\d]+[天日](?:凌晨|上午|中午|下午|晚上|夜里)?", summary)
                label = _RULE_LABELS[category]
                if when and category == "timeline":
                    label = when.group()
                elif 2 <= len(topic) <= 18 and topic != summary.rstrip("。！？. "):
                    label = topic
                entities["sentinelRules"].append({
                    "id": _id("sentinel", category, pid), "category": category,
                    "title": label, "summary": summary,
                    "anchors": _anchors({"passageIds": [pid]}, passages, index),
                })

    # Chapter membership follows source section order, even when PDF geometry
    # makes the ordered evidence offsets non-monotonic.
    scene_groups: dict[tuple[str, ...], list[str]] = defaultdict(list)
    scene_paths = {scene["id"]: heading_paths[scene["passageIds"][0]] for scene in world["scenes"]}
    for scene in entities["scenes"]:
        scene_id = scene["id"]
        path = scene_paths[scene_id]
        if routing.opening and routing.opening[0] in {a["passageId"] for a in scene["anchors"]}:
            path = (scene["name"],)
        scene_groups[path].append(scene_id)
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
    notes, setup = routing.materialize()
    if len(notes) > 5_000:
        # 协议最多五千条笔记。原文和段落仍可定位，超限时显式说明处理范围。
        notes = notes[:5_000]
        diagnostics["warnings"].insert(0, "开场备忘超过五千条，已保存前五千条，其余内容可在原文查阅。")
    source_kind = {"application/pdf": "pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx"}.get(doc["mediaType"], "text")
    if str(source_path or doc["name"]).lower().endswith(".zip"):
        source_kind = "zip"
    extensions = {STAMP: {"parserEngineVersion": "v2.3.0", "appVersion": __version__,
                          "parsedAt": timestamp, "sourceKind": source_kind}}
    if setup:
        extensions[SESSION_ZERO] = setup
    localize_diagnostics(diagnostics, entities, routing, extensions)
    package = {"schemaVersion": 2, "moduleId": _id("module", doc["normalizedTextSha256"]),
               "revision": 1, "metadata": {"title": module_title, "authors": [],
               "language": "und", "summary": "", "createdAt": timestamp, "updatedAt": timestamp},
               "overview": "", "sourceDocuments": [doc], "passages": blocks,
               **entities, "chapters": chapters, "handouts": [], "keeperNotes": notes, "extensions": extensions,
               "diagnostics": {"warnings": diagnostics["warnings"][:1000],
                               "ambiguousAliases": diagnostics["ambiguousAliases"][:500],
                               "quarantinedItems": diagnostics["quarantinedItems"][:1000]}}
    # 只汇报通过最终严格校验的实体；成功记录不计入 needs_review。
    if summaries:
        surviving = {row["id"] for kind in WORLD for row in entities[kind]}
        lines = [re.sub(r"v2_[a-zA-Z0-9_-]+", "相关对象", " ".join(line.split()))
                 for ids, line in summaries if ids <= surviving]
        if lines:
            package["extensions"][_ADJUDICATION_KEY] = {"version": 1, "entries": lines}
    if keeper_guide:
        package["keeperGuide"] = _guide(package)
    return package

