"""Strict DTOs for the frozen module-v2 protocol and deterministic ontology merge.

Provider DTOs use passage IDs; the compiler alone manufactures source spans.  All
public text defaults are deliberately empty or neutral, never keeper text.
"""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
import hashlib
import json
import re
import types
import unicodedata
from typing import Annotated, Any, ForwardRef, Literal, Union, get_args, get_origin

from pydantic import (
    AfterValidator, BaseModel, ConfigDict, Field, TypeAdapter, WithJsonSchema,
    create_model, model_validator,
)


def utf16_length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


def _js_trim(value: str) -> str:
    # Match String.prototype.trim(), including BOM and excluding Python-only
    # control whitespace, at the shared DTO validation boundary.
    return value.strip("\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
                       "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
                       "\u2028\u2029\u202f\u205f\u3000\ufeff")


def _string(minimum: int = 0, maximum: int | None = None) -> Any:
    def check(value: str) -> str:
        size = utf16_length(value)
        if size < minimum or (maximum is not None and size > maximum):
            raise ValueError(f"expected UTF-16 length {minimum}..{maximum}")
        return value
    schema: dict[str, Any] = {"type": "string", "minLength": minimum}
    if maximum is not None:
        schema["maxLength"] = maximum
    return Annotated[str, AfterValidator(check), WithJsonSchema(schema)]


Id = Annotated[str, Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-][A-Za-z0-9._:-]*$")]
Title = _string(1, 240)
Text = _string()
Finite = Annotated[float, Field(allow_inf_nan=False)]
Offset = Annotated[int, Field(ge=0, le=9_007_199_254_740_991)]
FlagValue = Union[bool, Finite, str]
Difficulty = Literal["regular", "hard", "extreme"]
Category = Literal["timeline", "leaving", "revival", "ending", "san_reward"]


class StrictV2Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, validate_assignment=True, validate_default=True)

    @classmethod
    def model_json_schema(cls, *args: Any, **kwargs: Any) -> dict[str, Any]:
        schema = super().model_json_schema(*args, **kwargs)

        def omit_null(node: Any) -> None:
            if isinstance(node, dict):
                if node.get("default", ...) is None:
                    node.pop("default")
                if "anyOf" in node:
                    options = [option for option in node["anyOf"] if option.get("type") != "null"]
                    if len(options) == 1:
                        node.pop("anyOf")
                        node.update(options[0])
                    else:
                        node["anyOf"] = options
                for child in node.values():
                    omit_null(child)
            elif isinstance(node, list):
                for child in node:
                    omit_null(child)
        omit_null(schema)
        return schema

    @model_validator(mode="before")
    @classmethod
    def reject_null(cls, value: Any) -> Any:
        # Zod optional() accepts omission, not JSON null.
        if isinstance(value, dict) and any(item is None for item in value.values()):
            raise ValueError("omit optional fields instead of supplying null")
        return value


class AnchorRefV2(StrictV2Model):
    passageId: Id
    sourceId: Id
    utf16Start: Offset
    utf16End: Annotated[Offset, Field(gt=0)]
    exactQuote: _string(1, 2_000) | None = None

    @model_validator(mode="after")
    def ordered(self) -> AnchorRefV2:
        if self.utf16Start >= self.utf16End:
            raise ValueError("expected a nonempty UTF-16 span")
        return self


class SourceReferenceV2(StrictV2Model):
    sourceId: Id
    start: Annotated[int, Field(ge=0)]
    end: Annotated[int, Field(ge=0)]
    excerpt: _string(0, 2_000) | None = None

    @model_validator(mode="after")
    def ordered(self) -> SourceReferenceV2:
        if self.end < self.start:
            raise ValueError("end precedes start")
        return self


class HasClue(StrictV2Model):
    kind: Literal["has_clue"]
    clueId: Id


class HoldsItem(StrictV2Model):
    kind: Literal["holds_item"]
    itemId: Id


class AtLocation(StrictV2Model):
    kind: Literal["at_location"]
    locationId: Id


class DayRange(StrictV2Model):
    kind: Literal["day_range"]
    minDay: int | None = None
    maxDay: int | None = None

    @model_validator(mode="after")
    def ordered(self) -> DayRange:
        # JSON integers are decoded as binary64 numbers by the engine. An
        # overflowing or rounded endpoint would change the condition in JS.
        for day in (self.minDay, self.maxDay):
            if day is None:
                continue
            try:
                round_trip = int(float(day))
            except OverflowError as exc:
                raise ValueError("day overflows JavaScript numbers") from exc
            if round_trip != day:
                raise ValueError("day must be representable exactly as a JavaScript number")
        if self.minDay is not None and self.maxDay is not None and self.minDay > self.maxDay:
            raise ValueError("maxDay precedes minDay")
        return self


class Flag(StrictV2Model):
    kind: Literal["flag"]
    key: str
    equals: FlagValue


class QuarantinedRef(StrictV2Model):
    kind: Literal["quarantined_ref"]
    rawRef: str
    reason: str


class AllCondition(StrictV2Model):
    kind: Literal["all"]
    items: Annotated[list["ConditionExprV2"], Field(min_length=1, max_length=16)]


class AnyCondition(StrictV2Model):
    kind: Literal["any"]
    items: Annotated[list["ConditionExprV2"], Field(min_length=1, max_length=16)]


class NotCondition(StrictV2Model):
    kind: Literal["not"]
    item: "ConditionExprV2"


ConditionExprV2 = Annotated[Union[HasClue, HoldsItem, AtLocation, DayRange, Flag,
                                QuarantinedRef, AllCondition, AnyCondition, NotCondition],
                            Field(discriminator="kind")]
for _condition in (AllCondition, AnyCondition, NotCondition):
    _condition.model_rebuild()
CONDITION_ADAPTER = TypeAdapter(ConditionExprV2)


class ConditionalVariantV2(StrictV2Model):
    id: Id
    condition: ConditionExprV2
    publicText: str
    keeperNote: str | None = None
    unlockedClueIds: list[Id]


class LocationBlueprintV2(StrictV2Model):
    id: Id
    trueName: Title
    safePublicName: Title
    aliases: Annotated[list[str], Field(max_length=50)]
    parentLocationId: Id | None = None
    publicFirstImpression: _string(0, 8_000) | None = None
    keeperOverview: _string(0, 100_000)
    conditionalVariants: Annotated[list[ConditionalVariantV2], Field(max_length=32)]
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=100)]


class LocationEdgeBlueprintV2(StrictV2Model):
    id: Id
    fromLocationId: Id
    toLocationId: Id
    kind: Literal["adjacent", "locked_door", "hidden_passage", "stairs", "vertical", "outdoor_route", "conditional", "one_way"]
    bidirectional: bool
    hiddenUntilDiscovered: bool
    locked: bool
    discoveryCheckId: Id | None = None
    unlockItemId: Id | None = None
    publicLabel: _string(0, 160) | None = None
    keeperNote: _string(0, 4_000) | None = None
    anchors: Annotated[list[AnchorRefV2], Field(max_length=50)]


class LocationHolder(StrictV2Model):
    kind: Literal["location"]
    locationId: Id


class NpcHolder(StrictV2Model):
    kind: Literal["npc"]
    npcId: Id


class SceneHolder(StrictV2Model):
    kind: Literal["scene"]
    sceneId: Id


class UnplacedHolder(StrictV2Model):
    kind: Literal["unplaced"]


InitialHolderV2 = Annotated[Union[LocationHolder, NpcHolder, SceneHolder, UnplacedHolder], Field(discriminator="kind")]


class ItemBlueprintV2(StrictV2Model):
    id: Id
    trueName: Title
    publicName: Title
    publicAppearance: _string(0, 8_000)
    keeperTruth: _string(0, 100_000)
    portable: bool
    initialHolder: InitialHolderV2
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=100)]


