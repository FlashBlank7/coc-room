import { z } from "zod";
import { normalizeCoc7SkillName } from "../coc7-skills.js";
import { moduleExtensionsSchema, PARSER_STAMP_EXTENSION_KEY, parserStampV1Schema, type ParserStampV1 } from "./module-extensions.js";

import {
  entityIdSchema,
  isoDateTimeSchema,
  sourceReferenceSchema,
} from "./common.js";
import {
  modulePackageV2Schema,
  type AnchorRefV2,
  type ModuleConditionExprV2,
  type ModulePackageV2,
} from "./module-v2.js";

export const moduleMetadataSchema = z
  .object({
    title: z.string().min(1).max(240),
    authors: z.array(z.string().min(1).max(160)).max(32),
    language: z.string().min(2).max(35),
    source: z.string().max(500).optional(),
    summary: z.string().max(50_000),
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
  })
  .strict();

export const moduleSourceDocumentSchema = z
  .object({
    id: entityIdSchema,
    name: z.string().min(1).max(240),
    mediaType: z.enum(["text/plain", "text/markdown"]),
    contentHash: z.string().min(8).max(128).optional(),
  })
  .strict();

const moduleEntityBase = z.object({
  id: entityIdSchema,
  name: z.string().min(1).max(240),
  description: z.string().max(100_000),
  sourceRefs: z.array(sourceReferenceSchema).max(100),
});

export const moduleChapterSchema = z
  .object({
    id: entityIdSchema,
    title: z.string().min(1).max(240),
    order: z.number().int().nonnegative(),
    sceneIds: z.array(entityIdSchema).max(500),
    notes: z.string().max(100_000),
  })
  .strict();

export const moduleSceneSchema = moduleEntityBase
  .extend({
    // A scene summary is keeper-only. Never use it as fallback public copy.
    playerDescription: z.string().max(8_000).optional(),
    synopsis: z.string().max(100_000),
    locationIds: z.array(entityIdSchema).max(100),
    npcIds: z.array(entityIdSchema).max(200),
    clueIds: z.array(entityIdSchema).max(200),
    handoutIds: z.array(entityIdSchema).max(200),
    itemIds: z.array(entityIdSchema).max(200).optional(),
    suggestedCheckIds: z.array(entityIdSchema).max(100),
    keeperNotes: z.string().max(100_000),
  })
  .strict();

export const moduleLocationSchema = moduleEntityBase
  .extend({
    playerDescription: z.string().max(100_000).optional(),
    aliases: z.array(z.string().min(1).max(160)).max(50),
  })
  .strict();

