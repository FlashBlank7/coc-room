import { z } from "zod";

import { entityIdSchema } from "./common.js";
import { moduleExtensionsSchema } from "./module-extensions.js";
import {
  keeperGuideSchema,
  moduleChapterSchema,
  moduleHandoutSchema,
  moduleKeeperNoteSchema,
  moduleMetadataSchema,
  moduleSceneSchema,
} from "./module.js";

const id = entityIdSchema;
const title = z.string().min(1).max(240);
const digest = z.string().length(64).regex(/^[0-9a-f]+$/i);
const offset = z.number().int().nonnegative().safe();
const difficulty = z.enum(["regular", "hard", "extreme"]);
const sentinelCategory = z.enum(["timeline", "leaving", "revival", "ending", "san_reward"]);

export const moduleSourceDocV2Schema = z.object({
  id,
  name: title,
  mediaType: z.enum(["text/plain", "text/markdown", "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]),
  fileSha256: digest,
  normalizedTextSha256: digest,
  utf16Length: offset,
}).strict();

const spanFields = {
  passageId: id,
  sourceId: id,
  utf16Start: offset,
  utf16End: offset.positive(),
};
function orderedSpan(span: { utf16Start: number; utf16End: number }, ctx: z.RefinementCtx) {
  if (span.utf16Start >= span.utf16End) {
    ctx.addIssue({ code: "custom", path: ["utf16End"], message: "expected a nonempty UTF-16 span" });
  }
}

export const passageBlockV2Schema = z.object({
  ...spanFields,
  pageNumber: z.number().int().positive().optional(),
  headingPath: z.array(title).max(16),
  kind: z.enum(["heading", "prose", "narrative", "read_aloud", "keeper_note", "keeper_box",
    "stat_block", "handout", "handout_text", "table"]),
  extractionOrigin: z.enum(["digital_text", "ocr_or_vision", "table_structured"]).default("digital_text"),
  layoutWarnings: z.array(z.enum(["column_interleave_risk", "table_header_uncertain", "low_text_scan"])).max(8),
  sentinelTags: z.array(sentinelCategory).max(5),
}).strict().superRefine(orderedSpan);

export const anchorRefV2Schema = z.object({
  ...spanFields,
  exactQuote: z.string().min(1).max(2_000).optional(),
}).strict().superRefine(orderedSpan);

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function validateUtf16SpanInText(
  text: string, utf16Start: number, utf16End: number, exactQuote?: string,
): { ok: boolean; reason?: string } {
  if (!Number.isInteger(utf16Start) || !Number.isInteger(utf16End)
      || utf16Start < 0 || utf16Start >= utf16End || utf16End > text.length) {
    return { ok: false, reason: "expected a nonempty integer span within the source text" };
  }
  const splitsPair = (boundary: number) => {
    const before = text.charCodeAt(boundary - 1);
    const after = text.charCodeAt(boundary);
    return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  };
  if (splitsPair(utf16Start) || splitsPair(utf16End)) {
    return { ok: false, reason: "span splits a UTF-16 surrogate pair" };
  }
  if (exactQuote !== undefined && text.slice(utf16Start, utf16End).normalize("NFC") !== exactQuote.normalize("NFC")) {
    return { ok: false, reason: "quote does not match the source span" };
  }
  return { ok: true };
}

const flagValue = z.union([z.boolean(), z.number().finite(), z.string()]);
const conditionLeaves = [
  z.object({ kind: z.literal("has_clue"), clueId: id }).strict(),
  z.object({ kind: z.literal("holds_item"), itemId: id }).strict(),
  z.object({ kind: z.literal("at_location"), locationId: id }).strict(),
  z.object({ kind: z.literal("day_range"), minDay: z.number().int().optional(), maxDay: z.number().int().optional() }).strict(),
  z.object({ kind: z.literal("flag"), key: z.string(), equals: flagValue }).strict(),
  z.object({ kind: z.literal("quarantined_ref"), rawRef: z.string(), reason: z.string() }).strict(),
] as const;

export type ModuleConditionExprV2 =
  | z.infer<(typeof conditionLeaves)[number]>
  | { kind: "all"; items: ModuleConditionExprV2[] }
  | { kind: "any"; items: ModuleConditionExprV2[] }
  | { kind: "not"; item: ModuleConditionExprV2 };

export const moduleConditionExprV2Schema: z.ZodType<ModuleConditionExprV2> = z.lazy(() => conditionSchema);
const children = z.array(moduleConditionExprV2Schema).min(1).max(16);
const conditionSchema = z.discriminatedUnion("kind", [
  ...conditionLeaves,
  z.object({ kind: z.literal("all"), items: children }).strict(),
  z.object({ kind: z.literal("any"), items: children }).strict(),
  z.object({ kind: z.literal("not"), item: moduleConditionExprV2Schema }).strict(),
]).superRefine((condition, ctx) => {
  if (condition.kind === "day_range" && condition.minDay !== undefined
      && condition.maxDay !== undefined && condition.minDay > condition.maxDay) {
    ctx.addIssue({ code: "custom", path: ["maxDay"], message: "maxDay precedes minDay" });
  }
});

export interface ModuleConditionFactsV2 {
  clueIds: ReadonlySet<string>;
  heldItemIds: ReadonlySet<string>;
  locationIds: ReadonlySet<string>;
  day: number;
  flags: Readonly<Record<string, boolean | number | string>>;
  validEntityIds?: ReadonlySet<string>;
}
export type ModuleConditionResultV2 = "true" | "false" | "unknown";

export function evaluateModuleConditionTriState(
  expr: ModuleConditionExprV2, facts: ModuleConditionFactsV2,
): ModuleConditionResultV2 {
  const membership = (key: string, present: ReadonlySet<string>) => {
    if (facts.validEntityIds && !facts.validEntityIds.has(key)) return "unknown";
    return present.has(key) ? "true" : "false";
  };
  switch (expr.kind) {
    case "has_clue": return membership(expr.clueId, facts.clueIds);
    case "holds_item": return membership(expr.itemId, facts.heldItemIds);
    case "at_location": return membership(expr.locationId, facts.locationIds);
    case "quarantined_ref": return "unknown";
    case "day_range":
      return (expr.minDay === undefined || facts.day >= expr.minDay)
        && (expr.maxDay === undefined || facts.day <= expr.maxDay) ? "true" : "false";
    case "flag":
      return Object.hasOwn(facts.flags, expr.key) && facts.flags[expr.key] === expr.equals ? "true" : "false";
    case "not": {
      const value = evaluateModuleConditionTriState(expr.item, facts);
      if (value === "unknown") return value;
      return value === "true" ? "false" : "true";
    }
    case "all":
    case "any": {
      const decisive = expr.kind === "all" ? "false" : "true";
      let result: ModuleConditionResultV2 = expr.kind === "all" ? "true" : "false";
      for (const child of expr.items) {
        const value = evaluateModuleConditionTriState(child, facts);
        if (value === decisive) return decisive;
        if (value === "unknown") result = value;
      }
      return result;
    }
  }
}

const anchors = z.array(anchorRefV2Schema);
const evidence = anchors.min(1).max(100);
// Keep the V1 schema lookup lazy: module.ts imports this module as well.
export const moduleSceneV2Schema = z.lazy(() => moduleSceneSchema.extend({
  anchors: anchors.max(100).optional(),
}).strict());
export type ModuleSceneV2 = z.infer<typeof moduleSceneV2Schema>;

const ids = z.array(id);
const aliases = z.array(z.string()).max(50);
const stats = z.record(z.number().finite());
export const locationBlueprintV2Schema = z.object({
  id,
  trueName: title,
  safePublicName: title,
  aliases,
  parentLocationId: id.optional(),
  publicFirstImpression: z.string().max(8_000).optional(),
  keeperOverview: z.string().max(100_000),
  conditionalVariants: z.array(z.object({
    id, condition: moduleConditionExprV2Schema, publicText: z.string(),
    keeperNote: z.string().optional(), unlockedClueIds: ids,
  }).strict()).max(32),
  anchors: evidence,
}).strict();

export const locationEdgeBlueprintV2Schema = z.object({
  id, fromLocationId: id, toLocationId: id,
  kind: z.enum(["adjacent", "locked_door", "hidden_passage", "stairs", "vertical", "outdoor_route",
    "conditional", "one_way"]),
  bidirectional: z.boolean(),
  hiddenUntilDiscovered: z.boolean(),
  locked: z.boolean(),
  discoveryCheckId: id.optional(),
  unlockItemId: id.optional(),
  publicLabel: z.string().max(160).optional(),
  keeperNote: z.string().max(4_000).optional(),
  anchors: anchors.max(50),
}).strict();

export const itemBlueprintV2Schema = z.object({
  id,
  trueName: title,
  publicName: title,
  publicAppearance: z.string().max(8_000),
  keeperTruth: z.string().max(100_000),
  portable: z.boolean(),
  initialHolder: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("location"), locationId: id }).strict(),
    z.object({ kind: z.literal("npc"), npcId: id }).strict(),
    z.object({ kind: z.literal("scene"), sceneId: id }).strict(),
    z.object({ kind: z.literal("unplaced") }).strict(),
  ]),
  anchors: evidence,
}).strict();