class DialogueTopicV2(StrictV2Model):
    topic: str
    triggerKeywords: list[str]
    disclosure: Literal["free", "requires_check", "never"]
    checkId: Id | None = None
    responseSummary: str
    revealedClueIds: list[Id]


class StatBlockV2(StrictV2Model):
    characteristics: dict[str, Finite]
    skills: dict[str, Finite]
    hitPoints: Finite | None = None
    sanity: Finite | None = None
    magicPoints: Finite | None = None


class NpcBlueprintV2(StrictV2Model):
    id: Id
    trueName: Title
    safePublicAlias: Title
    aliases: Annotated[list[str], Field(max_length=50)]
    publicAppearance: _string(0, 8_000) | None = None
    role: _string(0, 1_000)
    coreTruthConstraint: _string(0, 20_000)
    roleplayHooks: Annotated[list[_string(1, 1_000)], Field(max_length=50)]
    dialogueTopics: Annotated[list[DialogueTopicV2], Field(max_length=60)]
    statBlock: StatBlockV2 | None = None
    mergeEvidencePassageIds: Annotated[list[Id], Field(max_length=50)]
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=100)]


class PregenCharacterBlueprintV2(StrictV2Model):
    id: Id
    name: _string(1, 160)
    occupation: _string(1, 160)
    characteristics: dict[str, Finite]
    skills: dict[str, Finite]
    initialItemIds: Annotated[list[Id], Field(max_length=32)]
    publicBackstory: _string(0, 16_000)
    secretHook: _string(0, 16_000) | None = None
    anchors: Annotated[list[AnchorRefV2], Field(max_length=50)]


class CheckCarrierV2(StrictV2Model):
    kind: Literal["location", "item", "npc", "scene", "clue", "edge"]
    entityId: Id


class InvolvedEntityV2(StrictV2Model):
    role: Literal["tool_item", "target_location", "target_npc", "target_edge"]
    entityId: Id


class SuccessV2(StrictV2Model):
    narrative: str
    unlockedClueIds: list[Id]
    unlockedEdgeIds: list[Id]
    flagUpdates: dict[str, FlagValue] | None = None


class FailureV2(StrictV2Model):
    narrative: str
    failForwardHint: str | None = None
    consequence: str | None = None

    @model_validator(mode="after")
    def actionable(self) -> FailureV2:
        hollow = r"(?:nothing happens|nothing|none|n/a|nil|no effect|无|无事发生|什么也没发生|没有任何事发生|没有变化|无结果)[.。!！]*"
        if not any(not re.fullmatch(hollow, text, flags=re.IGNORECASE)
                   for value in (self.narrative, self.failForwardHint, self.consequence)
                   if (text := _js_trim(value or ""))):
            raise ValueError("onFailure must provide an actionable narrative, failForwardHint, or consequence")
        return self


class CheckBlueprintV2(StrictV2Model):
    id: Id
    carrier: CheckCarrierV2
    involvedEntities: Annotated[list[InvolvedEntityV2], Field(max_length=12)]
    primarySkill: _string(1, 160)
    alternativeSkills: Annotated[list[str], Field(max_length=12)]
    difficulty: Difficulty
    triggerAction: _string(1, 4_000)
    triggerKeywords: Annotated[list[_string(1, 80)], Field(max_length=32)]
    precondition: ConditionExprV2 | None = None
    onSuccess: SuccessV2
    onFailure: FailureV2
    pushable: bool
    pushConsequence: _string(0, 4_000) | None = None
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=100)]


class DiscoveryPathV2(StrictV2Model):
    id: Id
    method: Literal["automatic", "check", "ask_npc", "combine_clues", "inspect_item"]
    carrierEntityId: Id | None = None
    checkId: Id | None = None
    minSuccessLevel: Difficulty | None = None
    condition: ConditionExprV2 | None = None
    description: str

    @model_validator(mode="after")
    def method_reference(self) -> DiscoveryPathV2:
        required = "checkId" if self.method == "check" else (
            "carrierEntityId" if self.method in {"ask_npc", "inspect_item"} else None)
        if required and getattr(self, required) is None:
            raise ValueError(f'method "{self.method}" requires {required}')
        return self


class ClueBlueprintV2(StrictV2Model):
    id: Id
    title: Title
    publicTitle: Title | None = None
    keeperTruth: _string(1, 100_000)
    publicDraft: _string(0, 100_000)
    draftOrigin: Literal["verbatim_source", "safe_paraphrase", "source_verbatim", "llm_synthesized", "keeper_manual_needed"]
    isCore: bool
    discoveryPaths: Annotated[list[DiscoveryPathV2], Field(min_length=1, max_length=16)]
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=100)]

    @model_validator(mode="after")
    def public_boundary(self) -> ClueBlueprintV2:
        if self.draftOrigin == "keeper_manual_needed" and _js_trim(self.publicDraft):
            raise ValueError("keeper_manual_needed clues must have empty publicDraft")
        if self.publicTitle is not None and _js_trim(self.publicTitle) == _js_trim(self.keeperTruth):
            raise ValueError("publicTitle must not duplicate keeperTruth")
        if (self.publicTitle is None and _js_trim(self.title) == _js_trim(self.keeperTruth)
                and self.draftOrigin != "keeper_manual_needed"):
            raise ValueError("title must not duplicate keeperTruth when publicTitle is omitted")
        return self


class SentinelRuleV2(StrictV2Model):
    id: Id
    category: Category
    title: Title
    summary: _string(1, 500)
    triggerCondition: ConditionExprV2 | None = None
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=32)]


class EndingBlueprintV2(StrictV2Model):
    id: Id
    title: Title
    condition: ConditionExprV2
    publicOutcomeDraft: _string(0, 20_000)
    keeperEpilogueNotes: _string(0, 20_000)
    sanRewardFormula: _string(0, 240) | None = None
    anchors: Annotated[list[AnchorRefV2], Field(min_length=1, max_length=32)]


class ChapterV2(StrictV2Model):
    id: Id
    title: Title
    order: Annotated[int, Field(ge=0)]
    sceneIds: Annotated[list[Id], Field(max_length=500)]
    notes: _string(0, 100_000)


class SceneV2(StrictV2Model):
    id: Id
    name: Title
    description: _string(0, 100_000)
    sourceRefs: Annotated[list[SourceReferenceV2], Field(max_length=100)]
    anchors: Annotated[list[AnchorRefV2], Field(max_length=100)] | None = None
    playerDescription: _string(0, 8_000) | None = None
    synopsis: _string(0, 100_000)
    locationIds: Annotated[list[Id], Field(max_length=100)]
    npcIds: Annotated[list[Id], Field(max_length=200)]
    clueIds: Annotated[list[Id], Field(max_length=200)]
    handoutIds: Annotated[list[Id], Field(max_length=200)]
    itemIds: Annotated[list[Id], Field(max_length=200)] | None = None
    suggestedCheckIds: Annotated[list[Id], Field(max_length=100)]
    keeperNotes: _string(0, 100_000)


class HandoutV2(StrictV2Model):
    id: Id
    name: Title
    description: _string(0, 100_000)
    sourceRefs: Annotated[list[SourceReferenceV2], Field(max_length=100)]
    title: Title
    content: _string(0, 200_000)


class KeeperNoteV2(StrictV2Model):
    id: Id
    title: Title
    content: _string(0, 200_000)
    relatedEntityIds: Annotated[list[Id], Field(max_length=200)]
    sourceRefs: Annotated[list[SourceReferenceV2], Field(max_length=100)]


