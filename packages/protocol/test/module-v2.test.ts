import { describe, expect, it } from "vitest";

import {
  anchorRefV2Schema,
  anyModulePackageSchema,
  asModulePackageV1View,
  buildOriginalSourceExtension,
  buildParserStampExtension,
  buildSessionZeroExtension,
  createPublicSessionZeroBriefV2,
  createPublicModuleCatalogV2,
  getModuleOriginalSource,
  getModuleParserStamp,
  getModuleSessionZero,
  keeperPreparationSchema,
  normalizeCoc7SkillName,
  ORIGINAL_SOURCE_EXTENSION_KEY,
  PARSER_STAMP_EXTENSION_KEY,
  SESSION_ZERO_EXTENSION_KEY,
  sessionZeroBriefV1Schema,
  resolveModuleSourceLabel,
  checkBlueprintV2Schema,
  cleanSourceMarkersForDisplay,
  clueBlueprintV2Schema,
  diagnosticsQuarantineV2Schema,
  endingBlueprintV2Schema,
  evaluateModuleConditionTriState,
  extractModuleV2Blueprint,
  isModulePackageV2,
  itemBlueprintV2Schema,
  locationBlueprintV2Schema,
  locationEdgeBlueprintV2Schema,
  moduleConditionExprV2Schema,
  modulePackageSchema,
  modulePackageV2Schema,
  moduleSourceDocV2Schema,
  npcBlueprintV2Schema,
  passageBlockV2Schema,
  pregenCharacterBlueprintV2Schema,
  formatConditionForDisplay, sanitizeKeeperNoteTitle, sanitizeModuleDisplayText, isTruncatedSourceFragment,
  moduleEntityDisplayNames, resolveKeeperGuideText,
  sentinelRuleV2Schema,
  validateModulePackageV2TextSpans,
  validateUtf16SpanInText,
  type ModuleConditionExprV2,
  type ModulePackageV1,
  type ModulePackageV2,
} from "../src";

const quote = "原文🔑锚定的秘密";
const sourceText = `旧宅入口${quote}`.padEnd(500, "。");
const anchor = () => ({
  passageId: "P0001", sourceId: "source-pdf", utf16Start: 4, utf16End: 4 + quote.length, exactQuote: quote,
});
const sourceRefs = () => [{ sourceId: "source-pdf", start: 4, end: 4 + quote.length, excerpt: quote }];

/** A fresh rich fixture for schema, graph, projection, and subsequent M0 regressions. */
export function moduleV2Fixture(): ModulePackageV2 {
  return {
    schemaVersion: 2,
    moduleId: "module-v2",
    revision: 3,
    metadata: {
      title: "旧宅的暗室",
      authors: ["测试作者"],
      language: "zh-CN",
      summary: "含有子空间、随身道具与多路径线索的模组。",
      createdAt: "2026-11-30T00:00:00.000Z",
      updatedAt: "2026-11-30T01:00:00.000Z",
    },
    overview: "调查旧宅与失踪者。",
    sourceDocuments: [{
      id: "source-pdf", name: "旧宅.pdf", mediaType: "application/pdf",
      fileSha256: "a".repeat(64), normalizedTextSha256: "b".repeat(64), utf16Length: sourceText.length,
    }],
    passages: [{
      passageId: "P0001", sourceId: "source-pdf", utf16Start: 0, utf16End: 250,
      pageNumber: 1, headingPath: ["第一章", "旧宅"], kind: "prose",
      extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: ["leaving"],
    }, {
      passageId: "P0002", sourceId: "source-pdf", utf16Start: 250, utf16End: 500,
      pageNumber: 2, headingPath: ["附录", "奖励"], kind: "table",
      extractionOrigin: "table_structured", layoutWarnings: ["table_header_uncertain"],
      sentinelTags: ["ending", "san_reward"],
    }],
    chapters: [{ id: "chapter-1", title: "调查", order: 0, sceneIds: ["scene-1"], notes: "" }],
    scenes: [{
      id: "scene-1", name: "进入旧宅", description: "KP 场景说明", playerDescription: "雨中的旧宅。",
      synopsis: "调查入口", locationIds: ["location-hall", "location-secret"], itemIds: ["item-key"],
      npcIds: ["npc-caretaker"], clueIds: ["clue-door"], handoutIds: ["handout-letter"],
      suggestedCheckIds: ["check-wall"], keeperNotes: "幕后场景秘密", sourceRefs: sourceRefs(),
    }],
    locations: [{
      id: "location-hall", trueName: "祭祀入口", safePublicName: "门厅", aliases: ["入口"],
      publicFirstImpression: "墙边摆着一只旧柜子。", keeperOverview: "幕后地点秘密",
      conditionalVariants: [{ id: "variant-open", condition: { kind: "flag", key: "door_open", equals: true },
        publicText: "柜后露出一道窄门。", keeperNote: "仅在门打开后使用", unlockedClueIds: ["clue-door"] }],
      anchors: [anchor()],
    }, {
      id: "location-secret", trueName: "献祭暗室", safePublicName: "小房间", aliases: [],
      parentLocationId: "location-hall", keeperOverview: "幕后暗室秘密", conditionalVariants: [], anchors: [anchor()],
    }],
    locationEdges: [{
      id: "edge-door", fromLocationId: "location-hall", toLocationId: "location-secret", kind: "hidden_passage",
      bidirectional: true, hiddenUntilDiscovered: true, locked: true, discoveryCheckId: "check-wall",
      unlockItemId: "item-key", publicLabel: "窄门", keeperNote: "幕后通路秘密", anchors: [anchor()],
    }],
    items: [{
      id: "item-key", trueName: "献祭钥匙", publicName: "铜钥匙", publicAppearance: "一把有铜锈的钥匙。",
      keeperTruth: "幕后道具秘密", portable: true,
      initialHolder: { kind: "npc", npcId: "npc-caretaker" }, anchors: [anchor()],
    }],
    npcs: [{
      id: "npc-caretaker", trueName: "教团首领", safePublicAlias: "看门人", aliases: ["老人"],
      publicAppearance: "穿着雨衣的老人。", role: "引路人", coreTruthConstraint: "幕后人物秘密",
      roleplayHooks: ["说话前总是抚平衣角。"],
      dialogueTopics: [{ topic: "墙壁", triggerKeywords: ["空鼓", "暗门"], disclosure: "requires_check",
        checkId: "check-wall", responseSummary: "他避开了你的目光。", revealedClueIds: ["clue-door"] }],
      statBlock: { characteristics: { POW: 60 }, skills: { 侦查: 50 }, hitPoints: 10, sanity: 40, magicPoints: 12 },
      mergeEvidencePassageIds: ["P0001", "P0002"], anchors: [anchor()],
    }],
    pregenCharacters: [{
      id: "pregen-reporter", name: "记者", occupation: "记者", characteristics: { INT: 70 }, skills: { 侦查: 60 },
      initialItemIds: ["item-key"], publicBackstory: "受邀调查旧宅。", secretHook: "席位私密身世", anchors: [anchor()],
    }],
    checks: [{
      id: "check-wall", carrier: { kind: "item", entityId: "item-key" },
      involvedEntities: [{ role: "tool_item", entityId: "item-key" }, { role: "target_location", entityId: "location-hall" },
        { role: "target_npc", entityId: "npc-caretaker" }, { role: "target_edge", entityId: "edge-door" }],
      primarySkill: "侦查", alternativeSkills: ["聆听"], difficulty: "hard", triggerAction: "敲击墙壁听空鼓",
      triggerKeywords: ["敲墙", "空鼓", "护墙板"],
      precondition: { kind: "all", items: [{ kind: "holds_item", itemId: "item-key" },
        { kind: "at_location", locationId: "location-hall" }] },
      onSuccess: { narrative: "你发现了一道窄门。", unlockedClueIds: ["clue-door"], unlockedEdgeIds: ["edge-door"],
        flagUpdates: { door_found: true, attempts: 1, route: "wall" } },
      onFailure: { narrative: "响声引来了看门人。", failForwardHint: "他似乎知道这面墙的来历。", consequence: "时间推进" },
      pushable: true, pushConsequence: "损坏墙板", anchors: [anchor()],
    }],
    clues: [{
      id: "clue-door", title: "墙后的门", keeperTruth: "幕后线索秘密", publicDraft: "墙后还有一处空间。",
      draftOrigin: "safe_paraphrase", isCore: true,
      discoveryPaths: [{ id: "path-check", method: "check", carrierEntityId: "location-hall", checkId: "check-wall",
        minSuccessLevel: "hard", description: "敲墙听音" },
      { id: "path-ask", method: "ask_npc", carrierEntityId: "npc-caretaker", description: "向看门人询问" },
      { id: "path-item", method: "inspect_item", carrierEntityId: "item-key", description: "观察钥匙的磨损",
        condition: { kind: "day_range", minDay: 1, maxDay: 3 } }], anchors: [anchor()],
    }],
    handouts: [{ id: "handout-letter", name: "信", title: "一封旧信", description: "信件", content: "天黑前离开。", sourceRefs: sourceRefs() }],
    sentinelRules: [{
      id: "sentinel-leave", category: "leaving", title: "离场", summary: "离开后仍可回来。",
      triggerCondition: { kind: "not", item: { kind: "at_location", locationId: "location-hall" } }, anchors: [anchor()],
    }],
    endings: [{
      id: "ending-safe", title: "平安离开", condition: { kind: "has_clue", clueId: "clue-door" },
      publicOutcomeDraft: "你们带着证据离开了。", keeperEpilogueNotes: "幕后结局秘密", sanRewardFormula: "1d6", anchors: [anchor()],
    }],
    keeperNotes: [{ id: "note-pacing", title: "节奏", content: "保留询问路线。", relatedEntityIds: ["scene-1", "edge-door"], sourceRefs: sourceRefs() }],
    diagnostics: {
      quarantinedItems: [{ rawKind: "check", rawId: "broken-check", stage: "stage-3", reason: "未解析的门", passageIds: ["P0001"] }],
      ambiguousAliases: [{ alias: "老人", candidateEntityIds: ["npc-caretaker"], scope: "旧宅", passageIds: ["P0001"] }],
      warnings: ["扫描页需人工核对"],
    },
    keeperGuide: { schemaVersion: 1, truth: "幕后真相", hook: "调查邀请", clueTrail: [], timeline: [], endings: [], pacing: "保持节奏" },
    extensions: { "test.namespace": { preserved: true } },
  };
}