export const npcBlueprintV2Schema = z.object({
  id, trueName: title, safePublicAlias: title, aliases,
  publicAppearance: z.string().max(8_000).optional(),
  role: z.string().max(1_000),
  coreTruthConstraint: z.string().max(20_000),
  roleplayHooks: z.array(z.string().min(1).max(1_000)).max(50),
  dialogueTopics: z.array(z.object({
    topic: z.string(), triggerKeywords: z.array(z.string()),
    disclosure: z.enum(["free", "requires_check", "never"]), checkId: id.optional(),
    responseSummary: z.string(), revealedClueIds: ids,
  }).strict()).max(60),
  statBlock: z.object({
    characteristics: stats, skills: stats,
    hitPoints: z.number().finite().optional(), sanity: z.number().finite().optional(),
    magicPoints: z.number().finite().optional(),
  }).strict().optional(),
  mergeEvidencePassageIds: ids.max(50),
  anchors: evidence,
}).strict();

export const pregenCharacterBlueprintV2Schema = z.object({
  id, name: z.string().min(1).max(160), occupation: z.string().min(1).max(160),
  characteristics: stats, skills: stats, initialItemIds: ids.max(32),
  publicBackstory: z.string().max(16_000), secretHook: z.string().max(16_000).optional(),
  anchors: anchors.max(50),
}).strict();