export const moduleNpcSchema = moduleEntityBase
  .extend({
    playerDescription: z.string().max(100_000).optional(),
    role: z.string().max(1_000),
    motivation: z.string().max(20_000),
    traits: z.array(z.string().min(1).max(500)).max(100),
    character: z
      .object({
        characteristics: z.record(z.number().int().min(0).max(999)),
        skills: z.record(z.number().int().min(0).max(999)),
        hitPoints: z.number().int().min(0).max(999).optional(),
        sanity: z.number().int().min(0).max(999).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const moduleClueSchema = moduleEntityBase
  .extend({
    revealText: z.string().max(100_000),
    isCore: z.boolean(),
  })
  .strict();

export const moduleHandoutSchema = moduleEntityBase
  .extend({
    title: z.string().min(1).max(240),
    content: z.string().max(200_000),
  })
  .strict();

export const moduleSuggestedCheckSchema = z
  .object({
    id: entityIdSchema,
    skill: z.string().min(1).max(160),
    difficulty: z.enum(["regular", "hard", "extreme"]),
    purpose: z.string().max(20_000),
    onSuccess: z.string().max(50_000),
    onFailure: z.string().max(50_000),
    sourceRefs: z.array(sourceReferenceSchema).max(100),
  })
  .strict();

export const moduleKeeperNoteSchema = z
  .object({
    id: entityIdSchema,
    title: z.string().min(1).max(240),
    content: z.string().max(200_000),
    relatedEntityIds: z.array(entityIdSchema).max(200),
    sourceRefs: z.array(sourceReferenceSchema).max(100),
  })
  .strict();

export const moduleEntityRelationSchema = z
  .object({
    id: entityIdSchema,
    fromEntityId: entityIdSchema,
    toEntityId: entityIdSchema,
    kind: z.string().min(1).max(120),
    description: z.string().max(20_000),
    sourceRefs: z.array(sourceReferenceSchema).max(100),
  })
  .strict();

function uniqueEntityIds(
  values: ReadonlyArray<{ id: string }>,
  path: string,
  context: z.RefinementCtx,
): Set<string> {
  const ids = new Set<string>();
  values.forEach((value, index) => {
    if (ids.has(value.id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [path, index, "id"],
        message: `duplicate entity id: ${value.id}`,
      });
    }
    ids.add(value.id);
  });
  return ids;
}

/**
 * The keeper's runbook: how to actually RUN the parsed module at a table.
 * Mirrors how published scenarios are organized — hidden truth, hook, a clue
 * trail with backup paths, a timeline of what happens if investigators stall,
 * ending conditions, and pacing advice. Generated after parsing (增量, no
 * re-parse) and keeper-only.
 */
export const keeperGuideNoteSchema = z.object({
  title: z.string().min(1).max(240),
  text: z.string().min(1).max(8_000),
  kind: z.enum(["source", "advice", "uncertain"]),
  sources: z.array(z.object({
    sourceId: entityIdSchema,
    excerpt: z.string().min(1).max(2_000),
  }).strict()).max(12),
}).strict();

/** Per-scene disclosure, never a global biography or a location's entire history. */
export const scenePublicEntitySchema = z.object({
  kind: z.enum(["npc", "location"]),
  entityId: entityIdSchema,
  name: z.string().max(240).optional(),
  text: z.string().max(8_000),
  when: keeperGuideNoteSchema,
}).strict();
export type ScenePublicEntityV1 = z.infer<typeof scenePublicEntitySchema>;

export const keeperPreparationSchema = z.object({
  truth: keeperGuideNoteSchema,
  hook: keeperGuideNoteSchema,
  essentials: z.array(keeperGuideNoteSchema).min(1).max(12),
  playerBriefing: keeperGuideNoteSchema,
  // 分批合并后的容量与蓝图对齐，不改变单次模型请求的输入预算。
  publicClues: z.array(z.object({
    clueId: entityIdSchema,
    text: z.string().min(1).max(8_000),
    when: keeperGuideNoteSchema,
  }).strict()).max(5_000).optional(),
  timeline: z.array(keeperGuideNoteSchema).max(50),
  endings: z.array(keeperGuideNoteSchema).max(20),
  cast: z.array(z.object({
    npcId: entityIdSchema,
    notes: z.array(keeperGuideNoteSchema).min(1).max(8),
  }).strict()).max(5_000),
  scenes: z.array(z.object({
    sceneId: entityIdSchema,
    purpose: keeperGuideNoteSchema,
    openingDraft: z.string().max(8_000),
    publicEntities: z.array(scenePublicEntitySchema).max(300).optional(),
    actions: z.array(z.object({
      intent: z.string().min(1).max(500),
      response: keeperGuideNoteSchema,
      checkId: entityIdSchema.optional(),
    }).strict()).max(12),
    exits: z.array(keeperGuideNoteSchema).max(12),
    pitfalls: z.array(keeperGuideNoteSchema).max(8),
  }).strict()).max(2_000),
}).strict();

export type KeeperGuideNoteV1 = z.infer<typeof keeperGuideNoteSchema>;
export type KeeperPreparationV1 = z.infer<typeof keeperPreparationSchema>;

export const keeperGuideStepSchema = z
  .object({
    sceneId: entityIdSchema.optional(),
    title: z.string().min(1).max(240),
    goal: z.string().max(4_000),
    leadIn: z.string().max(4_000),
    keyClues: z.array(z.object({
      clueId: entityIdSchema.optional(),
      summary: z.string().min(1).max(2_000),
      pointsTo: z.string().max(2_000),
    }).strict()).max(20),
    ifStuck: z.string().max(4_000),
  })
  .strict();

// 事实、计划与复核共用同一总量上限，防止尾批能生成却无法保存。
const MAX_KEEPER_FACTS = 5_000;
export const keeperEvidenceSchema = z.object({
  facts: z.array(z.object({
    id: entityIdSchema,
    category: z.enum(["truth", "route", "disclosure", "check", "timing", "contradiction"]),
    sceneIds: z.array(entityIdSchema).max(2_000),
    note: keeperGuideNoteSchema,
  }).strict()).min(1).max(MAX_KEEPER_FACTS),
}).strict();

export const keeperPlanSchema = z.object({
  scenes: z.array(z.object({
    sceneId: entityIdSchema,
    factIds: z.array(entityIdSchema).max(MAX_KEEPER_FACTS),
    purpose: z.string().min(1).max(2_000),
    alternativeRoutes: keeperGuideNoteSchema,
  }).strict()).max(2_000),
}).strict();

export const keeperReviewSchema = z.object({
  checks: z.array(z.object({
    factId: entityIdSchema,
    verdict: z.enum(["covered", "issue", "not-applicable"]),
    reason: z.string().min(1).max(2_000),
  }).strict()).max(MAX_KEEPER_FACTS),
  findings: z.array(z.object({
    severity: z.enum(["error", "uncertain"]),
    sceneIds: z.array(entityIdSchema).max(2_000),
    field: z.string().min(1).max(500),
    note: keeperGuideNoteSchema,
  }).strict()).max(100),
}).strict();

export const keeperWorkflowSchema = z.object({
  version: z.literal(1),
  inputHash: z.string().length(64),
  contentHash: z.string().length(64),
  provider: z.enum(["codex", "deepseek"]),
  model: z.string().max(100),
  stage: z.enum(["extract", "plan", "draft", "review", "repair", "audit", "complete", "needs-review"]),
  restartFromBeginning: z.boolean().optional(),
  evidence: keeperEvidenceSchema.optional(),
  plan: keeperPlanSchema.optional(),
  pending: z.object({
    key: z.string().max(20_000),
    preparation: keeperPreparationSchema,
    repairs: z.number().int().min(0).max(1),
    review: keeperReviewSchema.optional(),
  }).strict().optional(),
  reviews: z.array(z.object({
    key: z.string().max(20_000),
    review: keeperReviewSchema,
  }).strict()).max(2_000),
  audit: keeperReviewSchema.optional(),
  finalRepair: z.object({
    remaining: z.array(z.object({
      key: z.string().max(20_000),
      sceneIds: z.array(entityIdSchema).max(2_000),
      castIds: z.array(entityIdSchema).max(5_000),
      scope: z.enum(["opening", "scene-batch", "scene-publications"]),
    }).strict()).max(2_000),
  }).strict().optional(),
}).strict();

export type KeeperEvidence = z.infer<typeof keeperEvidenceSchema>;
export type KeeperPlan = z.infer<typeof keeperPlanSchema>;
export type KeeperReview = z.infer<typeof keeperReviewSchema>;
export type KeeperWorkflow = z.infer<typeof keeperWorkflowSchema>;

export const keeperGuideSchema = z
  .object({
    schemaVersion: z.literal(1),
    truth: z.string().max(20_000),
    hook: z.string().max(10_000),
    clueTrail: z.array(keeperGuideStepSchema).max(5_000),
    timeline: z.array(z.object({
      when: z.string().min(1).max(240),
      event: z.string().min(1).max(4_000),
    }).strict()).max(50),
    endings: z.array(z.object({
      title: z.string().min(1).max(240),
      condition: z.string().max(4_000),
      outcome: z.string().max(4_000),
    }).strict()).max(20),
    pacing: z.string().max(10_000),
    preparation: keeperPreparationSchema.optional(),
    workflow: keeperWorkflowSchema.optional(),
  })
  .strict();

export type KeeperGuideV1 = z.infer<typeof keeperGuideSchema>;
export type KeeperGuideStepV1 = z.infer<typeof keeperGuideStepSchema>;

export const modulePackageSchema = z
  .object({
    schemaVersion: z.literal(1),
    moduleId: entityIdSchema,
    revision: z.number().int().positive(),
    metadata: moduleMetadataSchema,
    overview: z.string().max(200_000),
    sourceDocuments: z.array(moduleSourceDocumentSchema).max(100),
    chapters: z.array(moduleChapterSchema).max(500),
    scenes: z.array(moduleSceneSchema).max(2_000),
    locations: z.array(moduleLocationSchema).max(2_000),
    items: z.array(moduleEntityBase.strict()).max(5_000).optional(),
    npcs: z.array(moduleNpcSchema).max(5_000),
    clues: z.array(moduleClueSchema).max(5_000),
    handouts: z.array(moduleHandoutSchema).max(5_000),
    suggestedChecks: z.array(moduleSuggestedCheckSchema).max(5_000),
    keeperNotes: z.array(moduleKeeperNoteSchema).max(5_000),
    relations: z.array(moduleEntityRelationSchema).max(20_000),
    keeperGuide: keeperGuideSchema.optional(),
    extensions: moduleExtensionsSchema,
  })
  .strict()
  .superRefine((modulePackage, context) => {
    const sourceIds = uniqueEntityIds(modulePackage.sourceDocuments, "sourceDocuments", context);
    const sceneIds = uniqueEntityIds(modulePackage.scenes, "scenes", context);
    const locationIds = uniqueEntityIds(modulePackage.locations, "locations", context);
    const itemIds = uniqueEntityIds(modulePackage.items ?? [], "items", context);
    const npcIds = uniqueEntityIds(modulePackage.npcs, "npcs", context);
    const clueIds = uniqueEntityIds(modulePackage.clues, "clues", context);
    const handoutIds = uniqueEntityIds(modulePackage.handouts, "handouts", context);
    const checkIds = uniqueEntityIds(modulePackage.suggestedChecks, "suggestedChecks", context);
    const noteIds = uniqueEntityIds(modulePackage.keeperNotes, "keeperNotes", context);
    const chapterIds = uniqueEntityIds(modulePackage.chapters, "chapters", context);
    uniqueEntityIds(modulePackage.relations, "relations", context);

    const globalEntities = [
      ["chapters", modulePackage.chapters],
      ["scenes", modulePackage.scenes],
      ["locations", modulePackage.locations],
      ["items", modulePackage.items ?? []],
      ["npcs", modulePackage.npcs],
      ["clues", modulePackage.clues],
      ["handouts", modulePackage.handouts],
      ["suggestedChecks", modulePackage.suggestedChecks],
      ["keeperNotes", modulePackage.keeperNotes],
    ] as const;
    const entityKinds = new Map<string, string>();
    for (const [kind, entities] of globalEntities) {
      entities.forEach((entity, index) => {
        const existingKind = entityKinds.get(entity.id);
        if (existingKind !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [kind, index, "id"],
            message: `entity id ${entity.id} is already used by ${existingKind}`,
          });
        } else {
          entityKinds.set(entity.id, kind);
        }
      });
    }
    const allEntityIds = new Set(entityKinds.keys());

    const validateRefs = (
      refs: readonly string[],
      validIds: ReadonlySet<string>,
      path: Array<string | number>,
    ): void => {
      refs.forEach((ref, index) => {
        if (!validIds.has(ref)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...path, index],
            message: `unknown entity reference: ${ref}`,
          });
        }
      });
    };

    modulePackage.chapters.forEach((chapter, index) => {
      validateRefs(chapter.sceneIds, sceneIds, ["chapters", index, "sceneIds"]);
    });

    const preparation = modulePackage.keeperGuide?.preparation;
    if (preparation) {
      validateRefs(preparation.scenes.map((scene) => scene.sceneId), sceneIds, ["keeperGuide", "preparation", "scenes"]);
      validateRefs(preparation.cast.map((npc) => npc.npcId), npcIds, ["keeperGuide", "preparation", "cast"]);
      validateRefs((preparation.publicClues ?? []).map((clue) => clue.clueId), clueIds, ["keeperGuide", "preparation", "publicClues"]);
      preparation.scenes.forEach((scene, index) => validateRefs(scene.actions.flatMap((action) => action.checkId ? [action.checkId] : []), checkIds, ["keeperGuide", "preparation", "scenes", index, "actions"]));
      preparation.scenes.forEach((scene, index) => (scene.publicEntities ?? []).forEach((entry, entryIndex) => validateRefs([entry.entityId], entry.kind === "npc" ? npcIds : locationIds, ["keeperGuide", "preparation", "scenes", index, "publicEntities", entryIndex])));
    }

    modulePackage.scenes.forEach((scene, index) => {
      validateRefs(scene.locationIds, locationIds, ["scenes", index, "locationIds"]);
      validateRefs(scene.itemIds ?? [], itemIds, ["scenes", index, "itemIds"]);
      validateRefs(scene.npcIds, npcIds, ["scenes", index, "npcIds"]);
      validateRefs(scene.clueIds, clueIds, ["scenes", index, "clueIds"]);
      validateRefs(scene.handoutIds, handoutIds, ["scenes", index, "handoutIds"]);
      validateRefs(scene.suggestedCheckIds, checkIds, ["scenes", index, "suggestedCheckIds"]);
    });

    modulePackage.keeperNotes.forEach((note, index) => {
      validateRefs(note.relatedEntityIds, allEntityIds, ["keeperNotes", index, "relatedEntityIds"]);
    });

    modulePackage.relations.forEach((relation, index) => {
      validateRefs([relation.fromEntityId], allEntityIds, ["relations", index, "fromEntityId"]);
      validateRefs([relation.toEntityId], allEntityIds, ["relations", index, "toEntityId"]);
    });

    const entitiesWithSources = [
      ...modulePackage.scenes,
      ...modulePackage.locations,
      ...(modulePackage.items ?? []),
      ...modulePackage.npcs,
      ...modulePackage.clues,
      ...modulePackage.handouts,
      ...modulePackage.suggestedChecks,
      ...modulePackage.keeperNotes,
      ...modulePackage.relations,
    ];
    entitiesWithSources.forEach((entity, entityIndex) => {
      entity.sourceRefs.forEach((reference, referenceIndex) => {
        if (!sourceIds.has(reference.sourceId)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["sourceRefs", entityIndex, referenceIndex, "sourceId"],
            message: `unknown source document: ${reference.sourceId}`,
          });
        }
      });
    });
  });