function expectInvalid(mutate: (pkg: ModulePackageV2) => void): void {
  const pkg = moduleV2Fixture();
  mutate(pkg);
  expect(modulePackageV2Schema.safeParse(pkg).success).toBe(false);
}

describe("UTF-16 exact source spans", () => {
  it.each([
    ["中文正文", 0, 4, "中文正文"],
    ["A😀B", 1, 3, "😀"],
    ["A😀B", 0, 4, "A😀B"],
    ["e\u0301", 0, 2, "e\u0301"],
    ["e\u0301", 0, 2, "é"],
  ])("accepts whole UTF-16 slices: %s [%i, %i)", (text, start, end, quote) => {
    expect(validateUtf16SpanInText(text, start, end, quote).ok).toBe(true);
    expect(validateUtf16SpanInText(text, start, end).ok).toBe(true);
  });

  it.each([
    ["A😀B", 2, 3], ["A😀B", 1, 2], ["A😀B", 0, 2], ["A😀B", 2, 4],
    ["ab", -1, 1], ["ab", 0, 3], ["ab", 1, 1], ["ab", 2, 1], ["", 0, 0],
    ["ab", 0.5, 1], ["ab", 0, 1.5], ["ab", NaN, 1], ["ab", 0, Infinity],
  ])("rejects invalid or surrogate-splitting span: %s [%s, %s)", (text, start, end) => {
    const result = validateUtf16SpanInText(text, start, end);
    expect(result.ok).toBe(false);
    expect(result.reason).toEqual(expect.any(String));
    expect(result.reason!.length).toBeGreaterThan(0);
  });

  it("rejects quote mismatches even when bounds are valid", () => {
    expect(validateUtf16SpanInText("A😀B", 1, 3, "B").ok).toBe(false);
    expect(validateUtf16SpanInText("正文", 0, 2, "").ok).toBe(false);
  });

  it("uses the scene reference's own document to validate an unquoted emoji boundary", () => {
    const pkg = moduleV2Fixture();
    const text = "A😀BC";
    pkg.sourceDocuments.push({ ...pkg.sourceDocuments[0]!, id: "s", utf16Length: text.length });
    pkg.passages.push({ ...pkg.passages[0]!, passageId: "emoji", sourceId: "s", utf16End: text.length });
    const scene = pkg.scenes[0]!;
    scene.anchors = [anchor()];
    scene.sourceRefs = [{ sourceId: "s", start: 2, end: 3 }];
    const texts = { "source-pdf": sourceText, s: text };
    const invalid = validateModulePackageV2TextSpans(modulePackageV2Schema.parse(pkg), texts);
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toHaveLength(1);
    expect(invalid.errors[0]).toMatch(/surrogate pair/i);
    scene.sourceRefs[0]!.excerpt = text.slice(2, 3);
    expect(modulePackageV2Schema.safeParse(pkg).error?.issues).toContainEqual(
      expect.objectContaining({ path: ["scenes", 0, "sourceRefs", 0, "excerpt"] }),
    );
    scene.sourceRefs = [{ sourceId: "s", start: 3, end: 4 }];
    expect(text.slice(3, 4)).toBe("B");
    const parsed = modulePackageV2Schema.parse(pkg);
    expect(validateModulePackageV2TextSpans(parsed, texts)).toEqual({ ok: true, errors: [] });
    expect(validateModulePackageV2TextSpans(parsed, { "source-pdf": sourceText }).ok).toBe(false);
    expect(validateModulePackageV2TextSpans(parsed, sourceText).ok).toBe(false);
  });

  it("checks passage boundaries, every entity's quotes, and both kinds of scene reference", () => {
    const pkg = moduleV2Fixture();
    pkg.scenes[0]!.anchors = [anchor()];
    expect(validateModulePackageV2TextSpans(pkg, sourceText)).toEqual({ ok: true, errors: [] });
    for (const collection of ["scenes", "locations", "locationEdges", "items", "npcs", "pregenCharacters",
      "checks", "clues", "sentinelRules", "endings"] as const) {
      const entry = pkg[collection][0]!.anchors![0]!;
      entry.exactQuote = "wrong";
      expect(validateModulePackageV2TextSpans(pkg, sourceText).ok, collection).toBe(false);
      entry.exactQuote = quote;
    }
    for (const collection of ["scenes", "handouts", "keeperNotes"] as const) {
      pkg[collection][0]!.sourceRefs[0]!.excerpt = "wrong";
      expect(validateModulePackageV2TextSpans(pkg, sourceText).ok, collection).toBe(false);
      pkg[collection][0]!.sourceRefs[0]!.excerpt = quote;
    }
    pkg.passages.push({ ...pkg.passages[0]!, passageId: "split", utf16End: sourceText.indexOf("🔑") + 1 });
    expect(validateModulePackageV2TextSpans(modulePackageV2Schema.parse(pkg), sourceText).ok).toBe(false);
  });
});

describe("Kleene three-valued module conditions", () => {
  const facts = {
    clueIds: new Set(["clue-door"]), heldItemIds: new Set(["item-key"]), locationIds: new Set(["location-hall"]),
    day: 2, flags: { yes: true, no: false, count: 2, route: "wall" },
  };
  const truth: Record<"true" | "false" | "unknown", ModuleConditionExprV2> = {
    true: { kind: "flag", key: "yes", equals: true }, false: { kind: "flag", key: "no", equals: true },
    unknown: { kind: "quarantined_ref", rawRef: "broken_secret_door", reason: "unresolved" },
  };
  const states = ["true", "false", "unknown"] as const;

  for (const a of states) for (const b of states) {
    it(`evaluates K3 all(${a}, ${b}) and any(${a}, ${b})`, () => {
      const expectedAll = a === "false" || b === "false" ? "false" : a === "true" && b === "true" ? "true" : "unknown";
      const expectedAny = a === "true" || b === "true" ? "true" : a === "false" && b === "false" ? "false" : "unknown";
      expect(evaluateModuleConditionTriState({ kind: "all", items: [truth[a], truth[b]] }, facts)).toBe(expectedAll);
      expect(evaluateModuleConditionTriState({ kind: "any", items: [truth[a], truth[b]] }, facts)).toBe(expectedAny);
    });
  }

  it.each(states)("evaluates K3 not(%s)", (state) => {
    expect(evaluateModuleConditionTriState({ kind: "not", item: truth[state] }, facts))
      .toBe(state === "true" ? "false" : state === "false" ? "true" : "unknown");
  });

  it("never promotes a quarantined required dependency to true", () => {
    const expr: ModuleConditionExprV2 = { kind: "all", items: [{ kind: "holds_item", itemId: "item-key" }, truth.unknown] };
    expect(evaluateModuleConditionTriState(expr, facts)).toBe("unknown");
    expect(evaluateModuleConditionTriState({ kind: "not", item: expr }, facts)).toBe("unknown");
  });

  it("checks facts and inclusive, one-sided day ranges without mutating input", () => {
    const leaves: ModuleConditionExprV2[] = [
      { kind: "has_clue", clueId: "clue-door" }, { kind: "holds_item", itemId: "item-key" },
      { kind: "at_location", locationId: "location-hall" }, { kind: "day_range", minDay: 2, maxDay: 2 },
      { kind: "day_range", minDay: 2 }, { kind: "day_range", maxDay: 2 },
      { kind: "flag", key: "count", equals: 2 }, { kind: "flag", key: "route", equals: "wall" },
    ];
    const before = structuredClone(facts);
    for (const expr of leaves) expect(evaluateModuleConditionTriState(expr, facts)).toBe("true");
    for (const expr of [
      { kind: "has_clue", clueId: "missing" }, { kind: "holds_item", itemId: "missing" },
      { kind: "at_location", locationId: "missing" }, { kind: "day_range", minDay: 3 },
      { kind: "day_range", maxDay: 1 }, { kind: "flag", key: "count", equals: "2" },
    ] satisfies ModuleConditionExprV2[]) expect(evaluateModuleConditionTriState(expr, facts)).toBe("false");
    expect(facts).toEqual(before);
  });

  it.each([
    { kind: "has_clue", clueId: "clue-door" }, { kind: "holds_item", itemId: "item-key" },
    { kind: "at_location", locationId: "location-hall" },
  ] satisfies ModuleConditionExprV2[])("treats unresolved $kind IDs as unknown even if present in facts", (expr) => {
    expect(evaluateModuleConditionTriState(expr, { ...facts, validEntityIds: new Set() })).toBe("unknown");
    expect(evaluateModuleConditionTriState(expr, { ...facts, validEntityIds: new Set(["clue-door", "item-key", "location-hall"]) })).toBe("true");
  });
});

