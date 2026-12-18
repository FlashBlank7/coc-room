// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asModulePackageV1View,
  createRoomCommandV2,
  createRoomWorldStateV2,
  evaluateModuleConditionTriState,
  EventViewReplicaV2,
  extractModuleV2Blueprint,
  HostEventSequencerV2,
  modulePackageSchema,
  modulePackageV2Schema,
  validateModulePackageV2TextSpans,
  type ModulePackageV2,
  type RoomEntityV2,
  type RoomEventProposalV2,
  type SeatV2,
  type TableAction,
} from "@coc-room/protocol";
import { buildKeeperSceneContext, expandLocalKeeperEvidence } from "../ai/keeper-scene-context";
import { buildSoloKeeperTurnRequest } from "../ai/solo-keeper-engine";
import { KeeperModuleWorkbenchV2 } from "../components/room/v2/InvestigationWorkspaceV2";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { getRepository } from "../data/repository";
import { ModulesView } from "../views/ModulesView";
import { indexModuleLocationReferences, moduleLocationReferenceId, suggestConnectedCanvasLocationIds } from "../components/room/v2/TableActivities.helpers";
import { miniHostSeat, miniInvestigator, miniPlayerSeat } from "../test/scenarios/mini-investigation";
import { prepareModuleInventory } from "../views/RoomViewV2";
import { createCocmodPackage, parseCocmodPackage, withStoredCocmodContents } from "./cocmod-package";
import { getModuleParserProvenance, parseModule, type ParserResult } from "./module-parser";

const sourceText = "A😀BC\n公寓三楼铺着旧地毯。\n铁盒的搭扣锈得发黑。";
const sourceId = "source-apartment";
const sourceSha256 = createHash("sha256").update(sourceText).digest("hex");
// Both ends distinguish UTF-16 offsets from code-point offsets.
const boxAnchor = { passageId: "passage-box", sourceId, utf16Start: 1, utf16End: 4, exactQuote: "😀B" };
const hallAnchor = { passageId: "passage-hall", sourceId, utf16Start: 6, utf16End: 17 };
const keeperTruth = "铁盒封着301住户的名字，打开后会有回声。";
const privateItemName = "回声匣";
const publicAppearance = "一只掉漆的铁盒，搭扣已经生锈。";
const timestamp = "2026-11-30T00:00:00.000Z";

afterEach(cleanup);

function fixture(): ModulePackageV2 {
  return modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "module-apartment", revision: 1,
    metadata: { title: "公寓里的回声", authors: [], language: "zh-CN", summary: "公寓调查", createdAt: timestamp, updatedAt: timestamp },
    overview: "", extensions: {},
    sourceDocuments: [{ id: sourceId, name: "公寓.md", mediaType: "text/markdown", fileSha256: sourceSha256,
      normalizedTextSha256: sourceSha256, utf16Length: sourceText.length }],
    passages: [boxAnchor, hallAnchor].map(({ passageId, utf16Start, utf16End }) => ({
      passageId, sourceId, utf16Start, utf16End, pageNumber: 3, headingPath: ["三楼"], kind: "prose",
      extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [],
    })),
    chapters: [],
    scenes: [{ id: "scene-301", name: "调查公寓", description: "从公寓开始调查。", synopsis: "", sourceRefs: [],
      locationIds: ["location-301"], npcIds: [], itemIds: ["item_iron_box"], clueIds: [], handoutIds: [],
      suggestedCheckIds: [], keeperNotes: "" }],
    locations: [["location-301", "公寓 301"], ["location-hall", "走廊"], ["location-secret", "301暗室"]]
      .map(([id, name]) => ({ id, trueName: name, safePublicName: name, aliases: [], keeperOverview: "",
        conditionalVariants: [], anchors: [hallAnchor] })),
    locationEdges: [
      { id: "edge-hall", fromLocationId: "location-301", toLocationId: "location-hall", kind: "adjacent", hiddenUntilDiscovered: false },
      { id: "edge-secret", fromLocationId: "location-301", toLocationId: "location-secret", kind: "hidden_passage", hiddenUntilDiscovered: true },
      { id: "edge-secret-stairs", fromLocationId: "location-301", toLocationId: "location-secret", kind: "stairs", hiddenUntilDiscovered: true },
    ].map(edge => ({ ...edge, bidirectional: true, locked: false, anchors: [] })),
    items: [{ id: "item_iron_box", trueName: privateItemName, publicName: "铁盒", publicAppearance, keeperTruth,
      portable: true, initialHolder: { kind: "scene", sceneId: "scene-301" }, anchors: [boxAnchor] },
    { id: "item_bolted_cabinet", trueName: "固定柜", publicName: "壁柜", publicAppearance: "固定在墙上。",
      keeperTruth: "", portable: false, initialHolder: { kind: "location", locationId: "location-301" }, anchors: [hallAnchor] }],
    checks: [{ id: "check-open-box", carrier: { kind: "item", entityId: "item_iron_box" }, involvedEntities: [],
      primarySkill: "机械维修", alternativeSkills: ["锁匠"], difficulty: "hard", triggerAction: "破坏搭扣或打开锁扣",
      triggerKeywords: ["砸开", "撬锁"], precondition: { kind: "quarantined_ref", rawRef: "missing-key", reason: "原稿没有定义该物品" },
      onSuccess: { narrative: "搭扣断开。", unlockedClueIds: [], unlockedEdgeIds: [] },
      onFailure: { narrative: "搭扣没有松动。" }, pushable: true, anchors: [boxAnchor] }],
    npcs: [], pregenCharacters: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [{ rawKind: "condition", rawId: "missing-key", stage: "resolve", reason: "原稿没有定义该物品", passageIds: [boxAnchor.passageId] }],
      ambiguousAliases: [{ alias: "301", candidateEntityIds: ["location-301", "location-secret"], passageIds: [hallAnchor.passageId] }],
      warnings: ["请核对原稿中的钥匙引用。"] },
  });
}