export type ModulePackageV1 = z.infer<typeof modulePackageSchema>;
export type ModuleSceneV1 = z.infer<typeof moduleSceneSchema>;
export type ModuleLocationV1 = z.infer<typeof moduleLocationSchema>;
export type ModuleNpcV1 = z.infer<typeof moduleNpcSchema>;
export type ModuleClueV1 = z.infer<typeof moduleClueSchema>;
export type ModuleHandoutV1 = z.infer<typeof moduleHandoutSchema>;
export type ModuleSuggestedCheckV1 = z.infer<typeof moduleSuggestedCheckSchema>;

// module-v2 imports the V1 building blocks above. Defer its runtime lookup until
// parsing so either module can be the first entry point of the ESM import graph.
export type AnyModulePackage = ModulePackageV1 | ModulePackageV2;
type ModulePackageInput = z.input<typeof modulePackageSchema> | z.input<typeof modulePackageV2Schema>;
export const anyModulePackageSchema: z.ZodType<AnyModulePackage, z.ZodTypeDef, ModulePackageInput> = z.union([
  modulePackageSchema,
  z.lazy(() => modulePackageV2Schema),
]);

export function isModulePackageV2(pkg: AnyModulePackage): pkg is ModulePackageV2 {
  return pkg.schemaVersion === 2;
}

const v2Blueprints = new WeakMap<ModulePackageV1, ModulePackageV2>();

/** The blueprint remains keeper-only and is never serialized with a V1 view. */
export function extractModuleV2Blueprint(pkg: AnyModulePackage): ModulePackageV2 | undefined {
  return isModulePackageV2(pkg) ? pkg : v2Blueprints.get(pkg);
}