export const checkBlueprintV2Schema = z.object({
  id,
  carrier: z.object({ kind: z.enum(["location", "item", "npc", "scene", "clue", "edge"]), entityId: id }).strict(),
  involvedEntities: z.array(z.object({
    role: z.enum(["tool_item", "target_location", "target_npc", "target_edge"]), entityId: id,
  }).strict()).max(12),
  primarySkill: z.string().min(1).max(160), alternativeSkills: z.array(z.string()).max(12),
  difficulty, triggerAction: z.string().min(1).max(4_000),
  triggerKeywords: z.array(z.string().min(1).max(80)).max(32),
  precondition: moduleConditionExprV2Schema.optional(),
  onSuccess: z.object({
    narrative: z.string(), unlockedClueIds: ids, unlockedEdgeIds: ids,
    flagUpdates: z.record(flagValue).optional(),
  }).strict(),
  onFailure: z.object({
    narrative: z.string(), failForwardHint: z.string().optional(), consequence: z.string().optional(),
  }).strict(),
  pushable: z.boolean(), pushConsequence: z.string().max(4_000).optional(),
  anchors: evidence,
}).strict().superRefine((check, ctx) => {
  const hollowFailure = /^(nothing happens|nothing|none|n\/a|nil|no effect|无|无事发生|什么也没发生|没有任何事发生|没有变化|无结果)[.。!！]*$/iu;
  const hasActionableFailure = [check.onFailure.narrative, check.onFailure.failForwardHint, check.onFailure.consequence]
    .some(value => {
      const text = value?.trim() ?? "";
      return text.length > 0 && !hollowFailure.test(text);
    });
  if (!hasActionableFailure) {
    ctx.addIssue({
      code: "custom", path: ["onFailure", "narrative"],
      message: "onFailure must provide an actionable narrative, failForwardHint, or consequence",
    });
  }
});