describe("strict V2 component schemas and limits", () => {
  it("accepts PDF, DOCX, Markdown, and plain-text sources with exact SHA-256 hashes", () => {
    for (const mediaType of ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/markdown", "text/plain"]) {
      expect(moduleSourceDocV2Schema.safeParse({ ...moduleV2Fixture().sourceDocuments[0], mediaType }).success).toBe(true);
    }
    for (const field of ["fileSha256", "normalizedTextSha256"]) {
      for (const value of ["a".repeat(63), "a".repeat(65), "g".repeat(64)]) {
        expect(moduleSourceDocV2Schema.safeParse({ ...moduleV2Fixture().sourceDocuments[0], [field]: value }).success).toBe(false);
      }
    }
  });

  it("defaults only extraction origin and requires ordered nonempty spans", () => {
    const { extractionOrigin: _origin, ...passage } = moduleV2Fixture().passages[0]!;
    expect(passageBlockV2Schema.parse(passage).extractionOrigin).toBe("digital_text");
    for (const span of [{ utf16Start: 4, utf16End: 4 }, { utf16Start: 4, utf16End: 3 }, { utf16Start: -1, utf16End: 3 }]) {
      expect(passageBlockV2Schema.safeParse({ ...passage, ...span }).success).toBe(false);
      expect(anchorRefV2Schema.safeParse({ ...anchor(), ...span }).success).toBe(false);
    }
  });

  const components = [
    ["source", moduleSourceDocV2Schema, () => moduleV2Fixture().sourceDocuments[0]],
    ["passage", passageBlockV2Schema, () => moduleV2Fixture().passages[0]],
    ["anchor", anchorRefV2Schema, anchor],
    ["location", locationBlueprintV2Schema, () => moduleV2Fixture().locations[0]],
    ["edge", locationEdgeBlueprintV2Schema, () => moduleV2Fixture().locationEdges[0]],
    ["item", itemBlueprintV2Schema, () => moduleV2Fixture().items[0]],
    ["npc", npcBlueprintV2Schema, () => moduleV2Fixture().npcs[0]],
    ["pregen", pregenCharacterBlueprintV2Schema, () => moduleV2Fixture().pregenCharacters[0]],
    ["check", checkBlueprintV2Schema, () => moduleV2Fixture().checks[0]],
    ["clue", clueBlueprintV2Schema, () => moduleV2Fixture().clues[0]],
    ["sentinel", sentinelRuleV2Schema, () => moduleV2Fixture().sentinelRules[0]],
    ["ending", endingBlueprintV2Schema, () => moduleV2Fixture().endings[0]],
    ["diagnostics", diagnosticsQuarantineV2Schema, () => moduleV2Fixture().diagnostics],
    ["condition", moduleConditionExprV2Schema, () => ({ kind: "flag", key: "door", equals: true })],
  ] as const;
  for (const [name, schema, fixture] of components) {
    it(`rejects unknown fields on ${name}`, () => {
      expect(schema.safeParse(fixture()).success).toBe(true);
      expect(schema.safeParse({ ...fixture(), unexpected: true }).success).toBe(false);
    });
  }

  it.each([
    { kind: "all", items: [] }, { kind: "any", items: [] },
    { kind: "all", items: Array.from({ length: 17 }, () => ({ kind: "flag", key: "x", equals: true })) },
    { kind: "day_range", minDay: 3, maxDay: 2 }, { kind: "day_range", minDay: 1.5 },
    { kind: "flag", key: "x", equals: null }, { kind: "flag", key: "x", equals: {} },
    { kind: "not", item: { kind: "has_clue", clueId: "clue-1", unexpected: true } },
    { kind: "all", items: [{ kind: "not", item: { kind: "unknown" } }] },
  ])("rejects malformed recursive condition %j", (expr) => {
    expect(moduleConditionExprV2Schema.safeParse(expr).success).toBe(false);
  });

  it("accepts all condition leaves and a nested expression at the array limit", () => {
    const leaves: ModuleConditionExprV2[] = [
      { kind: "has_clue", clueId: "clue-door" }, { kind: "holds_item", itemId: "item-key" },
      { kind: "at_location", locationId: "location-hall" }, { kind: "day_range", minDay: 1, maxDay: 3 },
      { kind: "flag", key: "x", equals: false }, { kind: "quarantined_ref", rawRef: "broken", reason: "unresolved" },
    ];
    for (const leaf of leaves) expect(moduleConditionExprV2Schema.safeParse(leaf).success).toBe(true);
    expect(moduleConditionExprV2Schema.safeParse({ kind: "all", items: Array.from({ length: 16 }, () => ({ kind: "not", item: leaves[0] })) }).success).toBe(true);
  });

  const limits: Array<[string, (pkg: ModulePackageV2) => void]> = [
    ["source name", (p) => { p.sourceDocuments[0]!.name = "x".repeat(241); }],
    ["source length", (p) => { p.sourceDocuments[0]!.utf16Length = -1; }],
    ["heading depth", (p) => { p.passages[0]!.headingPath = Array(17).fill("heading"); }],
    ["heading length", (p) => { p.passages[0]!.headingPath = ["x".repeat(241)]; }],
    ["layout warnings", (p) => { p.passages[0]!.layoutWarnings = Array(9).fill("low_text_scan"); }],
    ["sentinel tags", (p) => { p.passages[0]!.sentinelTags = Array(6).fill("ending"); }],
    ["quote length", (p) => { p.locations[0]!.anchors[0]!.exactQuote = "x".repeat(2001); }],
    ["blueprint anchors", (p) => { p.locations[0]!.anchors = Array.from({ length: 101 }, anchor); }],
    ["scene anchors", (p) => { p.scenes[0]!.anchors = Array.from({ length: 101 }, anchor); }],
    ["edge anchors", (p) => { p.locationEdges[0]!.anchors = Array.from({ length: 51 }, anchor); }],
    ["pregen anchors", (p) => { p.pregenCharacters[0]!.anchors = Array.from({ length: 51 }, anchor); }],
    ["sentinel anchors", (p) => { p.sentinelRules[0]!.anchors = Array.from({ length: 33 }, anchor); }],
    ["location aliases", (p) => { p.locations[0]!.aliases = Array(51).fill("alias"); }],
    ["location variants", (p) => { p.locations[0]!.conditionalVariants = Array(33).fill(p.locations[0]!.conditionalVariants[0]); }],
    ["public appearance", (p) => { p.items[0]!.publicAppearance = "x".repeat(8001); }],
    ["core truth", (p) => { p.npcs[0]!.coreTruthConstraint = "x".repeat(20001); }],
    ["roleplay hook", (p) => { p.npcs[0]!.roleplayHooks = ["x".repeat(1001)]; }],
    ["roleplay hooks", (p) => { p.npcs[0]!.roleplayHooks = Array(51).fill("hook"); }],
    ["dialogue topics", (p) => { p.npcs[0]!.dialogueTopics = Array(61).fill(p.npcs[0]!.dialogueTopics[0]); }],
    ["merge evidence", (p) => { p.npcs[0]!.mergeEvidencePassageIds = Array(51).fill("P0001"); }],
    ["pregen items", (p) => { p.pregenCharacters[0]!.initialItemIds = Array(33).fill("item-key"); }],
    ["pregen backstory", (p) => { p.pregenCharacters[0]!.publicBackstory = "x".repeat(16001); }],
    ["involved entities", (p) => { p.checks[0]!.involvedEntities = Array(13).fill({ role: "tool_item", entityId: "item-key" }); }],
    ["alternative skills", (p) => { p.checks[0]!.alternativeSkills = Array(13).fill("侦查"); }],
    ["trigger keywords", (p) => { p.checks[0]!.triggerKeywords = Array(33).fill("空鼓"); }],
    ["trigger keyword length", (p) => { p.checks[0]!.triggerKeywords = ["x".repeat(81)]; }],
    ["empty trigger action", (p) => { p.checks[0]!.triggerAction = ""; }],
    ["empty primary skill", (p) => { p.checks[0]!.primarySkill = ""; }],
    ["empty discovery paths", (p) => { p.clues[0]!.discoveryPaths = []; }],
    ["discovery paths", (p) => { p.clues[0]!.discoveryPaths = Array(17).fill(p.clues[0]!.discoveryPaths[0]); }],
    ["sentinel summary", (p) => { p.sentinelRules[0]!.summary = "x".repeat(501); }],
    ["ending draft", (p) => { p.endings[0]!.publicOutcomeDraft = "x".repeat(20001); }],
    ["ending reward formula", (p) => { p.endings[0]!.sanRewardFormula = "x".repeat(241); }],
    ["diagnostics quarantine", (p) => { p.diagnostics.quarantinedItems = Array(1001).fill(p.diagnostics.quarantinedItems[0]); }],
    ["diagnostics aliases", (p) => { p.diagnostics.ambiguousAliases = Array(501).fill(p.diagnostics.ambiguousAliases[0]); }],
    ["diagnostics warnings", (p) => { p.diagnostics.warnings = Array(1001).fill("warning"); }],
  ];
  it.each(limits)("enforces the %s limit", (_label, mutate) => expectInvalid(mutate));

  it("requires anchors where the frozen contract requires provenance", () => {
    for (const collection of ["locations", "items", "npcs", "checks", "clues", "sentinelRules", "endings"] as const) {
      expectInvalid((p) => { p[collection][0]!.anchors = []; });
    }
    const pkg = moduleV2Fixture();
    pkg.locationEdges[0]!.anchors = [];
    pkg.pregenCharacters[0]!.anchors = [];
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
  });
});

