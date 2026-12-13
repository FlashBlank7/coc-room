// @vitest-environment jsdom

import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asModulePackageV1View, extractModuleV2Blueprint, modulePackageSchema, modulePackageV2Schema, type ModulePackageV1, type ModulePackageV2 } from "@coc-room/protocol";
import { ModuleEntityBrowser } from "./ModuleEntityBrowser";
import { findLocationMergeCandidates, mergeModuleLocations, normalizeLocationName } from "./module-location-merge";

afterEach(cleanup);

function fixture(): ModulePackageV2 {
  const anchor = { sourceId: "source", passageId: "passage", utf16Start: 0, utf16End: 20 };
  const note = { title: "公开时机", text: "进入门厅时", kind: "source", sources: [] } as const;
  const atRemoved = { kind: "at_location", locationId: "duplicate" } as const;
  return modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "merge-test", revision: 3,
    metadata: { title: "寄宿公寓", authors: [], language: "zh-CN", summary: "调查公寓", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
    overview: "保留 duplicate 这个原文词", extensions: { "third.party": { locationId: "duplicate" } },
    sourceDocuments: [{ id: "source", name: "公寓.pdf", mediaType: "application/pdf", fileSha256: "a".repeat(64), normalizedTextSha256: "b".repeat(64), utf16Length: 100 }],
    passages: [{ ...anchor, utf16End: 100, headingPath: ["公寓"], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
    chapters: [],
    scenes: [{ id: "scene", name: "初访", description: "调查公寓", sourceRefs: [], synopsis: "", locationIds: ["main", "duplicate"], npcIds: ["npc"], clueIds: ["clue"], handoutIds: [], suggestedCheckIds: ["check"], keeperNotes: "" }],
    locations: [
      { id: "main", trueName: "馬-香克斯的供膳寄宿公寓", safePublicName: "寄宿公寓", aliases: ["老公寓"], keeperOverview: "一楼有餐厅。\n\n- 入口有门铃\n- 墙上挂画像", publicFirstImpression: "木门敞开。", conditionalVariants: [], anchors: [anchor] },
      { id: "duplicate", trueName: "馬-香克斯寄宿公寓", safePublicName: "另一处公寓称呼", aliases: ["马女士的住处"], keeperOverview: "二楼有客房。\n\n- 入口有门铃\n- 楼梯通向客房", publicFirstImpression: "门口有花盆。", parentLocationId: "main", conditionalVariants: [{ id: "variant", condition: atRemoved, publicText: "夜间灯亮着。", unlockedClueIds: ["clue"] }], anchors: [anchor, { ...anchor, utf16Start: 20, utf16End: 30 }] },
      { id: "child", trueName: "客房", safePublicName: "客房", aliases: [], parentLocationId: "duplicate", keeperOverview: "楼上的客房", conditionalVariants: [], anchors: [anchor] },
    ],
    locationEdges: [{ id: "edge", fromLocationId: "duplicate", toLocationId: "child", kind: "stairs", bidirectional: true, hiddenUntilDiscovered: false, locked: false, anchors: [] }],
    items: [{ id: "item", trueName: "钥匙", publicName: "钥匙", publicAppearance: "铜钥匙", keeperTruth: "客房钥匙", portable: true, initialHolder: { kind: "location", locationId: "duplicate" }, anchors: [anchor] }],
    npcs: [{ id: "npc", trueName: "房东", safePublicAlias: "房东", aliases: [], role: "房东", coreTruthConstraint: "知情", roleplayHooks: ["保留这条扮演提示"], dialogueTopics: [], mergeEvidencePassageIds: [], anchors: [anchor] }],
    pregenCharacters: [],
    checks: [{ id: "check", carrier: { kind: "location", entityId: "duplicate" }, involvedEntities: [{ role: "target_location", entityId: "duplicate" }], primarySkill: "侦查", alternativeSkills: [], difficulty: "regular", triggerAction: "查看门厅", triggerKeywords: [], precondition: { kind: "not", item: atRemoved }, onSuccess: { narrative: "发现痕迹", unlockedClueIds: ["clue"], unlockedEdgeIds: [] }, onFailure: { narrative: "房东出现并请你离开。" }, pushable: false, anchors: [anchor] }],
    clues: [{ id: "clue", title: "脚印", keeperTruth: "有人来过", publicDraft: "新鲜脚印", draftOrigin: "safe_paraphrase", isCore: true, discoveryPaths: [{ id: "discovery", method: "automatic", carrierEntityId: "duplicate", condition: { kind: "all", items: [atRemoved] }, description: "查看地面" }], anchors: [anchor] }],
    handouts: [], sentinelRules: [{ id: "sentinel", category: "leaving", title: "离开", summary: "房东送客", triggerCondition: atRemoved, anchors: [anchor] }],
    endings: [{ id: "ending", title: "回家", condition: atRemoved, publicOutcomeDraft: "调查结束", keeperEpilogueNotes: "", anchors: [anchor] }],
    keeperNotes: [{ id: "note", title: "准备", content: "保留正文 duplicate", relatedEntityIds: ["main", "duplicate", "npc"], sourceRefs: [] }],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [{ alias: "公寓", candidateEntityIds: ["main", "duplicate"], passageIds: ["passage"] }], warnings: [] },
    keeperGuide: { schemaVersion: 1, truth: "真相", hook: "来访", clueTrail: [], timeline: [], endings: [], pacing: "保持节奏", preparation: { truth: note, hook: note, essentials: [note], playerBriefing: note, timeline: [], endings: [], cast: [{ npcId: "npc", notes: [note] }], scenes: [{ sceneId: "scene", purpose: note, openingDraft: "开场", publicEntities: [{ kind: "location", entityId: "duplicate", text: "公寓门厅", when: note }], actions: [], exits: [], pitfalls: [] }] } },
  });
}

