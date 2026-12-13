import { describe, expect, it } from "vitest";
import { createClueDeliveryV2, createRoomWorldStateV2, reduceRoomWorldStateV2, roomEventV2Schema, type ModulePackageV1, type RoomEventProposalV2 } from "@coc-room/protocol";
import { miniHostSeat, miniInvestigator, miniModule } from "../test/scenarios/mini-investigation";
import { selectTableStoryCandidates } from "./table-story-candidates";

const source = { sourceId: "original", excerpt: "第三天起，找到旧日记后，候车室的电话会响。" };
const module: ModulePackageV1 = {
  ...miniModule,
  locations: [{ id: "waiting-room", name: "候车室", description: "普通候车室", aliases: [], sourceRefs: [] }, { id: "harbor", name: "港口", description: "另一个地点", aliases: [], sourceRefs: [] }],
  clues: [{ id: "diary", name: "旧日记", description: "旧日记", revealText: "几页记录", isCore: true, sourceRefs: [] }],
  scenes: [{ ...miniModule.scenes[0]!, id: "station-scene", name: "车站", locationIds: ["waiting-room"], clueIds: ["diary"] }, { ...miniModule.scenes[0]!, id: "harbor-scene", name: "海港", locationIds: ["harbor"], clueIds: [] }],
  keeperGuide: {
    schemaVersion: 1, truth: "不送给玩家的真相", hook: "", clueTrail: [], timeline: [], pacing: "",
    endings: [
      { title: "电话", condition: "第三天起，在候车室找到旧日记", outcome: "候车室的电话响起。" },
      { title: "海上", condition: "进入港口", outcome: "汽笛响起。" },
      { title: "走错房间", condition: "说出“蓝鸟归巢”", outcome: "回应传来。" },
    ],
    preparation: { truth: { title: "真相", text: "真相", kind: "source", sources: [] }, hook: { title: "开场", text: "开场", kind: "source", sources: [] }, essentials: [{ title: "须知", text: "须知", kind: "source", sources: [] }], playerBriefing: { title: "背景", text: "背景", kind: "source", sources: [] }, timeline: [], cast: [], scenes: [], endings: [{ title: "电话", text: "候车室的电话响起。", kind: "source", sources: [source] }] },
    workflow: { version: 1, inputHash: "0".repeat(64), contentHash: "0".repeat(64), provider: "deepseek", model: "test", stage: "complete", reviews: [], evidence: { facts: [
      { id: "station-fact", category: "timing", sceneIds: ["station-scene"], note: { title: "电话条件", text: "第三天起，候车室电话响。", kind: "source", sources: [source] } },
      { id: "harbor-fact", category: "route", sceneIds: ["harbor-scene"], note: { title: "港口支线", text: "汽笛响起时去港口。", kind: "advice", sources: [] } },
    ] } },
  },
};

function setup(proposal?: RoomEventProposalV2) {
  const empty = createRoomWorldStateV2("story-candidates-room");
  const event = roomEventV2Schema.parse({ protocolVersion: 2, roomId: empty.roomId, eventId: crypto.randomUUID(), sequence: 1, occurredAt: "2026-11-27T00:00:00Z", sender: miniHostSeat,
    ...(proposal ?? { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "我们进入候车室，决定休息一会儿。" } } }),
  });
  const reduced = reduceRoomWorldStateV2(empty, event);
  const world = { ...reduced, latestCharacters: new Map(reduced.latestCharacters).set(miniInvestigator.id, miniInvestigator) };
  return { event, world, modulePackage: module, isHost: true };
}