describe("V2 package graph and provenance integrity", () => {
  it("accepts a rich, anchored PDF package with multi-path discovery and quarantine", () => {
    const pkg = modulePackageV2Schema.parse(moduleV2Fixture());
    expect(pkg.sourceDocuments[0]!.mediaType).toBe("application/pdf");
    expect(pkg.clues[0]!.discoveryPaths).toHaveLength(3);
    expect(pkg.npcs[0]!.statBlock?.magicPoints).toBe(12);
    expect(pkg.extensions).toEqual({ "test.namespace": { preserved: true } });
    expect(anyModulePackageSchema.parse(pkg).schemaVersion).toBe(2);
    expect(isModulePackageV2(pkg)).toBe(true);
  });

  const badRefs: Array<[string, (pkg: ModulePackageV2) => void]> = [
    ["clue carrier type", (p) => { p.checks[0]!.carrier = { kind: "clue", entityId: "edge-door" }; }],
    ["edge carrier type", (p) => { p.checks[0]!.carrier = { kind: "edge", entityId: "clue-door" }; }],
    ["passage source", (p) => { p.passages[0]!.sourceId = "missing"; }],
    ["chapter scene", (p) => { p.chapters[0]!.sceneIds = ["npc-caretaker"]; }],
    ["scene location", (p) => { p.scenes[0]!.locationIds = ["item-key"]; }],
    ["scene item", (p) => { p.scenes[0]!.itemIds = ["npc-caretaker"]; }],
    ["scene npc", (p) => { p.scenes[0]!.npcIds = ["location-hall"]; }],
    ["scene clue", (p) => { p.scenes[0]!.clueIds = ["item-key"]; }],
    ["scene handout", (p) => { p.scenes[0]!.handoutIds = ["clue-door"]; }],
    ["scene check", (p) => { p.scenes[0]!.suggestedCheckIds = ["clue-door"]; }],
    ["parent location", (p) => { p.locations[1]!.parentLocationId = "npc-caretaker"; }],
    ["variant clue", (p) => { p.locations[0]!.conditionalVariants[0]!.unlockedClueIds = ["item-key"]; }],
    ["edge from", (p) => { p.locationEdges[0]!.fromLocationId = "npc-caretaker"; }],
    ["edge to", (p) => { p.locationEdges[0]!.toLocationId = "item-key"; }],
    ["edge discovery check", (p) => { p.locationEdges[0]!.discoveryCheckId = "clue-door"; }],
    ["edge unlock item", (p) => { p.locationEdges[0]!.unlockItemId = "npc-caretaker"; }],
    ["item npc holder", (p) => { p.items[0]!.initialHolder = { kind: "npc", npcId: "location-hall" }; }],
    ["item location holder", (p) => { p.items[0]!.initialHolder = { kind: "location", locationId: "npc-caretaker" }; }],
    ["item scene holder", (p) => { p.items[0]!.initialHolder = { kind: "scene", sceneId: "location-hall" }; }],
    ["npc dialogue check", (p) => { p.npcs[0]!.dialogueTopics[0]!.checkId = "clue-door"; }],
    ["npc dialogue clue", (p) => { p.npcs[0]!.dialogueTopics[0]!.revealedClueIds = ["item-key"]; }],
    ["npc merge evidence", (p) => { p.npcs[0]!.mergeEvidencePassageIds = ["missing"]; }],
    ["pregen item", (p) => { p.pregenCharacters[0]!.initialItemIds = ["npc-caretaker"]; }],
    ["carrier type", (p) => { p.checks[0]!.carrier = { kind: "location", entityId: "item-key" }; }],
    ["carrier missing", (p) => { p.checks[0]!.carrier.entityId = "missing"; }],
    ["tool item", (p) => { p.checks[0]!.involvedEntities[0]!.entityId = "npc-caretaker"; }],
    ["target location", (p) => { p.checks[0]!.involvedEntities[1]!.entityId = "item-key"; }],
    ["target npc", (p) => { p.checks[0]!.involvedEntities[2]!.entityId = "location-hall"; }],
    ["target edge", (p) => { p.checks[0]!.involvedEntities[3]!.entityId = "location-hall"; }],
    ["unlocked clue", (p) => { p.checks[0]!.onSuccess.unlockedClueIds = ["edge-door"]; }],
    ["unlocked edge", (p) => { p.checks[0]!.onSuccess.unlockedEdgeIds = ["clue-door"]; }],
    ["path check", (p) => { p.clues[0]!.discoveryPaths[0]!.checkId = "item-key"; }],
    ["path carrier", (p) => { p.clues[0]!.discoveryPaths[0]!.carrierEntityId = "missing"; }],
    ["ask npc carrier type", (p) => { p.clues[0]!.discoveryPaths[1]!.carrierEntityId = "item-key"; }],
    ["inspect item carrier type", (p) => { p.clues[0]!.discoveryPaths[2]!.carrierEntityId = "npc-caretaker"; }],
    ["condition clue type", (p) => { p.endings[0]!.condition = { kind: "has_clue", clueId: "item-key" }; }],
    ["condition item type", (p) => { p.checks[0]!.precondition = { kind: "holds_item", itemId: "npc-caretaker" }; }],
    ["condition location type", (p) => { p.sentinelRules[0]!.triggerCondition = { kind: "at_location", locationId: "item-key" }; }],
    ["nested condition", (p) => { p.locations[0]!.conditionalVariants[0]!.condition = { kind: "not", item: { kind: "any", items: [{ kind: "has_clue", clueId: "missing" }] } }; }],
    ["path condition", (p) => { p.clues[0]!.discoveryPaths[0]!.condition = { kind: "holds_item", itemId: "missing" }; }],
    ["note entity", (p) => { p.keeperNotes[0]!.relatedEntityIds = ["missing"]; }],
    ["legacy source", (p) => { p.handouts[0]!.sourceRefs[0]!.sourceId = "missing"; }],
  ];
  it.each(badRefs)("rejects dangling or wrong-kind %s references", (_label, mutate) => expectInvalid(mutate));

  it("accepts each valid item holder and each typed check carrier", () => {
    for (const holder of [{ kind: "location", locationId: "location-hall" }, { kind: "npc", npcId: "npc-caretaker" },
      { kind: "scene", sceneId: "scene-1" }, { kind: "unplaced" }] as const) {
      const pkg = moduleV2Fixture(); pkg.items[0]!.initialHolder = holder;
      expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
    }
    for (const carrier of [{ kind: "location", entityId: "location-hall" }, { kind: "item", entityId: "item-key" },
      { kind: "npc", entityId: "npc-caretaker" }, { kind: "scene", entityId: "scene-1" },
      { kind: "clue", entityId: "clue-door" }, { kind: "edge", entityId: "edge-door" }] as const) {
      const pkg = moduleV2Fixture(); pkg.checks[0]!.carrier = carrier;
      expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
    }
  });

  it("keeps unresolved dependencies only as explicit quarantine conditions", () => {
    const pkg = moduleV2Fixture();
    pkg.endings[0]!.condition = { kind: "all", items: [{ kind: "holds_item", itemId: "item-key" },
      { kind: "quarantined_ref", rawRef: "broken_secret_door", reason: "unresolved dependency" }] };
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
  });

  it.each(["narrative", "keeper_box", "handout_text"] as const)("accepts %s passages", (kind) => {
    const pkg = moduleV2Fixture();
    pkg.passages[0]!.kind = kind;
    expect(modulePackageV2Schema.parse(pkg).passages[0]!.kind).toBe(kind);
  });

  it.each(["verbatim_source", "safe_paraphrase", "source_verbatim", "llm_synthesized"] as const)(
    "preserves the public draft for %s clues", (draftOrigin) => {
      const pkg = moduleV2Fixture();
      const clue = pkg.clues[0]!;
      clue.draftOrigin = draftOrigin;
      expect(asModulePackageV1View(modulePackageV2Schema.parse(pkg)).clues[0]).toMatchObject({
        name: clue.title, revealText: clue.publicDraft,
      });
    },
  );

  it("reports a manual clue's filled public draft and duplicated public title at their fields", () => {
    const pkg = moduleV2Fixture();
    const clue = pkg.clues[0]!;
    clue.draftOrigin = "keeper_manual_needed";
    clue.publicTitle = ` ${clue.keeperTruth} `;
    const issues = modulePackageV2Schema.safeParse(pkg).error?.issues;
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ["clues", 0, "publicDraft"], message: "keeper_manual_needed clues must have empty publicDraft" }),
      expect.objectContaining({ path: ["clues", 0, "publicTitle"], message: "publicTitle must not duplicate keeperTruth" }),
    ]));
  });

  it.each([
    [0, "check", "checkId"], [1, "ask_npc", "carrierEntityId"], [2, "inspect_item", "carrierEntityId"],
  ] as const)("requires the target for discovery path %i (%s)", (index, method, field) => {
    const pkg = moduleV2Fixture();
    delete pkg.clues[0]!.discoveryPaths[index]![field];
    expect(modulePackageV2Schema.safeParse(pkg).error?.issues).toContainEqual(expect.objectContaining({
      path: ["clues", 0, "discoveryPaths", index, field], message: `method "${method}" requires ${field}`,
    }));
  });

  it.each([" ", "Nothing happens", " 无事发生。 ", "N/A!", "没有变化！"])("rejects hollow failure %j", (narrative) => {
    const pkg = moduleV2Fixture();
    pkg.checks[0]!.onFailure = { narrative, failForwardHint: " " };
    expect(modulePackageV2Schema.safeParse(pkg).error?.issues).toContainEqual(expect.objectContaining({
      path: ["checks", 0, "onFailure", "narrative"],
      message: "onFailure must provide an actionable narrative, failForwardHint, or consequence",
    }));
  });

  it.each(["failForwardHint", "consequence"] as const)("accepts a failure with actionable %s", (field) => {
    const pkg = moduleV2Fixture();
    pkg.checks[0]!.onFailure = { narrative: "Nothing happens.", [field]: "脚步声从门后传来。" };
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
  });

  it.each([
    { narrative: "Nothing happens", consequence: "None" },
    { narrative: "无。", failForwardHint: " n/A! " },
    { narrative: " ", consequence: "No effect", failForwardHint: "没有变化！" },
  ])("rejects a failure made only of placeholders: %j", (onFailure) => {
    const check = moduleV2Fixture().checks[0]!;
    expect(checkBlueprintV2Schema.safeParse({ ...check, onFailure }).error?.issues ?? []).toContainEqual(
      expect.objectContaining({ path: ["onFailure", "narrative"] }),
    );
  });

  it.each(["narrative", "failForwardHint", "consequence"] as const)("accepts %s as the sole actionable failure field", (field) => {
    const onFailure = { narrative: " ", failForwardHint: "None", consequence: "无", [field]: "看门人听到了响声。" };
    expect(checkBlueprintV2Schema.safeParse({ ...moduleV2Fixture().checks[0], onFailure }).success).toBe(true);
  });

  it.each(["scenes", "handouts", "keeperNotes"] as const)("checks half-open source spans on %s", (collection) => {
    const pkg = moduleV2Fixture();
    pkg.passages[0]!.utf16End = 100;
    const otherSource = { ...pkg.sourceDocuments[0]!, id: "other" };
    pkg.sourceDocuments.push(otherSource);
    const entity = pkg[collection][0]!;
    const ref = { sourceId: otherSource.id, start: 100, end: 250 };
    entity.sourceRefs = [ref];
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true); // No passages for this document.
    pkg.passages.push({ ...pkg.passages[0]!, passageId: "other-gap", sourceId: otherSource.id, utf16Start: 100, utf16End: 250 });
    ref.sourceId = "source-pdf";
    for (const [start, end] of [[100, 250], [99, 250], [100, 251], [99, 251], [10, 10], [11, 10], [499, 501]] as const) {
      Object.assign(ref, { start, end });
      expect(modulePackageV2Schema.safeParse(pkg).success, `[${start}, ${end})`).toBe(false);
    }
    for (const [start, end] of [[0, 100], [99, 100], [250, 251], [499, 500]] as const) {
      Object.assign(ref, { start, end });
      expect(modulePackageV2Schema.safeParse(pkg).success, `[${start}, ${end})`).toBe(true);
    }
  });

  it.each(["\ude00", "x\ud83dy"])("rejects unpaired surrogates in excerpts and exact quotes (%j)", (unpaired) => {
    for (const collection of ["scenes", "handouts", "keeperNotes"] as const) {
      expectInvalid(pkg => {
        pkg.scenes[0]!.anchors = [anchor()];
        pkg[collection][0]!.sourceRefs[0]!.excerpt = unpaired;
      });
    }
    expectInvalid(pkg => { pkg.scenes[0]!.anchors = [{ ...anchor(), exactQuote: unpaired }]; });
  });

  it("retains passage IDs in V2 and projects scene anchors when V1 references are empty", () => {
    const pkg = moduleV2Fixture();
    const scene = pkg.scenes[0]!;
    const distinctRef = { sourceId: "source-pdf", start: 0, end: 4, excerpt: sourceText.slice(0, 4) };
    scene.anchors = [anchor()];
    for (const refs of [[], [distinctRef]]) {
      scene.sourceRefs = refs;
      const parsed = modulePackageV2Schema.parse(pkg);
      const view = asModulePackageV1View(parsed);
      expect(view.scenes[0]).not.toHaveProperty("anchors");
      expect(view.scenes[0]!.sourceRefs).toEqual(refs.length ? refs : sourceRefs());
      expect(parsed.scenes[0]!.anchors).toEqual([anchor()]);
      expect(parsed.scenes[0]!.sourceRefs).toEqual(refs);
    }
  });

  it("requires anchor source and span to match its passage and source document", () => {
    const mutations: Array<(pkg: ModulePackageV2) => void> = [
      (p) => { p.locations[0]!.anchors[0]!.passageId = "missing"; },
      (p) => { p.locations[0]!.anchors[0]!.sourceId = "missing"; },
      (p) => { p.locations[0]!.anchors[0]!.utf16End = 251; },
      (p) => { p.passages[0]!.utf16Start = 5; },
      (p) => { p.passages[1]!.utf16End = 501; },
    ];
    for (const mutate of mutations) expectInvalid(mutate);
    const pkg = moduleV2Fixture();
    pkg.sourceDocuments.push({ ...pkg.sourceDocuments[0]!, id: "source-other" });
    pkg.locations[0]!.anchors[0]!.sourceId = "source-other";
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(false);
    const boundary = moduleV2Fixture();
    boundary.locations[0]!.anchors = [{ passageId: "P0001", sourceId: "source-pdf", utf16Start: 0, utf16End: 250 }];
    expect(modulePackageV2Schema.safeParse(boundary).success).toBe(true);
  });

  it("checks provenance on every blueprint collection", () => {
    for (const collection of ["scenes", "locations", "locationEdges", "items", "npcs", "pregenCharacters", "checks", "clues", "sentinelRules", "endings"] as const) {
      expectInvalid((p) => { p[collection][0]!.anchors = [{ ...anchor(), passageId: "missing" }]; });
    }
  });

  it("rejects duplicate document and passage identities", () => {
    expectInvalid((p) => { p.sourceDocuments.push({ ...p.sourceDocuments[0]! }); });
    expectInvalid((p) => { p.passages.push({ ...p.passages[0]! }); });
  });

  const collections = ["chapters", "scenes", "locations", "locationEdges", "items", "npcs", "pregenCharacters", "checks", "clues", "handouts", "sentinelRules", "endings", "keeperNotes"] as const;
  it.each(collections)("rejects cross-collection identity reuse in %s", (collection) => {
    expectInvalid((p) => {
      // Keep every original target in place so dangling references cannot mask
      // a missing global-uniqueness check.
      const entities: Array<{ id: string }> = p[collection];
      entities.push({ ...p[collection][0]!, id: collection === "endings" ? "sentinel-leave" : "ending-safe" });
    });
  });

  it("rejects repeated identities within a collection even when unreferenced", () => {
    expectInvalid((p) => { p.endings.push({ ...p.endings[0]! }); });
    expectInvalid((p) => { p.pregenCharacters.push({ ...p.pregenCharacters[0]! }); });
  });

  it("is strict at the package and nested structured-object boundaries", () => {
    const pkg = moduleV2Fixture();
    expect(modulePackageV2Schema.safeParse({ ...pkg, unexpected: true }).success).toBe(false);
    const nested = [
      [locationBlueprintV2Schema, { ...pkg.locations[0], conditionalVariants: [{ ...pkg.locations[0]!.conditionalVariants[0], unexpected: true }] }],
      [itemBlueprintV2Schema, { ...pkg.items[0], initialHolder: { kind: "unplaced", npcId: "npc-caretaker" } }],
      [npcBlueprintV2Schema, { ...pkg.npcs[0], dialogueTopics: [{ ...pkg.npcs[0]!.dialogueTopics[0], unexpected: true }] }],
      [npcBlueprintV2Schema, { ...pkg.npcs[0], statBlock: { ...pkg.npcs[0]!.statBlock, unexpected: true } }],
      [checkBlueprintV2Schema, { ...pkg.checks[0], carrier: { ...pkg.checks[0]!.carrier, unexpected: true } }],
      [checkBlueprintV2Schema, { ...pkg.checks[0], involvedEntities: [{ ...pkg.checks[0]!.involvedEntities[0], unexpected: true }] }],
      [checkBlueprintV2Schema, { ...pkg.checks[0], onSuccess: { ...pkg.checks[0]!.onSuccess, unexpected: true } }],
      [checkBlueprintV2Schema, { ...pkg.checks[0], onFailure: { ...pkg.checks[0]!.onFailure, unexpected: true } }],
      [clueBlueprintV2Schema, { ...pkg.clues[0], discoveryPaths: [{ ...pkg.clues[0]!.discoveryPaths[0], unexpected: true }] }],
      [diagnosticsQuarantineV2Schema, { ...pkg.diagnostics, quarantinedItems: [{ ...pkg.diagnostics.quarantinedItems[0], unexpected: true }] }],
      [diagnosticsQuarantineV2Schema, { ...pkg.diagnostics, ambiguousAliases: [{ ...pkg.diagnostics.ambiguousAliases[0], unexpected: true }] }],
    ] as const;
    for (const [schema, value] of nested) expect(schema.safeParse(value).success).toBe(false);
  });
});