ROW_MODELS: dict[str, type[StrictV2Model]] = {
    "locations": LocationBlueprintV2, "locationEdges": LocationEdgeBlueprintV2,
    "items": ItemBlueprintV2, "npcs": NpcBlueprintV2,
    "pregenCharacters": PregenCharacterBlueprintV2, "checks": CheckBlueprintV2,
    "clues": ClueBlueprintV2, "sentinelRules": SentinelRuleV2,
    "endings": EndingBlueprintV2, "chapters": ChapterV2, "scenes": SceneV2,
    "handouts": HandoutV2, "keeperNotes": KeeperNoteV2,
}


def _bounded_truth(parts: list[str]) -> str:
    # 拼接与跨窗合并共用 UTF-16 上限，末尾截断不能切开代理对。
    text = "\n\n".join(dict.fromkeys(part.strip() for part in parts if part.strip()))
    return text.encode("utf-16-le")[:40_000].decode("utf-16-le", "ignore").rstrip()


class CandidateRowV2(StrictV2Model):
    @model_validator(mode="before")
    @classmethod
    def normalize_candidate(cls, value: Any) -> Any:
        # 只在两阶段的候选行消化已知模型旁注。未知字段、错误类型和最终蓝图仍严格校验。
        if not isinstance(value, dict):
            return value
        row = value.copy()
        for key in ("comment", "comments", "commentary", "note", "notes", "reason", "reasoning",
                    "rationale", "explanation", "confidence", "confidenceReason", "evidenceNote"):
            if key not in cls.model_fields:
                row.pop(key, None)
        # NPC 秘密只进入主持约束，顺序不受 JSON 键顺序影响。
        if "coreTruthConstraint" in cls.model_fields:
            keys = ("coreTruthConstraint", "keeperTruth", "keeperNotes", "secret")
            if any(key in row for key in keys) and all(isinstance(row.get(k, ""), str) for k in keys):
                row["coreTruthConstraint"] = _bounded_truth([row.pop(k, "") for k in keys])
        return row


# 消歧回复只有票号、结论与引用。模型无权直接提交实体、引用映射或展示文案。
class AdjudicationResolutionV2(StrictV2Model):
    ticketId: Id
    resolution: Literal["same_entity", "distinct_entities", "uncertain"]
    evidencePassageIds: Annotated[list[Id], Field(max_length=12)] = Field(
        default_factory=list,
        description="Cite at least one passage from this ticket for same_entity or distinct_entities.",
    )

    @model_validator(mode="after")
    def require_evidence(self) -> AdjudicationResolutionV2:
        # 缺证据只让本票退回未决，保留同批其他票据的有效裁定。
        if self.resolution != "uncertain" and not self.evidencePassageIds:
            self.resolution = "uncertain"
        return self


class AdjudicationBatchV2(StrictV2Model):
    resolutions: Annotated[list[AdjudicationResolutionV2], Field(max_length=16)]


def _input_model(collection: str, model: type[StrictV2Model]) -> type[StrictV2Model]:
    fields = {name: (field.annotation, deepcopy(field)) for name, field in model.model_fields.items()
              if name not in {"anchors", "sourceRefs"}}
    fields["passageIds"] = (Annotated[list[Id], Field(min_length=1, max_length=100)], ...)
    fields["quote"] = (_string(1, 2_000) | None, None)
    # Rebuilding the fields removes source spans, but must retain row-level
    # invariants (notably the clue's public/private boundary).
    validators = {name: model_validator(mode=decorator.info.mode)(decorator.func)
                  for name, decorator in model.__pydantic_decorators__.model_validators.items()
                  if name != "reject_null"}
    return create_model(f"{model.__name__}Input", __base__=CandidateRowV2,
                        __validators__=validators, **fields)


RawRef = _string(1, 1_000)
_RAW_MODELS: dict[str, type[StrictV2Model]] = {}
_RAW_PENDING: dict[str, type[StrictV2Model]] = {}


def _raw_annotation(annotation: Any) -> Any:
    if annotation == Id:
        return RawRef
    if isinstance(annotation, type) and issubclass(annotation, StrictV2Model):
        raw_name = "Raw" + annotation.__name__
        _RAW_PENDING[raw_name] = annotation
        return ForwardRef(raw_name)
    origin, args = get_origin(annotation), get_args(annotation)
    if origin is Annotated:
        return Annotated[_raw_annotation(args[0]), *args[1:]]
    if origin in (Union, types.UnionType):
        return Union[tuple(_raw_annotation(arg) for arg in args)]
    if origin is list:
        return list[_raw_annotation(args[0])]
    if origin is dict:
        return dict[args[0], _raw_annotation(args[1])]
    return annotation


# Provider references may be local handles or source names, including Chinese.
# All other constraints are identical, and final rows must pass ROW_MODELS.
for _row_model in ROW_MODELS.values():
    _raw_annotation(_row_model)
while set(_RAW_PENDING) - set(_RAW_MODELS):
    for _raw_name in sorted(set(_RAW_PENDING) - set(_RAW_MODELS)):
        _original_model = _RAW_PENDING[_raw_name]
        _raw_fields = {}
        for _field_name, _field in _original_model.model_fields.items():
            _cloned_field = deepcopy(_field)
            _annotation = _raw_annotation(_field.annotation)
            if _field_name == "id" or (_field_name.endswith("Id") and _field_name not in {"passageId", "sourceId"}):
                if _field.annotation is str:
                    _annotation = RawRef
                    _cloned_field.metadata = []
            _raw_fields[_field_name] = (_annotation, _cloned_field)
        _RAW_MODELS[_raw_name] = create_model(_raw_name, __base__=_original_model, **_raw_fields)
for _raw_model in _RAW_MODELS.values():
    _raw_model.model_rebuild(_types_namespace=_RAW_MODELS)

STAGE2_MODELS = {key: _input_model(key, _RAW_MODELS["Raw" + ROW_MODELS[key].__name__])
                 for key in ("checks", "clues", "locationEdges", "sentinelRules", "endings")}


def validate_row(collection: str, row: Any) -> dict[str, Any]:
    return ROW_MODELS[collection].model_validate(row).model_dump(exclude_none=True)


def validate_stage2_input(collection: str, row: Any) -> dict[str, Any]:
    return STAGE2_MODELS[collection].model_validate(row).model_dump(exclude_none=True)


def stage2_input_schema(collection: str) -> dict[str, Any]:
    return STAGE2_MODELS[collection].model_json_schema()


class CandidateEvidenceV2(CandidateRowV2):
    rawId: _string(1, 240) | None = None
    scope: _string(1, 1_000) | None = None
    passageIds: Annotated[list[Id], Field(min_length=1, max_length=100)]
    quote: _string(1, 2_000) | None = None
    sameAs: Annotated[list[_string(1, 1_000)], Field(max_length=50)] = Field(default_factory=list)
    coReferenceEvidencePassageIds: Annotated[list[Id], Field(max_length=50)] = Field(default_factory=list)


def _candidate_model(model: type[StrictV2Model], defaults: dict[str, Any]) -> type[StrictV2Model]:
    fields = {}
    raw_model = _RAW_MODELS["Raw" + model.__name__]
    for name, field in raw_model.model_fields.items():
        if name in {"id", "anchors", "sourceRefs", "mergeEvidencePassageIds"}:
            continue
        cloned = deepcopy(field)
        if name in defaults:
            cloned.default = defaults[name]
        fields[name] = (field.annotation, cloned)
    return create_model(model.__name__.replace("Blueprint", "Candidate"), __base__=CandidateEvidenceV2, **fields)