describe("keeper event-based story reference candidates", () => {
  it("resolves candidate labels and bodies without changing IDs or stored evidence", () => {
    const input = setup();
    input.modulePackage = structuredClone(module);
    const fact = input.modulePackage.keeperGuide!.workflow!.evidence!.facts[0]!;
    fact.note.title = "<!-- coc-room-pdf-page:7 -->[VISIBLE_TEXT]waiting-room[/VISIBLE_TEXT]";
    fact.note.text = "候车室调查 station-scene；npc_missing_ref";
    const ending = input.modulePackage.keeperGuide!.endings[0]!;
    ending.title = "候车室 waiting-room";
    ending.outcome = "[VISUAL_DESCRIPTION]前往 waiting-room；npc_missing_ref[/VISUAL_DESCRIPTION]";
    const before = JSON.stringify(input.modulePackage);
    const result = selectTableStoryCandidates(input);
    expect(result.candidates.find(item => item.id === "fact:station-fact")).toMatchObject({ title: "候车室", text: "候车室调查 车站；相关资料" });
    expect(result.candidates.find(item => item.id === "ending:0")).toMatchObject({ title: "候车室 候车室", text: "前往 候车室；相关资料", outcome: "前往 候车室；相关资料" });
    expect(JSON.stringify(result.candidates)).not.toContain("npc_missing_ref");
    expect(JSON.stringify(input.modulePackage)).toBe(before);
    expect(result.candidates.find(item => item.kind === "fact")?.sources[0]?.sourceId).toBe("original");
  });

  it("slices and coalesces whole-passage entity anchors without requiring saved excerpts", () => {
    const input = setup();
    const modulePackage = structuredClone(module);
    const sourceText = "😀候车室的电话响起，调查仍在继续。";
    modulePackage.locations[0]!.sourceRefs = [
      { sourceId: "original", start: 2, end: 10 },
      { sourceId: "original", start: 10, end: sourceText.length },
    ];
    const result = selectTableStoryCandidates({ ...input, modulePackage, sourceTextBySourceId: new Map([["original", sourceText]]) });
    const ending = result.candidates.find(candidate => candidate.kind === "ending")!;
    expect(ending.sources.filter(ref => ref.canLocate)).toEqual([
      expect.objectContaining({ sourceId: "original", start: 2, end: sourceText.length, excerpt: sourceText.slice(2), canLocate: true }),
    ]);
    expect(selectTableStoryCandidates({ ...input, modulePackage, isHost: false, sourceTextBySourceId: new Map([["original", sourceText]]) }).candidates).toEqual([]);
    expect(modulePackage.locations[0]!.sourceRefs[0]).not.toHaveProperty("excerpt");
  });

  it("selects event-related notes and endings without displaying the full module table", () => {
    const result = selectTableStoryCandidates(setup());
    expect(result.limitations[0]).toBe("以下内容可能与当前剧情有关。是否满足条件，由 KP 判断。");
    expect(result.candidates.map((item) => item.id).sort()).toEqual(["ending:0", "fact:station-fact"]);
    expect(result.omittedCount).toBe(3);
    const ending = result.candidates.find((item) => item.kind === "ending")!;
    expect(ending.sources).toContainEqual(expect.objectContaining(source));
    expect(ending.unmetConditions.some((item) => item.includes("第 1 天"))).toBe(true);
    expect(ending.unmetConditions.some((item) => item.includes("实际持有“旧日记”"))).toBe(true);
    expect(ending.uncertainConditions.some((item) => item.includes("完整触发条件"))).toBe(true);
  });

  it("requires a real recorded public event and keeps all keeper references out of player calls", () => {
    const input = setup();
    expect(selectTableStoryCandidates({ ...input, isHost: false })).toEqual({ candidates: [], omittedCount: 0, limitations: [] });
    expect(selectTableStoryCandidates({ ...input, event: { ...input.event, eventId: crypto.randomUUID() } }).candidates).toEqual([]);
    expect(selectTableStoryCandidates({ ...input, event: { ...input.event, audience: { kind: "host" } } }).candidates).toEqual([]);
  });

  it("uses matching module/revision clue identity and actual live character holders", () => {
    const input = setup();
    const artifacts = new Map(input.world.artifacts);
    artifacts.set("room-diary", { schemaVersion: 2, artifactId: "room-diary", revision: 1, kind: "clue", title: "不同的公开标题", description: "", body: "记录", attachments: [], audience: { kind: "room" }, locked: true, archived: false, extensions: { sourceRef: { moduleId: module.moduleId, revision: module.revision, kind: "clue", id: "diary" } } });
    input.world = { ...input.world, artifacts,
      tableActivities: { ...input.world.tableActivities, day: 3, locations: { room: { locationId: "room", name: "候车室", text: "", position: { x: 0, y: 0 }, sourceLocationId: "waiting-room", sourceModuleId: module.moduleId, sourceRevision: module.revision } } },
      tableStory: { ...input.world.tableStory, holders: new Map([["room-diary", new Set([miniInvestigator.id])]]) },
    };
    expect(selectTableStoryCandidates(input).candidates.find((item) => item.kind === "ending")?.unmetConditions).toEqual([]);
    input.world.artifacts.get("room-diary")!.extensions.sourceRef = { moduleId: "other-module", revision: module.revision, kind: "clue", id: "diary" };
    expect(selectTableStoryCandidates(input).candidates.find((item) => item.kind === "ending")?.unmetConditions.some((item) => item.includes("实际持有"))).toBe(true);
  });

  it("recognizes current-module public delivery sources without treating private deliveries as public", () => {
    const input = setup();
    input.world = { ...input.world, activeModule: { title: module.metadata.title, moduleId: module.moduleId, revision: module.revision } };
    const delivery = createClueDeliveryV2({ artifactId: "delivered-diary", kind: "clue", sourceEntityId: "diary", title: "手写记录", body: "几页纸" });
    if (delivery.type !== "artifact.upserted") throw new Error("Expected clue artifact");
    input.world = { ...input.world,
      artifacts: new Map([[delivery.payload.artifact.artifactId, delivery.payload.artifact]]),
      tableStory: { ...input.world.tableStory, holders: new Map([["delivered-diary", new Set([miniInvestigator.id])]]) },
    };
    const missingDiary = () => selectTableStoryCandidates(input).candidates.find(item => item.kind === "ending")?.unmetConditions.some(text => text.includes("实际持有"));
    expect(missingDiary()).toBe(false);
    input.world = { ...input.world, activeModule: { title: module.metadata.title, moduleId: "different-module", revision: module.revision } };
    expect(missingDiary()).toBe(true);
    input.world = { ...input.world, activeModule: { title: module.metadata.title, moduleId: module.moduleId, revision: module.revision + 1 } };
    expect(missingDiary()).toBe(true);
    const privateDelivery = createClueDeliveryV2({ artifactId: "delivered-diary", kind: "clue", sourceEntityId: "diary", title: "私密手记", body: "秘密", targetSeatIds: [miniInvestigator.ownerPeerId] });
    if (privateDelivery.type !== "artifact.upserted") throw new Error("Expected clue artifact");
    input.world = { ...input.world, activeModule: { title: module.metadata.title, moduleId: module.moduleId, revision: module.revision }, artifacts: new Map([["delivered-diary", privateDelivery.payload.artifact]]) };
    expect(missingDiary()).toBe(true);
  });

  it("matches scene association from stable published location identity despite renamed UI text", () => {
    const input = setup({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "public-room", name: "未知的小屋", text: "", position: { x: 0, y: 0 }, sourceLocationId: "waiting-room", sourceModuleId: module.moduleId, sourceRevision: module.revision } } });
    const result = selectTableStoryCandidates(input);
    expect(result.candidates.some((item) => item.id === "fact:station-fact")).toBe(true);
    expect(result.candidates.some((item) => item.id === "fact:harbor-fact")).toBe(false);
  });

  it("resolves an opaque public location reference using only the keeper-local reverse lookup", () => {
    const publicRef = "module-location-" + "a".repeat(64);
    const input = setup({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "public-room", name: "未知的小屋", text: "", position: { x: 0, y: 0 }, sourceLocationId: publicRef, sourceModuleId: module.moduleId, sourceRevision: module.revision } } });
    expect(selectTableStoryCandidates(input).candidates).toEqual([]);
    const result = selectTableStoryCandidates({ ...input, locationReferenceIds: new Map([[publicRef, "waiting-room"]]) });
    expect(result.candidates.some((item) => item.id === "fact:station-fact")).toBe(true);
    expect(result.candidates.some((item) => item.id === "fact:harbor-fact")).toBe(false);
  });

  it("keeps module ending candidates when focusing an aliased canvas instance", () => {
    const publicRef = "module-location-" + "b".repeat(64);
    const input = setup({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "canvas-instance", name: "未知的小屋", text: "", position: { x: 0, y: 0 }, sourceLocationId: publicRef, sourceModuleId: module.moduleId, sourceRevision: module.revision } } });
    const event = roomEventV2Schema.parse({ protocolVersion: 2, roomId: input.world.roomId, eventId: crypto.randomUUID(), sequence: 2, occurredAt: "2026-11-27T00:01:00Z", sender: miniHostSeat,
      type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: "canvas-instance", announcement: "未知的小屋调查" },
    });
    const focused = { ...input, event, world: reduceRoomWorldStateV2(input.world, event) };
    expect(focused.world.entities.has("canvas-instance")).toBe(false);
    expect(focused.world.tableStory.facts.get(event.eventId)).toBe("未知的小屋");
    expect(selectTableStoryCandidates(focused).candidates).toEqual([]);
    const result = selectTableStoryCandidates({ ...focused, locationReferenceIds: new Map([[publicRef, "waiting-room"]]) });
    expect(result.candidates.map((candidate) => candidate.id).sort()).toEqual(["ending:0", "fact:station-fact"]);
    expect(result.candidates.find((candidate) => candidate.kind === "ending")?.reasons).toContain("所选事件关联候车室");
  });

  it("matches distinctive exact phrases and marks missing source/conditions as uncertain", () => {
    const input = setup({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "我们高喊“蓝鸟归巢”。" } } });
    const result = selectTableStoryCandidates(input);
    expect(result.candidates.map((item) => item.id)).toEqual(["ending:2"]);
    expect(result.candidates[0]?.reasons[0]).toContain("蓝鸟归巢");
    expect(result.candidates[0]?.uncertainConditions.some((item) => item.includes("没有可直接展示的原文摘录"))).toBe(true);
  });

  it("uses an original excerpt or same-scene link without claiming that all conditions happened", () => {
    const input = setup({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "我们查看旧日记。" } } });
    const related = structuredClone(module);
    related.keeperGuide!.endings[0]!.condition = "在候车室等候";
    related.keeperGuide!.workflow!.evidence!.facts.push({ id: "source-only", category: "disclosure", sceneIds: [], note: { title: "原文补充", text: "留意这个变化", kind: "source", sources: [{ sourceId: "original", excerpt: "查看旧日记时，记录会脱落。" }] } });
    const result = selectTableStoryCandidates({ ...input, modulePackage: related });
    expect(result.candidates.some((item) => item.id === "fact:source-only")).toBe(true);
    const ending = result.candidates.find((item) => item.kind === "ending")!;
    expect(ending.reasons.some((reason) => reason.includes("同一幕中的相关资料"))).toBe(true);
    expect(ending.uncertainConditions.join(" ")).toContain("相关行动或条件未必已经发生");
  });

  it("does not infer relative time or reject alternative conditions as definitely unmet", () => {
    const input = setup();
    const alternative = structuredClone(module);
    alternative.keeperGuide!.endings[0]!.condition = "第三天后，或未找到旧日记时，在候车室等待三天后";
    const result = selectTableStoryCandidates({ ...input, modulePackage: alternative });
    const ending = result.candidates.find((item) => item.kind === "ending")!;
    expect(ending.unmetConditions).toEqual([]);
    expect(ending.uncertainConditions.join(" ")).toMatch(/分支.*相对时间|相对时间.*分支/u);
    expect(input.world.tableStory.endings.size).toBe(0);
  });
});