export const clueBlueprintV2Schema = z.object({
  id, title, publicTitle: title.optional(),
  keeperTruth: z.string().min(1).max(100_000), publicDraft: z.string().max(100_000),
  draftOrigin: z.enum(["verbatim_source", "safe_paraphrase", "source_verbatim", "llm_synthesized", "keeper_manual_needed"]),
  isCore: z.boolean(),
  discoveryPaths: z.array(z.object({
    id, method: z.enum(["automatic", "check", "ask_npc", "combine_clues", "inspect_item"]),
    carrierEntityId: id.optional(), checkId: id.optional(), minSuccessLevel: difficulty.optional(),
    condition: moduleConditionExprV2Schema.optional(), description: z.string(),
  }).strict().superRefine((discovery, ctx) => {
    const requiredField = discovery.method === "check" ? "checkId"
      : discovery.method === "ask_npc" || discovery.method === "inspect_item" ? "carrierEntityId" : undefined;
    if (requiredField && discovery[requiredField] === undefined) {
      ctx.addIssue({
        code: "custom", path: [requiredField], message: `method "${discovery.method}" requires ${requiredField}`,
      });
    }
  })).min(1).max(16),
  anchors: evidence,
}).strict().superRefine((clue, ctx) => {
  if (clue.draftOrigin === "keeper_manual_needed" && clue.publicDraft.trim()) {
    ctx.addIssue({
      code: "custom", path: ["publicDraft"], message: "keeper_manual_needed clues must have empty publicDraft",
    });
  }
  if (clue.publicTitle !== undefined && clue.publicTitle.trim() === clue.keeperTruth.trim()) {
    ctx.addIssue({ code: "custom", path: ["publicTitle"], message: "publicTitle must not duplicate keeperTruth" });
  }
  if (clue.publicTitle === undefined && clue.title.trim() === clue.keeperTruth.trim()
      && clue.draftOrigin !== "keeper_manual_needed") {
    ctx.addIssue({
      code: "custom", path: ["title"], message: "title must not duplicate keeperTruth when publicTitle is omitted",
    });
  }
});

export const sentinelRuleV2Schema = z.object({
  id, category: sentinelCategory, title, summary: z.string().min(1).max(500),
  triggerCondition: moduleConditionExprV2Schema.optional(), anchors: anchors.min(1).max(32),
}).strict();

export const endingBlueprintV2Schema = z.object({
  id, title, condition: moduleConditionExprV2Schema, publicOutcomeDraft: z.string().max(20_000),
  keeperEpilogueNotes: z.string().max(20_000), sanRewardFormula: z.string().max(240).optional(),
  anchors: anchors.min(1).max(32),
}).strict();

export const diagnosticsQuarantineV2Schema = z.object({
  quarantinedItems: z.array(z.object({
    rawKind: z.string(), rawId: z.string().optional(), stage: z.string(), reason: z.string(),
    passageIds: z.array(z.string()),
  }).strict()).max(1_000),
  ambiguousAliases: z.array(z.object({
    alias: z.string(), candidateEntityIds: z.array(z.string()), scope: z.string().optional(),
    passageIds: z.array(z.string()),
  }).strict()).max(500),
  warnings: z.array(z.string()).max(1_000),
}).strict();