// 兼容视图沿用原蓝图的版本，旧包不补写时间或虚构原件状态。
export type ModuleParserStamp = ParserStampV1 | (Partial<ParserStampV1> & {
  parserEngineVersion: "v2.0" | "v1"; parsedAt?: undefined;
});

export function getModuleParserStamp(pkg: AnyModulePackage): ModuleParserStamp {
  const blueprint = extractModuleV2Blueprint(pkg);
  const stamp = (blueprint ?? pkg).extensions[PARSER_STAMP_EXTENSION_KEY];
  return stamp === undefined ? { parserEngineVersion: blueprint ? "v2.0" : "v1" } : parserStampV1Schema.parse(stamp);
}

/** Bound UTF-16 text without introducing a split surrogate pair at the cut. */
function v1Text(text: string, maximum: number): string {
  if (text.length <= maximum) return text;
  const last = text.charCodeAt(maximum - 1);
  const next = text.charCodeAt(maximum);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
    ? maximum - 1 : maximum);
}

function v1Stat(value: number): number {
  return Math.max(0, Math.min(999, Math.round(value)));
}

/** 只清理展示副本。原文、锚点和可编辑蓝图保留导入时的内容。 */
export function cleanSourceMarkersForDisplay(text: string): string {
  return text.replace(/<!--\s*coc-room-pdf-(?:page|vision)(?::[^\s>-]+)?\s*-->|\[\/?(?:VISIBLE_TEXT|VISUAL_DESCRIPTION)\]/giu, "")
    .replace(/(?:\r?\n)[\t ]*(?:(?:\r?\n)[\t ]*){2,}/gu, "\n\n").trim();
}

/** 兼容视图和桌面阅读共用同一规则。只查完整标识符，避免按实体数量反复扫描正文。 */
export function resolveModuleDisplayText(text: string, names: ReadonlyMap<string, string>, fallback = "关联条目"): string {
  const clean = cleanSourceMarkersForDisplay(text);
  const exact = names.get(clean);
  const resolved = exact ? cleanSourceMarkersForDisplay(exact) :
    clean.replace(/[a-z0-9_-]+(?:[.:][a-z0-9_-]+)*/giu, id => {
      const name = /[_.:-]/u.test(id) && names.get(id);
      return name ? cleanSourceMarkersForDisplay(name) : id;
    });
  // 同时覆盖下划线、短横线及被截断成 npc_... 的内部编号，保留原始关联键。
  return resolved.replace(/\b(?:(?:v2|scene|location|loc|npc|item|clue|handout|check|rule|sentinel|ending|end|edge|chapter|note|relation|source|src|passage|entity|module)[_:-](?:[a-z0-9_-]+(?:[.:][a-z0-9_-]+)*\b(?:\.{3}|…)?|\.{3}|…)|(?:p|win|evt)-[a-z0-9_-]{4,}\b)/giu, id =>
    // 大写下划线词可能是正文秘密标记；即使前缀像内部 ID，也必须完整保留。
    /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:\.{3}|…)?$/u.test(id) ? id : fallback)
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu, fallback)
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|待核对条目|请对照原文确认剧情条件/gu, fallback).trim();
}

/** 旧来源名可能把文件标识和字符范围拼进标题，保留其中可读的部分。 */
export function resolveModuleSourceLabel(text: string, names?: ReadonlyMap<string, string>): string {
  const label = resolveModuleDisplayText(text, names ?? new Map(), "");
  return label.replace(/\b(?:v2_[a-z0-9_-]+|src-[a-z0-9_-]+)(?:\.[a-z0-9]+)?|\s*[·•]\s*字符\s*\d+\s*[–—-]\s*\d+/giu, "").trim() || "模组原文";
}

/** 不同原始键可能解析为同名技能，保留最高值，不改写蓝图。 */
export function moduleStatEntries(values: Readonly<Record<string, number>>, names: ReadonlyMap<string, string>, skills = false) {
  const stats = new Map<string, number>();
  for (const [key, value] of Object.entries(values)) {
    const resolved = resolveModuleDisplayText(key, names, "待核对技能") || "待核对技能";
    const label = skills ? normalizeCoc7SkillName(resolved) : resolved;
    stats.set(label, Math.max(stats.get(label) ?? 0, v1Stat(value)));
  }
  return [...stats];
}

/** 仅使用兼容视图里的称呼，不把 NPC 真名或线索真相当成显示名。 */
export function moduleEntityDisplayNames(pkg: ModulePackageV1 | undefined): ReadonlyMap<string, string> {
  return pkg ? collectDisplayNames(pkg, extractModuleV2Blueprint(pkg)) : new Map();
}

/** 公开草稿只查可公开的称呼，绝不从主持笔记、结局、来源或真名补全。 */
export function createPublicTextResolver(pkg?: ModulePackageV1): (text: string) => string {
  const names = pkg ? collectPublicNames(pkg, extractModuleV2Blueprint(pkg)) : new Map<string, string>();
  return text => resolveModuleDisplayText(text, names, "相关对象");
}

function collectPublicNames(pkg: Pick<ModulePackageV1, "scenes" | "locations" | "npcs" | "items" | "clues">,
  blueprint?: ModulePackageV2): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const rows of [pkg.scenes, pkg.locations, pkg.npcs, pkg.items ?? [], pkg.clues]) {
    for (const row of rows) names.set(row.id, cleanSourceMarkersForDisplay(row.name) || "相关对象");
  }
  if (blueprint) {
    // 兼容视图中的线索标题可能来自 KP 标题，不能拿它解释其他公开字段的引用。
    for (const clue of blueprint.clues) names.set(clue.id, cleanSourceMarkersForDisplay(clue.publicTitle ?? "") || "相关对象");
    for (const edge of blueprint.locationEdges) names.set(edge.id, cleanSourceMarkersForDisplay(edge.publicLabel ?? "") || "相关对象");
  }
  return names;
}

function collectDisplayNames(pkg: Pick<ModulePackageV1,
  "scenes" | "locations" | "npcs" | "clues" | "items" | "sourceDocuments" | "chapters" |
  "handouts" | "keeperNotes" | "keeperGuide"> & {
    suggestedChecks: readonly Pick<ModuleSuggestedCheckV1, "id" | "skill">[];
  }, blueprint?: ModulePackageV2): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const rows of [pkg.scenes, pkg.locations, pkg.npcs, pkg.clues, pkg.items ?? [], pkg.sourceDocuments]) {
    for (const row of rows) names.set(row.id, row.name);
  }
  for (const row of [...pkg.chapters, ...pkg.handouts, ...pkg.keeperNotes]) names.set(row.id, row.title);
  for (const row of pkg.suggestedChecks) names.set(row.id, row.skill + "检定");
  for (const fact of pkg.keeperGuide?.workflow?.evidence?.facts ?? []) names.set(fact.id, fact.note.title);
  if (blueprint) {
    for (const row of [...blueprint.endings, ...blueprint.sentinelRules]) names.set(row.id, row.title);
    for (const row of blueprint.pregenCharacters) names.set(row.id, row.name);
    for (const row of blueprint.locationEdges) if (row.publicLabel) names.set(row.id, row.publicLabel);
  }
  return names;
}

