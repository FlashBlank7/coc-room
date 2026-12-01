import { describe, expect, it } from "vitest";
import {
  asModulePackageV1View,
  createRoomWorldStateV2,
  modulePackageV2Schema,
  validateUtf16SpanInText,
  type AnchorRefV2,
  type ModulePackageV2,
  type PassageBlockV2,
} from "@coc-room/protocol";

import { buildKeeperSceneContext, expandLocalKeeperEvidence } from "../keeper-scene-context";
import { buildSoloKeeperTurnRequest } from "../solo-keeper-engine";
import { searchModuleBm25 } from "./bm25-engine";
import {
  queryHybridModuleGraphRag,
  resolveItemBlueprintIdSync,
  resolveLocationBlueprintIdSync,
  sha256HexUtf8,
} from "./hybrid-graph-rag";
import { foldSearchText, tokenize } from "./tokenizer";

type Block = {
  id: string;
  text: string;
  tags?: PassageBlockV2["sentinelTags"];
  headingPath?: string[];
};
type Fixture = { blueprint: ModulePackageV2; source: string };

/** Every retrieval fixture goes through the real strict schema, including refs. */
function fixture(blocks: Block[], configure?: (blueprint: ModulePackageV2) => void): Fixture {
  const source = blocks.map(block => block.text).join("\n");
  let offset = 0;
  const passages: PassageBlockV2[] = blocks.map((block, index) => {
    const start = offset;
    offset += block.text.length + 1;
    return {
      passageId: block.id, sourceId: "source_main", utf16Start: start, utf16End: start + block.text.length,
      pageNumber: index + 1, headingPath: block.headingPath ?? ["调查资料", block.id], kind: "prose",
      extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: block.tags ?? [],
    };
  });
  const blueprint: ModulePackageV2 = {
    schemaVersion: 2, moduleId: "module_test", revision: 7,
    metadata: { title: "测试模组", authors: ["测试"], language: "zh-CN", summary: "检索回归夹具",
      createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-11-30T00:00:00.000Z" },
    overview: "调查资料", sourceDocuments: [{ id: "source_main", name: "测试原文", mediaType: "text/plain",
      fileSha256: sha256HexUtf8(source), normalizedTextSha256: sha256HexUtf8(source), utf16Length: source.length }],
    passages, chapters: [], scenes: [], locations: [], locationEdges: [], items: [], npcs: [],
    pregenCharacters: [], checks: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] }, extensions: {},
  };
  configure?.(blueprint);
  return { blueprint: modulePackageV2Schema.parse(blueprint), source };
}

function anchor(blueprint: ModulePackageV2, passageId: string): AnchorRefV2 {
  const passage = blueprint.passages.find(value => value.passageId === passageId)!;
  return { passageId, sourceId: passage.sourceId, utf16Start: passage.utf16Start, utf16End: passage.utf16End };
}

function location(blueprint: ModulePackageV2, id: string, passageId: string, name = id) {
  return { id, trueName: name, safePublicName: name, aliases: [], keeperOverview: "现场资料",
    conditionalVariants: [], anchors: [anchor(blueprint, passageId)] };
}

function check(blueprint: ModulePackageV2, id: string, carrier: ModulePackageV2["checks"][number]["carrier"],
  passageId: string, triggerAction: string, triggerKeywords: string[]) {
  return { id, carrier, involvedEntities: [], primarySkill: "侦查", alternativeSkills: [], difficulty: "regular" as const,
    triggerAction, triggerKeywords, onSuccess: { narrative: "发现了秘密。", unlockedClueIds: [], unlockedEdgeIds: [] },
    onFailure: { narrative: "没有发现。" }, pushable: false, anchors: [anchor(blueprint, passageId)] };
}

function investigationFixture(): Fixture {
  return fixture([
    { id: "p_tea", text: "茶馆里摆着几张旧桌子。" },
    { id: "p_box", text: "这只铁盒可以用锤子砸开，里面藏着旧信。" },
    { id: "p_wall", text: "北侧护墙板后有一处暗格。", headingPath: ["宅邸", "墙壁"] },
    { id: "p_attic", text: "阁楼中只有尘土和旧箱子。" },
    { id: "p_npc", text: "老陈知道茶馆今天的来客。" },
  ], blueprint => {
    blueprint.locations = [location(blueprint, "loc_teahouse", "p_tea", "茶馆"),
      { ...location(blueprint, "loc_manor", "p_wall", "宅邸"), aliases: ["老宅"] },
      location(blueprint, "loc_attic", "p_attic", "阁楼")];
    blueprint.items = [{ id: "item_iron_box", trueName: "藏信铁盒", publicName: "铁盒", publicAppearance: "沉甸甸的小铁盒",
      keeperTruth: "信藏在盒内", portable: true, initialHolder: { kind: "location", locationId: "loc_attic" },
      anchors: [anchor(blueprint, "p_box")] }];
    blueprint.checks = [check(blueprint, "check_box", { kind: "item", entityId: "item_iron_box" }, "p_box", "砸开铁盒", ["锤子", "砸开"]),
      check(blueprint, "check_wall", { kind: "location", entityId: "loc_manor" }, "p_wall", "敲击墙壁听声音", ["敲墙", "空鼓", "护墙板"])];
    blueprint.npcs = [{ id: "npc_chen", trueName: "陈先生", safePublicAlias: "老陈", aliases: [], role: "茶馆老板",
      coreTruthConstraint: "只知道本店情况", roleplayHooks: [], dialogueTopics: [], mergeEvidencePassageIds: [],
      anchors: [anchor(blueprint, "p_npc")] }];
    blueprint.scenes = [{ id: "scene_tea", name: "茶馆会面", description: "茶馆会面", synopsis: "询问来客",
      locationIds: ["loc_teahouse"], npcIds: [], clueIds: [], handoutIds: [], itemIds: [], suggestedCheckIds: [],
      keeperNotes: "", sourceRefs: [] }];
  });
}