export type ModuleSourceDocV2 = z.infer<typeof moduleSourceDocV2Schema>;
export type PassageBlockV2 = z.infer<typeof passageBlockV2Schema>;
export type AnchorRefV2 = z.infer<typeof anchorRefV2Schema>;
export type LocationBlueprintV2 = z.infer<typeof locationBlueprintV2Schema>;
export type LocationEdgeBlueprintV2 = z.infer<typeof locationEdgeBlueprintV2Schema>;
export type ItemBlueprintV2 = z.infer<typeof itemBlueprintV2Schema>;
export type NpcBlueprintV2 = z.infer<typeof npcBlueprintV2Schema>;
export type PregenCharacterBlueprintV2 = z.infer<typeof pregenCharacterBlueprintV2Schema>;
export type CheckBlueprintV2 = z.infer<typeof checkBlueprintV2Schema>;
export type ClueBlueprintV2 = z.infer<typeof clueBlueprintV2Schema>;
export type SentinelRuleV2 = z.infer<typeof sentinelRuleV2Schema>;
export type EndingBlueprintV2 = z.infer<typeof endingBlueprintV2Schema>;
export type DiagnosticsQuarantineV2 = z.infer<typeof diagnosticsQuarantineV2Schema>;

// The V1 compatibility bridge also imports this module. Resolve the shared
// schemas at parse time so direct imports work from either ESM entry point.
const packageShape = z.object({
  schemaVersion: z.literal(2), moduleId: id, revision: z.number().int().positive(),
  metadata: z.lazy(() => moduleMetadataSchema), overview: z.string().max(200_000),
  sourceDocuments: z.array(moduleSourceDocV2Schema).max(100),
  passages: z.array(passageBlockV2Schema),
  chapters: z.array(z.lazy(() => moduleChapterSchema)).max(500),
  scenes: z.array(moduleSceneV2Schema).max(2_000),
  locations: z.array(locationBlueprintV2Schema).max(2_000),
  locationEdges: z.array(locationEdgeBlueprintV2Schema),
  items: z.array(itemBlueprintV2Schema).max(5_000),
  npcs: z.array(npcBlueprintV2Schema).max(5_000),
  pregenCharacters: z.array(pregenCharacterBlueprintV2Schema),
  checks: z.array(checkBlueprintV2Schema).max(5_000),
  clues: z.array(clueBlueprintV2Schema).max(5_000),
  handouts: z.array(z.lazy(() => moduleHandoutSchema)).max(5_000),
  sentinelRules: z.array(sentinelRuleV2Schema),
  endings: z.array(endingBlueprintV2Schema),
  keeperNotes: z.array(z.lazy(() => moduleKeeperNoteSchema)).max(5_000),
  diagnostics: diagnosticsQuarantineV2Schema,
  keeperGuide: z.lazy(() => keeperGuideSchema).optional(),
  extensions: moduleExtensionsSchema,
}).strict();

export type ModulePackageV2 = z.output<typeof packageShape>;
type Path = (string | number)[];
const entityCollections = [
  "chapters", "scenes", "locations", "locationEdges", "items", "npcs", "pregenCharacters",
  "checks", "clues", "handouts", "sentinelRules", "endings", "keeperNotes",
] as const;
type Collection = typeof entityCollections[number];
const carrierKinds = {
  location: "locations", item: "items", npc: "npcs", scene: "scenes", clue: "clues", edge: "locationEdges",
} as const;
const participantKinds = {
  tool_item: "items", target_location: "locations", target_npc: "npcs", target_edge: "locationEdges",
} as const;