describe("V2.3 模组扩展和兼容视图", () => {
  const session = {
    eraSetting: "1920 年代", publicPitch: "有一位房客失踪了",
    charCreationRules: { pointBuyBudget: 460, recommendedSkills: ["侦查"], attributeCaps: { str: 90 } },
    investigatorHooks: [{ id: "invited", title: "受邀", summary: "寻找朋友", recommendedOccupations: ["记者"] }],
    contentWarnings: ["幽闭空间"], kpPacingNotes: ["私密节奏提示"],
  };
  const stamp = { parserEngineVersion: "v2.3.0", parsedAt: "2026-12-13T10:00:00+09:00",
    sourceKind: "pdf" as const, hasOriginalPdf: true, appVersion: "0.9.2" };
  const pdf = { fileName: "旧宅.pdf", mimeType: "application/pdf" as const, byteLength: 200,
    sha256: "a".repeat(64), pageCount: 2 };

  it("无戳的 V1、V2 及 V2 兼容视图不虚构解析时间或补写扩展", () => {
    const v2 = moduleV2Fixture();
    const view = asModulePackageV1View(v2);
    const v1 = modulePackageSchema.parse(view);
    expect(getModuleParserStamp(v1)).toEqual({ parserEngineVersion: "v1" });
    for (const pkg of [view, v2]) expect(getModuleParserStamp(pkg)).toEqual({ parserEngineVersion: "v2.0" });
    for (const pkg of [v1, v2]) {
      expect(getModuleSessionZero(pkg)).toBeUndefined();
      expect(getModuleOriginalSource(pkg)).toBeUndefined();
      expect(anyModulePackageSchema.parse(pkg)).toEqual(pkg);
      expect(pkg.extensions).not.toHaveProperty([PARSER_STAMP_EXTENSION_KEY]);
    }
    expect(createPublicSessionZeroBriefV2({ kpPacingNotes: ["仅主持"] })).toBeUndefined();
  });

  it("三项独立扩展与未知资料往返，公开卷宗不携带私密字段或共享引用", () => {
    const pkg = moduleV2Fixture();
    pkg.extensions = { ...pkg.extensions, ...buildSessionZeroExtension(session),
      ...buildParserStampExtension(stamp), ...buildOriginalSourceExtension(pdf) };
    const catalog = createPublicModuleCatalogV2(asModulePackageV1View(pkg));
    expect(catalog.sessionZeroBrief?.publicPitch).toBe(session.publicPitch);
    expect(catalog.pregenDirectory).toHaveLength(1);
    expect(JSON.stringify(catalog)).not.toMatch(/kpPacingNotes|secretHook|anchors|sha256|旧宅.pdf|parserEngineVersion/u);
    for (const original of [pkg, asModulePackageV1View(pkg)]) {
      const parsed = anyModulePackageSchema.parse(JSON.parse(JSON.stringify(original)));
      expect(parsed.extensions).toEqual(pkg.extensions);
      expect(getModuleSessionZero(parsed)).toEqual(session);
      expect(getModuleParserStamp(parsed)).toEqual(stamp);
      expect(getModuleOriginalSource(parsed)).toEqual(pdf);
      const brief = createPublicSessionZeroBriefV2(getModuleSessionZero(parsed))!;
      const { kpPacingNotes: _private, ...publicFields } = session;
      expect(brief).toEqual(publicFields);
      brief.investigatorHooks![0]!.title = "已编辑";
      expect(getModuleSessionZero(parsed)).toEqual(session);
      expect(sessionZeroBriefV1Schema.safeParse(session).success).toBe(false);
    }
  });

  it("拒绝损坏的已知扩展，错误定位到扩展本身", () => {
    const pkg = moduleV2Fixture();
    for (const [key, invalid] of [
      [SESSION_ZERO_EXTENSION_KEY, { ...session, investigatorHooks: [...session.investigatorHooks, ...session.investigatorHooks] }],
      [SESSION_ZERO_EXTENSION_KEY, { charCreationRules: { pointBuyBudget: 801 } }],
      [SESSION_ZERO_EXTENSION_KEY, { charCreationRules: { attributeCaps: { dex: -1 } } }],
      [SESSION_ZERO_EXTENSION_KEY, { investigatorHooks: [{ ...session.investigatorHooks[0], secretHook: "隐藏" }] }],
      [PARSER_STAMP_EXTENSION_KEY, { ...stamp, parsedAt: "tomorrow" }],
      [PARSER_STAMP_EXTENSION_KEY, { ...stamp, sourceKind: "exe" }],
      [ORIGINAL_SOURCE_EXTENSION_KEY, { ...pdf, sha256: "short" }],
      [ORIGINAL_SOURCE_EXTENSION_KEY, { ...pdf, byteLength: 200 * 1024 * 1024 + 1 }],
      [ORIGINAL_SOURCE_EXTENSION_KEY, { ...pdf, fileName: "../secret.pdf" }],
      [ORIGINAL_SOURCE_EXTENSION_KEY, { ...pdf, mimeType: "image/png" }],
      [ORIGINAL_SOURCE_EXTENSION_KEY, { ...pdf, bytes: "raw" }],
    ] as const) {
      const extensions = { [key]: invalid };
      const result = modulePackageV2Schema.safeParse({ ...pkg, extensions });
      expect(result.error?.issues[0]?.path.slice(0, 2)).toEqual(["extensions", key]);
      expect(modulePackageSchema.safeParse({ ...asModulePackageV1View(pkg), extensions }).success).toBe(false);
    }
  });

  it("超过百幕、百名 NPC 和两百条线索的聚合导引可随模组保存和读取", () => {
    const pkg = moduleV2Fixture();
    const duplicate = <T extends { id: string }>(first: T, count: number) =>
      [first, ...Array.from({ length: count - 1 }, (_, i) => ({ ...first, id: first.id + "-" + i }))];
    pkg.scenes = duplicate(pkg.scenes[0]!, 101);
    pkg.npcs = duplicate(pkg.npcs[0]!, 101);
    pkg.clues = duplicate(pkg.clues[0]!, 201);
    const note = { title: "提示", text: "说明", kind: "advice" as const, sources: [] };
    const guide = pkg.keeperGuide!.preparation = {
      truth: note, hook: note, essentials: [note], playerBriefing: note, timeline: [], endings: [],
      scenes: pkg.scenes.map(({ id }) => ({ sceneId: id, purpose: note, openingDraft: "", actions: [], exits: [], pitfalls: [] })),
      cast: pkg.npcs.map(({ id }) => ({ npcId: id, notes: [note] })),
      publicClues: pkg.clues.map(({ id }) => ({ clueId: id, text: "已知", when: note })),
    };
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(modulePackageSchema.parse(view).keeperGuide?.preparation).toEqual(guide);
    expect(keeperPreparationSchema.shape.scenes.safeParse(Array(2_001).fill(guide.scenes[0])).success).toBe(false);
    expect(keeperPreparationSchema.shape.cast.safeParse(Array(5_001).fill(guide.cast[0])).success).toBe(false);
  });

  it.each([
    ["理智", "心智", "Sanity", "SAN"], ["侦查", "偵察", "識破", "识破", "Spot Hidden", " SPOT_HIDDEN "],
    ["图书馆使用", "圖書館使用", "Library Use"], ["聆听", "聆聽", "Listen"], ["心理学", "心理學", "Psychology"],
    ["精神分析", "Psychoanalysis"], ["说服", "說服", "Persuade"], ["话术", "話術", "Fast-Talk"],
    ["取悦", "魅惑", "Charm"], ["恐吓", "恐嚇", "Intimidate"], ["信用评级", "信用評級", "Credit Rating"],
    ["闪避", "閃避", "Dodge"], ["斗殴", "格鬥", "鬥毆", "Fighting (Brawl)", "格鬥（鬥毆）"],
    ["急救", "First Aid"], ["医学", "醫學", "Medicine"], ["神秘学", "神秘學", "神祕學", "神祕学", "Occult"],
    ["估价", "鑑定", "鉴定"], ["乔装", "偽裝", "伪装"],
    ["汽车驾驶", "開車", "开车"], ["电气维修", "電器維修", "电器维修"],
    ["克苏鲁神话", "克蘇魯神話", "Cthulhu Mythos"], ["潜行", "潛行", "Stealth"], ["追踪", "追蹤", "Track"],
    ["锁匠", "鎖匠", "開鎖", "Locksmith"], ["历史", "歷史", "History"], ["博物学", "博物學", "Natural World"],
    ["艺术（自定义）", " 艺术（自定义） "],
  ])("匹配完整技能名 %s", (expected, ...aliases) => {
    for (const name of aliases) expect(normalizeCoc7SkillName(name)).toBe(expected);
  });

  it("清理含下划线的原文标签、场景与检定，不改变引文和蓝图", () => {
    const pkg = moduleV2Fixture();
    const ids = "clue_P0617_abc npc_... loc_123 scene_42 item_abc check_9";
    pkg.scenes[0]!.description = ids;
    pkg.checks[0]!.triggerAction = ids;
    pkg.checks[0]!.primarySkill = "偵察";
    pkg.npcs[0]!.statBlock!.skills = { "Spot Hidden": 25, 偵察: 60 };
    const view = asModulePackageV1View(pkg);
    expect(resolveModuleSourceLabel("clue_P0617_abc")).toBe("模组原文");
    expect(view.scenes[0]!.description + view.suggestedChecks[0]!.purpose).not.toContain("_");
    expect(view.suggestedChecks[0]!.skill).toBe("侦查");
    expect(view.npcs[0]!.character!.skills).toEqual({ 侦查: 60 });
    expect(pkg.checks[0]!.triggerAction).toBe(ids);
    expect(view.suggestedChecks[0]!.sourceRefs).toEqual(sourceRefs());
  });
});