function assertExactEvidence(result: ReturnType<typeof queryHybridModuleGraphRag>, source: string | Record<string, string>) {
  for (const evidence of result.evidence) {
    const original = typeof source === "string" ? source : source[evidence.sourceId]!;
    expect(evidence.text).toBe(original.slice(evidence.start, evidence.end));
    expect(validateUtf16SpanInText(original, evidence.start, evidence.end).ok).toBe(true);
    expect(Number.isFinite(evidence.rrfScore)).toBe(true);
  }
  expect(result.totalEvidenceChars).toBe(result.evidence.reduce((total, evidence) => total + evidence.text.length, 0));
}

describe("portable SHA-256 UTF-8 implementation", () => {
  it.each(["", "abc", "中文原文", "A😀BC", ...[55, 56, 63, 64, 65, 119, 120, 127, 128, 129].map(length => "a".repeat(length)),
    "汉".repeat(19), "😀".repeat(16)])("agrees with WebCrypto for %j", async value => {
    const bytes = new TextEncoder().encode(value);
    const expected = Array.from(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes)))
      .map(byte => byte.toString(16).padStart(2, "0")).join("");
    expect(sha256HexUtf8(value)).toBe(expected);
  });
});

describe("search-only Chinese normalization", () => {
  it("folds traditional text and extracts Han bigrams without rewriting original evidence", () => {
    expect(foldSearchText("護牆板，聽聲音")).toContain("墙");
    expect(tokenize("我敲敲北边的墙壁听听有没有空鼓")).toContain("空鼓");
    const mixed = tokenize("𠮷野 SAN 301 1d6");
    expect(mixed).toEqual(expect.arrayContaining(["𠮷", "𠮷野", "san", "301", "1d6"]));
    expect(mixed.every(token => validateUtf16SpanInText(token, 0, token.length).ok)).toBe(true);
  });
});