function withAdditionalSource(blueprint: ModulePackageV2): ModulePackageV2 {
  const text = "Unbundled field notes.";
  const digest = createHash("sha256").update(text).digest("hex");
  const id = "source-field-notes";
  return {
    ...blueprint,
    sourceDocuments: [
      { id, name: "field-notes.txt", mediaType: "text/plain", fileSha256: digest,
        normalizedTextSha256: digest, utf16Length: text.length },
      ...blueprint.sourceDocuments,
    ],
    passages: [
      ...blueprint.passages,
      { passageId: "passage-field-notes", sourceId: id, utf16Start: 0, utf16End: text.length,
        headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] },
    ],
  };
}

const sourceModes = [
  { mode: "single-source", multiSource: false },
  { mode: "multi-source", multiSource: true },
];

describe("V2 module archive and room workbench", () => {
  it("round-trips the full blueprint and optional signed byte vectors through a plain V1 view", async () => {
    const blueprint = fixture();
    const vectors = { model: "test-embedding", dimensions: 2, sourceTextSha256: sourceSha256,
      vectors: { [boxAnchor.passageId]: Int8Array.of(-128, 127) } };
    const bytes = await createCocmodPackage(blueprint, { sourceText, vectors });
    const entries = unzipSync(bytes);
    expect(JSON.parse(strFromU8(entries["manifest.json"]!))).toMatchObject({ moduleSchemaVersion: 2, vectorsPath: "vectors.json" });
    expect(JSON.parse(strFromU8(entries["module.json"]!))).toEqual(blueprint);
    const imported = await parseCocmodPackage(bytes);
    expect(imported.sourceText).toBe(sourceText);
    expect(imported.blueprintV2).toEqual(blueprint);
    expect(imported.module).toBe(imported.modulePackage);
    expect(extractModuleV2Blueprint(imported.module)).toBe(imported.blueprintV2);
    expect(imported.vectors).toEqual({ ...vectors, vectors: { [boxAnchor.passageId]: [-128, 127] } });
    expect(JSON.stringify(imported.module)).not.toContain(keeperTruth);
    const enriched = withStoredCocmodContents(imported.module, { boards: [], assets: [], vectors: imported.vectors });
    const repacked = await parseCocmodPackage(await createCocmodPackage(enriched));
    expect(repacked.blueprintV2).toMatchObject({ checks: blueprint.checks, passages: blueprint.passages });
    expect(repacked.vectors).toEqual(imported.vectors);
    expect(extractModuleV2Blueprint(enriched)).toMatchObject({ checks: blueprint.checks, extensions: enriched.extensions });
    expect(evaluateModuleConditionTriState(imported.blueprintV2!.checks[0]!.precondition!, {
      clueIds: new Set(), heldItemIds: new Set(), locationIds: new Set(), day: 1, flags: {},
    })).toBe("unknown");
  });

  it("reimports a repetitive module.json above the reader's 10 MiB compression-ratio threshold", async () => {
    const blueprint = fixture();
    blueprint.extensions["repetitive-notes"] = " ".repeat(10 * 1024 * 1024 + 1);
    const backup = await createCocmodPackage(blueprint);
    expect((await parseCocmodPackage(backup)).blueprintV2?.extensions).toEqual(blueprint.extensions);
  });

  it.each([1, 2])("binds backup text to a declared source in a %i-document blueprint", async documentCount => {
    const normalizedTextSha256 = createHash("sha256").update("AAA").digest("hex");
    const secondDigest = createHash("sha256").update("BBB").digest("hex");
    const blueprint = modulePackageV2Schema.parse({
      ...fixture(),
      sourceDocuments: [{ id: sourceId, name: "source.txt", mediaType: "text/plain",
        utf16Length: 3, normalizedTextSha256, fileSha256: normalizedTextSha256 },
        { id: "source-extra", name: "extra.txt", mediaType: "text/plain",
          utf16Length: 3, normalizedTextSha256: secondDigest, fileSha256: secondDigest }].slice(0, documentCount),
      passages: [{ passageId: "passage", sourceId, utf16Start: 0, utf16End: 3, kind: "prose",
        headingPath: [], layoutWarnings: [], sentinelTags: [] }],
      scenes: [], locations: [], locationEdges: [], items: [], checks: [],
    });
    const vectors = { model: "test", dimensions: 1, sourceTextSha256: normalizedTextSha256, vectors: { passage: [1] } };
    const backupText = documentCount === 2 ? "BBB" : "AAA";
    const backup = await createCocmodPackage(blueprint, { sourceText: backupText, vectors });
    expect((await parseCocmodPackage(backup)).sourceText).toBe(backupText);
    const files = unzipSync(backup);
    const manifest = JSON.parse(strFromU8(files["manifest.json"]!));
    files["source.txt"] = Uint8Array.from(strToU8("ZZZ"));
    manifest.source.sha256 = createHash("sha256").update(files["source.txt"]).digest("hex");
    files["manifest.json"] = Uint8Array.from(strToU8(JSON.stringify(manifest)));
    await expect(parseCocmodPackage(zipSync(files))).rejects.toThrow("模组备份原文与 V2 蓝图摘要不一致");
    await expect(createCocmodPackage(blueprint, { sourceText: "ZZZ", vectors }))
      .rejects.toThrow("备份原文与 V2 蓝图原文摘要不一致");
  });

  it.each(sourceModes)("rejects a scene reference that splits an emoji on $mode backup export and import", async ({ multiSource }) => {
    const blueprint = multiSource ? withAdditionalSource(fixture()) : fixture();
    const backup = await createCocmodPackage(blueprint, { sourceText });
    expect((await parseCocmodPackage(backup)).sourceText).toBe(sourceText);
    const files = unzipSync(backup);
    const spanError = /scenes\.0\.sourceRefs\.0: span splits a UTF-16 surrogate pair/;
    for (const [start, end] of [[2, 4], [1, 2]] as const) {
      blueprint.scenes[0]!.sourceRefs = [{ sourceId, start, end }];
      await expect(createCocmodPackage(blueprint, { sourceText })).rejects.toThrow(spanError);
      files["module.json"] = Uint8Array.from(strToU8(JSON.stringify(blueprint)));
      await expect(parseCocmodPackage(zipSync(files))).rejects.toThrow(spanError);
    }
  });

  it.each([{}, { schemaVersion: 2 as const }])("returns a V2-backed browser mock for %j", async version => {
    // Also place a surrogate pair across the 2,000-unit exactQuote limit.
    const text = "# 公寓😀\r\n地点：公寓大厅\r\nNPC：值班人".padEnd(1_999, "。") + "😀";
    const [message] = await parseModule({ sourceName: "公寓.md", sourceText: text,
      provider: "codex", model: "", mock: true, ...version });
    expect(message).toMatchObject({ type: "result", module: { schemaVersion: 1 } });
    const view = (message as ParserResult).module;
    const blueprint = extractModuleV2Blueprint(view);
    expect(blueprint).toBeDefined();
    const pkg = modulePackageV2Schema.parse(blueprint);
    expect(pkg.sourceDocuments[0]).toMatchObject({
      utf16Length: text.length, normalizedTextSha256: createHash("sha256").update(text).digest("hex"),
    });
    expect(pkg.scenes[0]?.anchors?.length).toBeGreaterThan(0);
    expect(pkg.locations.length).toBeGreaterThan(0);
    expect(pkg.npcs.length).toBeGreaterThan(0);
    expect(pkg.passages.length).toBeGreaterThan(0);
    expect(validateModulePackageV2TextSpans(pkg, text)).toEqual({ ok: true, errors: [] });
    expect((await parseCocmodPackage(await createCocmodPackage(view, { sourceText: text }))).blueprintV2).toEqual(pkg);
  });

  it("keeps the explicitly requested V1 browser mock", async () => {
    const [message] = await parseModule({ sourceName: "legacy.md", sourceText,
      provider: "codex", model: "", mock: true, schemaVersion: 1 });
    expect(message).toMatchObject({ type: "result", module: { schemaVersion: 1 } });
    expect(extractModuleV2Blueprint((message as ParserResult).module)).toBeUndefined();
  });

  it("shows diagnostics on import and reopening, and retains vectors in the migration backup", async () => {
    const blueprint = fixture();
    blueprint.diagnostics.warnings.push(blueprint.diagnostics.warnings[0]!);
    const vectors = { model: "library", dimensions: 2, sourceTextSha256: sourceSha256,
      vectors: { [boxAnchor.passageId]: [-128, 127] } };
    const bytes = await createCocmodPackage(blueprint, { sourceText, vectors });
    const file = new File([Uint8Array.from(bytes).buffer], "library.cocmod");
    Object.defineProperty(file, "arrayBuffer", { value: async () => Uint8Array.from(bytes).buffer });
    const capture = vi.fn((_blob: Blob) => "blob:cocmod-backup");
    class DownloadURL extends URL {
      static override createObjectURL = capture;
      static override revokeObjectURL = vi.fn();
    }
    vi.stubGlobal("URL", DownloadURL);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    let view = render(createElement(ModulesView));
    const expectDiagnostics = async () => {
      const summary = await screen.findByText("解析自检备注 · 不影响直接开团");
      fireEvent.click(summary);
      const reminders = within(summary.closest("details")!);
      expect(reminders.getByText(/这项资料.*第 3 页「三楼」：原文「😀B」.*原稿没有定义该物品.*关联尚未确认，请对照原文检查/)).toBeTruthy();
      expect(reminders.getByText(/301.*第 3 页.*也可能指公寓 301、301暗室，请结合原文确认/)).toBeTruthy();
      expect(reminders.getAllByText(blueprint.diagnostics.warnings[0]!)).toHaveLength(1);
      expect(summary.closest("details")!.textContent).not.toMatch(/missing-key|passage-box|source-apartment|location-301|location-secret/);
    };
    try {
      fireEvent.change(screen.getByLabelText("导入模组包文件"), { target: { files: [file] } });
      await expectDiagnostics();
      view.unmount();
      view = render(createElement(ModulesView));
      await expectDiagnostics();
      expect(screen.getByLabelText(`已保存模组：${blueprint.metadata.title}`).getAttribute("aria-current")).toBe("true");
      fireEvent.click(await screen.findByText("历史版本 · 备份导出 · 删除"));
      fireEvent.click(await screen.findByLabelText(`备份${blueprint.metadata.title} v1（含已保存原文）`));
      await waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(capture.mock.calls[0]![0]);
      });
      const restored = await parseCocmodPackage(new Uint8Array(buffer));
      expect(restored.vectors).toEqual(vectors);
      expect(restored.sourceText).toBe(sourceText);
      expect(restored.blueprintV2?.diagnostics).toEqual(blueprint.diagnostics);
    } finally {
      view.unmount();
      click.mockRestore();
      vi.unstubAllGlobals();
      await (await getRepository()).deleteModule(blueprint.moduleId);
    }
  });

  it("keeps an unwritten manual clue private until the keeper edits and publishes it from the clue drawer", async () => {
    const blueprint = fixture();
    blueprint.scenes = [];
    blueprint.items[0]!.initialHolder = { kind: "unplaced" };
    blueprint.clues = [{ id: "clue-manual", title: keeperTruth, publicTitle: "一张便条", keeperTruth, publicDraft: "",
      draftOrigin: "keeper_manual_needed", isCore: true, anchors: [boxAnchor],
      discoveryPaths: [{ id: "find-note", method: "automatic", description: "" }] }];
    const modulePackage = asModulePackageV1View(modulePackageV2Schema.parse(blueprint));
    const world = createRoomWorldStateV2("manual-publication");
    const submitConfirmed = vi.fn();
    const deliverClueV2 = vi.fn<RoomSessionV2["deliverClueV2"]>().mockResolvedValue("artifact-manual");
    const session = { isHost: true, world, localSeat: miniHostSeat, submitConfirmed, deliverClueV2 } as unknown as RoomSessionV2;
    render(createElement(KeeperModuleWorkbenchV2, { modulePackage, world, session }));
    const drawers = within(screen.getByRole("group", { name: "导演台抽屉" }));
    expect(drawers.getAllByRole("button")).toHaveLength(4);
    fireEvent.click(drawers.getByRole("button", { name: "🗂️ 线索与纸条" }));
    expect(screen.queryByRole("article", { name: "一张便条" })).toBeNull();
    fireEvent.click(screen.getByText(/其余模组线索/u));
    fireEvent.click(screen.getByRole("button", { name: "一张便条" }));
    const clue = within(screen.getByRole("article", { name: "一张便条" }));
    const publish = clue.getByRole("button", { name: "直接公开给全桌" });
    const publicDraft = clue.getByRole("textbox", { name: "玩家可见草稿：一张便条" });
    expect(publicDraft).toHaveProperty("value", "");
    expect(publish).toHaveProperty("disabled", true);
    expect(clue.getByText(keeperTruth, { exact: false })).toBeTruthy();
    fireEvent.click(publish);
    expect(deliverClueV2).not.toHaveBeenCalled();
    expect(submitConfirmed).not.toHaveBeenCalled();
    fireEvent.change(publicDraft, { target: { value: "   " } });
    expect(publish).toHaveProperty("disabled", true);
    fireEvent.change(publicDraft, { target: { value: "便条上写着：请去三楼。" } });
    expect(publish).toHaveProperty("disabled", false);
    expect(deliverClueV2).not.toHaveBeenCalled();
    fireEvent.click(publish);
    await waitFor(() => expect(deliverClueV2).toHaveBeenCalledOnce());
    expect(deliverClueV2).toHaveBeenCalledWith({
      clueId: "clue-manual", kind: "clue", title: "一张便条", content: "便条上写着：请去三楼。", targetSeatIds: undefined,
    });
    expect((await clue.findByRole("status")).textContent).toBe("已公开给全桌");
  });

  it.each([0, 120_000])("keeps complete, bounded opening-scene evidence with %i units of unanchored text", padding => {
    const blueprint = fixture();
    const block = "房间内的地毯。".repeat(1400);
    const endOfPassages = sourceText.length + 2 * block.length + 2;
    const source = sourceText + block + block + "走廊" + " ".repeat(padding);
    const digest = createHash("sha256").update(source).digest("hex");
    blueprint.sourceDocuments[0] = { ...blueprint.sourceDocuments[0]!, utf16Length: source.length,
      fileSha256: digest, normalizedTextSha256: digest };
    for (const [i, end] of [sourceText.length + block.length, endOfPassages].entries()) {
      const start = sourceText.length + block.length * i;
      const passage = { ...blueprint.passages[0]!, passageId: `large-${i}`, utf16Start: start, utf16End: end };
      blueprint.passages.push(passage);
      blueprint.scenes[0]!.sourceRefs.push({ sourceId, start, end });
    }
    const module = asModulePackageV1View(modulePackageV2Schema.parse(blueprint));
    const world = createRoomWorldStateV2("opening-scene");
    for (const initialSource of [source, undefined]) {
      const { context } = buildSoloKeeperTurnRequest({ module, sourceText: initialSource, provider: "codex", model: "" },
        "initial-turn", { kind: "start", id: "start" }, world, []);
      expect(modulePackageSchema.parse(context.module).scenes[0]).toMatchObject({ id: "scene-301", itemIds: ["item_iron_box"] });
      const expanded = expandLocalKeeperEvidence(context, source);
      expect(expanded.originalSourceText).toBeUndefined();
      expect(expanded.sourceCoverage).toBe("original-excerpt");
      const evidence = expanded.retrieval!.evidence;
      expect(evidence.some(chunk => chunk.passageId?.startsWith("large-"))).toBe(true);
      expect(evidence.reduce((total, chunk) => total + chunk.text.length, 0)).toBeLessThanOrEqual(16_000);
      for (const chunk of evidence) {
        expect(blueprint.passages.find(p => p.passageId === chunk.passageId)).toMatchObject({
          sourceId: chunk.sourceId, utf16Start: chunk.start, utf16End: chunk.end,
        });
        expect(chunk.text).toBe(source.slice(chunk.start, chunk.end));
      }
      const changed = expandLocalKeeperEvidence(context, "X" + source.slice(1));
      expect(changed.originalSourceText).toBeUndefined();
      expect(changed.retrieval!.evidence).toEqual([]);
      expect(changed.retrieval!.warnings).toContain(`Missing source text or SHA-256/UTF-16 mismatch: ${sourceId}`);
    }
  });

  it("recalls checks carried by nearby NPCs and the selected hidden edge in the KP context", () => {
    const blueprint = fixture();
    const npc = { id: "npc-clerk", trueName: "守门人", safePublicAlias: "职员", role: "接待",
      aliases: [], coreTruthConstraint: "", roleplayHooks: [], dialogueTopics: [], mergeEvidencePassageIds: [], anchors: [boxAnchor] };
    blueprint.npcs.push(npc, { ...npc, id: "npc-remote", trueName: "医生", safePublicAlias: "访客" });
    for (const character of blueprint.npcs) blueprint.checks.push({ ...blueprint.checks[0]!, id: "ask-" + character.id,
      carrier: { kind: "npc", entityId: character.id } });
    const module = asModulePackageV1View(modulePackageV2Schema.parse(blueprint));
    const world = createRoomWorldStateV2("npc-placement");
    const clerk: RoomEntityV2 = { schemaVersion: 2, revision: 1, entityId: "npc-token", kind: "npc", name: "当班职员",
      description: "", artifactIds: [], audience: { kind: "room" }, data: { sourceEntityId: npc.id }, extensions: {} };
    for (const [key, focus] of [[clerk.entityId, "location-301"], [npc.id, "scene-301"]] as const) {
      const context = buildKeeperSceneContext(module, sourceText, { ...world, activeSceneEntityId: focus,
        entities: new Map([[clerk.entityId, clerk]]), tableActivities: { ...world.tableActivities,
          characterLocations: { [key]: "location-301", "npc-remote": "location-secret" } } }, [], { id: "current", kind: "continue" });
      const selected = modulePackageSchema.parse(context.module);
      expect(selected.suggestedChecks.map(check => check.id)).toContain("ask-npc-clerk");
      expect(selected.suggestedChecks.map(check => check.id)).not.toContain("ask-npc-remote");
      expect(selected.keeperNotes.map(note => note.id)).toContain("edge-secret");
    }
  });

  it("surfaces quarantine, ambiguous aliases and warnings from a parser result with its blueprint attached", async () => {
    const blueprint = fixture();
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { querySelector: () => ({ content: "a".repeat(43) }) });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toMatchObject({ schemaVersion: 2 });
      return new Response(`${JSON.stringify({ type: "result", module: blueprint, normalizedText: sourceText })}\n`);
    });
    vi.stubGlobal("fetch", fetch);
    try {
      const [result] = await parseModule({ sourceName: "公寓.md", sourceText, provider: "codex", model: "" });
      expect(fetch).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ type: "result", diagnostics: blueprint.diagnostics, parseStatus: "needs_review",
        warnings: [expect.stringContaining("missing-key"), expect.stringContaining("301"), ...blueprint.diagnostics.warnings] });
      if (result?.type !== "result") throw new Error("Missing parser result");
      const module = modulePackageSchema.parse(result.module);
      expect(getModuleParserProvenance(module)?.issues.map(issue => issue.code)).toEqual([
        "V2_QUARANTINED_ITEM", "V2_AMBIGUOUS_ALIAS", "V2_WARNING",
      ]);
      expect(extractModuleV2Blueprint(result.module as typeof module)).toMatchObject({ diagnostics: blueprint.diagnostics });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the canonical V2 action on older Tauri hosts only after a selector rejection", async () => {
    const blueprint = fixture();
    const invoke = vi.fn()
      .mockRejectedValueOnce("invalid args: unknown field `schemaVersion`")
      .mockResolvedValueOnce([{ type: "result", module: blueprint }])
      .mockRejectedValueOnce("invalid args: unknown field `schemaVersion`")
      .mockResolvedValueOnce([{ type: "result", module: asModulePackageV1View(blueprint) }]);
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke } });
    const input = { sourceName: "gate.md", sourceText, provider: "codex", model: "" } as const;
    try {
      const [result] = await parseModule(input);
      expect(result).toMatchObject({ type: "result", diagnostics: blueprint.diagnostics });
      const request = invoke.mock.calls[0]![1].request;
      expect(request).toMatchObject({ action: "parse_module", schemaVersion: 2 });
      const { schemaVersion: _version, ...canonical } = request;
      expect(invoke.mock.calls[1]!.slice(0, 2)).toEqual(["run_module_parser", { request: canonical }]);
      await expect(parseModule({ ...input, schemaVersion: 1 })).rejects.toBe("invalid args: unknown field `schemaVersion`");
      expect(invoke.mock.calls[2]![1].request.schemaVersion).toBe(1);
      const [legacy] = await parseModule({ ...input, schemaVersion: 1 });
      expect(legacy).toMatchObject({ type: "result", module: { schemaVersion: 1 } });
      expect(invoke).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(sourceModes)("retrieves distinct item and carried-check spans with identical text in a $mode module", async ({ multiSource }) => {
    const blueprint = fixture();
    const itemAnchor = { ...boxAnchor, passageId: "passage-item-list", utf16Start: sourceText.length + 1,
      utf16End: sourceText.length + 1 + boxAnchor.exactQuote.length };
    const text = `${sourceText}\n${boxAnchor.exactQuote}`;
    const digest = createHash("sha256").update(text).digest("hex");
    blueprint.sourceDocuments[0] = { ...blueprint.sourceDocuments[0]!, utf16Length: text.length,
      fileSha256: digest, normalizedTextSha256: digest };
    blueprint.items[0]!.anchors = [itemAnchor];
    blueprint.passages.push({ ...blueprint.passages[0]!, passageId: itemAnchor.passageId,
      utf16Start: itemAnchor.utf16Start, utf16End: itemAnchor.utf16End });
    const backup = await createCocmodPackage(multiSource ? withAdditionalSource(blueprint) : blueprint, { sourceText: text });
    const { module, sourceText: original } = await parseCocmodPackage(backup);
    const drafts = await prepareModuleInventory(module);
    expect(drafts).toEqual([expect.objectContaining({ name: "铁盒", description: publicAppearance })]);
    const [draft] = drafts;
    const roomId = "room-apartment";
    const sequencer = new HostEventSequencerV2(roomId);
    const audience = { kind: "room" } as const;
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) =>
      sequencer.commitCommand(createRoomCommandV2(roomId, sender, proposal, crypto.randomUUID()), sender).event;
    const act = (sender: SeatV2, action: TableAction) => commit(sender, { type: "table.action", audience, payload: { action } });
    const investigator = { ...miniPlayerSeat, displayName: "调查员 A" };
    const tableSeatId = `human:${investigator.seatId}`;
    commit(miniHostSeat, { type: "table.opened", audience, payload: {} });
    for (const [seat, gameRole] of [[miniHostSeat, "keeper"], [investigator, "investigator"]] as const) {
      commit(miniHostSeat, { type: "table.member.joined", audience, payload: { seatId: seat.seatId, displayName: seat.displayName, gameRole: "unassigned" } });
      commit(seat, { type: "table.member.updated", audience, payload: { seatId: seat.seatId, gameRole } });
    }
    commit(investigator, { type: "table.seat.character.assigned", audience, payload: { tableSeatId, character: miniInvestigator } });
    const publishLocation = async (locationId: string, sourceId: string, name: string, x: number, connectedLocationIds?: string[]) =>
      act(miniHostSeat, { kind: "activity.location.publish", locationId, name, text: "", position: { x, y: 100 },
        sourceLocationId: await moduleLocationReferenceId(module, sourceId), sourceModuleId: module.moduleId,
        sourceRevision: module.revision, connectedLocationIds });
    await publishLocation("hall-far", "location-hall", "走廊（远端）", 800);
    await publishLocation("hall", "location-hall", "走廊", 140);
    await publishLocation("secret", "location-secret", "301暗室", 108);
    const connections = suggestConnectedCanvasLocationIds(module, "location-301", Object.values(sequencer.world.tableActivities.locations),
      await indexModuleLocationReferences(module), { x: 100, y: 100 });
    expect(connections).toEqual(["hall"]);
    await publishLocation("apartment", "location-301", "公寓 301", 100, connections);

    const enter = (activityId: string, locationId: string) => {
      act(miniHostSeat, { kind: "activity.entry.open", activityId, tableSeatIds: [tableSeatId] });
      act(investigator, { kind: "activity.entry.ready", activityId, tableSeatId, ready: true });
      act(miniHostSeat, { kind: "activity.entry.selection.open", activityId });
      act(investigator, { kind: "activity.entry.choose", activityId, tableSeatId, locationId });
      act(miniHostSeat, { kind: "activity.entry.start", activityId });
    };
    enter("enter-apartment", "apartment");
    const itemId = crypto.randomUUID();
    const { name, description, sourceItemId, sourceModuleId, sourceRevision } = draft!;
    act(miniHostSeat, { kind: "inventory.item.publish", itemId, holder: { kind: "seat", tableSeatId },
      name, description, sourceItemId, sourceModuleId, sourceRevision });
    enter("enter-hall", "hall");
    const speech = commit(investigator, { type: "chat.message", audience, payload: { message: "我想试试砸开它", format: "plain" } });
    const world = sequencer.world;
    expect(world.tableActivities.characterLocations[miniInvestigator.id]).toBe("hall");
    const playerView = new EventViewReplicaV2(roomId);
    for (const view of sequencer.viewsAfter(investigator, 0)) playerView.apply(view);
    const playerInventory = playerView.deriveWorld().tableInventory;
    expect(playerInventory.items[itemId]).toMatchObject({ name: "铁盒", description: publicAppearance,
      holder: { kind: "seat", tableSeatId } });
    expect(JSON.stringify(playerInventory)).not.toContain(keeperTruth);
    expect(JSON.stringify(playerInventory)).not.toContain(privateItemName);
    expect(JSON.stringify(playerInventory)).not.toContain("item_iron_box");

    const context = buildKeeperSceneContext(module, original, world, sequencer.eventsAfter(0), { id: speech.eventId, eventId: speech.eventId, kind: "event" });
    expect(modulePackageSchema.safeParse(context.module).success).toBe(true);
    expect(context.module.locations.map(location => location.id)).toContain("location-hall");
    expect(context.module.items?.map(item => item.id)).toContain("item_iron_box");
    expect(context.module.suggestedChecks.map(check => check.id)).toEqual(["check-open-box"]);
    const continued = buildKeeperSceneContext(module, original, world, [], { id: "continue", kind: "continue" });
    expect(continued.module.suggestedChecks.map(check => check.id)).toEqual(["check-open-box"]);
    for (const { passageId, utf16Start: start, utf16End: end, exactQuote } of [itemAnchor, boxAnchor]) {
      const evidence = { passageId, sourceId, start, end, page: 3, headingPath: ["三楼"],
        text: exactQuote, reason: "source-reference" };
      expect(context.retrieval.evidence).toContainEqual(evidence);
      expect(continued.retrieval.evidence).toContainEqual(evidence);
    }
    expect(buildKeeperSceneContext(module, original, { ...world, tableInventory: { ...world.tableInventory, items: {} } }, [],
      { id: "continue", kind: "continue" }).module.suggestedChecks).toEqual([]);
    expect(buildKeeperSceneContext(module, undefined, world, [], { id: "continue", kind: "continue" }).retrieval.warnings)
      .toContain(`Missing source text or SHA-256/UTF-16 mismatch: ${sourceId}`);
  });
});