function quarantinedConditionRefs(condition: ModuleConditionExprV2 | undefined, names: ReadonlyMap<string, string>): string[] {
  switch (condition?.kind) {
    case "quarantined_ref": {
      const target = resolveModuleDisplayText(condition.rawRef, names, "详见原文") || "详见原文";
      const reason = resolveModuleDisplayText(condition.reason, names);
      return [reason ? target + "(" + reason + ")" : target];
    }
    case "all":
    case "any": return condition.items.flatMap(item => quarantinedConditionRefs(item, names));
    case "not": return quarantinedConditionRefs(condition.item, names);
    default: return [];
  }
}

/** 大列表可提前生成一次名称索引，避免逐条重建兼容视图。 */
export type ModuleDisplayContext = AnyModulePackage | ReadonlyMap<string, string>;

function displayNamesFor(context?: ModuleDisplayContext): ReadonlyMap<string, string> {
  if (!context) return new Map();
  return "schemaVersion" in context ? moduleEntityDisplayNames(asModulePackageV1View(context)) : context;
}

/** 仅用于主持阅读副本。公开草稿仍须使用 createPublicTextResolver。 */
export function sanitizeModuleDisplayText(text: string, context?: ModuleDisplayContext, fallback = "详见原文"): string {
  return resolveKeeperGuideText(text, displayNamesFor(context), fallback);
}

export function sanitizeKeeperNoteTitle(title: string | undefined, content: string, context?: ModuleDisplayContext): string {
  const names = displayNamesFor(context);
  const heading = sanitizeModuleDisplayText(title ?? "", names, "");
  if (heading && !/^(?:开场带团备忘|详见原文|主持人笔记|关联条目)$/u.test(heading)) return v1Text(heading, 240);
  const parts = sanitizeModuleDisplayText(content, names, "").replace(/^[#*\s•-]+/u, "").split(/[，,。！？；;：:\n]+/u);
  let topic = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    if (topic.length >= 8) break;
    const joined = topic ? topic + "，" + part : part;
    topic = joined.length > 18 && part.length >= 8 ? part : joined;
  }
  return v1Text(topic, 18).replace(/[，、\s]+$/u, "") || "详见原文";
}

/** 仅用于未结构化摘录。完整短句即使和标题相同也应保留。 */
export function isTruncatedSourceFragment(text: string): boolean {
  const value = cleanSourceMarkersForDisplay(text);
  return !value || /^(?:[，。；：、！？…）】,;:!?]|地点[。.]|年了[，,]|的(?!确)\S|们\S|查员|么选|以(?:选择|离开)|[行定法]离开|离，)/u.test(value)
    || /(?:[，；：、,;:]|但是?|但他也|并且|如果|无论怎|这条|就会|也会|正在|以及|…+|\.{3,})$/u.test(value);
}

/** 任何一个子条件未知时，整组降级，避免改变“全部”“其一”或否定的含义。 */
export function formatConditionForDisplay(condition: ModuleConditionExprV2 | undefined, context?: ModuleDisplayContext): string {
  return condition ? describeGuideCondition(condition, displayNamesFor(context)) || "详见原文" : "";
}

// 解析器把结局条件写入旧版字符串字段。只解释展示所需的字段，不执行条件，也不改原始蓝图。
function describeGuideCondition(value: unknown, names: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 32) return "详见原文";
  if (typeof value === "string") return resolveModuleDisplayText(value, names, "详见原文");
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "是" : "否";
  if (!value || typeof value !== "object") return "";
  const describe = (part: unknown) => describeGuideCondition(part, names, depth + 1);
  if (Array.isArray(value)) return value.map(describe).filter(Boolean).join("；");
  const row = value as Record<string, unknown>;
  const label = (id: unknown) => {
    if (typeof id !== "string" || (!names.has(id) && !/\p{Script=Han}/u.test(id))) return "";
    const text = resolveModuleDisplayText(id, names, "");
    return text === id && !/\p{Script=Han}/u.test(text) ? "" : text;
  };
  const hint = "详见原文";
  const explanation = typeof row.description === "string" && /\p{Script=Han}/u.test(row.description)
    ? resolveModuleDisplayText(row.description, names, "") : "";
  let condition: string | undefined;
  switch (row.kind) {
    case "all":
    case "any": {
      const parts = Array.isArray(row.items) ? row.items.map(describe) : [];
      if (!parts.length || parts.some(part => !part || part.includes(hint))) return explanation || hint;
      condition = "（" + parts.join(row.kind === "all" ? " 且 " : " 或 ") + "）";
      break;
    }
    case "not": {
      const part = describe(row.item);
      if (!part || part.includes(hint)) return explanation || hint;
      condition = "不满足（" + part + "）";
      break;
    }
    case "has_clue":
    case "holds_item":
    case "at_location": {
      const [verb, target] = row.kind === "has_clue" ? ["已获得线索", label(row.clueId)]
        : row.kind === "holds_item" ? ["持有", label(row.itemId)] : ["位于", label(row.locationId)];
      if (!target) return explanation || hint;
      condition = verb + "「" + target + "」";
      break;
    }
    case "quarantined_ref": return explanation || hint;
    case "day_range":
      condition = [typeof row.minDay === "number" && "从第 " + row.minDay + " 天起",
        typeof row.maxDay === "number" && "至第 " + row.maxDay + " 天"].filter(Boolean).join("，");
      if (!condition) return explanation || hint;
      break;
    case "flag": {
      const key = label(row.key);
      const expected = describe(row.equals);
      if (!/\p{Script=Han}/u.test(key) || !expected || expected.includes(hint)) return explanation || hint;
      condition = "「" + key + "」为" + expected;
      break;
    }
  }
  if (condition !== undefined) {
    return [explanation, condition, describe(row.reason), describe(row.notes)].filter(Boolean).join("，");
  }
  // 非条件对象也可能由解析器序列化。逐项保留内容，不能只取第一个关联键而丢掉其他目标。
  const labels: Readonly<Record<string, string>> = {
    kind: "类型", description: "说明", notes: "备注", reason: "原因", title: "标题", name: "名称",
    targetId: "目标", entityId: "关联条目", clueId: "线索", eventId: "事件", rawRef: "待核对引用",
    locationId: "地点", npcId: "人物", sceneId: "场景", itemId: "物品", factionId: "组织",
    condition: "条件", text: "内容", summary: "摘要", outcome: "结果", items: "条目",
  };
  const kinds: Readonly<Record<string, string>> = {
    npc: "人物", location: "地点", clue: "线索", scene: "场景", event: "事件", item: "物品", faction: "组织", custom: "自定义",
  };
  return Object.entries(row).flatMap(([key, part]) => {
    const rendered = key === "kind" && typeof part === "string"
      ? (Object.hasOwn(kinds, part) ? kinds[part] : part) : describe(part);
    return rendered ? [(Object.hasOwn(labels, key) ? labels[key] : "补充信息") + "：" + rendered] : [];
  }).join("；");
}