describe("strict V2 references and carrier-aware graph retrieval", () => {
  it("weights heading and alias matches equally at three times a body match", () => {
    const { blueprint, source } = fixture([
      { id: "p_heading", text: "alpha beta", headingPath: ["beacon"] },
      { id: "p_alias", text: "gamma", headingPath: ["ledger"] },
      { id: "p_body", text: "beacon", headingPath: ["ledger extra"] },
    ], value => { value.locations = [location(value, "loc_alias", "p_alias", "beacon")]; });
    const result = searchModuleBm25(blueprint, new Map([["source_main", source]]), "beacon");
    // All three documents have the same token length. Equal heading/alias
    // scores therefore use source offset as the deterministic tie breaker.
    expect(result.passageIds).toEqual(["p_heading", "p_alias", "p_body"]);
  });

  it("resolves raw IDs and opaque SHA-256 instance keys derived from the complete JSON tuple", async () => {
    const { blueprint } = investigationFixture();
    const opaque = async (prefix: string, moduleId: string, revision: number, id: string) => {
      const bytes = new TextEncoder().encode(JSON.stringify([moduleId, revision, id]));
      const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
      return prefix + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    };
    expect(resolveLocationBlueprintIdSync(blueprint, "loc_manor")).toBe("loc_manor");
    expect(resolveItemBlueprintIdSync(blueprint, "item_iron_box")).toBe("item_iron_box");
    expect(resolveLocationBlueprintIdSync(blueprint, await opaque("module-location-", blueprint.moduleId, blueprint.revision, "loc_manor"))).toBe("loc_manor");
    expect(resolveItemBlueprintIdSync(blueprint, await opaque("module-item-", blueprint.moduleId, blueprint.revision, "item_iron_box"))).toBe("item_iron_box");
    expect(resolveLocationBlueprintIdSync(blueprint, await opaque("module-location-", blueprint.moduleId, 6, "loc_manor")) ?? null).toBeNull();
    expect(resolveItemBlueprintIdSync(blueprint, await opaque("module-item-", "other_module", blueprint.revision, "item_iron_box")) ?? null).toBeNull();
    expect(resolveLocationBlueprintIdSync(blueprint, JSON.stringify([blueprint.moduleId, blueprint.revision, "loc_manor"])) ?? null).toBeNull();
  });

  it("recalls a held iron-box check in the teahouse although the box started in the attic", () => {
    const { blueprint, source } = investigationFixture();
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source,
      activeLocationRefs: ["loc_teahouse"], activeSceneId: "scene_tea",
      heldItemRefs: ["module-item-" + sha256HexUtf8(JSON.stringify([blueprint.moduleId, blueprint.revision, "item_iron_box"]))],
      queryText: "我想拿锤子试试能不能砸开它" });
    expect(result.selectedLocationIds).toContain("loc_teahouse");
    expect(result.selectedItemIds).toContain("item_iron_box");
    expect(result.selectedCheckIds).toContain("check_box");
    expect(result.evidence).toContainEqual(expect.objectContaining({ passageId: "p_box", reason: expect.stringContaining("backpack-carrier") }));
    assertExactEvidence(result, source);
  });

  it.each([false, true])("reserves whole carried-box evidence before long room passages (scene evidence: %s)", withSceneEvidence => {
    const boxText = "用锤子砸开铁盒，里面藏着旧信。".padEnd(330, "盒");
    const { blueprint, source } = fixture([
      ...[1, 2, 3].map(index => ({ id: `P000${index}`, text: `房间${index}的陈设。`.padEnd(5_300, "墙") })),
      ...(withSceneEvidence ? [{ id: "P0004", text: "茶馆会面正在进行中。" }] : []),
      { id: "P0005", text: boxText },
    ], value => {
      value.locations = [{ ...location(value, "loc_teahouse", "P0001", "茶馆"),
        anchors: [1, 2, 3].map(index => anchor(value, `P000${index}`)) }];
      value.items = [{ id: "item_iron_box", trueName: "藏信铁盒", publicName: "铁盒", publicAppearance: "小铁盒",
        keeperTruth: "信藏在盒内", portable: true, initialHolder: { kind: "unplaced" },
        anchors: [anchor(value, "P0005")] }];
      value.checks = [check(value, "check_box", { kind: "item", entityId: "item_iron_box" },
        "P0005", "砸开铁盒", ["锤子", "砸开"])];
      value.scenes = [{ id: "scene_tea", name: "茶馆会面", description: "茶馆会面", synopsis: "询问来客",
        locationIds: ["loc_teahouse"], npcIds: [], clueIds: [], handoutIds: [], itemIds: [],
        suggestedCheckIds: withSceneEvidence ? ["check_box"] : [],
        keeperNotes: "", sourceRefs: withSceneEvidence ? [{ sourceId: "source_main",
          start: anchor(value, "P0004").utf16Start, end: anchor(value, "P0004").utf16End }] : [] }];
    });
    expect(boxText).toHaveLength(330);
    const input = { blueprint, sourceTextsById: source,
      activeLocationRefs: ["loc_teahouse"], activeSceneId: "scene_tea", heldItemRefs: ["item_iron_box"],
      queryText: "" };
    const result = queryHybridModuleGraphRag({ ...input, maxEvidenceChars: 16_000 });
    expect(result.selectedCheckIds).toContain("check_box");
    expect(result.evidence.map(chunk => chunk.passageId)).toEqual([
      "P0001", "P0002", ...(withSceneEvidence ? ["P0004"] : []), "P0005",
    ]);
    expect(result.evidence).toContainEqual(expect.objectContaining({ passageId: "P0005", text: boxText,
      reason: "backpack-carrier" }));
    expect(result.totalEvidenceChars).toBe(10_930 + (withSceneEvidence ? 10 : 0));
    expect(result.totalEvidenceChars).toBeLessThanOrEqual(16_000);
    assertExactEvidence(result, source);

    for (const maxEvidenceChars of [0, 1, 9, 10, 329, 330, 331]) {
      const capped = queryHybridModuleGraphRag({ ...input, maxEvidenceChars });
      expect(capped.evidence.map(chunk => chunk.passageId)).toEqual(maxEvidenceChars >= 330
        ? ["P0005"] : withSceneEvidence && maxEvidenceChars >= 10 ? ["P0004"] : []);
      expect(capped.totalEvidenceChars).toBeLessThanOrEqual(maxEvidenceChars);
      assertExactEvidence(capped, source);
    }
  });

  it("recalls a paraphrased wall action without vectors or graph seeds and beats a surface-body decoy", () => {
    const { blueprint, source } = investigationFixture();
    // Same action/keyword occurrences, but present only in the source body.
    const decoy = "敲击墙壁听声音。敲墙 空鼓 护墙板。";
    const decoySource = source + "\n" + decoy;
    const decoyStart = source.length + 1;
    const withDecoy = modulePackageV2Schema.parse({ ...blueprint,
      sourceDocuments: [{ ...blueprint.sourceDocuments[0]!, utf16Length: decoySource.length,
        normalizedTextSha256: sha256HexUtf8(decoySource), fileSha256: sha256HexUtf8(decoySource) }],
      passages: [...blueprint.passages, { ...blueprint.passages[0]!, passageId: "p_decoy", utf16Start: decoyStart,
        utf16End: decoySource.length, headingPath: ["戏剧台词"] }] });
    const result = queryHybridModuleGraphRag({ blueprint: withDecoy, sourceTextsById: { source_main: decoySource },
      queryText: "我敲敲北边的墙壁听听有没有空鼓" });
    expect(result.selectedCheckIds).toContain("check_wall");
    expect(result.evidence).toContainEqual(expect.objectContaining({ passageId: "p_wall", text: "北侧护墙板后有一处暗格。",
      page: 3, headingPath: ["宅邸", "墙壁"], reason: "bm25-lexical" }));
    const wall = result.evidence.find(value => value.passageId === "p_wall")!;
    const body = result.evidence.find(value => value.passageId === "p_decoy");
    expect(body).toBeDefined();
    expect(wall.rrfScore).toBeGreaterThan(body!.rrfScore);
    assertExactEvidence(result, decoySource);
  });

  it("includes co-located NPC evidence and deduplicates repeated anchors and references", () => {
    const { blueprint, source } = investigationFixture();
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source,
      activeLocationRefs: ["loc_teahouse", "loc_teahouse"], coLocatedNpcIds: ["npc_chen", "npc_chen"],
      heldItemRefs: ["item_iron_box", "item_iron_box"], queryText: "老陈" });
    expect(result.selectedNpcIds).toContain("npc_chen");
    expect(result.evidence.some(evidence => evidence.passageId === "p_npc")).toBe(true);
    const keys = result.evidence.map(evidence => JSON.stringify([evidence.sourceId, evidence.start, evidence.end]));
    expect(new Set(keys).size).toBe(keys.length);
    for (const ids of [result.selectedLocationIds, result.selectedItemIds, result.selectedNpcIds, result.selectedCheckIds]) {
      expect(new Set(ids).size).toBe(ids.length);
    }
    assertExactEvidence(result, source);
  });

  it("bounds graph traversal and does not follow a hidden destination into its subtree", () => {
    const { blueprint, source } = fixture(Array.from({ length: 12 }, (_, index) => ({ id: `p_${index}`, text: `房间${index}的陈设。` })), value => {
      value.locations = value.passages.map((passage, index) => ({
        ...location(value, `loc_${index}`, passage.passageId),
        ...(index === 1 || index === 10 ? { parentLocationId: "loc_0" } : {}),
      }));
      value.locationEdges = value.locations.slice(1).map((entry, index) => ({ id: `edge_${index}`,
        fromLocationId: `loc_${index}`, toLocationId: entry.id, kind: index === 0 ? "hidden_passage" : "adjacent",
        bidirectional: true, hiddenUntilDiscovered: index === 0, locked: false, anchors: [anchor(value, `p_${index}`)] }));
    });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_0"], queryText: "先观察" });
    expect(result.selectedLocationIds).toContain("loc_0");
    expect(result.selectedEdgeIds).toContain("edge_0");
    expect(result.selectedLocationIds).not.toContain("loc_2");
    expect(result.selectedLocationIds).not.toContain("loc_1");
    expect(result.selectedLocationIds).toContain("loc_10");
    expect(result.evidence.some(evidence => evidence.passageId === "p_1")).toBe(false);
    assertExactEvidence(result, source);
  });

  it("reaches two visible destination hops, then excludes the third destination and its edge", () => {
    const { blueprint, source } = fixture(Array.from({ length: 4 }, (_, index) => ({ id: `p_hop_${index}`, text: `独立记录${index}。` })), value => {
      value.locations = value.passages.map((passage, index) => location(value, `loc_hop_${index}`, passage.passageId));
      value.locationEdges = value.locations.slice(1).map((entry, index) => ({ id: `edge_hop_${index}`,
        fromLocationId: `loc_hop_${index}`, toLocationId: entry.id, kind: "adjacent", bidirectional: true,
        hiddenUntilDiscovered: false, locked: false, anchors: [] }));
    });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_hop_0"], queryText: "" });
    expect(result.selectedEdgeIds).toContain("edge_hop_0");
    expect(result.selectedLocationIds).toContain("loc_hop_1");
    expect(result.selectedEdgeIds).toContain("edge_hop_1");
    expect(result.selectedLocationIds).toContain("loc_hop_2");
    expect(result.selectedEdgeIds).not.toContain("edge_hop_2");
    expect(result.selectedLocationIds).not.toContain("loc_hop_3");
    assertExactEvidence(result, source);
  });

  it("recalls a check through an involved participant and its unlocked clues/edges", () => {
    const { blueprint, source } = investigationFixture();
    const expanded = modulePackageV2Schema.parse({ ...blueprint,
      locationEdges: [{ id: "edge_box", fromLocationId: "loc_manor", toLocationId: "loc_attic", kind: "hidden_passage",
        bidirectional: true, hiddenUntilDiscovered: true, locked: true, anchors: [anchor(blueprint, "p_attic")] }],
      checks: blueprint.checks.map(value => value.id === "check_box" ? { ...value,
        involvedEntities: [{ role: "target_npc", entityId: "npc_chen" }, { role: "target_edge", entityId: "edge_box" }],
        onSuccess: { narrative: "找到了信。", unlockedClueIds: ["clue_letter"], unlockedEdgeIds: ["edge_box"] } } : value),
      clues: [{ id: "clue_letter", title: "旧信", keeperTruth: "信上留着来客姓名", publicDraft: "旧信上的姓名",
        draftOrigin: "safe_paraphrase", isCore: true, discoveryPaths: [{ id: "path_letter", method: "check", checkId: "check_box",
          carrierEntityId: "item_iron_box", description: "打开铁盒" }], anchors: [anchor(blueprint, "p_box")] }] });
    const result = queryHybridModuleGraphRag({ blueprint: expanded, sourceTextsById: source, coLocatedNpcIds: ["npc_chen"], queryText: "" });
    expect(result.selectedCheckIds).toContain("check_box");
    expect(result.selectedClueIds).toContain("clue_letter");
    expect(result.selectedEdgeIds).toContain("edge_box");
    expect(result.selectedNpcIds).toContain("npc_chen");
    expect(result.selectedSceneIds).not.toContain("scene_tea");
    assertExactEvidence(result, source);
  });
});