LocationCandidateV2 = _candidate_model(LocationBlueprintV2, {
    "safePublicName": "未命名地点", "aliases": [], "keeperOverview": "", "conditionalVariants": [],
})
ItemCandidateV2 = _candidate_model(ItemBlueprintV2, {
    "publicName": "未辨认的物品", "publicAppearance": "", "keeperTruth": "", "portable": False,
    "initialHolder": {"kind": "unplaced"},
})
NpcCandidateV2 = _candidate_model(NpcBlueprintV2, {
    "safePublicAlias": "未确认身份的人物", "aliases": [], "role": "", "coreTruthConstraint": "",
    "roleplayHooks": [], "dialogueTopics": [],
})
PregenCharacterCandidateV2 = _candidate_model(PregenCharacterBlueprintV2, {
    "occupation": "未说明", "characteristics": {}, "skills": {}, "initialItemIds": [], "publicBackstory": "",
})
SceneCandidateV2 = _candidate_model(SceneV2, {
    "description": "", "synopsis": "", "locationIds": [], "npcIds": [], "clueIds": [],
    "handoutIds": [], "itemIds": [], "suggestedCheckIds": [], "keeperNotes": "",
})
ChapterCandidateV2 = _candidate_model(ChapterV2, {"order": 0, "sceneIds": [], "notes": ""})

CANDIDATE_MODELS = {
    "locations": LocationCandidateV2, "items": ItemCandidateV2, "npcs": NpcCandidateV2,
    "pregenCharacters": PregenCharacterCandidateV2, "scenes": SceneCandidateV2,
}


class OntologyCandidateBatchV2(StrictV2Model):
    locations: Annotated[list[LocationCandidateV2], Field(max_length=2_000)] = Field(default_factory=list)
    items: Annotated[list[ItemCandidateV2], Field(max_length=5_000)] = Field(default_factory=list)
    npcs: Annotated[list[NpcCandidateV2], Field(max_length=5_000)] = Field(default_factory=list)
    pregenCharacters: list[PregenCharacterCandidateV2] = Field(default_factory=list)
    scenes: Annotated[list[SceneCandidateV2], Field(max_length=2_000)] = Field(default_factory=list)


def _normalized(value: str) -> str:
    return " ".join(unicodedata.normalize("NFC", value).split()).casefold()


def _stable(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(",", ":"))


def _deduplicate_note_parts(parts: list[str]) -> list[str]:
    # 按完整句和分号分句去重；不按逗号拆条件，避免抹去“若……，则……”的适用范围。
    seen: set[str] = set()
    result = []
    for part in parts:
        lines = []
        for line in part.splitlines():
            kept = []
            for clause in re.split(r"(?<=[。！？!?；;])(?=[^。！？!?；;])", line):
                body = clause.strip().rstrip("。！？!?；;")
                key = " ".join(unicodedata.normalize("NFKC", body).split())
                if key and key in seen:
                    continue
                seen.add(key)
                kept.append(clause)
            if kept:
                lines.append("".join(kept))
        text = "\n".join(lines).strip()
        if text:
            result.append(text)
    return result


def _passage_map(passages: Any) -> dict[str, Any]:
    if isinstance(passages, dict):
        return passages
    result = {}
    for passage in passages:
        key = passage.get("passageId") if isinstance(passage, dict) else getattr(passage, "passageId", None)
        if key is not None:
            result[key] = passage
    return result