function validatePackageReferences(pkg: ModulePackageV2, ctx: z.RefinementCtx) {
  const issue = (path: Path, message: string) => ctx.addIssue({ code: "custom", path, message });
  const sources = new Map<string, ModuleSourceDocV2>();
  pkg.sourceDocuments.forEach((source, i) => {
    if (sources.has(source.id)) issue(["sourceDocuments", i, "id"], "duplicate source id");
    sources.set(source.id, source);
  });
  const passages = new Map<string, PassageBlockV2>();
  const passagesBySource = new Map<string, PassageBlockV2[]>();
  pkg.passages.forEach((passage, i) => {
    const path = ["passages", i];
    if (passages.has(passage.passageId)) issue([...path, "passageId"], "duplicate passage id");
    passages.set(passage.passageId, passage);
    const sourcePassages = passagesBySource.get(passage.sourceId) ?? [];
    sourcePassages.push(passage);
    passagesBySource.set(passage.sourceId, sourcePassages);
    const source = sources.get(passage.sourceId);
    if (!source) issue([...path, "sourceId"], "unknown source document");
    else if (passage.utf16End > source.utf16Length) issue([...path, "utf16End"], "passage extends beyond source");
  });

  const entityKinds = new Map<string, Collection>();
  for (const collection of entityCollections) {
    pkg[collection].forEach((entity, i) => {
      const path = [collection, i];
      if (entityKinds.has(entity.id)) issue([...path, "id"], `duplicate entity id: ${entity.id}`);
      entityKinds.set(entity.id, collection);
      if ("anchors" in entity) {
        entity.anchors?.forEach((anchor, j) => {
          const at = [...path, "anchors", j];
          if (anchor.exactQuote !== undefined && hasLoneSurrogate(anchor.exactQuote)) {
            issue([...at, "exactQuote"], "quote contains an unpaired UTF-16 surrogate");
          }
          const passage = passages.get(anchor.passageId);
          if (!passage) {
            issue([...at, "passageId"], "unknown passage");
            return;
          }
          if (anchor.sourceId !== passage.sourceId) issue([...at, "sourceId"], "anchor and passage sources differ");
          if (anchor.utf16Start < passage.utf16Start) issue([...at, "utf16Start"], "anchor starts before passage");
          if (anchor.utf16End > passage.utf16End) issue([...at, "utf16End"], "anchor ends after passage");
        });
      }
      if ("sourceRefs" in entity) {
        entity.sourceRefs.forEach((ref, j) => {
          const at = [...path, "sourceRefs", j];
          if (ref.excerpt !== undefined && hasLoneSurrogate(ref.excerpt)) {
            issue([...at, "excerpt"], "quote contains an unpaired UTF-16 surrogate");
          }
          if (ref.start >= ref.end) issue([...at, "end"], "expected a nonempty UTF-16 span");
          const source = sources.get(ref.sourceId);
          if (!source) issue([...at, "sourceId"], "unknown source document");
          else if (ref.end > source.utf16Length) issue([...at, "end"], "reference extends beyond source");
          const sourcePassages = passagesBySource.get(ref.sourceId);
          if (sourcePassages && !sourcePassages.some(passage =>
            ref.start >= passage.utf16Start && ref.end <= passage.utf16End)) {
            issue(at, "reference must be contained in one passage from the same source");
          }
        });
      }
    });
  }
  const ref = (value: string | undefined, expected: Collection | readonly Collection[], path: Path) => {
    if (value === undefined) return;
    const actual = entityKinds.get(value);
    if (!actual || (typeof expected === "string" ? actual !== expected : !expected.includes(actual))) {
      issue(path, `expected ${typeof expected === "string" ? expected : expected.join("/")} reference: ${value}`);
    }
  };
  const refs = (values: readonly string[], expected: Collection | readonly Collection[], path: Path) => {
    values.forEach((value, i) => ref(value, expected, [...path, i]));
  };
  const conditionRefs = (condition: ModuleConditionExprV2 | undefined, path: Path): void => {
    switch (condition?.kind) {
      case "at_location": return ref(condition.locationId, "locations", [...path, "locationId"]);
      case "has_clue": return ref(condition.clueId, "clues", [...path, "clueId"]);
      case "holds_item": return ref(condition.itemId, "items", [...path, "itemId"]);
      case "all":
      case "any": return condition.items.forEach((child, i) => conditionRefs(child, [...path, "items", i]));
      case "not": return conditionRefs(condition.item, [...path, "item"]);
    }
  };

  pkg.chapters.forEach((chapter, i) => refs(chapter.sceneIds, "scenes", ["chapters", i, "sceneIds"]));
  pkg.scenes.forEach((scene, i) => {
    const path = ["scenes", i];
    refs(scene.locationIds, "locations", [...path, "locationIds"]);
    refs(scene.npcIds, "npcs", [...path, "npcIds"]);
    refs(scene.itemIds ?? [], "items", [...path, "itemIds"]);
    refs(scene.clueIds, "clues", [...path, "clueIds"]);
    refs(scene.handoutIds, "handouts", [...path, "handoutIds"]);
    refs(scene.suggestedCheckIds, "checks", [...path, "suggestedCheckIds"]);
  });
  pkg.locations.forEach((location, i) => {
    ref(location.parentLocationId, "locations", ["locations", i, "parentLocationId"]);
    location.conditionalVariants.forEach((variant, j) => {
      const path = ["locations", i, "conditionalVariants", j];
      conditionRefs(variant.condition, [...path, "condition"]);
      refs(variant.unlockedClueIds, "clues", [...path, "unlockedClueIds"]);
    });
  });
  pkg.locationEdges.forEach((edge, i) => {
    const path = ["locationEdges", i];
    ref(edge.fromLocationId, "locations", [...path, "fromLocationId"]);
    ref(edge.toLocationId, "locations", [...path, "toLocationId"]);
    ref(edge.discoveryCheckId, "checks", [...path, "discoveryCheckId"]);
    ref(edge.unlockItemId, "items", [...path, "unlockItemId"]);
  });
  pkg.items.forEach(({ initialHolder: holder }, i) => {
    const path = ["items", i, "initialHolder"];
    switch (holder.kind) {
      case "location": return ref(holder.locationId, "locations", [...path, "locationId"]);
      case "npc": return ref(holder.npcId, "npcs", [...path, "npcId"]);
      case "scene": return ref(holder.sceneId, "scenes", [...path, "sceneId"]);
    }
  });
  pkg.npcs.forEach((npc, i) => {
    npc.mergeEvidencePassageIds.forEach((passageId, j) => {
      if (!passages.has(passageId)) issue(["npcs", i, "mergeEvidencePassageIds", j], "unknown passage");
    });
    npc.dialogueTopics.forEach((topic, j) => {
      const path = ["npcs", i, "dialogueTopics", j];
      ref(topic.checkId, "checks", [...path, "checkId"]);
      refs(topic.revealedClueIds, "clues", [...path, "revealedClueIds"]);
    });
  });
  pkg.pregenCharacters.forEach((pregen, i) => refs(pregen.initialItemIds, "items", ["pregenCharacters", i, "initialItemIds"]));
  pkg.checks.forEach((check, i) => {
    const path = ["checks", i];
    ref(check.carrier.entityId, carrierKinds[check.carrier.kind], [...path, "carrier", "entityId"]);
    check.involvedEntities.forEach((participant, j) =>
      ref(participant.entityId, participantKinds[participant.role], [...path, "involvedEntities", j, "entityId"]));
    refs(check.onSuccess.unlockedClueIds, "clues", [...path, "onSuccess", "unlockedClueIds"]);
    refs(check.onSuccess.unlockedEdgeIds, "locationEdges", [...path, "onSuccess", "unlockedEdgeIds"]);
    conditionRefs(check.precondition, [...path, "precondition"]);
  });
  pkg.clues.forEach((clue, i) => clue.discoveryPaths.forEach((discovery, j) => {
    const path = ["clues", i, "discoveryPaths", j];
    const carriers = discovery.method === "ask_npc" ? "npcs"
      : discovery.method === "inspect_item" ? "items" : Object.values(carrierKinds);
    ref(discovery.carrierEntityId, carriers, [...path, "carrierEntityId"]);
    ref(discovery.checkId, "checks", [...path, "checkId"]);
    conditionRefs(discovery.condition, [...path, "condition"]);
  }));
  pkg.sentinelRules.forEach((rule, i) => conditionRefs(rule.triggerCondition, ["sentinelRules", i, "triggerCondition"]));
  pkg.endings.forEach((ending, i) => conditionRefs(ending.condition, ["endings", i, "condition"]));
  pkg.keeperNotes.forEach((note, i) => refs(note.relatedEntityIds, entityCollections, ["keeperNotes", i, "relatedEntityIds"]));

  const prep = pkg.keeperGuide?.preparation;
  const prepPath = ["keeperGuide", "preparation"];
  prep?.cast.forEach((actor, i) => ref(actor.npcId, "npcs", [...prepPath, "cast", i, "npcId"]));
  prep?.publicClues?.forEach((clue, i) => ref(clue.clueId, "clues", [...prepPath, "publicClues", i, "clueId"]));
  prep?.scenes.forEach((scene, i) => {
    const path = [...prepPath, "scenes", i];
    ref(scene.sceneId, "scenes", [...path, "sceneId"]);
    scene.actions.forEach((action, j) => ref(action.checkId, "checks", [...path, "actions", j, "checkId"]));
    scene.publicEntities?.forEach((entry, j) =>
      ref(entry.entityId, carrierKinds[entry.kind], [...path, "publicEntities", j, "entityId"]));
  });
}