describe("global sentinel catalog and source evidence budget", () => {
  it("catalogs a lone ending sentinel without admitting its unrelated full text", () => {
    const { blueprint, source } = fixture([{ id: "p_ending", text: "幸存者重返故乡。", tags: ["ending"] }], value => {
      value.sentinelRules = [{ id: "sentinel_ending", category: "ending", title: "结局提醒",
        summary: "核对幸存者去向。", anchors: [anchor(value, "p_ending")] }];
    });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "radio" });
    expect(result.sentinelCatalog).toEqual([{ id: "sentinel_ending", category: "ending", title: "结局提醒", summary: "核对幸存者去向。" }]);
    expect(result.evidence).toEqual([]);
    expect(result.totalEvidenceChars).toBe(0);
  });

  it("reserves one whole rule for explicit intent even without a lexical match", () => {
    const { blueprint, source } = fixture([{ id: "p_local", text: "大厅灯光昏暗" },
      { id: "p_rule", text: "守卫响铃示警", tags: ["leaving"] }], value => {
      value.locations = [location(value, "loc_hall", "p_local")];
    });
    const input = { blueprint, sourceTextsById: source, activeLocationRefs: ["loc_hall"], maxEvidenceChars: 6 };
    expect(queryHybridModuleGraphRag({ ...input, queryText: "" }).evidence.map(e => e.passageId)).toEqual(["p_local"]);
    expect(queryHybridModuleGraphRag({ ...input, queryText: "exit" }).evidence).toMatchObject([
      { passageId: "p_rule", reason: "global-sentinel", text: "守卫响铃示警" },
    ]);
  });

  it("counts repeated verbatim evidence at distinct offsets only once", () => {
    const { blueprint, source } = fixture(["p_first", "p_second"].map(id => ({ id, text: "重复的卷末附记" })));
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "卷末附记" });
    expect(result.evidence.map(e => e.passageId)).toEqual(["p_first"]);
    assertExactEvidence(result, source);
  });
  it("keeps 80 ending rules compact across a 55,000-character source and leaves room for an unrelated query", () => {
    const blocks: Block[] = [{ id: "p_target", text: "收音机的频率旋钮下刻着蓝色鲸鱼标记。" },
      ...Array.from({ length: 80 }, (_, index) => ({ id: `p_ending_${index}`, text: `结局${index}：调查员离开后，幸存者获得奖励。${"结局细节。".repeat(105)}`, tags: ["ending" as const] }))];
    // Exact size guards against accidentally shrinking the original long-document regression.
    const unpaddedLength = blocks.map(block => block.text).join("\n").length;
    blocks[80]!.text += "结".repeat(55_000 - unpaddedLength);
    const { blueprint, source } = fixture(blocks, value => {
      value.sentinelRules = Array.from({ length: 80 }, (_, index) => ({ id: `sentinel_${index}`, category: "ending",
        title: `结局提醒${index}`, summary: `核对结局${index}的适用条件。`, anchors: [anchor(value, `p_ending_${index}`)] }));
    });
    expect(source).toHaveLength(55_000);
    expect(blocks.slice(1).reduce((total, block) => total + block.text.length, 0)).toBeGreaterThan(52_000);
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source,
      queryText: "我仔细查看收音机的频率旋钮和蓝色鲸鱼标记", maxEvidenceChars: 16_000 });
    expect(result.sentinelCatalog).toHaveLength(80);
    expect(result.sentinelCatalog).toEqual(blueprint.sentinelRules.map(({ id, category, title, summary }) => ({ id, category, title, summary })));
    expect(JSON.stringify(result.sentinelCatalog).length).toBeLessThan(16_000);
    expect(result.totalEvidenceChars).toBeLessThanOrEqual(16_000);
    expect(result.evidence.some(evidence => evidence.passageId === "p_target")).toBe(true);
    assertExactEvidence(result, source);
  });

  it.each([1, 2, 3, 4, 8, 17, 64])("obeys a %i-character cap without splitting surrogate pairs", maxEvidenceChars => {
    const { blueprint, source } = fixture([{ id: "p_unicode", text: "A😀BC".repeat(100) }], value => {
      value.locations = [location(value, "loc_unicode", "p_unicode")];
    });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_unicode"],
      queryText: "A😀BC", maxEvidenceChars });
    expect(result.totalEvidenceChars).toBeLessThanOrEqual(maxEvidenceChars);
    assertExactEvidence(result, source);
  });

  it("rejects a schema-valid numeric span that actually splits a source surrogate pair", () => {
    const { blueprint, source } = fixture([{ id: "p_split", text: "A😀BC" }], value => {
      value.passages[0]!.utf16Start = 1;
      value.passages[0]!.utf16End = 2;
      value.locations = [location(value, "loc_split", "p_split")];
    });
    expect(modulePackageV2Schema.safeParse(blueprint).success).toBe(true);
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_split"], queryText: "" });
    expect(result.evidence).toEqual([]);
    expect(result.warnings.join(" ")).toContain("UTF-16");
  });

  it("prioritizes an ordinary action or a matching global category under a small cap", () => {
    const { blueprint, source } = fixture([
      { id: "p_action", text: "收音机旋钮下刻着鲸鱼标记。" },
      { id: "p_ending", text: "结局：" + "调查员平安生还。".repeat(100), tags: ["ending"] },
      { id: "p_leaving", text: "离开房间时，门口的守卫立即出现。", tags: ["leaving"] },
    ], value => {
      value.sentinelRules = [{ id: "sentinel_end", category: "ending", title: "结局", summary: "核对生还条件。", anchors: [anchor(value, "p_ending")] },
        { id: "sentinel_exit", category: "leaving", title: "离场", summary: "核对门口守卫。", anchors: [anchor(value, "p_leaving")] }];
    });
    const ordinary = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "我查看收音机旋钮上的鲸鱼标记", maxEvidenceChars: 40 });
    const leaving = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "我准备离开房间", maxEvidenceChars: 40 });
    expect(ordinary.evidence.some(value => value.passageId === "p_action" && value.text.includes("鲸鱼"))).toBe(true);
    expect(leaving.evidence.some(value => value.passageId === "p_leaving" && value.text.includes("守卫"))).toBe(true);
    expect(ordinary.totalEvidenceChars).toBeLessThanOrEqual(40);
    expect(leaving.totalEvidenceChars).toBeLessThanOrEqual(40);
    expect(ordinary.sentinelCatalog).toHaveLength(2);
    expect(leaving.sentinelCatalog).toHaveLength(2);
    assertExactEvidence(ordinary, source);
    assertExactEvidence(leaving, source);
  });

  it("deduplicates overlapping intervals per source while preserving separate documents and UTF-16 offsets", () => {
    const sourceOther = "异地😀记录：铜铃在架上。";
    const { blueprint, source } = fixture([{ id: "p_whole", text: "前言A😀BC证据：铜铃仍在桌上。" }], value => {
      value.sourceDocuments.push({ id: "source_other", name: "另一份原文", mediaType: "text/plain", utf16Length: sourceOther.length,
        fileSha256: sha256HexUtf8(sourceOther), normalizedTextSha256: sha256HexUtf8(sourceOther) });
      value.passages.push({ ...value.passages[0]!, passageId: "p_overlap", utf16Start: 2 });
      value.passages.push({ ...value.passages[0]!, passageId: "p_other_doc", sourceId: "source_other",
        utf16Start: 0, utf16End: sourceOther.length, pageNumber: 9, headingPath: ["补充记录"] });
      value.locations = [{ ...location(value, "loc_overlap", "p_whole"),
        anchors: [anchor(value, "p_whole"), anchor(value, "p_overlap"), anchor(value, "p_other_doc")] }];
    });
    const sources = { source_main: source, source_other: sourceOther };
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: sources, activeLocationRefs: ["loc_overlap"], queryText: "铜铃" });
    expect(new Set(result.evidence.map(value => value.sourceId))).toEqual(new Set(Object.keys(sources)));
    expect(result.evidence).toContainEqual(expect.objectContaining({ sourceId: "source_other", page: 9, headingPath: ["补充记录"] }));
    for (let index = 0; index < result.evidence.length; index++) {
      for (const other of result.evidence.slice(index + 1)) {
        const current = result.evidence[index]!;
        if (current.sourceId === other.sourceId) expect(current.end <= other.start || other.end <= current.start).toBe(true);
      }
    }
    assertExactEvidence(result, sources);
  });

  it("does not present changed or absent source text as verified exact evidence", () => {
    const { blueprint } = investigationFixture();
    for (const sourceTextsById of [undefined, "different source text"]) {
      const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById, activeLocationRefs: ["loc_teahouse"], queryText: "茶馆" });
      expect(result.evidence).toEqual([]);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });

  it("admits the original source on arrival and rejects a same-length replacement after caching", () => {
    const { blueprint, source } = fixture([{ id: "p_cached", text: "铜铃摆在桌上。" }]);
    const missing = queryHybridModuleGraphRag({ blueprint, queryText: "铜铃" });
    expect(missing.evidence).toEqual([]);
    const arrived = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "铜铃" });
    expect(arrived.evidence).toContainEqual(expect.objectContaining({ passageId: "p_cached", text: source }));
    const changed = "铜铃藏在柜里。";
    expect(changed.length).toBe(source.length);
    const refreshed = queryHybridModuleGraphRag({ blueprint, sourceTextsById: changed, queryText: "柜里" });
    expect(refreshed.evidence).toEqual([]);
    expect(refreshed.warnings).toContain("Missing source text or SHA-256/UTF-16 mismatch: source_main");
    assertExactEvidence(arrived, source);
  });
});

