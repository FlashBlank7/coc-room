import { describe, expect, it } from "vitest";
import { SESSION_ZERO_EXTENSION_KEY, type ModulePackageV2 } from "@coc-room/protocol";
import { renderKeeperBook, renderPlayerBook, toPlayerPrintModel } from "./index";

function fixture(): ModulePackageV2 {
  return {
    schemaVersion: 2, moduleId: "mini", revision: 1,
    metadata: { title: "雾港小案", authors: ["原作作者"], language: "zh-CN", summary: "公开调查一桩失踪案。", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    sourceDocuments: [], passages: [], chapters: [], scenes: [], locations: [], locationEdges: [],
    items: [{ id: "item-lantern", trueName: "灯的真名", publicName: "旧提灯", publicAppearance: "一盏旧提灯", keeperTruth: "灯下藏着反派真相", portable: true, initialHolder: { kind: "unplaced" }, anchors: [] }],
    npcs: [{ id: "npc", trueName: "幕后真名", safePublicAlias: "港口管理员", role: "管理员", coreTruthConstraint: "反派真相不可公开", roleplayHooks: [], dialogueTopics: [], mergeEvidencePassageIds: [], anchors: [] }],
    pregenCharacters: [{ id: "char", name: "林记者", occupation: "记者", characteristics: { STR: 50, DEX: 60, POW: 55, CON: 50, APP: 45, SIZ: 50, INT: 70, EDU: 65, LCK: 50 }, skills: { "Spot Hidden": 60 }, initialItemIds: ["item-lantern"], publicBackstory: "受邀调查。", secretHook: "个人秘密不可见", anchors: [] }],
    checks: [], clues: [{ id: "clue", title: "旧照片", publicTitle: "旧照片", keeperTruth: "照片证明反派真相", publicDraft: "照片边缘有一行褪色字迹。", draftOrigin: "safe_paraphrase", isCore: true, discoveryPaths: [{ id: "path", method: "automatic", description: "查看相框" }], anchors: [] }],
    handouts: [{ id: "handout", name: "便条", title: "便条", description: "公开资料", content: "请在午夜前来。", sourceRefs: [] }], sentinelRules: [], endings: [], keeperNotes: [], diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    extensions: { [SESSION_ZERO_EXTENSION_KEY]: { eraSetting: "1920 年代·雾港", publicPitch: "调查员受邀前往港口。", charCreationRules: { recommendedSkills: ["侦查"] }, investigatorHooks: [{ id: "hook", title: "旧识", summary: "你认识管理员。" }], contentWarnings: ["惊悚"] } },
  } as unknown as ModulePackageV2;
}

describe("ModulePrintBookRenderer", () => {
  it("projects a strict player model without hidden V2 fields", () => {
    const model = toPlayerPrintModel(fixture());
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain("个人秘密不可见");
    expect(serialized).not.toContain("反派真相");
    expect(serialized).toContain("旧提灯");
    expect(model.characters[0]?.publicGear).toEqual(["旧提灯"]);
  });

  it("renders player and keeper books with publication CSS and separated boxes", () => {
    const pkg = fixture();
    const player = renderPlayerBook(pkg).html;
    const keeper = renderKeeperBook(pkg).html;
    expect(player).toContain("@page");
    expect(player).toContain("引子 · 调查员行前册");
    expect(player).not.toContain("个人秘密不可见");
    expect(keeper).toContain("帷幕之后 · 守秘人全卷");
    expect(keeper).toContain("keeper-box");
    expect(keeper).toContain("handout-card");
  });
});
