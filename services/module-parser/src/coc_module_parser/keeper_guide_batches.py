"""全书备团的有界分批器；传输层仍只接收原来的严格单批合同。"""

from __future__ import annotations

import hashlib
import json
import re
from copy import deepcopy
from typing import Any, Callable, Iterator

from pydantic import ValidationError

from .client import EmptyResponseError, InvalidStructureError, TruncatedResponseError
from .keeper_guide_provider import (
    KeeperEvidence, KeeperEvidenceAggregate, KeeperGuideAggregate, KeeperGuideOutputV1,
    KeeperPlan, KeeperPlanAggregate, KeeperPreparationAggregate, KeeperRepairPatch,
    KeeperRepairPatchAggregate, KeeperReview, KeeperReviewAggregate, _contract_for_input,
    _normalize_guide_actions,
)

INPUT_LIMIT = 300_000
FRAGMENT_LIMIT = 80_000
ENTITY_BATCH = 8
_CONTEXT_KEYS = {"workflowStage", "workflowEvidence", "workflowPlan", "candidate", "review",
                 "alreadyPrepared", "priorFindings", "outputRetry", "outputRetryReason"}


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _merge(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    result = deepcopy(left)
    for key, value in right.items():
        if key in result and isinstance(result[key], list) and isinstance(value, list):
            result[key].extend(deepcopy(value))
        elif key in result and isinstance(result[key], dict) and isinstance(value, dict):
            result[key] = _merge(result[key], value)
        else:
            result[key] = deepcopy(value)
    return result


def _collides(left: Any, right: Any) -> bool:
    # 深层同名标量同样不可覆盖，长章节正文拆片后也必须逐片送达。
    if isinstance(left, list) and isinstance(right, list):
        return False
    if isinstance(left, dict) and isinstance(right, dict):
        return any(_collides(left[key], right[key]) for key in left.keys() & right.keys())
    return True


def _fragments(value: dict[str, Any]) -> Iterator[dict[str, Any]]:
    """每个原文字元和结构对象都进入至少一批，不切 JSON，也不抛弃末尾。"""
    def split(item: Any) -> Iterator[Any]:
        if len(_json(item)) <= FRAGMENT_LIMIT and not (isinstance(item, list) and len(item) > 100):
            yield item
        elif isinstance(item, list):
            for member in item:
                for part in split(member):
                    yield [part]
        elif isinstance(item, dict):
            # 原文连续切片重叠 2000 字元，避免允许长度内的引文恰好跨批被割断。
            if isinstance(item.get("text"), str) and ("sourceId" in item or "id" in item):
                text = item["text"]
                size = FRAGMENT_LIMIT // 8
                rest = {key: val for key, val in item.items() if key != "text"}
                if len(_json(rest)) > FRAGMENT_LIMIT // 2:
                    raise InvalidStructureError("Keeper source metadata exceeds batch capacity")
                for start in range(0, len(text), size - 2_000):
                    yield {**rest, "text": text[start:start + size]}
                    if start + size >= len(text):
                        break
            else:
                for key, member in item.items():
                    for part in split(member):
                        yield {key: part}
        elif isinstance(item, str):
            # 超大的独立叙述也是原始资料；仅在提取阶段分片，绝不修改最终实体。
            for start in range(0, len(item), FRAGMENT_LIMIT // 8 - 2_000):
                yield item[start:start + FRAGMENT_LIMIT // 8]
                if start + FRAGMENT_LIMIT // 8 >= len(item):
                    break
        else:
            raise InvalidStructureError("Keeper input value exceeds batch capacity")

    pending: dict[str, Any] = {}
    for key, item in value.items():
        for part in split(item):
            candidate = _merge(pending, {key: part})
            # 同名标量不可覆盖：先发前一片，再装下一片。
            collision = key in pending and _collides(pending[key], part)
            if pending and (collision or len(_json(candidate)) > FRAGMENT_LIMIT
                            or any(len(candidate.get(name, [])) > 100 for name in ("scenes", "npcs"))):
                yield pending
                pending = {}
            pending = _merge(pending, {key: part})
    if pending:
        yield pending


def _ids(values: list[dict[str, Any]], field: str = "id") -> list[str]:
    result = [item.get(field) for item in values]
    if any(not isinstance(item, str) for item in result) or len(set(result)) != len(result):
        raise InvalidStructureError("Keeper input contains missing or duplicate entity IDs")
    return result


def _notes(value: Any) -> Iterator[dict[str, Any]]:
    if isinstance(value, dict):
        if {"kind", "sources", "title", "text"} <= value.keys():
            yield value
        for member in value.values():
            yield from _notes(member)
    elif isinstance(value, list):
        for member in value:
            yield from _notes(member)


class _Run:
    def __init__(self, original: dict[str, Any], once: Callable[[str], Any],
                 progress: Callable[[dict[str, Any]], None] | None, checkpoint: dict[str, Any] | None):
        self.original, self.once, self.progress = original, once, progress
        self.check_ids = {item["id"] for key in ("checks", "suggestedChecks")
                          for item in original.get(key, []) if isinstance(item.get("id"), str)}
        self.state = checkpoint if checkpoint is not None else {}
        self.completed = 0
        self.last_event: dict[str, Any] = {}
        self.phase = (0.0, 0.95)
        self.evidence: dict[str, list[str]] = {}
        # 全文优先。没有全文时才接受原蓝图的摘录与精确锚点，中间模型的解释不冒充原文。
        def collect(value: Any) -> None:
            if isinstance(value, dict):
                source_id = value.get("sourceId")
                text = value.get("excerpt", value.get("exactQuote"))
                if isinstance(source_id, str) and isinstance(text, str):
                    self.evidence.setdefault(source_id, []).append(text)
                for member in value.values():
                    collect(member)
            elif isinstance(value, list):
                for member in value:
                    collect(member)
        collect({key: value for key, value in original.items() if key not in _CONTEXT_KEYS})
        if original.get("sourceCoverage") != "excerpts-only":
            full_texts: dict[str, list[str]] = {}
            for source in original.get("sources", []):
                key, text = source.get("sourceId"), source.get("text")
                if isinstance(key, str) and isinstance(text, str) and text.strip():
                    full_texts.setdefault(key, []).append(text)
            self.evidence.update(full_texts)
        else:
            for source in original.get("sources", []):
                key, text = source.get("sourceId"), source.get("text")
                if isinstance(key, str) and isinstance(text, str):
                    self.evidence.setdefault(key, []).append(text)

    def call(self, payload: dict[str, Any], index: int, count: int) -> Any:
        text = _json(payload)
        if len(text) > INPUT_LIMIT:
            raise InvalidStructureError("Keeper batch exceeds 300000 characters; no content was truncated")
        stage = payload.get("workflowStage", "draft")
        _, _, model = _contract_for_input(text)
        key = hashlib.sha256(text.encode("utf-8")).hexdigest()
        cached = self.state.setdefault("batches", {}).get(key)
        start, end = self.phase
        event = {"stage": stage, "batchIndex": index, "batchCount": count,
                 "completedBatches": index - 1, "fraction": start + (end - start) * (index - 1) / count}
        if self.progress:
            self.progress({**event, "status": "started" if cached is None else "reused"})
        if cached is not None:
            try:
                result = model.model_validate(_normalize_guide_actions(cached, self.check_ids)
                                              if issubclass(model, KeeperGuideOutputV1) else cached)
            except ValidationError as exc:
                raise InvalidStructureError("Keeper checkpoint batch failed schema validation") from exc
            self._validate(result, payload)
        else:
            # 仅格式失败允许一次本批重试，网络或取消异常原样上抛并保留此前批次。
            for attempt in range(2):
                try:
                    request = text if not attempt else _json({**payload, "outputRetry": True})
                    if len(request) > INPUT_LIMIT:
                        raise InvalidStructureError("Keeper retry batch exceeds capacity")
                    output = self.once(request)
                    raw = output.model_dump(mode="json") if hasattr(output, "model_dump") else output
                    result = model.model_validate(_normalize_guide_actions(raw, self.check_ids)
                                                  if issubclass(model, KeeperGuideOutputV1) else raw)
                    self._validate(result, payload)
                    break
                except (ValidationError, InvalidStructureError, EmptyResponseError, TruncatedResponseError) as exc:
                    if attempt:
                        if isinstance(exc, ValidationError):
                            raise InvalidStructureError("Keeper batch failed schema validation") from exc
                        raise
            # 缓存只写已完整校验的结果，不写半截 JSON 或失败标记。
            self.state["batches"][key] = result.model_dump(mode="json", by_alias=True)
        self.completed += 1
        self.last_event = {**event, "completedBatches": index,
                           "fraction": start + (end - start) * index / count, "status": "completed"}
        if self.progress:
            self.progress(self.last_event.copy())
        return result

    def _validate(self, result: Any, payload: dict[str, Any]) -> None:
        for note in _notes(result.model_dump(mode="json")):
            if note["kind"] == "source" and not note["sources"]:
                raise InvalidStructureError("Keeper source note lacks original evidence")
            for quote in note["sources"]:
                if not any(quote["excerpt"] in text for text in self.evidence.get(quote["sourceId"], [])):
                    raise InvalidStructureError("Keeper quote is absent from original evidence")
        if isinstance(result, KeeperGuideOutputV1):
            internal = {f"【{identifier}】" for summary, originals in payload.get("guideEvidenceCoverage", {}).items()
                        for identifier in [summary, *originals]}
            if internal and any(marker in note["text"] for note in _notes(result.model_dump(mode="json")) for marker in internal):
                raise InvalidStructureError("Keeper preparation exposed internal evidence coverage markers")
            scene_ids = _ids(payload.get("scenes", []))
            cast_ids = payload.get("preparationCastIds", [])
            if len(result.preparation.scenes) != len(scene_ids) or {scene.sceneId for scene in result.preparation.scenes} != set(scene_ids):
                raise InvalidStructureError("Keeper batch omitted or duplicated a requested scene")
            if len(result.preparation.cast) != len(cast_ids) or {npc.npcId for npc in result.preparation.cast} != set(cast_ids):
                raise InvalidStructureError("Keeper batch omitted or duplicated a requested NPC")
            clues = {clue["id"] for clue in self.original.get("clues", [])}
            if any(clue.clueId not in clues for clue in result.preparation.publicClues):
                raise InvalidStructureError("Keeper batch references an unknown clue")
            originals = {scene["id"]: scene for scene in payload.get("scenes", [])}
            for scene in result.preparation.scenes:
                if any(action.checkId and action.checkId not in self.check_ids for action in scene.actions):
                    raise InvalidStructureError("Keeper batch references an unknown check")
                source = originals[scene.sceneId]
                for entity in scene.publicEntities:
                    if entity.entityId not in source.get("npcIds" if entity.kind == "npc" else "locationIds", []):
                        raise InvalidStructureError("Keeper public entity is outside the requested scene")
        elif isinstance(result, KeeperEvidence):
            if len({fact.id for fact in result.facts}) != len(result.facts):
                raise InvalidStructureError("Keeper evidence batch contains duplicate fact IDs")
            scenes = {scene["id"] for scene in self.original.get("scenes", [])}
            if any(value not in scenes for fact in result.facts for value in fact.sceneIds):
                raise InvalidStructureError("Keeper fact references an unknown scene")
            if payload.get("guideEvidenceSummary") is True:
                # 摘要必须逐项留下输入事实编号，不能仅声称“已经覆盖”。原台账仍保留在调用方与缓存中。
                required = {f"【{fact['id']}】" for fact in payload["workflowEvidence"]["facts"]}
                required.update(marker for fact in payload["workflowEvidence"]["facts"]
                                for marker in re.findall(r"【[A-Za-z0-9_.:-]{1,128}】", fact["note"]["text"]))
                text = "\n".join(fact.note.text for fact in result.facts)
                if any(marker not in text for marker in required):
                    raise InvalidStructureError("Keeper evidence summary omitted a fact coverage marker")
        elif isinstance(result, KeeperPlan):
            scenes = _ids(payload.get("scenes", []))
            facts = {fact["id"] for fact in payload.get("workflowEvidence", {}).get("facts", [])}
            if len(result.scenes) != len(scenes) or {scene.sceneId for scene in result.scenes} != set(scenes):
                raise InvalidStructureError("Keeper plan batch omitted or duplicated a scene")
            if any(value not in facts for scene in result.scenes for value in scene.factIds):
                raise InvalidStructureError("Keeper plan references an unknown fact")
        elif isinstance(result, KeeperReview):
            facts = {fact["id"] for fact in payload.get("workflowEvidence", {}).get("facts", [])}
            if len(result.checks) != len(facts) or {check.factId for check in result.checks} != facts:
                raise InvalidStructureError("Keeper review batch omitted or duplicated a fact")

    def finish(self, result: Any) -> Any:
        # 只有最终聚合模型及全量覆盖校验成功，才允许向界面报告 100%。
        if self.progress:
            self.progress({**self.last_event, "fraction": 1.0, "status": "completed"})
        return result

    def extract(self) -> KeeperEvidenceAggregate:
        source = {key: value for key, value in self.original.items() if key not in _CONTEXT_KEYS
                  and key not in {"preparationScope", "preparationCastIds"}}
        chunks = list(_fragments(source))
        facts = []
        for index, chunk in enumerate(chunks, 1):
            # 即使两处原文逐字相同，也分别保留批号，不能被缓存当成同一处证据。
            result = self.call({**chunk, "workflowStage": "extract",
                                "guideBatch": {"index": index, "count": len(chunks)}}, index, len(chunks))
            ids = [fact.id for fact in result.facts]
            if len(set(ids)) != len(ids):
                raise InvalidStructureError("Keeper evidence batch contains duplicate fact IDs")
            for fact_index, fact in enumerate(result.facts):
                # 编号只在聚合边界重新命名，防止各个独立请求都从 fact-1 开始。
                facts.append(fact.model_copy(update={"id": f"batch-{index}-fact-{fact_index + 1}"}))
        return KeeperEvidenceAggregate(facts=facts)


def _base(original: dict[str, Any], evidence: Any) -> dict[str, Any]:
    # 原文已逐片提取；写作仍看到逐字引文及所选实体，避免重发超长全文。
    result = {key: deepcopy(original[key]) for key in ("title", "metadata", "sourceDocuments", "sourceCoverage")
              if key in original}
    result["sourceCoverage"] = "excerpts-only"
    result["workflowEvidence"] = evidence.model_dump(mode="json")
    if original.get("guideEvidenceCoverage"):
        result["guideEvidenceCoverage"] = original["guideEvidenceCoverage"]
    return result


def _select_facts(base: dict[str, Any], scene_ids: list[str]) -> dict[str, Any]:
    result = deepcopy(base)
    if len(_json(result)) > 180_000:
        # 全局事实始终保留；其余按事实声明的场景归属路由，不能按数组头部截断。
        result["workflowEvidence"]["facts"] = [fact for fact in result["workflowEvidence"]["facts"]
            if not fact["sceneIds"] or set(fact["sceneIds"]) & set(scene_ids)]
    _add_sources(result)
    return result


def _add_sources(payload: dict[str, Any]) -> None:
    # 引文仍作为原文摘录显式提供；写作者无需把提取模型的解释当作原始证据。
    quotes = {(quote["sourceId"], quote["excerpt"])
              for fact in payload.get("workflowEvidence", {}).get("facts", [])
              for quote in fact["note"]["sources"]}
    payload["sources"] = [{"sourceId": source_id, "text": excerpt} for source_id, excerpt in sorted(quotes)]


def _compact_entity(value: Any, path: str, omitted: list[str]) -> Any:
    # 超大单实体已在提取阶段完整读过；写作使用台账与逐字引文，叙述字段换成明确指向。
    # ID、关联数组和来源摘录不裁剪，避免让写作者失去对象归属或误以为截断文字是全文。
    narrative = {"description", "synopsis", "keeperNotes", "overview", "background", "hiddenTruth",
                 "summary", "content", "text", "worldBlueprint"}
    if isinstance(value, dict):
        result = {}
        for key, member in value.items():
            current = f"{path}/{key}"
            if key in narrative and isinstance(member, str) and len(member) > 4_000:
                omitted.append(current)
                result[key] = "本字段原文已完整分批提取，请依据 workflowEvidence 及 sources 原文摘录准备。"
            else:
                result[key] = _compact_entity(member, current, omitted)
        return result
    if isinstance(value, list):
        return [_compact_entity(member, f"{path}/{index}", omitted) for index, member in enumerate(value)]
    return deepcopy(value)


def _fit_jobs(jobs: list[tuple[list[dict[str, Any]], list[str]]],
              build: Callable[[list[dict[str, Any]], list[str]], dict[str, Any]]) -> list[dict[str, Any]]:
    """按最终 JSON 字数排批；条数上限只是初始分组，不能替代真实容量检查。"""
    result = []
    queue = jobs[:]
    while queue:
        scenes, cast = queue.pop(0)
        payload = build(scenes, cast)
        if len(_json(payload)) <= INPUT_LIMIT - 64:
            result.append(payload)
            continue
        if len(scenes) > 1:
            middle, cast_middle = len(scenes) // 2, len(cast) // 2
            queue[:0] = [(scenes[:middle], cast[:cast_middle]), (scenes[middle:], cast[cast_middle:])]
        elif len(cast) > 1:
            middle = len(cast) // 2
            queue[:0] = [(scenes, cast[:middle]), ([], cast[middle:])]
        elif scenes and cast:
            queue[:0] = [(scenes, []), ([], cast)]
        else:
            omitted: list[str] = []
            for key in ("scenes", "npcs", "locations", "clues", "handouts", "suggestedChecks", "checks", "items", "metadata"):
                if key in payload:
                    payload[key] = _compact_entity(payload[key], f"/{key}", omitted)
            payload["guideCompactedFields"] = omitted
            if len(_json(payload)) > INPUT_LIMIT - 64:
                raise InvalidStructureError("Keeper indivisible evidence or candidate exceeds batch capacity; checkpoint retained")
            result.append(payload)
    return result


def _candidate_chunks(original: dict[str, Any]) -> list[tuple[dict[str, Any] | None, dict[str, list[int]]]]:
    candidate = original.get("candidate")
    if not isinstance(candidate, dict) or not isinstance(candidate.get("preparation"), dict):
        return [(candidate, {})]
    prep = candidate["preparation"]
    keys = ("scenes", "cast", "publicClues")
    count = max([1] + [(len(prep.get(key, [])) + ENTITY_BATCH - 1) // ENTITY_BATCH for key in keys])
    result = []
    for index in range(count):
        scoped = deepcopy(candidate)
        mapping = {}
        for key in keys:
            mapping[key] = list(range(index * ENTITY_BATCH, min((index + 1) * ENTITY_BATCH, len(prep.get(key, [])))))
            scoped["preparation"][key] = [deepcopy(prep[key][offset]) for offset in mapping[key]]
        result.append((scoped, mapping))
    return result


_INDEX_FIELD = re.compile(r"(scenes|cast|publicClues)(?:\[(\d+)\]|([./])(\d+))")


def _field_indices(field: str, mapping: dict[str, list[int]], *, to_local: bool) -> str | None:
    missing = False
    def replace(match: re.Match[str]) -> str:
        nonlocal missing
        key, bracket, separator, dotted = match.groups()
        index = int(bracket if bracket is not None else dotted)
        offsets = mapping.get(key, [])
        if to_local:
            if index not in offsets:
                missing = True
                return match.group(0)
            index = offsets.index(index)
        elif index >= len(offsets):
            missing = True
            return match.group(0)
        else:
            index = offsets[index]
        return f"{key}[{index}]" if bracket is not None else f"{key}{separator}{index}"
    result = _INDEX_FIELD.sub(replace, field)
    return None if missing else result


def _fact_pages(evidence: Any) -> list[dict[str, Any]]:
    # 按实际序列化容量而非事实条数切片；每条事实及引文保持完整。
    pages, pending = [], []
    for fact in evidence.facts:
        value = fact.model_dump(mode="json")
        if pending and (len(pending) >= 100 or len(_json({"facts": pending + [value]})) > 80_000):
            pages.append({"facts": pending})
            pending = []
        pending.append(value)
    if pending:
        pages.append({"facts": pending})
    return pages


def _reduce_evidence(run: _Run, original: dict[str, Any], evidence: Any) -> tuple[Any, dict[str, Any]]:
    """大台账逐页生成带覆盖编号的摘要；全量事实不会按前 N 项静默裁掉。"""
    context = _base({}, evidence)
    _add_sources(context)
    if len(_json(context)) <= 160_000:
        return evidence, original
    start = run.phase[0]
    end = start + (0.95 - start) * 0.4
    coverage = {fact.id: [fact.id] for fact in evidence.facts}
    for level in range(3):
        pages = _fact_pages(evidence)
        run.phase = (start + (end - start) * level / 3, start + (end - start) * (level + 1) / 3)
        facts, next_coverage = [], {}
        for index, page in enumerate(pages, 1):
            payload = {"workflowStage": "extract", "workflowEvidence": page,
                       "guideEvidenceSummary": True, "guideSummaryTargetCharacters": 12_000,
                       "guideSummaryBatch": {"level": level + 1, "index": index, "count": len(pages)}}
            _add_sources(payload)
            summary = run.call(payload, index, len(pages))
            covered = list(dict.fromkeys(value for fact in page["facts"] for value in coverage[fact["id"]]))
            scoped = [] if any(not fact["sceneIds"] for fact in page["facts"]) else list(dict.fromkeys(
                scene for fact in page["facts"] for scene in fact["sceneIds"]))
            for offset, fact in enumerate(summary.facts, 1):
                identifier = f"summary-{level + 1}-{index}-{offset}"
                facts.append(fact.model_copy(update={"id": identifier, "sceneIds": scoped}))
                next_coverage[identifier] = covered
        evidence = KeeperEvidenceAggregate(facts=facts)
        coverage = next_coverage
        context = _base({}, evidence)
        _add_sources(context)
        if len(_json(context)) <= 160_000:
            run.phase = (end, 0.95)
            return evidence, {**original, "guideEvidenceCoverage": coverage}
    raise InvalidStructureError("Keeper layered evidence summary still exceeds capacity; checkpoint retained")


def _inspect(run: _Run, original: dict[str, Any], evidence: Any, stage: str) -> Any:
    chunks = _candidate_chunks(original)
    pages = _fact_pages(evidence)
    count = len(chunks) * len(pages)
    checks, findings, edits = {}, {}, []
    priority = {"not-applicable": 0, "covered": 1, "issue": 2}
    for chunk_index, (candidate, mapping) in enumerate(chunks):
        scoped_ids = [scene["sceneId"] for scene in (candidate or {}).get("preparation", {}).get("scenes", [])]
        for page_index, page in enumerate(pages):
            payload = _base(original, evidence)
            payload["workflowStage"] = stage
            payload["workflowEvidence"] = page
            _add_sources(payload)
            payload["scenes"] = [scene for scene in original.get("scenes", []) if not candidate or scene["id"] in scoped_ids]
            if candidate is not None:
                payload["candidate"] = candidate
            for key in ("reviewScope", "priorFindings"):
                if key in original:
                    payload[key] = original[key]
            if stage == "patch":
                selected_findings = []
                for finding in original.get("review", {}).get("findings", []):
                    field = _field_indices(finding["field"], mapping, to_local=True) if mapping else finding["field"]
                    if field is None:
                        continue
                    has_index = _INDEX_FIELD.search(finding["field"]) is not None
                    relevant = bool(set(finding.get("sceneIds", [])) & set(scoped_ids))
                    if relevant or has_index or not finding.get("sceneIds") and chunk_index == 0:
                        selected_findings.append({**finding, "field": field})
                # 无待修问题的局部候选无需模型调用，避免制造空补丁或无关修改。
                if not selected_findings:
                    continue
                payload["review"] = {"checks": [], "findings": selected_findings}
            result = run.call(payload, chunk_index * len(pages) + page_index + 1, count)
            if stage == "review":
                for check in result.checks:
                    if check.factId not in checks or priority[check.verdict] > priority[checks[check.factId].verdict]:
                        checks[check.factId] = check
                for finding in result.findings:
                    value = finding.model_dump(mode="json")
                    field = _field_indices(value["field"], mapping, to_local=False) if mapping else value["field"]
                    if field is None:
                        raise InvalidStructureError("Keeper review references an unknown local candidate index")
                    value["field"] = field
                    findings[_json(value)] = value
            else:
                for edit in result.edits:
                    value = edit.model_dump(mode="json")
                    path = _field_indices(value["path"], mapping, to_local=False) if mapping else value["path"]
                    if path is None:
                        raise InvalidStructureError("Keeper patch references an unknown local candidate index")
                    value["path"] = path
                    if value not in edits:
                        edits.append(value)
    if stage == "review":
        if set(checks) != {fact.id for fact in evidence.facts}:
            raise InvalidStructureError("Keeper aggregate review omitted a fact")
        return KeeperReviewAggregate(checks=[checks[fact.id] for fact in evidence.facts], findings=list(findings.values()))
    if not edits:
        raise InvalidStructureError("Keeper patch has no applicable findings")
    return KeeperRepairPatchAggregate(edits=edits)


def _pack_notes(notes: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    # 全书的提醒、时间线与结局仍有条数限制。相邻同类笔记可合页，保留每个标题、正文和引文。
    if len(notes) <= limit:
        return notes
    pages: list[dict[str, Any]] = []
    for index, note in enumerate(notes):
        if len(pages) + len(notes) - index <= limit:
            pages.extend(notes[index:])
            break
        if pages and pages[-1]["kind"] == note["kind"]:
            prior = pages[-1]
            text = f"{prior['text']}\n\n{note['title']}\n{note['text']}"
            sources = {_json(item): item for item in prior["sources"] + note["sources"]}
            if len(text.encode("utf-16-le")) <= 16_000 and len(sources) <= 12:
                pages[-1] = {**prior, "text": text, "sources": list(sources.values())}
                continue
        pages.append(note)
    # 不允许截掉结局、合并不同性质的证据或绕过最终字段限制。
    if len(pages) > limit:
        raise InvalidStructureError("全书笔记暂时无法无损合并，未生成缺少内容的导引。")
    return pages


def _write(run: _Run, original: dict[str, Any], evidence: Any, stage: str | None) -> Any:
    scenes, npcs = original.get("scenes", []), original.get("npcs", [])
    scene_ids, npc_ids = _ids(scenes), _ids(npcs)
    requested = original.get("preparationCastIds", npc_ids)
    if not isinstance(requested, list) or any(value not in npc_ids for value in requested) or len(set(requested)) != len(requested):
        raise InvalidStructureError("Keeper preparation cast IDs are invalid")
    if original.get("preparationScope") == "scene-publications":
        requested = []
    def build(selected: list[dict[str, Any]], cast_ids: list[str]) -> dict[str, Any]:
        selected_ids = _ids(selected)
        payload = _select_facts(_base(original, evidence), selected_ids)
        payload.update({"scenes": selected, "preparationCastIds": cast_ids,
                        "preparationScope": original.get("preparationScope") or "scene-batch"})
        if stage:
            payload["workflowStage"] = stage
        linked = set(cast_ids)
        for scene in selected:
            linked.update(scene.get("npcIds", []))
        payload["npcs"] = [npc for npc in npcs if npc["id"] in linked]
        # 关联实体按本幕引用选择；存在场景但缺少关联字段时保留全集，绝不猜测或截断。
        for key, ref_key in (("locations", "locationIds"), ("clues", "clueIds"), ("handouts", "handoutIds"),
                             ("suggestedChecks", "suggestedCheckIds"), ("checks", "suggestedCheckIds"), ("items", "itemIds")):
            if key in original:
                related = {value for scene in selected for value in scene.get(ref_key, [])}
                payload[key] = ([entity for entity in original[key] if entity.get("id") in related]
                                if not selected or all(ref_key in scene for scene in selected) else deepcopy(original[key]))
        for key in ("workflowPlan", "candidate", "review", "alreadyPrepared", "priorFindings"):
            if key in original:
                value = deepcopy(original[key])
                if key == "workflowPlan":
                    value["scenes"] = [scene for scene in value.get("scenes", []) if scene["sceneId"] in selected_ids]
                elif key in {"candidate", "alreadyPrepared"}:
                    prep = value.get("preparation", value)
                    prep["scenes"] = [scene for scene in prep.get("scenes", []) if scene["sceneId"] in selected_ids]
                    prep["cast"] = [npc for npc in prep.get("cast", []) if npc["npcId"] in cast_ids]
                payload[key] = value
        return payload

    count = max(1, (len(scenes) + ENTITY_BATCH - 1) // ENTITY_BATCH,
                (len(requested) + ENTITY_BATCH - 1) // ENTITY_BATCH)
    jobs = [(scenes[index * ENTITY_BATCH:(index + 1) * ENTITY_BATCH],
             requested[index * ENTITY_BATCH:(index + 1) * ENTITY_BATCH]) for index in range(count)]
    batches = _fit_jobs(jobs, build)
    outputs = []
    for index, payload in enumerate(batches):
        selected_ids, cast_ids = _ids(payload["scenes"]), payload["preparationCastIds"]
        if not original.get("preparationScope") and index == 0:
            payload["preparationScope"] = "opening"
        count = len(batches)
        result = run.call(payload, index + 1, count)
        if set(scene.sceneId for scene in result.preparation.scenes) != set(selected_ids) or len(result.preparation.scenes) != len(selected_ids):
            raise InvalidStructureError("Keeper batch omitted or duplicated a requested scene")
        if set(npc.npcId for npc in result.preparation.cast) != set(cast_ids) or len(result.preparation.cast) != len(cast_ids):
            raise InvalidStructureError("Keeper batch omitted or duplicated a requested NPC")
        outputs.append(result)
    prep = outputs[0].preparation.model_dump(mode="json")
    prep["scenes"] = [scene.model_dump(mode="json") for output in outputs for scene in output.preparation.scenes]
    prep["cast"] = [npc.model_dump(mode="json") for output in outputs for npc in output.preparation.cast]
    # 同一线索可以有多种公开条件，只去除完全相同的重复稿。
    clues = {_json(clue.model_dump(mode="json")): clue.model_dump(mode="json")
             for output in outputs for clue in output.preparation.publicClues}
    prep["publicClues"] = list(clues.values())
    for key, limit in (("essentials", 12), ("timeline", 50), ("endings", 20)):
        # 所有批次都可能发现独有的全局条件，按首次出现顺序完整汇合并逐字去重。
        unique = {_json(note.model_dump(mode="json")): note.model_dump(mode="json")
                  for output in outputs for note in getattr(output.preparation, key)}
        prep[key] = _pack_notes(list(unique.values()), limit)
    scene_order, cast_order = {value: index for index, value in enumerate(scene_ids)}, {value: index for index, value in enumerate(requested)}
    prep["scenes"].sort(key=lambda item: scene_order[item["sceneId"]])
    prep["cast"].sort(key=lambda item: cast_order[item["npcId"]])
    return KeeperGuideAggregate(preparation=KeeperPreparationAggregate.model_validate(prep))


def generate_guide_batches(provider_input: str, generate_once: Callable[[str], Any], *,
                           on_progress: Callable[[dict[str, Any]], None] | None = None,
                           checkpoint: dict[str, Any] | None = None, identity: str = "") -> Any:
    """三个 Python 入口共用此路由；小输入继续使用原合同，旧工作流阶段不改变。"""
    try:
        original = json.loads(provider_input)
    except (json.JSONDecodeError, ValueError):
        if len(provider_input) > INPUT_LIMIT:
            raise InvalidStructureError("Oversized keeper input must be a JSON object")
        return generate_once(provider_input)
    if not isinstance(original, dict):
        if len(provider_input) > INPUT_LIMIT:
            raise InvalidStructureError("Oversized keeper input must be a JSON object")
        return generate_once(provider_input)
    _contract_for_input(provider_input)  # 固定枚举先验收，未知阶段不得触发任何模型调用。
    # digest 仅在外层声明为字符串；分批前仍须检查内部集合，避免错误类型变成内部异常。
    for key in ("scenes", "npcs", "sources", "locations", "clues", "handouts", "checks", "suggestedChecks", "items"):
        if key in original and (not isinstance(original[key], list) or any(not isinstance(item, dict) for item in original[key])):
            raise InvalidStructureError(f"Keeper {key} must be an array of objects")
    if "workflowEvidence" in original and (not isinstance(original["workflowEvidence"], dict)
            or not isinstance(original["workflowEvidence"].get("facts"), list)):
        raise InvalidStructureError("Keeper workflowEvidence must contain a facts array")
    needs_batches = (len(provider_input) > INPUT_LIMIT
        or len(original.get("scenes", [])) > 100 or len(original.get("npcs", [])) > 100
        or len(original.get("workflowEvidence", {}).get("facts", [])) > 300)
    if not needs_batches:
        # 小请求不改变历史容错和返回类型；只增加可选进度信号。
        if on_progress:
            on_progress({"stage": original.get("workflowStage", "draft"), "status": "started", "batchIndex": 1, "batchCount": 1, "completedBatches": 0, "fraction": 0.0})
        result = generate_once(provider_input)
        if on_progress:
            on_progress({"stage": original.get("workflowStage", "draft"), "status": "completed", "batchIndex": 1, "batchCount": 1, "completedBatches": 1, "fraction": 1.0})
        return result
    state = checkpoint if checkpoint is not None else {}
    fingerprint = hashlib.sha256((identity + "\0" + provider_input).encode("utf-8")).hexdigest()
    if state and (state.get("version") != 1 or state.get("inputHash") != fingerprint):
        raise InvalidStructureError("Keeper checkpoint belongs to a different input")
    if set(state) - {"version", "inputHash", "batches"} or not isinstance(state.get("batches", {}), dict):
        raise InvalidStructureError("Keeper checkpoint has an invalid structure")
    state.update({"version": 1, "inputHash": fingerprint})
    run = _Run(original, generate_once, on_progress, state)
    stage = original.get("workflowStage")
    if stage == "extract":
        return run.finish(run.extract())
    # 已有台账来自上游时保留其 id，计划与审查不会因重新提取而失去引用。
    if original.get("workflowEvidence"):
        evidence = KeeperEvidenceAggregate.model_validate(original["workflowEvidence"])
        run._validate(evidence, original)
    else:
        # 提取与写作各有固定进度区间，批次数变化不会造成进度条倒退。
        run.phase = (0.0, 0.45)
        evidence = run.extract()
        run.phase = (0.45, 0.95)
    if stage in {None, "draft", "repair"}:
        evidence, original = _reduce_evidence(run, original, evidence)
        return run.finish(_write(run, original, evidence, stage))
    if stage == "plan":
        scenes = original.get("scenes", [])
        result = {}
        count = max(1, (len(scenes) + ENTITY_BATCH - 1) // ENTITY_BATCH)
        batches = []
        # 计划按完整事实页交叉处理所有场景，保留原事实编号，不需要以摘要替换引用。
        for page in _fact_pages(evidence):
            page_evidence = KeeperEvidenceAggregate.model_validate(page)
            def build_plan(selected: list[dict[str, Any]], cast: list[str]) -> dict[str, Any]:
                payload = _select_facts(_base(original, page_evidence), _ids(selected))
                payload.update({"workflowStage": "plan", "scenes": selected})
                return payload
            batches.extend(_fit_jobs([(scenes[index * ENTITY_BATCH:(index + 1) * ENTITY_BATCH], [])
                                      for index in range(count)], build_plan))
        for index, payload in enumerate(batches):
            selected = payload["scenes"]
            count = len(batches)
            plan = run.call(payload, index + 1, count)
            if len(plan.scenes) != len(selected) or set(scene.sceneId for scene in plan.scenes) != set(_ids(selected)):
                raise InvalidStructureError("Keeper plan batch omitted or duplicated a scene")
            known = {fact.id for fact in evidence.facts}
            if any(value not in known for scene in plan.scenes for value in scene.factIds):
                raise InvalidStructureError("Keeper plan references an unknown fact")
            # 计划模型不能跳过已提取的全局/本幕条件，聚合时保留全部适用事实引用。
            for scene in plan.scenes:
                value = scene.model_dump(mode="json")
                value["factIds"] = list(dict.fromkeys(scene.factIds + [fact.id for fact in evidence.facts
                                         if not fact.sceneIds or scene.sceneId in fact.sceneIds]))
                if scene.sceneId not in result:
                    result[scene.sceneId] = value
                    continue
                saved = result[scene.sceneId]
                saved["factIds"] = list(dict.fromkeys(saved["factIds"] + value["factIds"]))
                previous, incoming = saved["alternativeRoutes"], value["alternativeRoutes"]
                if previous != incoming:
                    # 路线说明按事实页保序拼合，引文逐字去重；不同性质的说明明确保留各自标签。
                    previous["text"] += f"\n\n[{incoming['kind']}] {incoming['title']}\n{value['purpose']}\n{incoming['text']}"
                    previous["sources"] = list({_json(quote): quote for quote in previous["sources"] + incoming["sources"]}.values())
                    if previous["kind"] != incoming["kind"]:
                        previous["text"] = f"[{previous['kind']}] " + previous["text"]
                        previous["kind"] = "uncertain"
        return run.finish(KeeperPlanAggregate(scenes=[result[scene["id"]] for scene in scenes]))
    if stage in {"review", "patch"}:
        # 审查/补丁跨分片保留全书数组索引，调用方仍可直接应用原 JSON Pointer。
        return run.finish(_inspect(run, original, evidence, stage))
    raise InvalidStructureError("Unknown keeper workflow stage")
