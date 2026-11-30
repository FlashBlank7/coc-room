import { z } from "zod";

import {
  entityIdSchema,
  extensionsSchema,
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
  publicClues: z.array(z.object({
    clueId: entityIdSchema,
    text: z.string().min(1).max(8_000),
    when: keeperGuideNoteSchema,
  }).strict()).max(200).optional(),
  timeline: z.array(keeperGuideNoteSchema).max(50),
  endings: z.array(keeperGuideNoteSchema).max(20),
  cast: z.array(z.object({
    npcId: entityIdSchema,
    notes: z.array(keeperGuideNoteSchema).min(1).max(8),
  }).strict()).max(100),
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
  }).strict()).max(100),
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

export const keeperEvidenceSchema = z.object({
  facts: z.array(z.object({
    id: entityIdSchema,
    category: z.enum(["truth", "route", "disclosure", "check", "timing", "contradiction"]),
    sceneIds: z.array(entityIdSchema).max(2_000),
    note: keeperGuideNoteSchema,
  }).strict()).min(1).max(300),
}).strict();

export const keeperPlanSchema = z.object({
  scenes: z.array(z.object({
    sceneId: entityIdSchema,
    factIds: z.array(entityIdSchema).max(300),
    purpose: z.string().min(1).max(2_000),
    alternativeRoutes: keeperGuideNoteSchema,
  }).strict()).max(2_000),
}).strict();

export const keeperReviewSchema = z.object({
  checks: z.array(z.object({
    factId: entityIdSchema,
    verdict: z.enum(["covered", "issue", "not-applicable"]),
    reason: z.string().min(1).max(2_000),
  }).strict()).max(300),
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
    clueTrail: z.array(keeperGuideStepSchema).max(100),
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
    extensions: extensionsSchema,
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

function quarantinedConditionRefs(condition: ModuleConditionExprV2 | undefined): string[] {
  switch (condition?.kind) {
    case "quarantined_ref": return [`${condition.rawRef}(${condition.reason})`];
    case "all":
    case "any": return condition.items.flatMap(quarantinedConditionRefs);
    case "not": return quarantinedConditionRefs(condition.item);
    default: return [];
  }
}

/**
 * A bounded compatibility view, not a V2 serialization or a disclosure decision.
 * Rich conditions, passages and private blueprints remain available through
 * extractModuleV2Blueprint. V1 capacity limits can truncate this view only.
 * Existing V1 packages retain object identity and are never rewritten.
 */
export function asModulePackageV1View(pkg: AnyModulePackage): ModulePackageV1 {
  if (!isModulePackageV2(pkg)) return pkg;

  const sourceDocuments: ModulePackageV1["sourceDocuments"] = pkg.sourceDocuments.map(source => ({
    id: source.id,
    name: source.name,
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
    traits: npc.roleplayHooks.map(hook => v1Text(hook, 500)),
    ...(npc.statBlock === undefined ? {} : { character: {
      characteristics: Object.fromEntries(Object.entries(npc.statBlock.characteristics).map(([key, value]) => [key, v1Stat(value)])),
      skills: Object.fromEntries(Object.entries(npc.statBlock.skills).map(([key, value]) => [key, v1Stat(value)])),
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
  const suggestedChecks: ModulePackageV1["suggestedChecks"] = pkg.checks.map(check => {
    const quarantinedRefs = quarantinedConditionRefs(check.precondition);
    const pendingRuling = quarantinedRefs.length === 0 ? ""
      : `\n\n【待 KP 裁定的前置条件引用（未知）】${quarantinedRefs.join("、")}`;
    return {
      id: check.id,
      skill: check.primarySkill,
      difficulty: check.difficulty,
      purpose: v1Text(check.triggerAction + pendingRuling, 20_000),
      onSuccess: v1Text(check.onSuccess.narrative, 50_000),
      onFailure: v1Text([check.onFailure.narrative, check.onFailure.failForwardHint, check.onFailure.consequence]
        .filter((text): text is string => text !== undefined).join("\n\n"), 50_000),
      sourceRefs: sourceRefs(check.anchors),
    };
  });
  const { handouts, chapters } = pkg;
  const scenes = pkg.scenes.map(({ anchors, ...scene }) => {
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
  for (const edge of pkg.locationEdges) {
    if (keeperNotes.length >= 5_000) break;
    const needsProxy = referencedIds.has(edge.id) || edge.hiddenUntilDiscovered || edge.locked
      || edge.discoveryCheckId || edge.unlockItemId || edge.keeperNote;
    if (!needsProxy) continue;
    keeperNotes.push({
      id: edge.id,
      title: edge.publicLabel?.trim() || edge.kind,
      content: edge.keeperNote?.trim() ? edge.keeperNote
        : `[${edge.kind}] ${edge.fromLocationId} -> ${edge.toLocationId}${edge.hiddenUntilDiscovered ? " (hidden)" : ""}${edge.locked ? " (locked)" : ""}`,
      relatedEntityIds: [edge.fromLocationId, edge.toLocationId],
      sourceRefs: sourceRefs(edge.anchors),
    });
  }
  const allIds = new Set<string>();
  for (const entities of [chapters, scenes, locations, items, npcs, clues, handouts, suggestedChecks, keeperNotes]) {
    for (const entity of entities) allIds.add(entity.id);
  }
  for (const note of keeperNotes) note.relatedEntityIds = note.relatedEntityIds.filter(id => allIds.has(id));

  const relations: ModulePackageV1["relations"] = [];
  const appendRelation = (from: string, to: string, kind: string, description: string,
    refs: z.infer<typeof sourceReferenceSchema>[] = []) => {
    if (relations.length >= 20_000 || !allIds.has(from) || !allIds.has(to)) return;
    relations.push({
      id: `v2-view-relation-${relations.length + 1}`, fromEntityId: from, toEntityId: to,
      kind, description, sourceRefs: refs,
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
    metadata: pkg.metadata,
    overview: pkg.overview,
    sourceDocuments, chapters, scenes, locations, items, npcs, clues, handouts,
    suggestedChecks, keeperNotes, relations,
    ...(pkg.keeperGuide === undefined ? {} : { keeperGuide: pkg.keeperGuide }),
    extensions: pkg.extensions,
  });
  v2Blueprints.set(view, pkg);
  return view;
}