/** JSON 仅作为数据解析；支持正文中夹入的对象，普通舞台提示及原始蓝图保持不变。 */
export function resolveKeeperGuideText(raw: string, names: ReadonlyMap<string, string>, fallback = "详见原文"): string {
  const clean = cleanSourceMarkersForDisplay(raw);
  // 只扫描可能的 JSON 片段。跳过整段解析失败的输入，防止连续左括号引起反复扫描。
  const candidate = /\{(?=\s*["}])|\[(?=\s*(?:["{[\]\d-]|true|false|null))/gu;
  let value = "";
  let cursor = 0;
  for (let match = candidate.exec(clean); match; match = candidate.exec(clean)) {
    const start = match.index;
    value += clean.slice(cursor, start);
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let end = start;
    for (; end < clean.length; end++) {
      const char = clean[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{" || char === "[") depth++;
      else if ((char === "}" || char === "]") && --depth === 0) break;
    }
    const fragment = clean.slice(start, end + 1);
    try {
      value += describeGuideCondition(JSON.parse(fragment), names) || "详见原文";
    } catch {
      // 导入时可能截断长条件。保留普通的方括号标题。
      value += /^(?:\{|\[\s*\{)/u.test(fragment) ? "详见原文" : fragment;
    }
    cursor = candidate.lastIndex = end + 1;
  }
  value += clean.slice(cursor);
  return resolveModuleDisplayText(value, names, fallback)
    .replace(/(?:满足其一|全部满足|满足全部)[（(]\s*详见原文(?:\s*[、,，]\s*详见原文)*\s*[）)]/gu, "详见原文") || fallback;
}

/** 仅投影可读正文。关联键、逐字引文和工作流校验数据必须保持原值。 */
export function keeperGuideForDisplay(guide: KeeperGuideV1, names: ReadonlyMap<string, string>, keeperNames = names): KeeperGuideV1 {
  const text = (raw: string, limit: number, required = false) =>
    v1Text(resolveKeeperGuideText(raw, keeperNames, required || raw.trim() ? "详见原文" : ""), limit);
  const publicText = (raw: string, limit: number, required = false) =>
    v1Text(resolveKeeperGuideText(raw, names, required || raw.trim() ? "详见原文" : ""), limit);
  const note = (entry: KeeperGuideNoteV1): KeeperGuideNoteV1 => ({
    ...entry, title: sanitizeKeeperNoteTitle(entry.title, entry.text, keeperNames), text: text(entry.text, 8_000, true),
  });
  const publicNote = (entry: KeeperGuideNoteV1): KeeperGuideNoteV1 => ({
    ...entry, title: publicText(entry.title, 240, true), text: publicText(entry.text, 8_000, true),
  });
  const prep = guide.preparation;
  return {
    ...guide, truth: text(guide.truth, 20_000), hook: text(guide.hook, 10_000), pacing: text(guide.pacing, 10_000),
    clueTrail: guide.clueTrail.map(step => ({
      ...step, title: text(step.title, 240, true), goal: text(step.goal, 4_000),
      leadIn: text(step.leadIn, 4_000), ifStuck: text(step.ifStuck, 4_000),
      keyClues: step.keyClues.map(clue => ({
        ...clue, summary: text(clue.summary, 2_000, true), pointsTo: text(clue.pointsTo, 2_000),
      })),
    })),
    timeline: guide.timeline.map(entry => ({ when: text(entry.when, 240, true), event: text(entry.event, 4_000, true) })),
    endings: guide.endings.map(ending => ({
      title: text(ending.title, 240, true), condition: text(ending.condition, 4_000), outcome: text(ending.outcome, 4_000),
    })),
    ...(prep && { preparation: {
      ...prep, truth: note(prep.truth), hook: note(prep.hook), essentials: prep.essentials.map(note),
      playerBriefing: publicNote(prep.playerBriefing), timeline: prep.timeline.map(note), endings: prep.endings.map(note),
      ...(prep.publicClues && { publicClues: prep.publicClues.map(clue => ({
        ...clue, text: publicText(clue.text, 8_000, true), when: note(clue.when),
      })) }),
      cast: prep.cast.map(npc => ({ ...npc, notes: npc.notes.map(note) })),
      scenes: prep.scenes.map(scene => ({
        ...scene, purpose: note(scene.purpose), openingDraft: publicText(scene.openingDraft, 8_000),
        ...(scene.publicEntities && { publicEntities: scene.publicEntities.map(entity => ({
          ...entity, ...(entity.name !== undefined && { name: publicText(entity.name, 240) }),
          text: publicText(entity.text, 8_000), when: note(entity.when),
        })) }),
        actions: scene.actions.map(action => ({
          ...action, intent: text(action.intent, 500, true), response: note(action.response),
        })),
        exits: scene.exits.map(note), pitfalls: scene.pitfalls.map(note),
      })),
    } }),
  };
}

/**
 * A bounded compatibility view, not a V2 serialization or a disclosure decision.
 * Rich conditions, passages and private blueprints remain available through
 * extractModuleV2Blueprint. V1 capacity limits can truncate this view only.
 * Existing V1 packages retain object identity and are never rewritten.
 */
export function asModulePackageV1View(pkg: AnyModulePackage): ModulePackageV1 {
  if (!isModulePackageV2(pkg)) return pkg;

  const sourceNames = new Map(pkg.sourceDocuments.map(source => [source.id, source.name]));
  const sourceTitle = (text: string) => resolveModuleSourceLabel(text, sourceNames);
  const sourceDocuments: ModulePackageV1["sourceDocuments"] = pkg.sourceDocuments.map(source => ({
    id: source.id,
    name: v1Text(sourceTitle(source.name), 240),
    // V1 consumes normalized text, including when the original file was binary.
    mediaType: source.mediaType === "text/markdown" ? "text/markdown" : "text/plain",
    contentHash: source.normalizedTextSha256,
  }));
  const sourceRefs = (anchors: readonly AnchorRefV2[]) => anchors.map(anchor => ({
    sourceId: anchor.sourceId,
    start: anchor.utf16Start,
    end: anchor.utf16End,
    ...(anchor.exactQuote === undefined ? {} : { excerpt: anchor.exactQuote }),
  }));
  const locations: ModulePackageV1["locations"] = pkg.locations.map(location => ({
    id: location.id,
    name: location.safePublicName,
    description: location.keeperOverview,
    ...(location.publicFirstImpression === undefined ? {} : { playerDescription: location.publicFirstImpression }),
    // V2 aliases are not guaranteed safe public names.
    aliases: [],
    sourceRefs: sourceRefs(location.anchors),
  }));
  const items: NonNullable<ModulePackageV1["items"]> = pkg.items.map(item => ({
    id: item.id,
    name: item.publicName,
    // V1 has no separate public item description. Never insert keeperTruth here.
    description: item.publicAppearance,
    sourceRefs: sourceRefs(item.anchors),
  }));
  const npcs: ModulePackageV1["npcs"] = pkg.npcs.map(npc => ({
    id: npc.id,
    name: npc.safePublicAlias,
    description: npc.coreTruthConstraint,
    ...(npc.publicAppearance === undefined ? {} : { playerDescription: npc.publicAppearance }),
    role: npc.role,
    motivation: npc.coreTruthConstraint,
    traits: npc.roleplayHooks,
    ...(npc.statBlock === undefined ? {} : { character: {
      characteristics: npc.statBlock.characteristics,
      skills: npc.statBlock.skills,
      ...(npc.statBlock.hitPoints === undefined ? {} : { hitPoints: v1Stat(npc.statBlock.hitPoints) }),
      ...(npc.statBlock.sanity === undefined ? {} : { sanity: v1Stat(npc.statBlock.sanity) }),
    } }),
    sourceRefs: sourceRefs(npc.anchors),
  }));
  const clues: ModulePackageV1["clues"] = pkg.clues.map((clue, index) => ({
    id: clue.id,
    name: clue.publicTitle?.trim() || (clue.draftOrigin === "keeper_manual_needed"
      || clue.title.trim() === clue.keeperTruth.trim() ? `待整理线索（${index + 1}）` : clue.title),
    description: clue.keeperTruth,
    revealText: clue.draftOrigin === "keeper_manual_needed" ? "" : clue.publicDraft,
    isCore: clue.isCore,
    sourceRefs: sourceRefs(clue.anchors),
  }));
  const names = collectDisplayNames({
    ...pkg, locations, items, npcs, clues, sourceDocuments,
    suggestedChecks: pkg.checks.map(check => ({ id: check.id, skill: normalizeCoc7SkillName(check.primarySkill) })),
  }, pkg);
  const publicNames = collectPublicNames({ scenes: pkg.scenes, locations, items, npcs, clues }, pkg);
  // 真名仅用于 KP 的私密说明；可发布草稿仍只使用安全称呼。
  const keeperNames = new Map(names);
  for (const row of pkg.locations) keeperNames.set(row.id, row.trueName.trim() || row.safePublicName);
  for (const row of pkg.npcs) keeperNames.set(row.id, row.trueName.trim() || row.safePublicAlias);
  for (const row of pkg.items) keeperNames.set(row.id, row.trueName.trim() || row.publicName);
  for (const row of pkg.clues) keeperNames.set(row.id, row.title);
  const display = (text: string, limit: number) => v1Text(resolveModuleDisplayText(text, names), limit);
  const publicText = (text: string, limit: number) => v1Text(resolveModuleDisplayText(text, publicNames, "相关对象"), limit);
  const keeperText = (text: string, limit: number) => v1Text(resolveModuleDisplayText(text, keeperNames), limit);
  // 先收齐所有名称再处理交叉引用。仅修改新建的投影对象，替换后按 V1 上限截断。
  for (const row of [...locations, ...items, ...npcs, ...clues]) {
    row.name = publicText(row.name, 240) || "相关对象";
  }
  for (const row of [...locations, ...npcs]) {
    if (row.playerDescription !== undefined) row.playerDescription = publicText(row.playerDescription, 100_000);
  }
  for (const location of locations) location.description = publicText(location.description, 100_000);
  for (const item of items) item.description = publicText(item.description, 100_000);
  for (const npc of npcs) {
    if (npc.character) {
      npc.character.characteristics = Object.fromEntries(moduleStatEntries(npc.character.characteristics, names));
      npc.character.skills = Object.fromEntries(moduleStatEntries(npc.character.skills, names, true));
    }
    npc.description = keeperText(npc.description, 100_000);
    npc.role = publicText(npc.role, 1_000);
    npc.motivation = keeperText(npc.motivation, 20_000);
    npc.traits = npc.traits.map(hook => keeperText(hook, 500)).filter(Boolean);
  }
  for (const clue of clues) {
    clue.description = keeperText(clue.description, 100_000);
    clue.revealText = publicText(clue.revealText, 100_000);
  }
  const suggestedChecks: ModulePackageV1["suggestedChecks"] = pkg.checks.map(check => {
    const quarantinedRefs = quarantinedConditionRefs(check.precondition, names);
    const pendingRuling = quarantinedRefs.length === 0 ? ""
      : `\n\n【待 KP 裁定的前置条件引用（未知）】${quarantinedRefs.join("、")}`;
    return {
      id: check.id,
      skill: normalizeCoc7SkillName(display(check.primarySkill, 160)) || "检定",
      difficulty: check.difficulty,
      purpose: v1Text(resolveModuleDisplayText(check.triggerAction, names) + pendingRuling, 20_000),
      onSuccess: display(check.onSuccess.narrative, 50_000),
      onFailure: display([check.onFailure.narrative, check.onFailure.failForwardHint, check.onFailure.consequence]
        .filter((text): text is string => text !== undefined).join("\n\n"), 50_000),
      sourceRefs: sourceRefs(check.anchors),
    };
  });
  const chapters = pkg.chapters.map(chapter => ({
    ...chapter, title: keeperText(chapter.title, 240) || "章节", notes: keeperText(chapter.notes, 100_000),
  }));
  const handouts = pkg.handouts.map(handout => ({
    ...handout, name: publicText(handout.name, 240) || "资料", title: publicText(handout.title, 240) || "资料",
    description: publicText(handout.description, 100_000), content: publicText(handout.content, 200_000),
  }));
  const scenes = pkg.scenes.map(({ anchors, ...scene }) => {
    scene.name = publicText(scene.name, 240) || "场景";
    scene.description = publicText(scene.description, 100_000);
    scene.synopsis = publicText(scene.synopsis, 100_000);
    if (scene.playerDescription !== undefined) scene.playerDescription = publicText(scene.playerDescription, 8_000);
    scene.keeperNotes = keeperText(scene.keeperNotes, 100_000);
    if (scene.sourceRefs.length === 0 && anchors?.length) scene.sourceRefs = sourceRefs(anchors);
    return scene;
  });
  const keeperNotes: ModulePackageV1["keeperNotes"] = pkg.keeperNotes
    .map(note => ({ ...note, relatedEntityIds: [...note.relatedEntityIds] }));

  // V1 relations can only target V1 entities. A keeper-note proxy gives an edge
  // a valid address, preserving check -> edge links without inventing a room.
  const referencedIds = new Set(keeperNotes.flatMap(note => note.relatedEntityIds));
  for (const check of pkg.checks) {
    if (check.carrier.kind === "edge") referencedIds.add(check.carrier.entityId);
    for (const entity of check.involvedEntities) {
      if (entity.role === "target_edge") referencedIds.add(entity.entityId);
    }
    for (const edgeId of check.onSuccess.unlockedEdgeIds) referencedIds.add(edgeId);
  }
  // 仅 KP 备注使用真名，公开地点仍用 safePublicName，关联字段仍存 ID。
  const locationNames = new Map(pkg.locations.map(location =>
    [location.id, location.trueName.trim() || location.safePublicName.trim()]));
  const locationName = (id: string) => locationNames.get(id) || "未知地点";
  for (const edge of pkg.locationEdges) {
    if (keeperNotes.length >= 5_000) break;
    const needsProxy = referencedIds.has(edge.id) || edge.hiddenUntilDiscovered || edge.locked
      || edge.discoveryCheckId || edge.unlockItemId || edge.keeperNote;
    if (!needsProxy) continue;
    keeperNotes.push({
      id: edge.id,
      title: edge.publicLabel?.trim() || edge.kind,
      content: edge.keeperNote?.trim() ? edge.keeperNote
        : `[${edge.kind}] ${locationName(edge.fromLocationId)} -> ${locationName(edge.toLocationId)}${edge.hiddenUntilDiscovered ? " (hidden)" : ""}${edge.locked ? " (locked)" : ""}`,
      relatedEntityIds: [edge.fromLocationId, edge.toLocationId],
      sourceRefs: sourceRefs(edge.anchors),
    });
  }
  const allIds = new Set<string>();
  for (const entities of [chapters, scenes, locations, items, npcs, clues, handouts, suggestedChecks, keeperNotes]) {
    for (const entity of entities) allIds.add(entity.id);
  }
  for (const note of keeperNotes) {
    note.title = sanitizeKeeperNoteTitle(note.title, note.content, keeperNames);
    note.content = v1Text(resolveKeeperGuideText(note.content, keeperNames, note.content.trim() ? "详见原文" : ""), 200_000);
    note.relatedEntityIds = note.relatedEntityIds.filter(id => allIds.has(id));
  }

  const relations: ModulePackageV1["relations"] = [];
  const appendRelation = (from: string, to: string, kind: string, description: string,
    refs: z.infer<typeof sourceReferenceSchema>[] = []) => {
    if (relations.length >= 20_000 || !allIds.has(from) || !allIds.has(to)) return;
    relations.push({
      id: `v2-view-relation-${relations.length + 1}`, fromEntityId: from, toEntityId: to,
      kind, description: publicText(description, 20_000), sourceRefs: refs,
    });
  };
  const relationKeys = new Set<string>();
  const addRelation = (from: string, to: string, kind: string, description = "",
    refs: z.infer<typeof sourceReferenceSchema>[] = []) => {
    if (relations.length >= 20_000) return;
    const key = JSON.stringify([from, to, kind]);
    if (relationKeys.has(key)) return;
    relationKeys.add(key);
    appendRelation(from, to, kind, description, refs);
  };
  for (const edge of pkg.locationEdges) {
    const refs = sourceRefs(edge.anchors);
    // Parallel doors or routes can have different evidence and public labels.
    appendRelation(edge.fromLocationId, edge.toLocationId, edge.kind, edge.publicLabel ?? "", refs);
    if (edge.bidirectional && edge.toLocationId !== edge.fromLocationId) {
      appendRelation(edge.toLocationId, edge.fromLocationId, edge.kind, edge.publicLabel ?? "", refs);
    }
    if (edge.discoveryCheckId) addRelation(edge.discoveryCheckId, edge.id, "reveals", "", refs);
    if (edge.unlockItemId) addRelation(edge.unlockItemId, edge.id, "unlocks", "", refs);
  }
  for (const location of pkg.locations) {
    if (location.parentLocationId) addRelation(location.id, location.parentLocationId, "located_at");
  }
  for (const item of pkg.items) {
    const holder = item.initialHolder;
    if (holder.kind === "location") addRelation(item.id, holder.locationId, "located_at");
    else if (holder.kind === "npc") addRelation(item.id, holder.npcId, "located_at");
    else if (holder.kind === "scene") addRelation(item.id, holder.sceneId, "located_at");
  }
  for (const check of pkg.checks) {
    const refs = sourceRefs(check.anchors);
    addRelation(check.id, check.carrier.entityId, "examines", "", refs);
    for (const involved of check.involvedEntities) addRelation(check.id, involved.entityId, "examines", involved.role, refs);
    for (const clueId of check.onSuccess.unlockedClueIds) addRelation(check.id, clueId, "reveals", "", refs);
    for (const edgeId of check.onSuccess.unlockedEdgeIds) addRelation(check.id, edgeId, "unlocks", "", refs);
  }
  for (const clue of pkg.clues) {
    const refs = sourceRefs(clue.anchors);
    for (const path of clue.discoveryPaths) {
      if (path.carrierEntityId) addRelation(path.carrierEntityId, clue.id, "reveals", path.method, refs);
      if (path.checkId) addRelation(path.checkId, clue.id, "reveals", path.method, refs);
    }
  }

  const view = modulePackageSchema.parse({
    schemaVersion: 1,
    moduleId: pkg.moduleId,
    revision: pkg.revision,
    metadata: {
      ...pkg.metadata,
      title: publicText(pkg.metadata.title, 240) || "模组",
      authors: pkg.metadata.authors.map(author => publicText(author, 160)).filter(Boolean),
      summary: publicText(pkg.metadata.summary, 50_000),
      ...(pkg.metadata.source && { source: v1Text(sourceTitle(pkg.metadata.source), 500) }),
    },
    overview: v1Text(resolveKeeperGuideText(pkg.overview, keeperNames, pkg.overview.trim() ? "详见原文" : ""), 200_000),
    sourceDocuments, chapters, scenes, locations, items, npcs, clues, handouts,
    suggestedChecks, keeperNotes, relations,
    ...(pkg.keeperGuide === undefined ? {} : { keeperGuide: keeperGuideForDisplay(pkg.keeperGuide, publicNames, keeperNames) }),
    extensions: pkg.extensions,
  });
  v2Blueprints.set(view, pkg);
  return view;
}