describe("module location merge", () => {
  it("matches normalized names and aliases without guessing partial name matches", () => {
    expect(normalizeLocationName("馬-香克斯的供膳寄宿公寓")).toBe(normalizeLocationName("馬－香克斯寄宿公寓"));
    const pkg = fixture();
    expect(findLocationMergeCandidates(asModulePackageV1View(pkg))).toEqual([{ keepId: "main", removeId: "duplicate", keepName: pkg.locations[0]!.trueName, removeName: pkg.locations[1]!.trueName }]);
    pkg.locations[1]!.trueName = "不同的别墅";
    expect(findLocationMergeCandidates(asModulePackageV1View(pkg))).toEqual([]);
    pkg.locations[1]!.aliases.push("老 公寓");
    expect(findLocationMergeCandidates(asModulePackageV1View(pkg))).toHaveLength(1);
  });

  it("combines descriptions, bullets, names and anchors and rewrites every V2 location reference atomically", () => {
    const pkg = fixture();
    const before = JSON.stringify(pkg);
    const next = extractModuleV2Blueprint(mergeModuleLocations(asModulePackageV1View(pkg), "main", "duplicate"))!;
    expect(modulePackageV2Schema.safeParse(next).success).toBe(true);
    expect(next.locations).toHaveLength(2);
    const location = next.locations[0]!;
    expect(location.keeperOverview).toBe("一楼有餐厅。\n\n- 入口有门铃\n- 墙上挂画像\n\n二楼有客房。\n\n- 楼梯通向客房");
    expect(location.publicFirstImpression).toBe("木门敞开。\n\n门口有花盆。");
    expect(location.aliases).toEqual(["老公寓", "马女士的住处", "馬-香克斯寄宿公寓", "另一处公寓称呼"]);
    expect(location.anchors).toHaveLength(2);
    expect(location.parentLocationId).toBeUndefined();
    expect(location.conditionalVariants[0]!.condition).toEqual({ kind: "at_location", locationId: "main" });
    expect(next.locations[1]!.parentLocationId).toBe("main");
    expect(next.scenes[0]!.locationIds).toEqual(["main"]);
    expect(next.locationEdges[0]!.fromLocationId).toBe("main");
    expect(next.items[0]!.initialHolder).toEqual({ kind: "location", locationId: "main" });
    expect(next.checks[0]!.carrier.entityId).toBe("main");
    expect(next.checks[0]!.involvedEntities[0]!.entityId).toBe("main");
    expect(next.checks[0]!.precondition).toEqual({ kind: "not", item: { kind: "at_location", locationId: "main" } });
    expect(next.clues[0]!.discoveryPaths[0]!.carrierEntityId).toBe("main");
    expect(next.clues[0]!.discoveryPaths[0]!.condition).toEqual({ kind: "all", items: [{ kind: "at_location", locationId: "main" }] });
    expect(next.sentinelRules[0]!.triggerCondition).toEqual({ kind: "at_location", locationId: "main" });
    expect(next.endings[0]!.condition).toEqual({ kind: "at_location", locationId: "main" });
    expect(next.keeperNotes[0]!.relatedEntityIds).toEqual(["main", "npc"]);
    expect(next.keeperGuide!.preparation!.scenes[0]!.publicEntities![0]!.entityId).toBe("main");
    expect(next.diagnostics.ambiguousAliases).toEqual([]);
    expect(next.npcs).toEqual(pkg.npcs);
    expect(next.overview).toBe(pkg.overview);
    expect(next.keeperNotes[0]!.content).toBe(pkg.keeperNotes[0]!.content);
    expect(next.extensions).toEqual(pkg.extensions);
    expect(next.sourceDocuments).toEqual(pkg.sourceDocuments);
    expect(next.passages).toEqual(pkg.passages);
    expect(next.revision).toBe(3);
    expect(JSON.stringify(pkg)).toBe(before);
  });

  it("refuses unrelated pairs and schema overflow without changing the original draft", () => {
    const pkg = fixture();
    expect(() => mergeModuleLocations(asModulePackageV1View(pkg), "main", "child")).toThrow("没有共同名称");
    pkg.locations[0]!.keeperOverview = "长".repeat(100_000);
    const before = JSON.stringify(pkg);
    expect(() => mergeModuleLocations(asModulePackageV1View(pkg), "main", "duplicate")).toThrow();
    expect(JSON.stringify(pkg)).toBe(before);
  });

  it("preserves conflicting conditional variants and leaves unresolved alias diagnostics visible", () => {
    const pkg = fixture();
    pkg.locations[0]!.conditionalVariants = [{ ...pkg.locations[1]!.conditionalVariants[0]!, publicText: "白天灯熄着。" }];
    pkg.diagnostics.ambiguousAliases[0]!.candidateEntityIds.push("child");
    const next = extractModuleV2Blueprint(mergeModuleLocations(asModulePackageV1View(pkg), "main", "duplicate"))!;
    expect(next.locations[0]!.conditionalVariants.map(row => row.publicText)).toEqual(["白天灯熄着。", "夜间灯亮着。"]);
    expect(new Set(next.locations[0]!.conditionalVariants.map(row => row.id)).size).toBe(2);
    expect(next.diagnostics.ambiguousAliases[0]!.candidateEntityIds).toEqual(["main", "child"]);
    expect(modulePackageV2Schema.safeParse(next).success).toBe(true);
  });

  it("also updates legacy V1 scene and NPC relation references without changing NPC content", () => {
    const pkg = modulePackageSchema.parse(asModulePackageV1View(fixture()));
    pkg.locations[1]!.aliases = [pkg.locations[0]!.name];
    pkg.relations.push({ id: "npc-home", fromEntityId: "npc", toEntityId: "duplicate", kind: "居住于", description: "房东的住处", sourceRefs: [] });
    const before = JSON.stringify(pkg);
    const next = mergeModuleLocations(pkg, "main", "duplicate");
    expect(extractModuleV2Blueprint(next)).toBeUndefined();
    expect(modulePackageSchema.safeParse(next).success).toBe(true);
    expect(next.scenes[0]!.locationIds).toEqual(["main"]);
    expect(next.relations.find(row => row.id === "npc-home")!.toEntityId).toBe("main");
    expect(next.npcs).toEqual(pkg.npcs);
    expect(next.keeperNotes.find(row => row.id === "note")!.relatedEntityIds).toEqual(["main", "npc"]);
    expect(JSON.stringify(pkg)).toBe(before);
  });

  it("applies the merge to the editable draft in one click and leaves a plain success message", () => {
    const onChange = vi.fn();
    function Harness() {
      const [pkg, setPkg] = useState<ModulePackageV1>(() => asModulePackageV1View(fixture()));
      return <ModuleEntityBrowser modulePackage={pkg} onChange={next => { setPkg(next); onChange(next); }} />;
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole("tab", { name: "地点 3" }));
    fireEvent.click(screen.getByRole("button", { name: "合并这两处同别名地点" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "地点 2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "合并这两处同别名地点" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("当前草稿");
  });

  it("does not offer writes in read-only mode and disables them when another edit is pending", () => {
    const pkg = asModulePackageV1View(fixture());
    const view = render(<ModuleEntityBrowser modulePackage={pkg} />);
    fireEvent.click(screen.getByRole("tab", { name: "地点 3" }));
    expect(screen.queryByRole("button", { name: "合并这两处同别名地点" })).toBeNull();
    const onChange = vi.fn();
    view.rerender(<ModuleEntityBrowser modulePackage={pkg} onChange={onChange} mergeDisabled />);
    const button = screen.getByRole("button", { name: "合并这两处同别名地点" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onChange).not.toHaveBeenCalled();
  });
});