/** Validate offsets against each document's normalized text, not its file bytes. */
export function validateModulePackageV2TextSpans(
  pkg: ModulePackageV2,
  sourceTextsById: Readonly<Record<string, string>> | string,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof sourceTextsById === "string" && pkg.sourceDocuments.length !== 1) {
    return {
      ok: false,
      errors: ["sourceTextsById: a single source text requires exactly one source document; source mapping is missing or ambiguous"],
    };
  }

  const texts: Readonly<Record<string, string>> = typeof sourceTextsById === "string"
    ? { [pkg.sourceDocuments[0]!.id]: sourceTextsById }
    : sourceTextsById;

  const validate = (sourceId: string, start: number, end: number, path: string, quote?: string) => {
    const text = Object.hasOwn(texts, sourceId) ? texts[sourceId] : undefined;
    if (typeof text !== "string") {
      errors.push(`${path}.sourceId: missing normalized source text: ${sourceId}`);
      return;
    }
    const result = validateUtf16SpanInText(text, start, end, quote);
    if (!result.ok) errors.push(`${path}: ${result.reason}`);
  };

  pkg.passages.forEach((passage, i) => {
    validate(passage.sourceId, passage.utf16Start, passage.utf16End, `passages.${i}`);
  });
  for (const collection of entityCollections) {
    pkg[collection].forEach((entity, i) => {
      if ("anchors" in entity) {
        entity.anchors?.forEach((anchor, j) => {
          validate(anchor.sourceId, anchor.utf16Start, anchor.utf16End,
            `${collection}.${i}.anchors.${j}`, anchor.exactQuote);
        });
      }
      if ("sourceRefs" in entity) {
        entity.sourceRefs.forEach((ref, j) => {
          // V2 producers copy exactQuote into excerpt; preserve the same NFC comparison.
          validate(ref.sourceId, ref.start, ref.end, `${collection}.${i}.sourceRefs.${j}`, ref.excerpt);
        });
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

export const modulePackageV2Schema: z.ZodType<ModulePackageV2, z.ZodTypeDef, z.input<typeof packageShape>> =
  packageShape.superRefine(validatePackageReferences);