describe("V2 keeper context across serialization and fresh starts", () => {
  it("expands an empty-source cloned context into whole relevant passages within 16,000 UTF-16 units", () => {
    const { blueprint, source } = fixture([
      ...[0, 1, 2].map(index => ({ id: `p_relevant_${index}`, text: `radio😀${index}` + "a".repeat(4_991) })),
      { id: "p_relevant_3", text: "forest" + "z".repeat(4_994) },
    ], value => {
      value.locations = [{ ...location(value, "loc_arrival", "p_relevant_0", "Arrival"),
        anchors: [0, 1, 2, 3].map(index => anchor(value, `p_relevant_${index}`)) }];
      value.scenes = [{ id: "scene_arrival", name: "Arrival", description: "The investigators arrive.", synopsis: "Arrival",
        locationIds: ["loc_arrival"], npcIds: [], clueIds: [], handoutIds: [], itemIds: [], suggestedCheckIds: [],
        keeperNotes: "", sourceRefs: [] }];
    });
    expect(source).toHaveLength(20_000);
    const request = buildSoloKeeperTurnRequest({ module: asModulePackageV1View(blueprint), provider: "codex", model: "" },
      "cloned-context", { id: "start", kind: "start" }, createRoomWorldStateV2(), []);
    expect(request.context.retrieval?.evidence).toEqual([]);
    const cloned = structuredClone(request.context);
    const expanded = expandLocalKeeperEvidence(cloned, source);
    expect(expanded.originalSourceText).toBeUndefined();
    expect(expanded.sourceCoverage).toBe("original-excerpt");
    const evidence = expanded.retrieval!.evidence;
    expect(evidence.map(chunk => chunk.passageId)).toEqual(["p_relevant_0", "p_relevant_1", "p_relevant_2"]);
    expect(evidence.reduce((total, chunk) => total + chunk.text.length, 0)).toBeLessThanOrEqual(16_000);
    for (const chunk of evidence) {
      const passage = blueprint.passages.find(value => value.passageId === chunk.passageId)!;
      expect(chunk.start).toBe(passage.utf16Start);
      expect(chunk.end).toBe(passage.utf16End);
      expect(chunk.text).toBe(source.slice(chunk.start, chunk.end));
      expect(validateUtf16SpanInText(source, chunk.start, chunk.end).ok).toBe(true);
    }
  });

  it("starts from Arrival in the earliest chapter when Ending is first in the scenes array", () => {
    const { blueprint, source } = fixture([{ id: "p_end", text: "The lights finally fade." },
      { id: "p_arrival", text: "The investigators arrive at the station." }], value => {
      value.scenes = [["scene_end", "Ending", "p_end"], ["scene_arrival", "Arrival", "p_arrival"]].map(([id, name, passageId]) => {
        const ref = anchor(value, passageId!);
        return { id: id!, name: name!, description: name!, synopsis: name!, locationIds: [], npcIds: [], clueIds: [],
          handoutIds: [], itemIds: [], suggestedCheckIds: [], keeperNotes: "",
          sourceRefs: [{ sourceId: ref.sourceId, start: ref.utf16Start, end: ref.utf16End }] };
      });
      value.chapters = [{ id: "chapter_end", title: "Conclusion", order: 2, sceneIds: ["scene_end"], notes: "" },
        { id: "chapter_arrival", title: "Opening", order: 0, sceneIds: ["scene_arrival"], notes: "" }];
    });
    const selected = buildKeeperSceneContext(asModulePackageV1View(blueprint), source, createRoomWorldStateV2(), [],
      { id: "fresh-start", kind: "start" });
    expect(selected.retrieval.selectedSceneIds).toEqual(["scene_arrival"]);
    expect(selected.module.scenes.map(scene => scene.name)).toEqual(["Arrival"]);
    expect(selected.retrieval.evidence.map(chunk => chunk.passageId)).toEqual(["p_arrival"]);
  });
});