def merge_world_ontology(batches: Any, passages: Any, *,
                         declared_handles: set[tuple[str, str, str]] | None = None,
                         explicit_links: list[tuple[list[str], list[str]]] | None = None) -> dict[str, Any]:
    """Merge only supported identity claims, independently of batch/row order.

    NPCs, items and pregenerated characters require an exact explicit raw handle
    within one scope, or a sameAs claim with valid passage evidence. Specific
    location names additionally support conservative deterministic identity.
    Ambiguous references are omitted from ``references`` and represented by None
    in ``scopedReferences``.
    """
    passage_map = _passage_map(passages)
    passage_order = {pid: index for index, pid in enumerate(passage_map)}
    if isinstance(batches, (dict, OntologyCandidateBatchV2)):
        batches = [batches]
    rows: list[dict[str, Any]] = []
    quarantine: list[dict[str, Any]] = []
    warnings: list[str] = []
    handles = set(declared_handles or ())
    for batch in batches:
        raw_batch = batch.model_dump(exclude_unset=True) if isinstance(batch, BaseModel) else batch
        if not isinstance(raw_batch, dict):
            quarantine.append({"rawKind": "ontology", "stage": "stage1", "reason": "batch must be an object", "passageIds": []})
            continue
        batch_start = len(rows)
        for collection, model in CANDIDATE_MODELS.items():
            values = raw_batch.get(collection, [])
            if not isinstance(values, list):
                quarantine.append({"rawKind": collection, "stage": "stage1", "reason": "collection must be an array", "passageIds": []})
                continue
            for value in values:
                if isinstance(value, dict) and isinstance(value.get("scope"), str) and isinstance(value.get("rawId"), str):
                    handles.add((collection, value["scope"], value["rawId"]))
                try:
                    candidate = model.model_validate(value)
                    row = candidate.model_dump(exclude_none=True)
                    if any(pid not in passage_map for pid in row["passageIds"]):
                        raise ValueError("unknown evidence passage")
                    if any(pid not in passage_map for pid in row["coReferenceEvidencePassageIds"]):
                        warnings.append(f"找不到「{row.get('trueName', row.get('name', '该条目'))}」的合并依据，已略过这条依据。")
                        row["coReferenceEvidencePassageIds"] = []
                    row["_collection"] = collection
                    row["_provided"] = sorted(candidate.model_fields_set)
                    rows.append(row)
                except (ValueError, TypeError) as exc:
                    raw = value if isinstance(value, dict) else {}
                    entry = {"rawKind": collection, "stage": "stage1", "reason": str(exc),
                             "passageIds": [p for p in raw.get("passageIds", []) if isinstance(p, str)]
                             if isinstance(raw.get("passageIds", []), list) else []}
                    if isinstance(raw.get("rawId"), str):
                        entry["rawId"] = raw["rawId"]
                    quarantine.append(entry)
        # Direct DTO callers may omit scope. Source evidence identifies the
        # window without relying on batch completion order.
        members = rows[batch_start:]
        if any("scope" not in row for row in members):
            pids = sorted({p for row in members for p in row["passageIds"]})
            default_scope = "scope-" + hashlib.sha256(_stable(pids).encode()).hexdigest()[:16]
            for row in members:
                row.setdefault("scope", default_scope)
    # Deduplicate exact repeated candidates before identity decisions.
    rows = [_row for _, _row in sorted({_stable(row): row for row in rows}.items())]
    parents = list(range(len(rows)))
    # 根节点直接持有成员索引，合并与空间巡检均不再反复扫描全体候选。
    group_members = {index: [index] for index in range(len(rows))}
    row_indices = {id(row): index for index, row in enumerate(rows)}
    successful_evidence: dict[int, set[str]] = defaultdict(set)

    def find(index: int) -> int:
        while parents[index] != index:
            parents[index] = parents[parents[index]]
            index = parents[index]
        return index

    def union(left: int, right: int) -> bool:
        a, b = find(left), find(right)
        if a == b:
            return True
        # 每条链接都检查整个传递组；代表行不能遮住父子、楼层或容量冲突。
        left_members = [rows[index] for index in group_members[a]]
        right_members = [rows[index] for index in group_members[b]]
        combined = left_members + right_members
        kind = combined[0]["_collection"]
        if kind in ("locations", "npcs"):
            names = {name(row) for row in combined}
            all_aliases = {alias for row in combined for alias in row.get("aliases", [])}
            alias_count = max(len(all_aliases | (names - {representative})) for representative in names)
            # 名称中有一个作为主名，其余均进入 aliases，按最坏代表行预检。
            variants = {(_stable(value), scope(row)) for row in combined for value in row.get("conditionalVariants", [])}
            topics = {(_stable(value), scope(row)) for row in combined for value in row.get("dialogueTopics", [])}
            over_limit = (alias_count > 50 or len(variants) > 32 or len(topics) > 60
                          or len({hook for row in combined for hook in row.get("roleplayHooks", [])}) > 50
                          or len({pid for row in combined for pid in row["passageIds"]}) > 100
                          or utf16_length("\n\n".join(sorted({row["keeperOverview"] for row in combined
                                                              if row.get("keeperOverview")}))) > 100_000)
            if over_limit:
                warnings.append(f"合并后将超出可保存的上限，已分别保留：{' / '.join(sorted(names))}")
                return False
        if kind == "pregenCharacters":
            if (len({pid for row in combined for pid in row["passageIds"]}) > 50 or
                    len({(scope(row), key) for row in combined for key in row["initialItemIds"]}) > 32):
                warnings.append(f"「{name(combined[0])}」合并后将超出角色卡容量，已分别保留。")
                return False
        if any(not compatible(x, y) for x in left_members for y in right_members):
            return False
        parents[max(a, b)] = min(a, b)
        group_members[min(a, b)].extend(group_members.pop(max(a, b)))
        return True

    def name(row: dict[str, Any]) -> str:
        return row.get("trueName", row.get("name", row.get("title", "")))

    def scope(row: dict[str, Any]) -> str:
        return row.get("scope", "")

    def aliases(row: dict[str, Any]) -> set[str]:
        return {name(row), *row.get("aliases", []), *([row["rawId"]] if row.get("rawId") else [])}

    place_keys: dict[str, str] = {}
    place_levels: dict[str, str] = {}
    place_floors: dict[str, set[str]] = {}

    def place_key(value: str) -> str:
        # 只折叠标点、空白及中文连接字，不删去供膳等实际语义。
        if value not in place_keys:
            place_keys[value] = "".join(char for char in _normalized(value)
                                       if char != "的" and not char.isspace() and not unicodedata.category(char).startswith("P"))
        return place_keys[value]

    def place_level(value: str) -> str:
        # 最内层空间决定层级；「旅馆客厅」仍然是房间而非整栋旅馆。
        value = place_key(value)
        if value in place_levels:
            return place_levels[value]
        for level, pattern in (("room", r"(?:客厅|客廳|大厅|大廳|卧室|臥室|房间|房間|厨房|廚房|书房|書房|储藏室|儲藏室|room|hall|office|study|kitchen)$"),
                               ("floor", r"(?:楼|樓|层|層|floor)$"),
                               ("building", r"(?:公寓|旅馆|旅館|酒店|寄宿舍|住宅|大楼|大樓|house|hotel|building)$")):
            if re.search(pattern, value):
                place_levels[value] = level
                return level
        place_levels[value] = ""
        return ""

    def floor_tokens(value: str) -> set[str]:
        value = place_key(value)
        if value not in place_floors:
            place_floors[value] = set(re.findall(r"(?:地下|地上)?[一二三四五六七八九十百零〇两兩0-9]+(?:楼|樓|层|層)|basement|(?:first|second|third|[0-9]+)(?:st|nd|rd|th)?floor", value))
        return place_floors[value]

    def specific_place(value: str) -> bool:
        key = place_key(value)
        # 泛称可能对应多处独立空间，继续走现有证据/AI 消歧路径。
        generic = {"客厅", "客廳", "大厅", "大廳", "卧室", "臥室", "房间", "房間", "书房", "書房",
                   "厨房", "廚房", "储藏室", "儲藏室", "仓库", "倉庫", "废品站", "廢品站", "公寓", "寄宿公寓",
                   "旅馆", "旅館", "图书馆", "圖書館", "街道", "院子", "车站", "車站", "地下室",
                   "room", "storeroom", "study", "library", "office", "hall", "yard", "house", "hotel", "kitchen"}
        return bool(key and key not in generic and not re.fullmatch(
            r"(?:站点|站點|地点|地點|房间|房間|room|station|place)[0-9]+|(?:地下|地上)?[一二三四五六七八九十0-9]+[楼樓层層]", key))

    def compatible(left: dict[str, Any], right: dict[str, Any]) -> bool:
        if left["_collection"] != right["_collection"]:
            return False
        if left["_collection"] == "locations":
            lp, rp = left.get("parentLocationId"), right.get("parentLocationId")
            # A room and its enclosing building must remain distinct even if a
            # provider mistakenly labels the child as an alias of the building.
            if ((lp and place_key(lp) in {place_key(alias) for alias in aliases(right)})
                    or (rp and place_key(rp) in {place_key(alias) for alias in aliases(left)})):
                return False
            # 同名祖孙合并也会形成父级回路，沿已有局部引用检查所有祖先。
            def has_ancestor(child: dict[str, Any], ancestor: dict[str, Any]) -> bool:
                ancestor_root = find(row_indices[id(ancestor)])
                pending = [child]
                visited: set[int] = set()
                while pending:
                    current = pending.pop()
                    ref = current.get("parentLocationId")
                    if not ref:
                        continue
                    handle = ("locations", scope(current), ref)
                    if handle in handles and handle not in raw_refs:
                        continue
                    targets = (raw_refs.get(handle) or
                               index_by_ref.get(("locations", scope(current), _normalized(ref))) or
                               global_raw_refs.get(("locations", ref)) or
                               global_ref.get(("locations", _normalized(ref)), []))
                    for index in targets:
                        if find(index) == ancestor_root:
                            return True
                        if index not in visited:
                            visited.add(index)
                            pending.append(rows[index])
                return False

            if (lp and has_ancestor(left, right)) or (rp and has_ancestor(right, left)):
                return False
            ll, rl = place_level(name(left)), place_level(name(right))
            if ll and rl and ll != rl:
                return False
            lf, rf = floor_tokens(name(left)), floor_tokens(name(right))
            if lf and rf and lf != rf:
                return False
            if lp and rp and _normalized(lp) != _normalized(rp):
                return False
            if lp and rp and scope(left) != scope(right):
                left_parents = {find(i) for i in index_by_ref.get(("locations", scope(left), _normalized(lp)), [])}
                right_parents = {find(i) for i in index_by_ref.get(("locations", scope(right), _normalized(rp)), [])}
                if not left_parents or not right_parents or left_parents.isdisjoint(right_parents):
                    return False
        return True

    index_by_ref: dict[tuple[str, str, str], list[int]] = defaultdict(list)
    global_ref: dict[tuple[str, str], list[int]] = defaultdict(list)
    raw_refs: dict[tuple[str, str, str], list[int]] = defaultdict(list)
    global_raw_refs: dict[tuple[str, str], list[int]] = defaultdict(list)
    for i, row in enumerate(rows):
        kind = row["_collection"]
        if "rawId" in row:
            raw_refs[kind, scope(row), row["rawId"]].append(i)
            global_raw_refs[kind, row["rawId"]].append(i)
        for alias in aliases(row):
            index_by_ref[kind, scope(row), _normalized(alias)].append(i)
            global_ref[kind, _normalized(alias)].append(i)
    # Only an exact handle establishes identity without explicit co-reference evidence.
    for values in raw_refs.values():
        for i in values[1:]:
            if compatible(rows[values[0]], rows[i]):
                union(values[0], i)

    # 专名或共享专名别名可确定地点身份；句柄和泛称不作为自动合并证据。
    specific_locations: dict[str, list[int]] = defaultdict(list)
    for i, row in enumerate(rows):
        if row["_collection"] == "locations":
            for value in {name(row), *row["aliases"]}:
                if specific_place(value):
                    specific_locations[place_key(value)].append(i)
    for _, candidates in sorted(specific_locations.items()):
        # 同行的多个标点变体只占一个候选，遍历顺序固定以免别名桥依赖哈希顺序。
        values = sorted(set(candidates))
        for pos, left in enumerate(values):
            for right in values[pos + 1:]:
                left_root, right_root = find(left), find(right)
                if left_root == right_root:
                    continue
                # 大小写不同的显式句柄仍有独立身份，名称规则不能覆盖它们。
                members = [rows[index] for root in (left_root, right_root) for index in group_members[root]]
                raw_ids = {row["rawId"] for row in members if row.get("rawId")}
                if len({_normalized(key) for key in raw_ids}) != len(raw_ids):
                    continue
                # 自动规则不能把同一条件编号的不同空间约束相互覆盖。
                conditions: dict[str, set[str]] = defaultdict(set)
                for row in members:
                    for value in row["conditionalVariants"]:
                        conditions[value["id"]].add(_stable(value["condition"]))
                if any(len(values) > 1 for values in conditions.values()):
                    continue
                union(left, right)

    def mention_targets(kind: str, local_scope: str, ref: str, source_index: int) -> list[int]:
        # Explicit handles are case sensitive identities; a matching name or
        # case-folded handle must never steal their references.
        handle = (kind, local_scope, ref)
        if handle in handles and handle not in raw_refs:
            return []
        exact = raw_refs.get(handle) or global_raw_refs.get((kind, ref))
        if exact:
            return exact
        local = index_by_ref.get((kind, local_scope, _normalized(ref)), [])
        other_local = [j for j in local if find(j) != find(source_index)]
        if other_local:
            return other_local
        elsewhere = [j for j in global_ref.get((kind, _normalized(ref)), [])
                     if find(j) != find(source_index)]
        return elsewhere or local

    unsupported_claims = []
    # 记录警告对应的提及集合，后续只撤销被有效裁决完整覆盖的警告。
    claim_warnings: list[tuple[str, list[int]]] = []
    for i, row in enumerate(rows):
        evidence = row["coReferenceEvidencePassageIds"]
        if row["sameAs"] and not evidence:
            warning = f"原文没有说明「{name(row)}」和另一处称呼是否指同一对象，暂时分别保留。"
            for ref in row["sameAs"]:
                targets = mention_targets(row["_collection"], scope(row), ref, i)
                claim_warnings.append((warning, [i, *targets]))
                if targets:
                    unsupported_claims.append((ref, [i, *targets]))
            continue
        for ref in sorted(row["sameAs"]):
            targets = mention_targets(row["_collection"], scope(row), ref, i)
            roots = {find(j) for j in targets}
            if len(roots) == 1:
                linked = [j for j in targets if j != i]
                if not linked:
                    continue
                target = min(linked)
                if compatible(row, rows[target]):
                    if union(i, target):
                        successful_evidence[i].update(evidence)
                        successful_evidence[target].update(evidence)
                else:
                    claim_warnings.append((f"「{name(row)}」与另一处地点的空间层级或所属区域不同，已分别保留。", [i, target]))
            elif targets:
                claim_warnings.append((f"「{name(row)}」可能对应多处记录，暂时分别保留。", [i, *targets]))
            else:
                warnings.append(f"未找到能与「{name(row)}」合并的记录，已保留原条目。")
    # 票据引用第一次确定性合并的稳定 ID，不用可能重复的 rawId 或名称定位目标。
    def identify_groups():
        groups: dict[int, list[dict[str, Any]]] = defaultdict(list)
        for i, row in enumerate(rows):
            groups[find(i)].append(row)
        id_for_root: dict[int, str] = {}
        fingerprints: dict[int, Any] = {}
        roots_by_id: dict[str, list[int]] = defaultdict(list)
        for root, members in sorted(groups.items()):
            kind = members[0]["_collection"]
            # IDs deliberately conceal names. Include sorted identity evidence,
            # never traversal position, provider batch index, or dictionary order.
            fingerprint = sorted({(scope(row), _normalized(name(row)), row.get("parentLocationId", ""),
                                   tuple(sorted(set(row["passageIds"])))) for row in members})
            entity_id = "v2_" + hashlib.sha256(_stable([kind, fingerprint]).encode()).hexdigest()[:32]
            fingerprints[root] = fingerprint
            roots_by_id[entity_id].append(root)
            id_for_root[root] = entity_id
        # Preserve established IDs unless conservative identity decisions leave
        # multiple independent groups with exactly the same legacy fingerprint.
        for colliding_roots in roots_by_id.values():
            if len(colliding_roots) < 2:
                continue
            # 沿用旧的独立句柄身份。仅当容量守卫拆出同一句柄的多组时，才用整行区分。
            discriminators = {
                root: [sorted({row.get("rawId", "") for row in groups[root]}),
                       sorted({_stable(row) for row in groups[root] if "rawId" not in row})]
                for root in colliding_roots
            }
            frequencies: dict[str, int] = defaultdict(int)
            for value in discriminators.values():
                frequencies[_stable(value)] += 1
            for root in colliding_roots:
                members = groups[root]
                kind = members[0]["_collection"]
                discriminator = discriminators[root]
                if frequencies[_stable(discriminator)] > 1:
                    discriminator.append(sorted(_stable(row) for row in members))
                id_for_root[root] = "v2_" + hashlib.sha256(
                    _stable([kind, fingerprints[root], discriminator]).encode()).hexdigest()[:32]
        return groups, id_for_root

    groups, id_for_root = identify_groups()
    warning_targets: dict[str, list[list[str]]] = defaultdict(list)
    for warning, mentions in claim_warnings:
        warnings.append(warning)
        warning_targets[warning].append(sorted({id_for_root[find(i)] for i in mentions}))
    if explicit_links:
        # 仅接受已经检查过传递关系的整组链接。重新检查原始提及，防止代表行掩盖父子冲突。
        roots = {entity_id: root for root, entity_id in id_for_root.items()}
        for ids, proof in explicit_links:
            targets = [roots[key] for key in ids]
            if not proof or not set(proof).issubset(passage_map):
                raise ValueError("invalid adjudication evidence")
            for pos, left in enumerate(targets):
                for right in targets[pos + 1:]:
                    if any(not compatible(a, b) for a in groups[left] for b in groups[right]):
                        raise ValueError("incompatible adjudication targets")
            for target in targets[1:]:
                if not union(targets[0], target):
                    raise ValueError("incompatible adjudication targets or merged field limits")
            successful_evidence[targets[0]].update(proof)
        groups, id_for_root = identify_groups()
    evidence_by_root: dict[int, set[str]] = defaultdict(set)
    for i, evidence in successful_evidence.items():
        evidence_by_root[find(i)].update(evidence)
    result: dict[str, Any] = {key: [] for key in CANDIDATE_MODELS}
    result["_claimWarnings"] = dict(warning_targets)
    if explicit_links:
        result["_remappedIds"] = {key: id_for_root[find(root)] for key, root in roots.items()}
    local_targets: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    global_targets: dict[tuple[str, str], set[str]] = defaultdict(set)
    for i, row in enumerate(rows):
        for alias in aliases(row):
            local_targets[row["_collection"], scope(row), _normalized(alias)].add(id_for_root[find(i)])
            global_targets[row["_collection"], _normalized(alias)].add(id_for_root[find(i)])

    unresolved_handles = {(kind, local_scope, key) for kind, local_scope, key in handles
                          if (kind, local_scope, key) not in raw_refs}
    unavailable_global = {(kind, _normalized(key)) for kind, _, key in unresolved_handles}
    ref_kinds = {"parentLocationId": "locations", "locationId": "locations", "locationIds": "locations",
                 "itemId": "items", "itemIds": "items", "initialItemIds": "items", "npcId": "npcs",
                 "npcIds": "npcs", "sceneId": "scenes", "sceneIds": "scenes"}

    def resolve_fields(value: Any, local_scope: str, field: str = "") -> Any:
        expected = ref_kinds.get(field)
        if expected and isinstance(value, str):
            handle = (expected, local_scope, value)
            if handle in handles and handle not in raw_refs:
                return value
            exact = raw_refs.get((expected, local_scope, value), [])
            targets = ({id_for_root[find(i)] for i in exact} if exact else
                       local_targets.get((expected, local_scope, _normalized(value)), set()))
            if not targets and (expected, _normalized(value)) not in unavailable_global:
                exact = global_raw_refs.get((expected, value), [])
                targets = ({id_for_root[find(i)] for i in exact} if exact else
                           global_targets.get((expected, _normalized(value)), set()))
            return next(iter(targets)) if len(targets) == 1 else value
        if isinstance(value, dict):
            return {key: resolve_fields(child, local_scope, key) for key, child in value.items()}
        if isinstance(value, list):
            return [resolve_fields(child, local_scope, field) for child in value]
        return value

    for root, original_members in sorted(groups.items()):
        kind = original_members[0]["_collection"]
        entity_id = id_for_root[root]
        members = [resolve_fields(row, scope(row)) for row in original_members]
        # Richer rows win deterministic scalar conflicts. Arrays are unioned.
        ranked = sorted(members, key=lambda row: (-len(_stable(row)), _stable(row)))
        emitted = deepcopy(ranked[0])
        scopes_by_field: dict[str, list[str]] = {}
        for key in ("rawId", "sameAs", "coReferenceEvidencePassageIds", "quote", "_collection", "_provided"):
            emitted.pop(key, None)
        # A default on the representative mention cannot erase an explicit
        # public description, private hook or holder from another mention.
        for key in ("safePublicName", "publicName", "publicAppearance",
                    "publicFirstImpression", "parentLocationId",
                    "occupation", "playerDescription", "portable", "initialHolder"):
            for member in ranked:
                if key in member["_provided"]:
                    emitted[key] = member[key]
                    # 代表行可能没有提供父地点或持有者，保留实际提供该引用的窗口。
                    if key in ("parentLocationId", "initialHolder"):
                        scopes_by_field[key] = [scope(member)]
                    break
        if kind == "pregenCharacters":
            # 多窗卡片按来源顺序补齐叙述；公开与私密各自去重，空字段不能抹去已有内容。
            ordered_members = sorted(members, key=lambda r: min(passage_order[p] for p in r["passageIds"]))
            for key in ("publicBackstory", "secretHook"):
                parts = dict.fromkeys(r[key].strip() for r in ordered_members if r.get(key))
                if parts:
                    text = "\n\n".join(parts)
                    if utf16_length(text) > 16_000:
                        warnings.append(f"「{name(emitted)}」的角色资料过长，完整内容请查阅原文。")
                    emitted[key] = text.encode("utf-16-le")[:32_000].decode("utf-16-le", "ignore").rstrip()
        if kind == "npcs":
            # Public identity follows the first documented appearance, even
            # when a later mention contains a richer description or true name.
            first_mention = min(members, key=lambda row: (
                min(passage_order[pid] for pid in row["passageIds"]),
                "safePublicAlias" not in row["_provided"], _stable(row)))
            emitted["safePublicAlias"] = first_mention["safePublicAlias"]
        emitted["id"] = entity_id
        emitted["scope"] = scope(ranked[0])
        passage_ids = {pid for row in members for pid in row["passageIds"]}
        if kind == "items":
            passage_ids.update(evidence_by_root[root])
        emitted["passageIds"] = sorted(
            passage_ids, key=passage_order.__getitem__ if kind == "scenes" else None)
        # 保留每次提及自己的引用集合，合并后仍按原来的全部段落判断引文唯一性。
        emitted["evidenceQuotes"] = [{"passageIds": row["passageIds"], "quote": row["quote"]}
                                     for row in members if row.get("quote")]
        for key in ("aliases", "roleplayHooks", "sceneIds", "mergeEvidencePassageIds"):
            if any(key in row for row in members):
                emitted[key] = sorted({value for row in members for value in row.get(key, [])})
        # 子项的局部句柄只能在其来源窗口内消解。同名句柄不能在解析前按字符串去重。
        for key in ("conditionalVariants", "dialogueTopics", "clueIds", "suggestedCheckIds",
                    "handoutIds", "locationIds", "npcIds", "itemIds", "initialItemIds"):
            if key in emitted:
                scoped_values = {(_stable(value), scope(row)): value
                                 for row in members for value in row.get(key, [])}
                ordered = sorted(scoped_values)
                emitted[key] = [scoped_values[pair] for pair in ordered]
                scopes_by_field[key] = [local_scope for _, local_scope in ordered]
        emitted["_subScopes"] = scopes_by_field
        if "aliases" in emitted:
            emitted["aliases"] = sorted(set(emitted["aliases"]) | {name(row) for row in members if name(row) != name(emitted)})
        if kind == "npcs":
            emitted["mergeEvidencePassageIds"] = sorted(evidence_by_root[root])
        for key in ("characteristics", "skills"):
            if key in emitted:
                emitted[key] = {attribute: value for row in reversed(ranked)
                                for attribute, value in row.get(key, {}).items()}
                if kind == "pregenCharacters":
                    # 两份读数矛盾时，不靠候选长短替玩家决定正式属性或技能。
                    conflicts = {attribute for row in ranked for attribute, value in row[key].items()
                                 if emitted[key][attribute] != value}
                    if conflicts:
                        for attribute in conflicts:
                            emitted[key].pop(attribute)
                        warnings.append(f"「{name(emitted)}」的{'、'.join(sorted(conflicts))}有不同读数，已留空供核对。")
        if any("statBlock" in row for row in members):
            emitted["statBlock"] = {key: value for row in reversed(ranked)
                                    for key, value in row.get("statBlock", {}).items()}
            for key in ("characteristics", "skills"):
                emitted["statBlock"][key] = {attribute: value for row in reversed(ranked)
                    for attribute, value in row.get("statBlock", {}).get(key, {}).items()}
        if kind == "items" and len({_stable(row["initialHolder"]) for row in members
                                    if "initialHolder" in row["_provided"]}) > 1:
            emitted["initialHolder"] = {"kind": "unplaced"}
            # 冲突时保持真实的未安置状态，并把复核入口指向来源页。
            pages = set()
            for pid in passage_ids:
                passage = passage_map[pid]
                page = passage.get("pageNumber") if isinstance(passage, dict) else getattr(passage, "pageNumber", None)
                if isinstance(page, int) and not isinstance(page, bool):
                    pages.add(page)
            source_hint = ("第 " + "、".join(map(str, sorted(pages))) + " 页" if pages else
                           "来源第 " + "、".join(str(passage_order[pid] + 1) for pid in sorted(passage_ids, key=passage_order.__getitem__)) + " 段")
            warnings.append(f"{source_hint}对《{name(emitted)}》的初始持有人或摆放位置说法不同，已暂时留空，带团时可自行指定。")
        for key in ("keeperOverview", "keeperTruth", "coreTruthConstraint", "role", "description", "synopsis", "keeperNotes", "notes"):
            if key in emitted:
                parts = sorted({row[key] for row in members if row.get(key)})
                if kind in ("locations", "npcs"):
                    parts = _deduplicate_note_parts(parts)
                if key == "coreTruthConstraint":
                    emitted[key] = _bounded_truth(parts)
                elif key == "role":
                    # 多次有效提及的身份描述也可能共同超出单行协议上限。
                    emitted[key] = "\n\n".join(parts).encode("utf-16-le")[:2_000].decode("utf-16-le", "ignore").rstrip()
                else:
                    emitted[key] = "\n\n".join(parts)
        result[kind].append(emitted)
    scoped: dict[tuple[str, str], set[str]] = defaultdict(set)
    refs: dict[str, set[str]] = defaultdict(set)
    # 类型属于引用身份的一部分，预设卡和 NPC 即使同名也各自唯一。
    typed_scoped: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    typed_refs: dict[tuple[str, str], set[str]] = defaultdict(set)
    named_passages: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    named_refs: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    global_named: dict[tuple[str, str], set[str]] = defaultdict(set)
    global_passages: dict[tuple[str, str], set[str]] = defaultdict(set)
    named_spellings: dict[tuple[str, str], set[str]] = defaultdict(set)
    scoped_handles: dict[tuple[str, str], set[str]] = defaultdict(set)
    global_handles: dict[str, set[str]] = defaultdict(set)
    typed_scoped_handles: dict[tuple[str, str, str], set[str]] = defaultdict(set)
    typed_global_handles: dict[tuple[str, str], set[str]] = defaultdict(set)
    for i, row in enumerate(rows):
        target = id_for_root[find(i)]
        kind = row["_collection"]
        if "rawId" in row:
            scoped_handles[scope(row), row["rawId"]].add(target)
            global_handles[row["rawId"]].add(target)
            typed_scoped_handles[kind, scope(row), row["rawId"]].add(target)
            typed_global_handles[kind, row["rawId"]].add(target)
        for alias in aliases(row):
            scoped[scope(row), alias].add(target)
            refs[alias].add(target)
            typed_scoped[kind, scope(row), alias].add(target)
            typed_refs[kind, alias].add(target)
            if alias == name(row) or alias in row.get("aliases", []):
                normalized = _normalized(alias)
                named_refs[kind, scope(row), normalized].add(target)
                global_named[kind, normalized].add(target)
                global_passages[kind, normalized].update(row["passageIds"])
                named_passages[kind, scope(row), normalized].update(row["passageIds"])
                named_spellings[kind, normalized].add(alias)
        refs[target].add(target)
        scoped[scope(row), target].add(target)
        typed_refs[kind, target].add(target)
        typed_scoped[kind, scope(row), target].add(target)
    # Every spelling of a shared normalized name is ambiguous. Exact raw
    # handles are installed last so they continue to identify individual rows.
    for (kind, local_scope, normalized), targets in named_refs.items():
        for spelling in named_spellings[kind, normalized]:
            if (local_scope, spelling) in scoped:
                scoped[local_scope, spelling].update(targets)
            if (kind, local_scope, spelling) in typed_scoped:
                typed_scoped[kind, local_scope, spelling].update(targets)
    for (kind, normalized), targets in global_named.items():
        for spelling in named_spellings[kind, normalized]:
            refs[spelling].update(targets)
            typed_refs[kind, spelling].update(targets)
    # 旧无类型接口继续维持跨类型名称折叠，避免旧调用者把重名误当唯一。
    legacy_names: dict[str, set[str]] = defaultdict(set)
    legacy_spellings: dict[str, set[str]] = defaultdict(set)
    legacy_local: dict[tuple[str, str], set[str]] = defaultdict(set)
    for (kind, normalized), targets in global_named.items():
        legacy_names[normalized].update(targets)
        legacy_spellings[normalized].update(named_spellings[kind, normalized])
    for (_, local_scope, normalized), targets in named_refs.items():
        legacy_local[local_scope, normalized].update(targets)
    for (local_scope, normalized), targets in legacy_local.items():
        for spelling in legacy_spellings[normalized]:
            if (local_scope, spelling) in scoped:
                scoped[local_scope, spelling].update(targets)
    for normalized, targets in legacy_names.items():
        for spelling in legacy_spellings[normalized]:
            refs[spelling].update(targets)
    refs.update(global_handles)
    scoped.update(scoped_handles)
    typed_refs.update(typed_global_handles)
    typed_scoped.update(typed_scoped_handles)
    result["references"] = {key: next(iter(values)) for key, values in sorted(refs.items()) if len(values) == 1}
    result["scopedReferences"] = {key: next(iter(values)) if len(values) == 1 else None
                                  for key, values in sorted(scoped.items())}
    result["typedReferences"] = {key: next(iter(values)) if len(values) == 1 else None
                                 for key, values in sorted(typed_refs.items())}
    result["typedScopedReferences"] = {key: next(iter(values)) if len(values) == 1 else None
                                       for key, values in sorted(typed_scoped.items())}
    # A rejected local mention still claims its handle. Otherwise a later
    # check could silently bind to an unrelated namesake in another chapter.
    for kind, local_scope, key in unresolved_handles:
        result["typedScopedReferences"][kind, local_scope, key] = None
        if (kind, key) not in typed_global_handles:
            result["typedReferences"][kind, key] = None
        if (local_scope, key) not in scoped_handles:
            result["scopedReferences"][local_scope, key] = None
        if key not in global_handles:
            result["references"].pop(key, None)
    ambiguous = []
    for ref, mentions in unsupported_claims:
        ids = sorted({id_for_root[find(i)] for i in mentions})
        if len(ids) > 1:
            ambiguous.append({"alias": ref, "candidateEntityIds": ids, "passageIds":
                              sorted({pid for i in mentions for pid in rows[i]["passageIds"]})})
    for (kind, local_scope, alias), values in sorted(named_refs.items()):
        if len(values) > 1:
            ambiguous.append({"alias": min(named_spellings[kind, alias]), "candidateEntityIds": sorted(values), "scope": local_scope,
                              "passageIds": sorted(named_passages[kind, local_scope, alias])})
    local_ambiguities = {(_normalized(entry["alias"]), tuple(entry["candidateEntityIds"]))
                         for entry in ambiguous}
    for (kind, alias), named_ids in sorted(global_named.items()):
        if len(named_ids) > 1 and (alias, tuple(sorted(named_ids))) not in local_ambiguities:
            ambiguous.append({"alias": min(named_spellings[kind, alias]), "candidateEntityIds": sorted(named_ids), "passageIds": sorted(global_passages[kind, alias])})
    # A surname plus a designation is only a review hint, never identity proof.
    # Do not turn ordinary people with the same surname into a complete graph.
    designation = re.compile(r"^([\u3400-\u9fff]{1,2})(?:老板|店主|掌柜|医生|医师|警官|警察|先生|女士|太太|教授|老师|主任)$")
    people: dict[str, list[tuple[int, dict[str, Any]]]] = defaultdict(list)
    roles: list[tuple[int, dict[str, Any], str]] = []
    for root, members in groups.items():
        if members[0]["_collection"] != "npcs":
            continue
        for row in members:
            role_match = designation.fullmatch(name(row))
            if role_match:
                roles.append((root, row, role_match.group(1)))
            elif re.fullmatch(r"[\u3400-\u9fff]{2,4}", name(row)):
                people[name(row)[0]].append((root, row))
                if len(name(row)) >= 3:
                    people[name(row)[:2]].append((root, row))
    suspected: set[tuple[str, str]] = set()
    for left_root, left, surname in roles:
        for right_root, right in people.get(surname, []):
            ids = tuple(sorted([id_for_root[left_root], id_for_root[right_root]]))
            if left_root == right_root or ids in suspected:
                continue
            suspected.add(ids)
            entry = {"alias": " / ".join(sorted([name(left), name(right)])), "candidateEntityIds": list(ids),
                     "passageIds": sorted(set(left["passageIds"] + right["passageIds"]))}
            if scope(left) == scope(right):
                entry["scope"] = scope(left)
            ambiguous.append(entry)
    result["ambiguousAliases"] = [entry for _, entry in sorted({_stable(entry): entry for entry in ambiguous}.items())]
    result["warnings"] = sorted(set(warnings))
    result["quarantinedItems"] = sorted(quarantine, key=_stable)
    for key in CANDIDATE_MODELS:
        if key == "scenes":
            result[key].sort(key=lambda row: (passage_order[row["passageIds"][0]], row["id"]))
        else:
            result[key].sort(key=lambda row: row["id"])
    return result