describe("version dispatch and loss-safe V1 views", () => {
  it("projects the rich PDF fixture to a valid, deterministic legacy package", () => {
    const pkg = modulePackageV2Schema.parse(moduleV2Fixture());
    const before = structuredClone(pkg);
    const view = asModulePackageV1View(pkg);
    expect(modulePackageSchema.safeParse(view).success).toBe(true);
    expect(anyModulePackageSchema.parse(view).schemaVersion).toBe(1);
    expect(isModulePackageV2(view)).toBe(false);
    expect(view.schemaVersion).toBe(1);
    expect(view.moduleId).toBe(pkg.moduleId);
    expect(view.revision).toBe(pkg.revision);
    expect(view.locations).toHaveLength(2);
    expect(view.items).toHaveLength(1);
    expect(view.npcs).toHaveLength(1);
    expect(view.suggestedChecks).toHaveLength(1);
    expect(view.clues).toHaveLength(1);
    expect(view.sourceDocuments).toHaveLength(1);
    const ref = view.suggestedChecks[0]!.sourceRefs[0]!;
    expect(ref).toEqual(sourceRefs()[0]);
    expect(validateUtf16SpanInText(sourceText, ref.start, ref.end, ref.excerpt)).toEqual({ ok: true });
    expect(asModulePackageV1View(pkg)).toEqual(view);
    expect(pkg).toEqual(before);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
    expect(JSON.stringify(view)).not.toContain("席位私密身世");
    expect(view.extensions["test.namespace"]).toEqual({ preserved: true });
  });

  it.each(["", ":1", ":appendix"])("strips PDF page and vision comments with suffix %s", suffix => {
    expect(cleanSourceMarkersForDisplay(`<!-- coc-room-pdf-page${suffix} -->原文<!-- coc-room-pdf-vision${suffix} -->`)).toBe("原文");
  });

  it("merges humanized stat keys by maximum and strips legacy source coordinates", () => {
    const pkg = moduleV2Fixture();
    pkg.sourceDocuments[0]!.name = "src-001 · 字符 20–80";
    pkg.metadata.source = "旅馆 v2_source_01.pdf • 字符 2—8";
    const stats = pkg.npcs[0]!.statBlock!;
    stats.skills = { "check-wall": 71, 侦查检定: 50, v2_check_123: 82, "src-missing": 43 };
    stats.characteristics = { v2_unknown: 40, POW: 60 };
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(view.npcs[0]?.character).toMatchObject({ skills: { 侦查检定: 71, 待核对技能: 82 }, characteristics: { 待核对技能: 40, POW: 60 } });
    expect(view.sourceDocuments[0]?.name).toBe("模组原文");
    expect(view.metadata.source).toBe("旅馆");
  });

  it("projects public labels and keeper identities separately without rewriting raw V2 evidence", () => {
    const pkg = moduleV2Fixture();
    const ask = "<!-- coc-room-pdf-page -->ask npc-caretaker";
    const find = "find location-hall<!-- coc-room-pdf-vision:2 -->";
    pkg.sourceDocuments[0]!.name = "v2_source_001";
    pkg.metadata.source = "src-abc12345";
    pkg.keeperNotes[0]!.title = "隐秘身份";
    pkg.keeperNotes[0]!.content = ask;
    Object.assign(pkg.scenes[0]!, { name: ask, description: find, synopsis: ask, playerDescription: find, keeperNotes: ask });
    Object.assign(pkg.locations[0]!, { keeperOverview: ask, publicFirstImpression: ask });
    Object.assign(pkg.npcs[0]!, { role: ask, coreTruthConstraint: find, publicAppearance: find, roleplayHooks: [ask] });
    Object.assign(pkg.clues[0]!, { publicTitle: ask, publicDraft: find + " / note-pacing / v2_unknown_001" });
    const original = modulePackageV2Schema.parse(pkg);
    const before = structuredClone(original);
    const view = asModulePackageV1View(original);
    expect(view.sourceDocuments[0]?.name).toBe("模组原文");
    expect(view.metadata.source).toBe("模组原文");
    expect(view.scenes[0]).toMatchObject({ name: "ask 看门人", description: "find 门厅", synopsis: "ask 看门人",
      playerDescription: "find 门厅", keeperNotes: "ask 教团首领", sourceRefs: sourceRefs() });
    expect(view.locations[0]).toMatchObject({ description: "ask 看门人", playerDescription: "ask 看门人" });
    expect(view.npcs[0]).toMatchObject({ role: "ask 看门人", motivation: "find 祭祀入口",
      playerDescription: "find 门厅", traits: ["ask 教团首领"] });
    expect(view.clues[0]).toMatchObject({ name: "ask 看门人", revealText: "find 门厅 / 相关对象 / 相关对象" });
    expect(view.keeperNotes[0]?.content).toBe("ask 教团首领");
    expect(extractModuleV2Blueprint(view)).toBe(original);
    expect(original).toEqual(before);
  });

  it("uses only explicit safe drafts for legacy player-facing fields", () => {
    const pkg = moduleV2Fixture();
    const view = asModulePackageV1View(pkg);
    expect(view.locations[0]!.name).toBe(pkg.locations[0]!.safePublicName);
    expect(view.npcs[0]!.name).toBe(pkg.npcs[0]!.safePublicAlias);
    expect(view.items![0]!.name).toBe(pkg.items[0]!.publicName);
    expect(view.items![0]!.description).toBe(pkg.items[0]!.publicAppearance);
    expect(view.locations[0]!.playerDescription).toBe(pkg.locations[0]!.publicFirstImpression);
    expect(view.locations[1]!.playerDescription).toBeUndefined();
    expect(view.npcs[0]!.playerDescription).toBe(pkg.npcs[0]!.publicAppearance);
    expect(view.clues[0]!.revealText).toBe(pkg.clues[0]!.publicDraft);
    const noDraft = moduleV2Fixture();
    delete noDraft.npcs[0]!.publicAppearance;
    noDraft.clues[0]!.publicDraft = "";
    expect(asModulePackageV1View(noDraft).npcs[0]!.playerDescription).toBeUndefined();
    expect(asModulePackageV1View(noDraft).clues[0]!.revealText).toBe("");
  });

  it("masks manual clue titles and uses a supplied public title when publishing", () => {
    const pkg = moduleV2Fixture();
    const clue = pkg.clues[0]!;
    clue.title = clue.keeperTruth;
    clue.publicDraft = " ";
    clue.draftOrigin = "keeper_manual_needed";
    pkg.clues.push({ ...clue, id: "clue-second", publicTitle: " 旧账本 " });
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(view.clues.map(({ name, revealText }) => [name, revealText])).toEqual([
      ["待整理线索（1）", ""], ["旧账本", ""],
    ]);
  });

  it.each(["verbatim_source", "safe_paraphrase"] as const)("protects the player-facing %s title when it repeats the truth", (draftOrigin) => {
    const pkg = moduleV2Fixture();
    const clue = pkg.clues[0]!;
    clue.draftOrigin = draftOrigin;
    clue.title = ` ${clue.keeperTruth} `;
    expect(modulePackageV2Schema.safeParse(pkg).error?.issues ?? []).toContainEqual(expect.objectContaining({
      path: ["clues", 0, "title"], message: "title must not duplicate keeperTruth when publicTitle is omitted",
    }));
    for (const publicTitle of [undefined, "   "]) {
      clue.publicTitle = publicTitle;
      expect(asModulePackageV1View(pkg).clues[0]).toMatchObject({ name: "待整理线索（1）", revealText: clue.publicDraft });
    }
    clue.publicTitle = " 一道划痕 ";
    expect(asModulePackageV1View(modulePackageV2Schema.parse(pkg)).clues[0]!.name).toBe("一道划痕");
  });

  it("retains quarantined references and reasons for KP ruling in the serialized check purpose", () => {
    const pkg = moduleV2Fixture();
    const check = pkg.checks[0]!;
    expect(asModulePackageV1View(pkg).suggestedChecks[0]!.purpose).toBe(check.triggerAction);
    check.precondition = { kind: "all", items: [
      { kind: "quarantined_ref", rawRef: "lost-key", reason: "missing item" },
      { kind: "any", items: [{ kind: "not", item: { kind: "quarantined_ref", rawRef: "side-door", reason: "ambiguous door" } }] },
    ] };
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    const { purpose } = modulePackageSchema.parse(JSON.parse(JSON.stringify(view))).suggestedChecks[0]!;
    for (const text of [check.triggerAction, "KP", "裁定", "未知", "lost-key(missing item)", "side-door(ambiguous door)"]) {
      expect(purpose).toContain(text);
    }
  });

  it("keeps display labels readable without changing the condition or leaking a partial disjunction", () => {
    const pkg = moduleV2Fixture();
    pkg.sentinelRules[0]!.id = "rule-P1096";
    pkg.endings[0]!.id = "ending-P1133";
    pkg.keeperNotes[0]!.title = "开场带团备忘";
    pkg.keeperNotes[0]!.content = "午夜前安排马车抵达，然后再出发。";
    const view = asModulePackageV1View(pkg);
    const names = moduleEntityDisplayNames(view);
    expect(view.keeperNotes[0]!.title).toBe("午夜前安排马车抵达");
    expect(pkg.keeperNotes[0]!.title).toBe("开场带团备忘");
    expect(sanitizeKeeperNoteTitle("原有标题", "第二天中午车夫出发。")).toBe("原有标题");
    expect(sanitizeModuleDisplayText("rule-P1096 和 ending-P1133", pkg)).toBe(
      pkg.sentinelRules[0]!.title + " 和 " + pkg.endings[0]!.title);
    expect(sanitizeModuleDisplayText("rule-P1000 ending-P1125 forest_sweep_complete entered_migo_house_under_lure", names, "")).toBe("");
    expect(sanitizeModuleDisplayText("满足其一（请对照原文确认剧情条件、待核对条目）")).toBe("详见原文");
    const condition = moduleConditionExprV2Schema.parse({ kind: "any", items: [
      { kind: "has_clue", clueId: "clue-door" },
      { kind: "not", item: { kind: "flag", key: "colour_released", equals: true } },
    ] });
    const original = structuredClone(condition);
    expect(formatConditionForDisplay(condition, names)).toBe("详见原文");
    expect(resolveKeeperGuideText(JSON.stringify(condition), names)).toBe("详见原文");
    expect(formatConditionForDisplay(condition, new Map([...names, ["colour_released", "星之彩已释放"] as const])))
      .toMatch(/已获得线索.*或.*不满足.*星之彩已释放/u);
    expect(condition).toEqual(original);
    expect(isTruncatedSourceFragment("地点。医学成功的话莫蒂会在第二天醒来。但他也")).toBe(true);
    expect(isTruncatedSourceFragment("年了，经常为了研究离开学校。")).toBe(true);
    expect(isTruncatedSourceFragment("第二天中午车夫从旅馆出发。")).toBe(false);
  });

  it.each([
    "FTJ_SECRET_SCENE_7A11", "KEEPER_SECRET_LOCATION_TRUTH",
    "SCENE_SECRET_7A11", "LOCATION_SECRET_TRUTH", "RULE_SECRET_7A11", "V2_SECRET_7A11",
  ])("preserves the complete uppercase keeper marker %s in display prose", (token) => {
    const text = `主持人秘密：${token}。`;
    expect(sanitizeModuleDisplayText(text)).toBe(text);
    expect(sanitizeModuleDisplayText(`${token}...`)).toBe(`${token}...`);
  });

  it.each([
    "rule-P1096", "ending-P1133", "clue-P1234", "v2_deadbeef", "v2_...",
    "forest_sweep_complete", "entered_migo_house_under_lure", "door_open",
  ])("still removes the unresolved internal identifier %s from display prose", (id) => {
    expect(sanitizeModuleDisplayText(`条件：${id}。`)).toBe("条件：详见原文。");
    expect(sanitizeModuleDisplayText(id, undefined, "")).toBe("");
  });

  it("renders serialized ending conditions and guide prose without exposing IDs or changing references", () => {
    const pkg = moduleV2Fixture();
    const clueId = "v2_abc12345";
    pkg.clues.push({ ...pkg.clues[0]!, id: clueId, title: "地下室的脚印",
      discoveryPaths: [{ ...pkg.clues[0]!.discoveryPaths[0]!, id: "path-footprints" }] });
    const condition = JSON.stringify({ kind: "all", items: [
      { kind: "has_clue", clueId },
      { kind: "not", item: { kind: "at_location", locationId: "location-hall" } },
    ] });
    pkg.keeperGuide = {
      ...pkg.keeperGuide!, truth: "[VISIBLE_TEXT]询问 npc-caretaker，核对 v2_deadbeef 和 src-01234567。[/VISIBLE_TEXT]",
      clueTrail: [{ sceneId: "scene-1", title: "scene-1", goal: "找到" + clueId, leadIn: "", ifStuck: "",
        keyClues: [{ clueId, summary: "查找 clue-door", pointsTo: "item-key" }] }],
      endings: [
        { title: "平安离开", condition, outcome: "带走 item-key" },
        { title: "追查", condition: JSON.stringify([{ description: "调查", targetId: clueId, notes: "趁天亮" }]), outcome: "" },
      ],
    };
    const original = modulePackageV2Schema.parse(pkg);
    const view = asModulePackageV1View(original);
    const guide = view.keeperGuide!;
    expect(guide.truth).toBe("询问 教团首领，核对 详见原文 和 详见原文。");
    expect(guide.clueTrail[0]).toMatchObject({ sceneId: "scene-1", title: "进入旧宅", goal: "找到地下室的脚印",
      keyClues: [{ clueId, summary: "查找 墙后的门", pointsTo: "献祭钥匙" }] });
    expect(guide.endings[0]!.condition).toMatch(/已获得.*地下室的脚印.*且.*不.*祭祀入口/u);
    expect(guide.endings[0]!.outcome).toBe("带走 献祭钥匙");
    expect(guide.endings[1]!.condition).toMatch(/调查.*地下室的脚印.*趁天亮/u);
    expect(JSON.stringify(guide.endings)).not.toMatch(/v2_|clueId|locationId|kind|targetId/u);
    expect(extractModuleV2Blueprint(view)?.keeperGuide?.endings[0]?.condition).toBe(condition);
  });

  it("resolves known targets and hides opaque references only in the V1 keeper copy", () => {
    const pkg = moduleV2Fixture();
    const check = pkg.checks[0]!;
    check.triggerAction = "询问 npc-caretaker，查看 clue-door。";
    check.precondition = { kind: "not", item: { kind: "any", items: [
      { kind: "quarantined_ref", rawRef: "location-hall", reason: "位置待核对" },
      { kind: "quarantined_ref", rawRef: "v2_missing_1234", reason: "见 src-1234" },
    ] } };
    pkg.keeperNotes[0]!.content = "转到 scene-1，核对 evt-1234。";
    pkg.locationEdges[0]!.keeperNote = "[VISIBLE_TEXT]询问 npc-caretaker[/VISIBLE_TEXT]，核对 win-abcd";
    const original = modulePackageV2Schema.parse(pkg);
    const view = asModulePackageV1View(original);
    const purpose = view.suggestedChecks[0]!.purpose;
    expect(purpose).toContain("询问 看门人，查看 墙后的门。");
    expect(purpose).toContain("门厅(位置待核对)");
    expect(purpose).toContain("详见原文(见 关联条目)");
    expect(view.keeperNotes[0]).toMatchObject({ content: "转到 进入旧宅，核对 详见原文。", relatedEntityIds: ["scene-1", "edge-door"] });
    expect(view.keeperNotes.find(note => note.id === "edge-door")?.content).toBe("询问 教团首领，核对 详见原文");
    expect(extractModuleV2Blueprint(view)?.checks[0]?.precondition).toEqual(check.precondition);
  });

  it("humanizes serialized guide objects using keeper names while retaining public drafts and source evidence", () => {
    const pkg = moduleV2Fixture();
    pkg.overview = "询问 npc-caretaker，核对 v2_deadbeef。";
    const note = { title: "询问 npc-caretaker", text: "前往 location-hall", kind: "source" as const,
      sources: [{ sourceId: "source-pdf", excerpt: "原文 npc-caretaker" }] };
    pkg.keeperGuide = { ...pkg.keeperGuide!,
      truth: JSON.stringify({ kind: "custom", description: "追查", targetId: "npc-caretaker",
        entityId: "location-hall", clueId: "clue-door", eventId: "sentinel-leave", rawRef: "v2_deadbeef",
        notes: ["保留证据", { description: "核对 src-01234567" }] }),
      hook: '条件：{"kind":"has_clue","clueId":"clue-door"}；保持 [雨声]。',
      preparation: { truth: note, hook: note, essentials: [note], playerBriefing: note,
        timeline: [], endings: [], cast: [{ npcId: "npc-caretaker", notes: [note] }],
        scenes: [{ sceneId: "scene-1", purpose: note, openingDraft: "npc-caretaker 在 location-hall",
          publicEntities: [{ kind: "npc", entityId: "npc-caretaker", name: "npc-caretaker", text: "npc-caretaker", when: note }],
          actions: [{ intent: "询问 npc-caretaker", response: note, checkId: "check-wall" }], exits: [note], pitfalls: [note] }] },
    };
    const original = modulePackageV2Schema.parse(pkg);
    const before = structuredClone(original);
    const view = modulePackageSchema.parse(asModulePackageV1View(original));
    expect(view.overview).toBe("询问 教团首领，核对 详见原文。");
    const guide = view.keeperGuide!;
    for (const expected of ["追查", "教团首领", "祭祀入口", "墙后的门", "离场", "详见原文", "保留证据"]) {
      expect(guide.truth).toContain(expected);
    }
    expect(guide.truth).not.toMatch(/targetId|entityId|clueId|eventId|rawRef|kind|v2_|src-/u);
    expect(guide.hook).toBe("条件：已获得线索「墙后的门」；保持 [雨声]。");
    expect(guide.preparation!.truth).toMatchObject({ title: "询问 教团首领", text: "前往 祭祀入口", sources: note.sources });
    expect(guide.preparation!.cast[0]).toMatchObject({ npcId: "npc-caretaker", notes: [{ text: "前往 祭祀入口" }] });
    expect(guide.preparation!.playerBriefing.text).toBe("前往 门厅");
    expect(guide.preparation!.scenes[0]).toMatchObject({ sceneId: "scene-1", openingDraft: "看门人 在 门厅",
      publicEntities: [{ kind: "npc", entityId: "npc-caretaker", name: "看门人", text: "看门人", when: { text: "前往 祭祀入口" } }],
      actions: [{ intent: "询问 教团首领", checkId: "check-wall" }] });
    expect(original).toEqual(before);
    expect(asModulePackageV1View(original).keeperGuide).toEqual(guide);
  });

  it.each([
    ['[{"kind":"event","description":"追查","eventId":"evt-00112233","notes":"核对 src-01234567"}]',
      "类型：事件；说明：追查；事件：离场；备注：核对 详见原文"],
    ['{"kind":"flag","key":"door_open","equals":false}', "详见原文"],
    ['{"kind":"day_range","minDay":0,"maxDay":3}', "从第 0 天起，至第 3 天"],
    ['{"kind":"has_clue","clueId":', "详见原文"],
    ['[第一幕] 条件：{"targetId":}。', "[第一幕] 条件：详见原文。"],
    ['[雨声] 原文含 \\"引号\\"', '[雨声] 原文含 \\"引号\\"'],
    ['{"description":"他说：\\"离开\\"，再看 {门}"}', '说明：他说："离开"，再看 {门}'],
    ['{"constructor":"普通备注","__proto__":{"notes":"保留"}}', "补充信息：普通备注；补充信息：备注：保留"],
    ["", "详见原文"],
  ])("formats JSON guide scalars without executing or leaking raw field names: %s", (raw, expected) => {
    expect(resolveKeeperGuideText(raw, new Map([["evt-00112233", "离场"]]))).toBe(expected);
  });

  it("falls back from blank keeper names and keeps guide text within strict V1 limits", () => {
    const pkg = moduleV2Fixture();
    pkg.npcs[0]!.trueName = " ";
    pkg.locations[0]!.trueName = " ";
    pkg.items[0]!.trueName = " ";
    pkg.keeperGuide!.truth = "npc-caretaker location-hall item-key";
    pkg.keeperGuide!.endings = [{ title: "结束", condition: "location-hall ".repeat(285), outcome: "" }];
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(view.keeperGuide!.truth).toBe("看门人 门厅 铜钥匙");
    expect(view.keeperGuide!.endings[0]!.condition).not.toContain("location-hall");
    expect(modulePackageSchema.safeParse(view).success).toBe(true);
  });

  it("projects isolated hidden, locked and check-carrier edges into keeper notes", () => {
    const pkg = moduleV2Fixture();
    const route = {
      fromLocationId: "location-hall", toLocationId: "location-secret", kind: "adjacent",
      hiddenUntilDiscovered: false, locked: false, bidirectional: false,
    } as const;
    for (const edge of [
      { id: "hidden-only", hiddenUntilDiscovered: true }, { id: "locked-only", locked: true, keeperNote: "" },
      { id: "check-carrier" }, { id: "ordinary-route" },
    ]) pkg.locationEdges.push({ ...route, ...edge, anchors: [anchor()] });
    pkg.checks[0]!.carrier = { kind: "edge", entityId: "check-carrier" };
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    const notes = new Map(view.keeperNotes.map(note => [note.id, note]));
    const summary = "[adjacent] 祭祀入口 -> 献祭暗室";
    expect(notes.get("hidden-only")).toMatchObject({
      content: summary + " (hidden)", sourceRefs: sourceRefs(), relatedEntityIds: ["location-hall", "location-secret"],
    });
    expect(notes.get("locked-only")?.content).toBe(summary + " (locked)");
    expect(notes.get("check-carrier")?.content).toBe(summary);
    expect(notes.get("edge-door")?.content).toBe(pkg.locationEdges[0]!.keeperNote);
    expect(notes.has("ordinary-route")).toBe(false);
    expect(view.relations).toContainEqual(expect.objectContaining({
      fromEntityId: "check-wall", toEntityId: "check-carrier", kind: "examines",
    }));
  });

  it("uses the public location name in a keeper note when the true name is blank", () => {
    const pkg = moduleV2Fixture();
    pkg.locations[0]!.trueName = "  ";
    delete pkg.locationEdges[0]!.keeperNote;
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(view.keeperNotes.find(note => note.id === "edge-door")?.content).toContain("门厅 -> 献祭暗室");
    expect(view.locations.map(location => location.name)).toEqual(["门厅", "小房间"]);
  });

  it("preserves typed topology and check/clue links without dangling legacy endpoints", () => {
    const view = asModulePackageV1View(moduleV2Fixture());
    const ids = new Set([
      ...view.chapters, ...view.scenes, ...view.locations, ...(view.items ?? []), ...view.npcs,
      ...view.clues, ...view.handouts, ...view.suggestedChecks, ...view.keeperNotes,
    ].map((entity) => entity.id));
    for (const relation of view.relations) {
      expect(ids.has(relation.fromEntityId)).toBe(true);
      expect(ids.has(relation.toEntityId)).toBe(true);
    }
    expect(new Set(view.relations.map((relation) => relation.id)).size).toBe(view.relations.length);
    expect(view.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromEntityId: "location-hall", toEntityId: "location-secret", kind: "hidden_passage" }),
      expect.objectContaining({ fromEntityId: "check-wall", toEntityId: "clue-door", kind: "reveals" }),
    ]));
    expect(view.relations.some((r) => r.kind === "examines" &&
      [r.fromEntityId, r.toEntityId].includes("check-wall") && [r.fromEntityId, r.toEntityId].includes("item-key"))).toBe(true);
    expect(view.relations.some((r) => r.kind === "located_at" &&
      [r.fromEntityId, r.toEntityId].includes("item-key") && [r.fromEntityId, r.toEntityId].includes("npc-caretaker"))).toBe(true);
    expect(view.relations.some((r) => r.kind === "reveals" &&
      [r.fromEntityId, r.toEntityId].includes("clue-door") && [r.fromEntityId, r.toEntityId].includes("location-hall"))).toBe(true);
  });

  it.each(["adjacent", "locked_door", "hidden_passage", "stairs", "vertical", "outdoor_route", "conditional", "one_way"] as const)("preserves %s topology kinds", (kind) => {
    const pkg = moduleV2Fixture(); pkg.locationEdges[0]!.kind = kind;
    const view = asModulePackageV1View(modulePackageV2Schema.parse(pkg));
    expect(modulePackageSchema.safeParse(view).success).toBe(true);
    expect(view.relations).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromEntityId: "location-hall", toEntityId: "location-secret", kind }),
    ]));
  });

  it("keeps separate routes between the same locations", () => {
    const pkg = moduleV2Fixture();
    pkg.locationEdges.push({ ...pkg.locationEdges[0]!, id: "second-door", publicLabel: "侧门", bidirectional: false });
    const routes = asModulePackageV1View(pkg).relations.filter(r =>
      r.kind === "hidden_passage" && r.fromEntityId === "location-hall" && r.toEntityId === "location-secret");
    expect(routes.map(r => r.description)).toEqual(["窄门", "侧门"]);
  });

  it("projects fully legal V2 text lengths and unsupported edge references into valid V1", () => {
    const pkg = moduleV2Fixture();
    pkg.npcs[0]!.roleplayHooks = ["x".repeat(1000)];
    pkg.npcs[0]!.statBlock!.skills = { 侦查: 50.5 };
    pkg.checks[0]!.onSuccess.narrative = "x".repeat(100000);
    pkg.keeperNotes[0]!.relatedEntityIds = ["edge-door", "pregen-reporter", "sentinel-leave", "ending-safe"];
    expect(modulePackageV2Schema.safeParse(pkg).success).toBe(true);
    expect(modulePackageSchema.safeParse(asModulePackageV1View(pkg)).success).toBe(true);
  });

  it("retains V2 blueprint identity outside serialized legacy data", () => {
    const pkg = moduleV2Fixture();
    const view = asModulePackageV1View(pkg);
    expect(extractModuleV2Blueprint(view)).toBe(pkg);
    expect(extractModuleV2Blueprint(asModulePackageV1View(moduleV2Fixture()))).not.toBe(pkg);
    expect(extractModuleV2Blueprint(JSON.parse(JSON.stringify(view)) as ModulePackageV1)).toBeUndefined();
    expect(modulePackageSchema.parse(view).schemaVersion).toBe(1);
  });

  it("preserves V1 object identity and rejects unsupported wire versions", () => {
    const legacy: ModulePackageV1 = modulePackageSchema.parse(asModulePackageV1View(moduleV2Fixture()));
    expect(asModulePackageV1View(legacy)).toBe(legacy);
    expect(extractModuleV2Blueprint(legacy)).toBeUndefined();
    expect(anyModulePackageSchema.safeParse(legacy).success).toBe(true);
    expect(anyModulePackageSchema.safeParse({ ...moduleV2Fixture(), schemaVersion: 3 }).success).toBe(false);
    expect(modulePackageSchema.safeParse(moduleV2Fixture()).success).toBe(false);
    expect(modulePackageV2Schema.safeParse(legacy).success).toBe(false);
  });
});