describe("local semantic passage recall", () => {
  const semanticFixture = () => fixture([{ id: "p_semantic", text: "调制试剂需注意银粉剂量。" },
    { id: "p_other", text: "窗外正下着大雨。" }]);

  it("rejects vector evidence when a same-length replacement has a different SHA-256", () => {
    const { blueprint } = fixture([{ id: "p_original", text: "AAA" }]);
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: { source_main: "ZZZ" }, queryText: "",
      semanticQuery: { model: "local", queryVector: [1], index: { model: "local", dimensions: 1,
        sourceTextSha256: sha256HexUtf8("AAA"), vectors: { p_original: [127] } } } });
    expect(result.evidence).toEqual([]);
    expect(result.totalEvidenceChars).toBe(0);
    expect(result.warnings).toContain("Missing source text or SHA-256/UTF-16 mismatch: source_main");
    expect(result.warnings).toContainEqual(expect.stringMatching(/semantic index.*supplied source text.*digest/iu));
  });

  it("recalls a passage by Float32 query and quantized local vectors with no shared words", () => {
    const { blueprint, source } = semanticFixture();
    const queryText = "紫檀盒纹样";
    const baseline = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText });
    expect(baseline.evidence).toEqual([]);
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText,
      semanticQuery: { model: "local-embedding-v1", queryVector: new Float32Array([1, 0]), index: {
        model: "local-embedding-v1", dimensions: 2, sourceTextSha256: sha256HexUtf8(source),
        vectors: { p_semantic: new Int8Array([127, 0]), p_other: new Int8Array([0, 127]) } } } });
    expect(result.evidence).toContainEqual(expect.objectContaining({ passageId: "p_semantic", reason: "vector-semantic" }));
    assertExactEvidence(result, source);
  });

  it("weights a graph vote by 1.5 and fuses it with a lexical vote for the same source span", () => {
    const { blueprint, source } = fixture([{ id: "p_bell", text: "铜铃在架上。" }], value => {
      value.locations = [location(value, "loc_bell", "p_bell")];
    });
    const graph = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_bell"], queryText: "" });
    const lexical = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText: "铜铃" });
    const fused = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, activeLocationRefs: ["loc_bell"], queryText: "铜铃" });
    expect(graph.evidence).toHaveLength(1);
    expect(lexical.evidence).toHaveLength(1);
    expect(fused.evidence).toHaveLength(1);
    expect(graph.evidence[0]!.rrfScore).toBeCloseTo(1.5 / 61, 12);
    expect(lexical.evidence[0]!.rrfScore).toBeCloseTo(1 / 61, 12);
    expect(fused.evidence[0]!.rrfScore).toBeCloseTo(2.5 / 61, 12);
    assertExactEvidence(fused, source);
  });

  it("adds reciprocal-rank votes so lexical and semantic agreement beats a lexical-only hit", () => {
    const { blueprint, source } = fixture([
      { id: "p_agree", text: "银粉剂量需要谨慎确认。" },
      { id: "p_lexical_only", text: "银粉剂量。银粉剂量。" },
    ]);
    const queryText = "银粉剂量";
    const lexical = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText,
      semanticQuery: { model: "local-embedding-v1", queryVector: [1, 0], index: {
        model: "local-embedding-v1", dimensions: 2, sourceTextSha256: sha256HexUtf8(source), vectors: { p_agree: [127, 0] } } } });
    const agreed = result.evidence.find(value => value.passageId === "p_agree")!;
    const lexicalOnly = result.evidence.find(value => value.passageId === "p_lexical_only")!;
    expect(agreed.rrfScore).toBeGreaterThan(lexicalOnly.rrfScore);
    expect(agreed.rrfScore).toBeGreaterThan(lexical.evidence.find(value => value.passageId === "p_agree")!.rrfScore);
    expect(result.evidence[0]!.passageId).toBe("p_agree");
    assertExactEvidence(result, source);
  });

  it.each(["model", "dimensions", "sourceTextSha256"] as const)("ignores semantic vectors and warns on %s mismatch", field => {
    const { blueprint, source } = semanticFixture();
    const index = { model: "local-embedding-v1", dimensions: 2, sourceTextSha256: sha256HexUtf8(source),
      vectors: { p_semantic: [1, 0], p_other: [0, 1] } };
    if (field === "model") index.model = "different-model";
    if (field === "dimensions") index.dimensions = 3;
    if (field === "sourceTextSha256") index.sourceTextSha256 = "0".repeat(64);
    const queryText = "紫檀盒纹样";
    const baseline = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText });
    const result = queryHybridModuleGraphRag({ blueprint, sourceTextsById: source, queryText,
      semanticQuery: { model: "local-embedding-v1", queryVector: [1, 0], index } });
    expect(result.evidence).toEqual(baseline.evidence);
    expect(result.warnings.length).toBeGreaterThan(baseline.warnings.length);
    assertExactEvidence(result, source);
  });
});
