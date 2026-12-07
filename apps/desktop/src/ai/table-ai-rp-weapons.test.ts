import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { asModulePackageV1View, modulePackageV2Schema, readChargenExtension, writeChargenExtension, type Coc7Character, type ModulePackageV1 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { archivePersonalSessionEntry, libraryCardForTable } from "../lib/table-seating";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import { buildSoloKeeperTurnRequest, keeperPendingArrivals, keeperWeaponDamageReceipts, planSoloKeeperActions, SoloKeeperEngine, validateAllAiKeeperProgress, validateKeeperArrivals, validateSoloKeeperOpening, validateSoloKeeperResponse, weaponDamageCardProposal } from "./solo-keeper-engine";
import { soloKeeperTurnOutputSchema, type SoloKeeperTurnOutput, type SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { buildTableInvestigatorContext, draftTableInvestigatorTurn, economyInvestigatorView, type TableInvestigatorRequest } from "./table-investigator-provider";
import { sha256HexUtf8 } from "./module-retrieval/hybrid-graph-rag";
import { tableLocation } from "./table-handoff";
import { useAppStore } from "../store/app-store";

const room = { kind: "room" } as const;
const scenario = { ...miniModule, locations: [], scenes: [] };
const skillId = "skill-handgun";
const weaponInstanceId = "tonys-revolver";
const motive = "PRIVATE_MOTIVE_BUY_THE_HOUSE";
const openingSceneId = "v2_8bb23e985944a7b525a560124f397cc0";
const laterSceneId = "v2_ceb9a5529b4cdd89d9d14f6fc253112f";
const v2ClueId = "v2_7f079f60b1239360b6f5d787d7eabdae";
const v2ItemId = "v2_9fb82b2c2cb5acf7adb155695254c64d";
const v2Module = { ...scenario,
  scenes: [
    { ...miniModule.scenes[0]!, id: openingSceneId, name: "Introduction", clueIds: [v2ClueId] },
    { ...miniModule.scenes[0]!, id: laterSceneId, name: "Archives", clueIds: [] },
  ],
  clues: [{ ...miniModule.clues[0]!, id: v2ClueId }],
};
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function table(malfunction = 100, module: ModulePackageV1 = scenario) {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: { ...miniRoomRecord("host"), id: crypto.randomUUID() }, repository,
    displayName: "主持", rng: () => 1, transport: { start: async () => {}, stop: () => {}, sendToHost: () => false, sendToPeer: () => false } });
  await host.start();
  cleanup.push(() => host.stop());
  await host.initializeSharedTable();
  await host.selectGameRole("keeper");
  await host.submitConfirmed({ type: "module.switched", audience: room,
    payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
  const keeperSeat = await host.createEmptyTableSeat("AI KP");
  await host.assignAiSeat(keeperSeat, "keeper", "AI KP");
  const keeper = host.getAiSeat(keeperSeat)!;
  const investigatorSeat = await host.createEmptyTableSeat("托尼");
  await host.assignAiSeat(investigatorSeat, "investigator", "托尼");
  const actor = host.getAiSeat(investigatorSeat)!;
  const original = writeChargenExtension({ ...miniInvestigator, name: "托尼", occupation: "私酒帮打手",
    characteristics: { ...miniInvestigator.characteristics, str: 75, siz: 65 },
    background: { ...miniInvestigator.background, traits: "急躁、嘴硬", ideologyAndBeliefs: "承诺得算数",
      significantPeople: "弟弟", treasuredPossessions: "刻字的怀表", phobiasAndManias: "怕黑", injuriesAndScars: "眉骨有疤" },
    skills: [...miniInvestigator.skills, { id: skillId, name: "射击（手枪）", value: 65, baseValue: 20, checked: false }],
    inventory: [{ id: "camera", name: "相机", quantity: 1, equipped: true, description: "旧相机" }],
  }, extension => ({ ...extension, weapons: [{ instanceId: weaponInstanceId, snapshot: {
    name: ".38 左轮", skillKey: "firearms-handgun", skillId, category: "handgun", damage: "1D8+1D4", range: "",
    attacksPerRound: "1", era: "1920s", ammo: 6, capacity: 6, malfunction, notes: "WEAPON_PRIVATE_PROVENANCE",
  } }, { instanceId: "crowbar", snapshot: { name: "撬棍", category: "melee", skillKey: "fighting-brawl", damage: "1D8+DB",
    range: "", attacksPerRound: "1", era: "universal", ammo: null, capacity: null, malfunction: null } }] }));
  const record = { characterId: original.id, revision: 1, character: original, privateNotes: motive,
    createdAt: original.updatedAt, updatedAt: original.updatedAt };
  await repository.savePersonalCharacterV2(record);
  const character = libraryCardForTable(record, host.authorityWorld.tableSeats.get(investigatorSeat)!, host.authorityWorld);
  await host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: investigatorSeat, character } });
  await archivePersonalSessionEntry(repository, record, character, host.authorityWorld.sessionId ?? host.room.id);
  const companionSeat = await host.createEmptyTableSeat("怀特");
  await host.assignAiSeat(companionSeat, "investigator", "怀特");
  const companion = host.getAiSeat(companionSeat)!;
  // A copied public library pointer must not grant access to the original seat's private entry.
  const otherCard: Coc7Character = { ...miniInvestigator, id: "clerk", name: "怀特", ownerPeerId: companion.seatId,
    extensions: { "coc-room.chargen": { version: 1, sourceCardRef: readChargenExtension(character)!.sourceCardRef } } };
  await host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: companionSeat, character: otherCard } });
  const events = () => repository.listAuthorityEventsV2(host.room.id);
  const plan = async (operations: SoloKeeperTurnOutput["operations"]) => planSoloKeeperActions({ narration: "", operations },
    module, host.authorityWorld, keeper, { events: await events() });
  const attack = { kind: "check", characterId: character.id, skill: "射击（手枪）", skillId, weaponInstanceId,
    reason: "托尼用.38 左轮攻击怀特", difficulty: "regular" } as const;
  const fire = async (reason: string = attack.reason) => {
    for (const { proposal, commandId } of await plan([{ ...attack, reason }])) await host.submitAsAiSeat(keeperSeat, proposal, commandId);
    const [request] = host.authorityWorld.checkRequests.values();
    await host.rollAsAiSeat(investigatorSeat, { expression: "1d100", reason, checkRequestId: request!.requestId,
      target: 65, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0 });
    return request!.requestId;
  };
  return { repository, host, keeperSeat, investigatorSeat, companionSeat, actor, companion, character, otherCard, events, plan, attack, fire };
}

it.each(["solo", "shared"])("repairs the observed V2 opening failure at the %s engine boundary", async mode => {
  const f = await table();
  const drafts: SoloKeeperTurnRequest[] = [];
  const first: SoloKeeperTurnOutput = { narration: "委托人把钥匙放在桌上。", operations: [
    { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] },
    { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] },
  ] };
  const baseline = (await f.events()).length;
  const runKeeper = async (request: SoloKeeperTurnRequest): Promise<SoloKeeperTurnOutput> => {
    if (request.context.trigger.kind !== "start") return { narration: "委托人点了点头。", operations: [] };
    drafts.push(structuredClone(request));
    expect(await f.events()).toHaveLength(baseline);
    if (drafts.length === 1) return first;
    return { narration: "", operations: [{ kind: "showScene", sceneId: "Introduction", title: "咖啡馆", text: first.narration }] };
  };
  const options = { host: f.host, repository: f.repository, module: v2Module, provider: "codex" as const, model: "" };
  const engine = mode === "solo" ? new SoloKeeperEngine({ ...options, runTurn: runKeeper })
    : new TableAiEngine({ ...options, runKeeper, runInvestigator: async () => "我接过地址。" });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(f.host.authorityWorld.activeSceneEntityId).toBeTruthy());
  const events = (await f.events()).slice(baseline);
  const scene = f.host.authorityWorld.entities.get(f.host.authorityWorld.activeSceneEntityId!);
  expect(scene).toMatchObject({ name: "咖啡馆", data: { soloModuleSceneId: openingSceneId } });
  expect(events.slice(0, 2).map(event => event.type)).toEqual(["entity.upserted", "scene.focused"]);
  expect(drafts).toHaveLength(2);
  expect(drafts[0]!.context.world.openingSceneCandidates?.[0]).toEqual({ id: openingSceneId, name: "Introduction" });
  expect(drafts[1]!.requestId).not.toBe(drafts[0]!.requestId);
  expect(drafts[1]!.context.correction?.previousOutput).toEqual(first);
  let reason = "";
  try {
    validateSoloKeeperOpening(first, v2Module, drafts[0]!.context.trigger, drafts[0]!.context.world);
  } catch (cause) {
    reason = (cause as Error).message;
  }
  expect(reason).toContain(`[${openingSceneId}] Introduction`);
  expect(drafts[1]!.context.correction?.reason).toBe(reason);
});

it("resolves unique V2 scene names on later turns, rejecting ambiguous and unknown names", async () => {
  const f = await table();
  const keeper = f.host.getAiSeat(f.keeperSeat)!;
  const plan = (sceneId: string, module = v2Module) => planSoloKeeperActions({ narration: "", operations: [
    { kind: "showScene", sceneId, title: "档案室", text: "桌上翻开一本登记簿。" },
  ] }, module, f.host.authorityWorld, keeper);
  const ambiguous = { ...v2Module, scenes: [v2Module.scenes[1]!, { ...v2Module.scenes[0]!, name: "Archives" }] };
  const focused = await plan("Archives");
  expect(focused[0]!.proposal.payload).toMatchObject({ entity: { data: { soloModuleSceneId: laterSceneId } } });
  await expect(plan("Archives", ambiguous)).rejects.toThrow("对应多个");
  await expect(plan("The Invented Archives")).rejects.toThrow("不在当前模组");
  await expect(plan(laterSceneId, ambiguous)).resolves.toHaveLength(2);
  await expect(plan("archives")).rejects.toThrow("不在当前模组");
  const clue = await planSoloKeeperActions({ narration: "", operations: [
    { kind: "revealClue", clueId: v2ClueId, title: "登记簿", text: "这一页记有房屋的地址。", basis: "automatic", reason: "登记簿已打开。" },
  ] }, v2Module, f.host.authorityWorld, keeper);
  expect(clue[0]!.proposal.payload).toMatchObject({ artifact: { extensions: { sourceRef: { id: v2ClueId, kind: "clue" } } } });
  await f.host.submitAsAiSeat(f.keeperSeat, clue[0]!.proposal, clue[0]!.commandId);
  const next = buildSoloKeeperTurnRequest({ module: v2Module, provider: "codex", model: "" }, "next",
    { id: "next", kind: "continue" }, f.host.authorityWorld, await f.events());
  expect(next.context.world.artifacts).toContainEqual(expect.objectContaining({ sourceClueId: v2ClueId, title: "登记簿" }));
  expect(next.context.world.openingSceneCandidates).toBeUndefined();
});

it("reads a committed V2 portable item in the Keeper and current holder projections", async () => {
  const f = await table();
  await f.host.submitConfirmed({ type: "table.action", audience: room, payload: { action: {
    kind: "inventory.item.publish", itemId: `qa-loot-${v2ItemId}`, name: "House keys", description: "一串房门钥匙。",
    holder: { kind: "seat", tableSeatId: f.investigatorSeat },
    sourceItemId: v2ItemId, sourceModuleId: v2Module.moduleId, sourceRevision: v2Module.revision,
  } } });
  const world = f.host.authorityWorld;
  const events = await f.events();
  const request = buildSoloKeeperTurnRequest({ module: v2Module, provider: "codex", model: "" }, "next",
    { id: "next", kind: "continue" }, world, events);
  expect(request.context.world.inventoryItems).toContainEqual(expect.objectContaining({ sourceItemId: v2ItemId,
    holder: { kind: "seat", tableSeatId: f.investigatorSeat } }));
  const holder = buildTableInvestigatorContext(world, events, f.actor, f.character);
  const companion = buildTableInvestigatorContext(world, events, f.companion, f.otherCard);
  expect(holder.actor.heldTableItems).toEqual([{ name: "House keys", description: "一串房门钥匙。" }]);
  expect(economyInvestigatorView(holder).actor.heldTableItems).toEqual(holder.actor.heldTableItems);
  expect(companion.actor.heldTableItems).toBeUndefined();
  expect(JSON.stringify(holder.actor.heldTableItems)).not.toContain(v2ItemId);
});

it.each(["solo", "shared"])("keeps a committed ending terminal across a fresh %s AI journal", async mode => {
  const f = await table();
  const incidentCommandId = await f.host.submitConfirmed({ type: "table.action", audience: room,
    payload: { action: { kind: "story.incident", text: "调查员已离开现场，回到住处。" } } });
  const incident = (await f.events()).find(event => event.causedByCommandId === incidentCommandId);
  expect(incident?.type).toBe("table.action");
  const causeEventId = incident!.eventId;
  const ending = { kind: "ending", causeEventId, title: "归途", text: "这次调查就此告一段落。" } as const;
  await expect(f.plan([ending, { kind: "fact", text: "第二天又返回了现场。" }])).rejects.toThrow("最后且唯一");
  await expect(f.plan([f.attack, ending])).rejects.toThrow("下一回合");
  await expect(f.plan([{ ...ending, causeEventId: crypto.randomUUID() }])).rejects.toThrow("已实际发生");
  for (const { proposal, commandId } of await f.plan([ending])) await f.host.submitConfirmed(proposal, commandId);

  const runKeeper = vi.fn(async (): Promise<SoloKeeperTurnOutput> => ({ narration: "（尾声）", operations: [] }));
  const options = { host: f.host, repository: f.repository, module: scenario, provider: "codex" as const, model: "" };
  const engine = mode === "solo" ? new SoloKeeperEngine({ ...options, runTurn: runKeeper })
    : new TableAiEngine({ ...options, runKeeper, runInvestigator: async () => "我收好记事本。" });
  cleanup.push(() => engine.dispose());
  await engine.start();
  expect(engine.snapshot.status).toBe("completed");
  expect(runKeeper).not.toHaveBeenCalled();
  await engine.continue();
  await vi.waitFor(() => expect(runKeeper).toHaveBeenCalled());
});

it.each([true, false])("only retries a rejected solo keeper draft when retryable is %s", async retryable => {
  const f = await table();
  const drafts: SoloKeeperTurnRequest[] = [];
  const baseline = (await f.events()).length;
  const engine = new SoloKeeperEngine({
    host: f.host, repository: f.repository, module: scenario, provider: "codex", model: "",
    runTurn: async request => {
      drafts.push(structuredClone(request));
      if (drafts.length === 1) throw Object.assign(new Error("INVALID_STRUCTURE PRIVATE_DETAILS"), { retryable });
      expect(await f.events()).toHaveLength(baseline);
      return { narration: "门前安静下来了。", operations: [] };
    },
  });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject(retryable
    ? { status: "idle", completedCount: 1 } : { status: "error", completedCount: 0 }));
  expect(drafts).toHaveLength(retryable ? 2 : 1);
  const newEvents = (await f.events()).slice(baseline);
  if (retryable) {
    expect(drafts[1]!.requestId).not.toBe(drafts[0]!.requestId);
    expect(drafts[1]!.context.trigger).toEqual(drafts[0]!.context.trigger);
    expect(drafts[1]!.context.correction?.reason).toContain("结构化回合");
    expect(JSON.stringify(drafts[1]!.context.correction)).not.toContain("PRIVATE_DETAILS");
    expect(newEvents.map(event => event.type)).toEqual(["chat.message"]);
  } else expect(newEvents).toEqual([]);
});

it("loads the seated character's private motive into both provider views without sharing it with another seat or the Keeper", async () => {
  const f = await table();
  const contexts: TableInvestigatorRequest["context"][] = [];
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, provider: "codex", model: "",
    runInvestigator: async ({ context }) => { contexts.push(context); return "我看看窗外。"; } });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  const own = contexts.find(context => context.actor.seatId === f.actor.seatId)!;
  const companion = contexts.find(context => context.actor.seatId === f.companion.seatId)!;
  for (const view of [own, economyInvestigatorView(own)]) {
    expect(view.actor.personality).toMatchObject({ ideologyBeliefs: "承诺得算数", significantPeople: "弟弟",
      treasuredPossessions: "刻字的怀表", phobiasAndManias: "怕黑", scars: "眉骨有疤", personalMotive: motive });
    expect(view.actor.inventory).toContainEqual(expect.objectContaining({ name: "相机", quantity: 1 }));
    expect(view.actor.carriedWeapons).toContainEqual(expect.objectContaining({ instanceId: weaponInstanceId,
      skillId, name: ".38 左轮", skillTarget: 65, ammo: 6, capacity: 6, malfunction: 100 }));
    expect(JSON.stringify(view)).not.toContain("WEAPON_PRIVATE_PROVENANCE");
  }
  expect(JSON.stringify([companion, economyInvestigatorView(companion), await f.events()])).not.toContain(motive);
  const keeper = buildSoloKeeperTurnRequest({ module: scenario, provider: "codex", model: "" }, "kp",
    { id: "initial", kind: "continue" }, f.host.authorityWorld, await f.events());
  expect(keeper.context.world.investigators).toContainEqual(expect.objectContaining({ id: f.character.id,
    carriedWeapons: expect.arrayContaining([expect.objectContaining({ instanceId: "crowbar", damage: expect.stringMatching(/^1d8\+1d4$/i) })]) }));
  expect(JSON.stringify(keeper.context)).not.toMatch(/PRIVATE_MOTIVE|WEAPON_PRIVATE_PROVENANCE/);
  const redirected = buildTableInvestigatorContext(f.host.authorityWorld, [], f.companion, f.character);
  expect(redirected.actor.name).toBe(f.otherCard.name);
  expect(JSON.stringify(redirected)).not.toMatch(/PRIVATE_MOTIVE|刻字的怀表/);
  const request: TableInvestigatorRequest = { context: own, requestId: "rp-privacy", provider: "codex", model: "" };
  const reply = (spokenText: string, stageDirection?: string) => draftTableInvestigatorTurn(request, new AbortController().signal, {
    native: false, runWeb: async () => [{ request_id: request.requestId, protocol_version: "1.0", type: "result",
      result: { reply: { spokenText, stageDirection } } }],
  });
  await expect(reply("我来看看房子。", motive)).rejects.toThrow("未发布");
  await expect(reply(motive)).rejects.toThrow("未发布");
  await expect(reply("我看上这房子了。")).resolves.toBe("我看上这房子了。");
});

it.each([
  { privateNotes: "蓝钥匙", spokenText: "我的笔记写着蓝钥匙。", blocked: true },
  { privateNotes: "备用\n「蓝钥匙」。", spokenText: "我把蓝钥匙递给你。", blocked: true },
  { privateNotes: "密码是A7。", spokenText: "A7", blocked: true },
  { privateNotes: "密码是٤٢。", spokenText: "٤٢", blocked: true },
  { privateNotes: "柜里有蓝钥匙。", spokenText: "我拿出蓝钥匙。", blocked: false },
  { privateNotes: "把蓝钥匙交给怀特。", spokenText: "蓝钥匙", blocked: false },
  { privateNotes: "柜里有U盘。", spokenText: "我拿出U盘。", blocked: false },
  { privateNotes: "U盘里有42。", spokenText: "我拿出U盘。", blocked: false },
  { privateNotes: "暗号在地下室里。", spokenText: "我去地下室。", blocked: false },
  { privateNotes: "暗号是地下室。", spokenText: "地下室", blocked: true },
  { privateNotes: "代码12-34", spokenText: "12-34", blocked: true },
  { privateNotes: "暗号Ébène", spokenText: "Ébène", blocked: false },
  { privateNotes: "编号739号", spokenText: "739", blocked: true },
  { privateNotes: "暗格密码是红珊瑚", spokenText: "红珊瑚", blocked: true },
  { privateNotes: "暗格密码是红珊瑚", spokenText: "暗格密码", blocked: false },
  { privateNotes: "我有秘密蓝钥匙", spokenText: "蓝钥匙", blocked: false },
  { privateNotes: "我有秘密蓝钥匙", spokenText: "秘密", blocked: false },
  { privateNotes: "我有秘密。", spokenText: "秘密", blocked: false },
  { privateNotes: "口令：「目标」。", spokenText: "目标", blocked: true },
  { privateNotes: '口令是"QZ"。', spokenText: "QZ", blocked: true },
  { privateNotes: '口令是"QZ"。', spokenText: "qz", blocked: true },
  { privateNotes: '口令是"QZ"。', spokenText: "AQZ", blocked: false },
  { privateNotes: '口令是"QZ"。', spokenText: "QZβ", blocked: false },
  { privateNotes: '口令是"I"。', spokenText: "I", blocked: true },
  { privateNotes: '口令是"a"。', spokenText: "a", blocked: true },
  { privateNotes: "蓝钥匙\n目标", spokenText: "目标", blocked: true },
  { privateNotes: "蓝钥匙。目标。", spokenText: "目标", blocked: false },
  { privateNotes: "目标是怀特", spokenText: "目标", blocked: false },
  { privateNotes: "秘密", spokenText: "秘密", blocked: true },
  { privateNotes: `秘密${" ".repeat(598)}蓝钥匙`, spokenText: "秘密", blocked: false, economy: true },
  { privateNotes: "ONYX", spokenText: "", stageDirection: "手帕上绣着 ONYX。", blocked: true },
  { privateNotes: "Ébène", spokenText: "The code is Ébène.", blocked: true },
  { privateNotes: "Ébène", spokenText: "The code is e\u0301be\u0300ne.", blocked: true },
  { privateNotes: "E\u0301be\u0300ne", spokenText: "The code is ÉBÈNE.", blocked: true },
  { privateNotes: "739", spokenText: "The code is 739.", blocked: true },
  { privateNotes: "739", spokenText: "The code is (739).", blocked: true },
  { privateNotes: "739", spokenText: "密码是739。", blocked: true },
  { privateNotes: "42", spokenText: "The code is 42.", blocked: true },
  { privateNotes: "42", spokenText: "密码是42。", blocked: true },
  { privateNotes: "42", spokenText: "密码是４２。", blocked: true },
  { privateNotes: "４２", spokenText: "密码是42。", blocked: true },
  { privateNotes: "٤٢", spokenText: "密码是٤٢。", blocked: true },
  { privateNotes: "٤٢", spokenText: "密码是١٤٢。", blocked: false },
  { privateNotes: "٤٢", spokenText: "密码是٤٢٣。", blocked: false },
  { privateNotes: "42", spokenText: "密码是٤42٢。", blocked: false },
  { privateNotes: "A7", spokenText: "The code is A7.", blocked: true },
  { privateNotes: "A7", spokenText: "密码是A7。", blocked: true },
  { privateNotes: "备用：把「3B」收好。", spokenText: "密码是3b。", blocked: true },
  { privateNotes: "Raven / K9", spokenText: "暗号是k9。", blocked: true },
  { privateNotes: "keep B-12 safe", spokenText: "编号是b-12。", blocked: true },
  { privateNotes: "keep B-12 safe", spokenText: "编号是12。", blocked: true },
  { privateNotes: "12-34", spokenText: "密码是12-34。", blocked: true },
  { privateNotes: "12-34", spokenText: "密码是34。", blocked: true },
  { privateNotes: "7/11", spokenText: "密码是7/11。", blocked: true },
  { privateNotes: "7/1", spokenText: "密码是7/1。", blocked: true },
  { privateNotes: "7/1", spokenText: "密码是17/1。", blocked: false },
  { privateNotes: "7/1", spokenText: "密码是7/12。", blocked: false },
  { privateNotes: "7/1", spokenText: "密码是A7/1B。", blocked: true },
  { privateNotes: "B.7", spokenText: "密码是b.7。", blocked: true },
  { privateNotes: "B.7", spokenText: "密码是AB.7。", blocked: false },
  { privateNotes: "B.7", spokenText: "密码是B.78。", blocked: false },
  { privateNotes: "B.7", spokenText: "密码是B.7A。", blocked: true },
  { privateNotes: "7.B", spokenText: "密码是7.B。", blocked: true },
  { privateNotes: "7.B", spokenText: "密码是17.B。", blocked: false },
  { privateNotes: "7.B", spokenText: "密码是7.BA。", blocked: false },
  { privateNotes: "U盘", spokenText: "我拿出U盘。", blocked: true },
  { privateNotes: "3楼", spokenText: "我到3楼找你。", blocked: true },
  { privateNotes: "B区", spokenText: "我去B区。", blocked: true },
  { privateNotes: "A12", spokenText: "The code is A12.", blocked: true },
  { privateNotes: "key", spokenText: "The code is key.", blocked: true },
  { privateNotes: "ONYX", spokenText: "The code is onyx.", blocked: true },
  { privateNotes: "739", spokenText: "The code is 1739.", blocked: false },
  { privateNotes: "739", spokenText: "The code is 7390.", blocked: false },
  { privateNotes: "739", spokenText: "The code is A739B.", blocked: true },
  { privateNotes: "739", spokenText: "The code is é739.", blocked: true },
  { privateNotes: "A7", spokenText: "The code is BA7.", blocked: false },
  { privateNotes: "A7", spokenText: "The code is A70.", blocked: false },
  { privateNotes: "A7", spokenText: "The code is éA7.", blocked: false },
  { privateNotes: "A7", spokenText: "The code is A7β.", blocked: false },
  { privateNotes: "Ａ７", spokenText: "密码是A7。", blocked: true },
  { privateNotes: "A7", spokenText: "The code is ＢＡ７.", blocked: false },
  { privateNotes: "A7", spokenText: "编号是㎏A7。", blocked: true },
  { privateNotes: "Ébène", spokenText: "The code is Ébènes.", blocked: false },
  { privateNotes: "Ébène", spokenText: "The code is βÉbène.", blocked: false },
  { privateNotes: "Ébène", spokenText: "密码是Ébène。", blocked: true },
  { privateNotes: "ONYX", spokenText: "We head toward Onyxville.", blocked: false },
  { privateNotes: "lock", spokenText: "I lock the door.", blocked: true },
  { privateNotes: "我", spokenText: "我留在这里。", blocked: false },
  { privateNotes: "1", spokenText: "我带了1个挂坠。", blocked: false },
  { privateNotes: "I", spokenText: "I", blocked: false },
  { privateNotes: "a", spokenText: "a", blocked: false },
  { privateNotes: "an", spokenText: "I found an old map.", blocked: true },
  { privateNotes: "go", spokenText: "We go home.", blocked: true },
  { privateNotes: "钥匙", spokenText: "我藏好蓝钥匙了。", blocked: true },
  { privateNotes: "蓝钥匙", spokenText: "我把蓝色钥匙收好。", blocked: false },
  { privateNotes: "我\n1\nlock", spokenText: "我带了1个 locket。", blocked: false },
  { privateNotes: "钥匙藏在门口", spokenText: "我到门口等你", blocked: false },
  { privateNotes: "钥匙藏在门口", spokenText: "我到门口等你。", blocked: false },
  { privateNotes: "遗嘱在阁楼，钥匙归管家。", spokenText: "遗嘱在阁楼。", blocked: true },
  { privateNotes: "遗嘱在阁楼，钥匙归管家。", spokenText: "钥匙归管家。", blocked: true },
  { privateNotes: "遗嘱在阁楼，钥匙归管家。", spokenText: "我到阁楼等你。", blocked: false },
  { privateNotes: "红门已锁，明天再来。", spokenText: "红门已锁。", blocked: true },
  { privateNotes: "红门锁，明天再来。", spokenText: "红门锁。", blocked: false },
  { privateNotes: "红门已锁，明天再来。", spokenText: "红门已锁。", blocked: true, economy: true },
  { privateNotes: "钥匙藏在门口", spokenText: "钥匙藏在门口", blocked: true },
  { privateNotes: "钥匙藏在门口，明天回来拿。", spokenText: "钥匙藏在门口", blocked: true },
  { privateNotes: "门口\n只供本人读取", spokenText: "我到门口等你", blocked: true },
  { privateNotes: "钥匙藏在【门口】", spokenText: "我到门口等你", blocked: true },
  { privateNotes: "只记住[蓝钥匙]，别让人看到。", spokenText: "我拿着蓝钥匙。", blocked: true },
  { privateNotes: "真凶：怀特", spokenText: "怀特", blocked: true },
  { privateNotes: "凶手是怀特", spokenText: "怀特", blocked: true },
  { privateNotes: "幕后为沃尔特", spokenText: "沃尔特", blocked: true },
  { privateNotes: "身份=记者", spokenText: "记者", blocked: false },
  { privateNotes: "记住蓝钥匙就行", spokenText: "蓝钥匙", blocked: false },
  { privateNotes: "房东把钥匙交给怀特", spokenText: "钥匙", blocked: false },
  { privateNotes: "拿着A7去找怀特", spokenText: "a7", blocked: true },
  { privateNotes: "门口的钥匙", spokenText: "我的私密笔记还没整理。", blocked: false },
  { privateNotes: "把‘蓝钥匙’藏好。", spokenText: "我把蓝钥匙收好。", blocked: true },
  { privateNotes: "把‘蓝钥匙’藏好。", spokenText: "我到门口等你。", blocked: false },
  { privateNotes: "口令是‘a’。", spokenText: "a", blocked: true },
  { privateNotes: "口令是‘a’。", spokenText: "We go away.", blocked: false },
  { privateNotes: "记住‘青’。", spokenText: "青", blocked: true },
  { privateNotes: "记住【青】。", spokenText: "青", blocked: true },
  { privateNotes: "暗号是蓝钥匙 请记好", spokenText: "蓝钥匙", blocked: true },
  { privateNotes: "暗号是蓝钥匙 请记好", spokenText: "请记好", blocked: false },
  { privateNotes: "密码为青 请记好", spokenText: "青", blocked: true },
  { privateNotes: "编号 : A7 请记好", spokenText: "a7", blocked: true },
  { privateNotes: "身份：记者 请记好", spokenText: "记者", blocked: true },
  { privateNotes: "暗号蓝钥匙", spokenText: "蓝钥匙", blocked: false },
  { privateNotes: "密码叫蓝钥匙", spokenText: "蓝钥匙", blocked: false },
  { privateNotes: "口令就是蓝钥匙", spokenText: "蓝钥匙", blocked: false },
])("checks short private note $privateNotes in public reply $spokenText", async ({ privateNotes, spokenText, stageDirection, blocked, economy }) => {
  const f = await table();
  if (economy) {
    const previousMode = useAppStore.getState().keeperInputMode;
    useAppStore.setState({ keeperInputMode: "economy" });
    cleanup.push(() => useAppStore.setState({ keeperInputMode: previousMode }));
  }
  const context = buildTableInvestigatorContext(f.host.authorityWorld, [], f.actor, f.character,
    undefined, false, undefined, false, { privateNotes, characterId: f.character.id, ownerSeatId: f.actor.seatId });
  const reply = draftTableInvestigatorTurn({ context, requestId: "short-note", provider: "codex", model: "" },
    new AbortController().signal, { native: false, runWeb: async () => [{
      request_id: "short-note", protocol_version: "1.0", type: "result", result: { reply: { spokenText, stageDirection } },
    }] });
  if (blocked) await expect(reply).rejects.toThrow("未发布");
  else await expect(reply).resolves.toBe(spokenText);
});

it.each(["standard", "economy"] as const)("mounts physical persona choices and locally known return guidance in both %s investigator transports", async mode => {
  const f = await table();
  const previousMode = useAppStore.getState().keeperInputMode;
  useAppStore.setState({ keeperInputMode: mode });
  cleanup.push(() => useAppStore.setState({ keeperInputMode: previousMode }));
  const context = buildTableInvestigatorContext(f.host.authorityWorld, await f.events(), f.actor, f.character);
  const request: TableInvestigatorRequest = { context, requestId: "physical-persona", provider: "codex", model: "" };
  const before = f.host.authorityWorld.lastSequence;
  const attempt = "我拿现有的撬棍试着撬开这扇普通门。";
  const envelope = [{ request_id: request.requestId, protocol_version: "1.0", type: "result",
    result: { reply: { spokenText: attempt, stageDirection: null, emotion: null } } }];
  const mountedPrompt = z.object({
    card: z.object({ role: z.string() }),
    pins: z.array(z.object({ content: z.string() })).min(1),
    messages: z.array(z.object({ content: z.string() })).min(1),
  });
  const inspect = (rawCard: unknown, rawPins: unknown, rawMessages: unknown) => {
    const { card, pins, messages } = mountedPrompt.parse({ card: rawCard, pins: rawPins, messages: rawMessages });
    expect(card.role.length).toBeLessThanOrEqual(1_000);
    for (const prompt of [card.role, messages[0]!.content]) {
      for (const guidance of ["性格要落到实际选择", "应优先按现有装备", "用力或工具尝试", "眼下目标重于先前的等候承诺",
        "别反复等房东许可", "守法文员可以倾向授权", "不能编造装备、忽略真实危险", "不能宣称已经打开",
        "附近调查已答清", "本人已知主线地点", "优先声明自己返回", "不假定远处任务已完成"]) {
        expect(prompt).toContain(guidance);
      }
    }
    const actor = JSON.parse(pins[0]!.content).actor;
    expect(actor.personality.traits).toBe("急躁、嘴硬");
    expect(actor.carriedWeapons).toContainEqual(expect.objectContaining({ instanceId: "crowbar", name: "撬棍" }));
  };
  await expect(draftTableInvestigatorTurn(request, new AbortController().signal, {
    native: false, runWeb: async (_route, payload) => {
      inspect(payload.npcCard, payload.pins, payload.messages);
      return envelope;
    },
  })).resolves.toBe(attempt);
  await expect(draftTableInvestigatorTurn(request, new AbortController().signal, {
    native: true, invokeNative: async <T,>(command: string, args: Record<string, unknown>) => {
      expect(command).toBe("run_npc_reply");
      const payload = args.request as Record<string, unknown>;
      inspect(payload.npc_card, payload.pins, payload.messages);
      return envelope as T;
    },
  })).resolves.toBe(attempt);
  // Provider wiring returns only an attempt; it cannot open a door or relocate a seat.
  expect(f.host.authorityWorld.lastSequence).toBe(before);
});

it("commits a weapon-bound AI roll, compound damage and one target HP change through the shared-table runner", async () => {
  const f = await table();
  let turns = 0;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: scenario, provider: "codex", model: "",
    runInvestigator: async ({ context }) => context.actor.seatId === f.actor.seatId ? "我用.38 左轮攻击怀特。" : "我留在原地。",
    runKeeper: async () => {
      turns++;
      if (turns === 1) return { narration: "你们站在门前。", operations: [] };
      const request = [...f.host.authorityWorld.checkRequests.values()][0];
      if (!request) return { narration: "", operations: [f.attack] };
      return { narration: "", operations: [{ kind: "weaponDamage", requestId: request.requestId, targetCharacterId: f.otherCard.id }] };
    } });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  const world = f.host.authorityWorld;
  const [attack, damage] = (await f.events()).filter(e => e.type === "dice.result");
  expect(attack?.payload.characterEffect?.weaponAttack).toEqual({ instanceId: weaponInstanceId, ammoAfter: 5, malfunctioned: false });
  const requestId = attack!.payload.checkRequestId!;
  expect(world.checkAuthorizations.get(requestId)).toMatchObject({ skillId, weaponInstanceId, resolvedSuccess: true });
  expect(readChargenExtension(world.latestCharacters.get(f.character.id)!)?.weapons?.[0]?.snapshot.ammo).toBe(5);
  expect(damage?.payload.result).toMatchObject({ kind: "standard", expression: "1d8+1d4", total: 4 });
  expect(world.latestCharacters.get(f.otherCard.id)!.derived.hitPoints).toBe(f.otherCard.derived.hitPoints - 4);
  await expect(f.plan([{ kind: "weaponDamage", requestId, targetCharacterId: f.character.id }])).rejects.toThrow();
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
});

it("advances four all-AI rounds from opening through actual skill, SAN and weapon rolls to a grounded ending", async () => {
  const f = await table();
  const lucySeat = await f.host.createEmptyTableSeat("露西");
  await f.host.assignAiSeat(lucySeat, "investigator", "露西");
  const lucy = f.host.getAiSeat(lucySeat)!;
  const lucyCard = { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: lucy.seatId };
  await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: lucySeat, character: lucyCard } });
  const drafts: SoloKeeperTurnRequest[] = [];
  let round = 1;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff", rotateConversation: true, deliverAiHandoffs: true,
    runInvestigator: async ({ context }) => round === 3 && context.actor.seatId === f.actor.seatId
      ? "我用.38 左轮攻击怀特。" : `我是${context.actor.name}，${["", "我问委托人档案在哪。", "我查阅登记簿。", "我看看地下室。", "我收拾好东西离开。"][round]}`,
    runKeeper: async (request): Promise<SoloKeeperTurnOutput> => {
      drafts.push(structuredClone(request));
      const beat = request.context.world.allAiBeat!;
      const basis = (await f.events()).filter(event => beat.eventIds.includes(event.eventId));
      if (beat.kind === "opening") return { narration: "", operations: [{ kind: "showScene", sceneId: openingSceneId, text: "委托人在咖啡馆等候。" }] };
      if (beat.kind === "action") {
        expect(basis.map(event => event.sender.seatId)).toHaveLength(3);
        expect(new Set(basis.map(event => event.sender.seatId)).size).toBe(3);
        if (round === 1 && !request.context.correction) return { narration: "", operations: [
          { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] },
          { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] },
        ] };
        if (round === 1) {
          expect(request.context.correction?.reason).toContain("没有可提交的新回应");
          return { narration: "委托人指给你们看档案馆的地址。", operations: [] };
        }
        if (round === 2) return { narration: "", operations: [
          { kind: "showScene", sceneId: laterSceneId, text: "档案室的登记簿摊开在桌上。" },
          { kind: "check", characterId: lucyCard.id, skill: "智力", reason: "读懂登记簿的编排", difficulty: "regular" },
        ] };
        if (round === 3) return { narration: "地下室响起一声巨响。", operations: [
          { kind: "check", characterId: f.otherCard.id, skill: "SAN", reason: "目睹地下室异象", difficulty: "regular" },
          f.attack,
        ] };
        const causeEventId = [...f.host.authorityWorld.tableStory.facts.keys()].at(-1)!;
        return { narration: "", operations: [{ kind: "ending", causeEventId, title: "归途", text: "调查员离开现场。" }] };
      }
      expect(beat.kind).toBe("resolution");
      expect(basis.map(event => event.type)).toEqual(basis.map(() => "dice.result"));
      const requests = basis.flatMap(event => event.type === "dice.result" && event.payload.checkRequestId
        ? [event.payload.checkRequestId] : []);
      const operations: SoloKeeperTurnOutput["operations"] = requests.map(requestId =>
        ({ kind: "checkOutcome", requestId, text: "房间骰点已确认，按实际结果裁定。" }));
      const hit = requests.find(id => f.host.authorityWorld.checkAuthorizations.get(id)?.weaponInstanceId === weaponInstanceId);
      if (hit) operations.push({ kind: "weaponDamage", requestId: hit, targetCharacterId: f.otherCard.id });
      if (requests.length) return { narration: "", operations };
      expect(request.context.world.weaponDamageReceipts).toContainEqual(expect.objectContaining({ status: "applied", amount: 4 }));
      return { narration: "", operations: [{ kind: "fact", text: "怀特受伤，冲突结束，众人准备离开。" }] };
    },
  });
  cleanup.push(() => engine.dispose());
  const settled = () => vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: round < 4 ? "idle" : "completed", pendingCount: 0 }));
  const baseline = f.host.authorityWorld.lastSequence;
  await engine.start();
  await settled();
  const firstRoundEnd = f.host.authorityWorld.lastSequence;
  expect(firstRoundEnd).toBeGreaterThan(baseline);
  expect((await f.events()).filter(event => event.sequence > baseline && event.type === "table.action")).toEqual([]);
  for (round = 2; round <= 4; round++) {
    const previous = f.host.authorityWorld.lastSequence;
    await engine.continue();
    await settled();
    expect(f.host.authorityWorld.lastSequence).toBeGreaterThan(previous);
  }
  const world = f.host.authorityWorld;
  expect([...world.checkRequests.values()].map(request => request.skillName)).toEqual(["智力", "SAN", f.attack.skill]);
  expect(world.checkOutcomes.size).toBe(3);
  expect(readChargenExtension(world.latestCharacters.get(f.character.id)!)?.weapons?.[0]?.snapshot.ammo).toBe(5);
  const dice = (await f.events()).filter(event => event.type === "dice.result");
  expect(dice).toHaveLength(4);
  expect(dice.find(event => event.payload.characterEffect?.weaponAttack)).toMatchObject({
    payload: { characterEffect: { weaponAttack: { instanceId: weaponInstanceId, ammoAfter: 5, malfunctioned: false } } },
  });
  expect(dice.at(-1)?.payload.result).toMatchObject({ kind: "standard", expression: "1d8+1d4", total: 4 });
  expect(drafts.map(request => request.context.world.allAiBeat?.kind)).toEqual([
    "opening", "action", "action", "action", "resolution", "action", "resolution", "resolution", "action",
  ]);
  expect(engine.snapshot.completedCount).toBe(23); // 12 declarations, 8 Keeper turns and 3 earned rolls
  const finishedAt = world.lastSequence;
  await engine.continue();
  expect(f.host.authorityWorld.lastSequence).toBe(finishedAt);
});

it("uses bounded rounds without configuration at an all-AI table and makes camera-only drafts resumable", async () => {
  const f = await table();
  await f.host.selectGameRole("unassigned");
  const drafts: SoloKeeperTurnRequest[] = [];
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    runInvestigator: async ({ context }) => `${context.actor.name}问：委托人知道什么？`,
    runKeeper: async (request): Promise<SoloKeeperTurnOutput> => {
      drafts.push(structuredClone(request));
      if (request.context.world.allAiBeat?.kind === "opening") return { narration: "", operations: [
        { kind: "showScene", sceneId: openingSceneId, text: "委托人等着你们提问。" },
      ] };
      if (drafts.length === 4) return { narration: "委托人交给你们钥匙。", operations: [] };
      return { narration: "", operations: [{ kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] }] };
    },
  });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "error", completedCount: 3, pendingCount: 1 }));
  expect(drafts).toHaveLength(3);
  const lastSequence = f.host.authorityWorld.lastSequence;
  await engine.observe();
  expect(f.host.authorityWorld.lastSequence).toBe(lastSequence);
  expect(drafts).toHaveLength(3);
  await engine.continue();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", completedCount: 4, pendingCount: 0 }));
  expect(drafts[3]?.context.correction?.reason).toContain("没有可提交的新回应");
  expect(drafts[3]?.context.world.allAiBeat).toEqual(drafts[1]?.context.world.allAiBeat);
  expect(f.host.authorityWorld.lastSequence).toBe(lastSequence + 1);
});

it("commits the live-host-11 substantive reply without addressedEvents after correcting its local scope", async () => {
  const f = await table();
  const lucySeat = await f.host.createEmptyTableSeat("露西");
  await f.host.assignAiSeat(lucySeat, "investigator", "露西");
  const lucy = f.host.getAiSeat(lucySeat)!;
  const lucyCard = { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: lucy.seatId };
  await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: lucySeat,
    character: lucyCard } });
  // Replay e86d5713's reply. Give the clerk's departure its own sentence so
  // the subsequent 能不能 question is scoped to checking the address.
  const reply = "诺特拿起桌上的钥匙，递给托尼。「可以，马可尼先生。科比特宅的钥匙就交给您保管。」";
  const departures = [
    { tableSeatId: f.companionSeat, seatId: f.companion.seatId, location: "档案馆", quote: "我这就去档案馆。按史蒂文·诺特的全名查产权登记，看看能不能核实门牌。" },
    { tableSeatId: lucySeat, seatId: lucy.seatId, location: "报社", quote: "我揣好记者本，动身回报社。" },
  ];
  const drafts: SoloKeeperTurnRequest[] = [];
  let continuing = false;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff", deliverAiHandoffs: true,
    runInvestigator: async ({ context }) => continuing ? { message: "", decision: "pass" }
      : departures.find(item => item.seatId === context.actor.seatId)?.quote ?? "诺特先生，可以把钥匙交给我保管吗？",
    runKeeper: async request => {
      if (request.context.world.allAiBeat?.kind === "opening") return { narration: "", operations: [
        { kind: "showScene", sceneId: openingSceneId, text: "诺特在咖啡馆等着你们。" },
      ] };
      drafts.push(structuredClone(request));
      if (request.context.world.pendingArrivals) {
        continuing = true;
        expect(request.context.world.pendingArrivals).toEqual(departures.map(({ location, tableSeatId }) => ({ location, tableSeatIds: [tableSeatId] })));
        return { narration: "", operations: departures.map(({ location }) => ({ kind: "observe", location, text: `你抵达${location}的门前。` })) };
      }
      if (continuing) return { narration: "", operations: [{ kind: "observe", location: "同桌", text: "诺特收起委托书，等候下一问。" }] };
      const events = await f.events();
      const moves: SoloKeeperTurnOutput["operations"] = departures.map(item => ({ kind: "viewpoint", location: item.location,
        tableSeatIds: [item.tableSeatId], basis: [{ tableSeatId: item.tableSeatId, quote: item.quote,
          eventId: events.find(event => event.type === "chat.message" && event.sender.seatId === item.seatId && event.payload.message === item.quote)!.eventId }] }));
      const operations: SoloKeeperTurnOutput["operations"] = [...moves, { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] }];
      // A stale, well-formed optional scheduling hint must not veto real content.
      const next = { kind: "action" as const, eventId: crypto.randomUUID() };
      if (!request.context.correction) return { narration: reply, operations, next };
      expect(request.context.correction.reason).toContain("分处不同地点");
      expect(events.filter(event => event.type === "table.action")).toEqual([]);
      expect(events.filter(event => event.type === "chat.message" && event.payload.message === reply)).toEqual([]);
      return { narration: "", operations: [...operations, { kind: "observe", location: "同桌", text: reply }], next };
    },
  });
  cleanup.push(() => engine.dispose());
  const idle = () => vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  await engine.start();
  await idle();
  expect(drafts).toHaveLength(3);
  expect(drafts[1]!.context.world.allAiBeat).toEqual(drafts[0]!.context.world.allAiBeat);
  expect(drafts[0]!.context.world.allAiBeat).toMatchObject({ kind: "action", eventIds: expect.any(Array) });
  expect(drafts[0]!.context.world.allAiBeat!.eventIds).toHaveLength(3);
  const events = await f.events();
  const committed = events.find(event => event.type === "chat.message" && event.payload.message === reply)!;
  expect(committed).toMatchObject({ perceivedAt: "同桌" });
  for (const item of departures) {
    expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.get(item.seatId)).toBe(item.location);
    const actor = item.seatId === lucy.seatId ? lucy : f.companion;
    const character = item.seatId === lucy.seatId ? lucyCard : f.otherCard;
    const context = buildTableInvestigatorContext(f.host.projectForSeat(item.seatId).world, events, actor, character);
    expect(context.messages.map(message => message.text)).not.toContain(reply);
  }
  const tony = buildTableInvestigatorContext(f.host.projectForSeat(f.actor.seatId).world, events, f.actor, f.character);
  expect(tony.messages.map(message => message.text)).toContain(reply);
  continuing = true;
  await engine.continue();
  await idle();
  expect(drafts).toHaveLength(4);
  expect(drafts[3]!.context.world.allAiBeat?.kind).toBe("advance");
  expect((await f.events()).filter(event => event.type === "chat.message" && event.payload.message === reply)).toHaveLength(1);
});

it("rejects the live-host-11 empty draft and accepts a validated movement packet for arrival recovery", async () => {
  const f = await table();
  const quote = "我先回报社翻旧报，拿科比特和马卡里奥两个名字找找，看哪天头一回见报。";
  const commandId = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room, payload: { message: quote, format: "plain" } });
  const source = (await f.events()).find(event => event.causedByCommandId === commandId)!;
  const movement = { kind: "viewpoint" as const, location: "报社", tableSeatIds: [f.companionSeat],
    basis: [{ tableSeatId: f.companionSeat, eventId: source.eventId, quote }] };
  // d5d8e577 has one valid move and nineteen camera cuts; 2046ce10 is empty.
  const movementOnly: SoloKeeperTurnOutput = { narration: "", operations: [movement, ...Array.from({ length: 19 }, (_, index) => ({
    kind: "viewpoint" as const, location: index % 2 ? "报社" : "同桌", tableSeatIds: [], basis: [],
  }))] };
  const empty = { narration: "", operations: [] };
  const beat = { kind: "action" as const, eventIds: [source.eventId] };
  const request = buildSoloKeeperTurnRequest({ module: v2Module, provider: "codex", model: "" }, "test",
    { id: "test", kind: "event", eventId: source.eventId }, f.host.authorityWorld, await f.events());
  request.context.world.allAiBeat = beat;
  expect(() => validateSoloKeeperResponse(empty, v2Module, request.context.trigger, request.context.world)).toThrow("没有可提交的新回应");
  expect(() => validateSoloKeeperResponse(movementOnly, v2Module, request.context.trigger, request.context.world)).not.toThrow();
  expect(soloKeeperTurnOutputSchema.safeParse(empty).success).toBe(false);
  const planned = await f.plan(movementOnly.operations);
  expect(() => validateAllAiKeeperProgress(planned, f.host.authorityWorld, f.host.getAiSeat(f.keeperSeat)!, [source], beat)).not.toThrow();
  const advance = { ...beat, kind: "advance" as const };
  expect(() => validateAllAiKeeperProgress(planned, f.host.authorityWorld, f.host.getAiSeat(f.keeperSeat)!, [source], advance)).not.toThrow();
  await expect(f.plan([{ ...movement, basis: [{ ...movement.basis[0]!, eventId: crypto.randomUUID() }] }])).rejects.toThrow("真实事件");
  await expect(f.plan([{ ...movement, tableSeatIds: [f.investigatorSeat], basis: [{ ...movement.basis[0]!, tableSeatId: f.investigatorSeat }] }])).rejects.toThrow("不能代替其他调查员");
  expect(soloKeeperTurnOutputSchema.safeParse({ narration: "", operations: [{ ...movement, tableSeatIds: [] }] }).success).toBe(false);
  expect(soloKeeperTurnOutputSchema.safeParse({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "诺特递来钥匙。", basis: movement.basis }] }).success).toBe(false);
  expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.size).toBe(0);
});

it.each(["fresh", "previously acknowledged"])("gets all three investigators acting after the live-host-12 departures (%s)", async mode => {
  const f = await table();
  const lucySeat = await f.host.createEmptyTableSeat("露西");
  await f.host.assignAiSeat(lucySeat, "investigator", "露西");
  const lucy = f.host.getAiSeat(lucySeat)!;
  await f.host.submitAsAiSeat(lucySeat, { type: "table.seat.character.assigned", audience: room, payload: {
    tableSeatId: lucySeat, character: { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: lucy.seatId },
  } });
  const departures = [
    { seat: f.actor, tableSeatId: f.investigatorSeat, location: "科比特宅", quote: "我照这地址去科比特宅，先看看大门。", next: "我走到门的另一侧细看。" },
    { seat: lucy, tableSeatId: lucySeat, location: "《波士顿环球报》社", quote: "怀特先生，我这就去《波士顿环球报》社，照这个门牌翻旧报的招租栏。", next: "我问哪一排是旧报。" },
    { seat: f.companion, tableSeatId: f.companionSeat, location: "档案馆", quote: "我这就去档案馆，按这个地址调阅科比特宅的产权登记，看看诺特先生名下那笔过户援引了哪份文书。", next: "我向管理员出示地址。" },
  ];
  const acknowledgement = "三项行动已分别裁定。";
  const legacy = mode === "previously acknowledged";
  if (legacy) {
    const opening = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "showScene", sceneId: openingSceneId, text: "你们在咖啡馆相见。" },
    ] }, v2Module, f.host.authorityWorld, f.host.getAiSeat(f.keeperSeat)!, { events: await f.events() });
    for (const { proposal, commandId } of opening) await f.host.submitAsAiSeat(f.keeperSeat, proposal, commandId);
    for (const entry of departures) await f.host.submitAsAiSeat(entry.tableSeatId,
      { type: "chat.message", audience: room, payload: { message: entry.quote, format: "plain" } });
    await f.host.submitAsAiSeat(f.keeperSeat, { type: "chat.message", audience: room, payload: { message: acknowledgement, format: "plain" } });
  }
  const resumed: string[] = [];
  const beats: string[] = [];
  let continuing = legacy;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff",
    runInvestigator: async ({ context }) => {
      const entry = departures.find(candidate => candidate.seat.seatId === context.actor.seatId)!;
      if (!continuing) return entry.quote;
      if (legacy && !context.turnHandoff?.resumption) {
        const citedText = entry.seat.seatId === f.actor.seatId ? entry.quote : acknowledgement;
        const basis = context.turnHandoff!.visibleBasis.find(row => row.text === citedText)!;
        return { message: "", decision: "wait", sleep: { plan: "等自己的行动结果。", basis: { eventId: basis.eventId, quote: basis.text } } };
      }
      expect(context.location).toBe(entry.location);
      if (legacy) expect(context.turnHandoff?.resumption?.reason).toBe("location");
      else expect(context.messages.map(event => event.text)).toContain(`你到了${entry.location}。`);
      resumed.push(entry.next);
      return entry.next;
    },
    runKeeper: async ({ context }) => {
      const beat = context.world.allAiBeat!;
      beats.push(beat.kind);
      if (beat.kind === "opening") return { narration: "", operations: [
        { kind: "showScene", sceneId: openingSceneId, text: "你们在咖啡馆相见。" },
      ] };
      if (context.world.pendingArrivals) return { narration: "", operations: departures.map(({ location }) => ({
        kind: "observe", location, text: `你到了${location}。`,
      })) };
      if (resumed.length) return { narration: "", operations: departures.map(({ location }) => ({
        kind: "observe", location, text: `你在${location}继续调查。`,
      })) };
      if (!legacy && !context.correction) return { narration: acknowledgement, operations: [] };
      if (!legacy) expect(context.correction?.reason).toContain("仅说已经裁定");
      const originals = (await f.events()).filter(event => beat.eventIds.includes(event.eventId));
      const moves = departures.map(({ seat, tableSeatId, location, quote }) => ({
        kind: "viewpoint" as const, location, tableSeatIds: [tableSeatId],
        basis: [{ tableSeatId, eventId: originals.find(event => event.sender.seatId === seat.seatId)!.eventId, quote }],
      }));
      const cameras = [departures[0]!, departures[1]!, departures[2]!, departures[0]!].map(({ location }) => ({
        kind: "viewpoint" as const, location, tableSeatIds: [], basis: [],
      }));
      return { narration: "", operations: legacy ? [...moves, ...cameras] : [...moves, ...departures.map(({ location }) => ({
        kind: "observe" as const, location, text: `你到了${location}。`,
      }))] };
    },
  });
  cleanup.push(() => engine.dispose());
  const idle = () => vi.waitFor(() => expect(engine.snapshot, engine.snapshot.error).toMatchObject({ status: "idle", pendingCount: 0 }));
  await engine.start();
  await idle();
  if (!legacy) {
    continuing = true;
    await engine.continue();
    await idle();
  }
  expect(resumed.sort()).toEqual(departures.map(item => item.next).sort());
  expect(beats).toEqual(legacy ? ["advance", "advance", "action"] : ["opening", "action", "action", "action"]);
  const events = await f.events();
  expect(events.filter(event => event.type === "chat.message" && event.payload.message === acknowledgement)).toHaveLength(legacy ? 1 : 0);
  expect(events.filter(event => event.type === "chat.message" && resumed.includes(event.payload.message))).toHaveLength(3);
});

it("keeps a grounded ending pending until a resolved check has been read back", async () => {
  const f = await table();
  const check = await f.plan([{ kind: "check", characterId: f.character.id, skill: "智力", difficulty: "regular", reason: "回忆门牌" }]);
  for (const action of check) await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  const [requestId] = f.host.authorityWorld.checkRequests.keys();
  await f.host.rollAsAiSeat(f.investigatorSeat, { expression: "1d100", reason: "回忆门牌", checkRequestId: requestId!,
    target: f.character.characteristics.int, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0 });
  const [fact] = await f.plan([{ kind: "fact", text: "调查员已经退回街上。" }]);
  await f.host.submitAsAiSeat(f.keeperSeat, fact!.proposal, fact!.commandId);
  const events = await f.events();
  const ending = { kind: "ending", title: "撤离", text: "调查员离开了房子。", causeEventId: events.at(-1)!.eventId } as const;
  const validate = (actions: Awaited<ReturnType<typeof f.plan>>) =>
    validateAllAiKeeperProgress(actions, f.host.authorityWorld, f.host.getAiSeat(f.keeperSeat)!, events, { kind: "advance", eventIds: [] });
  const premature = await f.plan([ending]);
  expect(() => validate(premature)).toThrow("尚待裁定、掷骰或读回");
  const reviewed = await f.plan([{ kind: "checkOutcome", requestId: requestId!, text: "调查员想起了离开时看到的门牌。" }, ending]);
  expect(() => validate(reviewed)).not.toThrow();
});

it("does not consume a companion's public question while reading back another investigator's dice", async () => {
  const f = await table();
  const planned = await f.plan([{ kind: "check", characterId: f.character.id, skill: "智力", difficulty: "regular", reason: "解读登记簿" }]);
  for (const action of planned) await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  const roll = f.host.rollAsAiSeat.bind(f.host);
  const question = "请问登记簿是哪年的？";
  vi.spyOn(f.host, "rollAsAiSeat").mockImplementationOnce(async (...args) => {
    const result = await roll(...args);
    await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room, payload: { message: question, format: "plain" } });
    return result;
  });
  const drafts: SoloKeeperTurnRequest[] = [];
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "", allAiRounds: true,
    runInvestigator: async () => ({ message: "", decision: "pass" }),
    runKeeper: async request => {
      drafts.push(structuredClone(request));
      const beat = request.context.world.allAiBeat!;
      if (beat.kind === "opening") return { narration: "", operations: [{ kind: "showScene", sceneId: openingSceneId, text: "桌上有登记簿。" }] };
      if (beat.kind === "resolution") return { narration: "", operations: [{ kind: "checkOutcome", requestId: [...f.host.authorityWorld.checkRequests.keys()][0]!, text: "托尼读完了这一栏。" }] };
      return { narration: "管理员说封面没有写年份。", operations: [] };
    },
  });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  expect(drafts.map(request => request.context.world.allAiBeat!.kind)).toEqual(["opening", "resolution", "action"]);
  const asked = (await f.events()).find(event => event.type === "chat.message" && event.payload.message === question)!;
  expect(drafts[2]!.context.world.allAiBeat!.eventIds).toEqual([asked.eventId]);
});

it("retains the waiting seats' cited questions on an advance and repairs a camera-only reply before commit", async () => {
  const f = await table();
  const drafts: SoloKeeperTurnRequest[] = [];
  let waiting = false;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff",
    runInvestigator: async ({ context }) => {
      const question = `${context.actor.name}问诺特：这份委托要我们查什么？`;
      if (!waiting) return question;
      const basis = context.turnHandoff!.visibleBasis.find(row => row.text === question)!;
      return { message: "", decision: "wait", sleep: { plan: "等房东答复", basis: { eventId: basis.eventId, quote: question } } };
    },
    runKeeper: async request => {
      const beat = request.context.world.allAiBeat!;
      if (beat.kind === "opening") return { narration: "", operations: [{ kind: "showScene", sceneId: openingSceneId, text: "诺特等在咖啡馆。" }] };
      if (beat.kind === "action") return { narration: "诺特把地址纸推到桌子中间。", operations: [] };
      drafts.push(structuredClone(request));
      if (request.context.correction) return { narration: "诺特请你们查明上一家租客为什么离开。", operations: [] };
      return { narration: "", operations: Array.from({ length: 4 }, () => ({ kind: "viewpoint" as const, location: "同桌", tableSeatIds: [], basis: [] })) };
    },
  });
  cleanup.push(() => engine.dispose());
  await engine.start();
  const idle = () => vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  await idle();
  const declarations = (await f.events()).filter(event => event.type === "chat.message" && event.sender.gameRole === "investigator");
  expect(declarations).toHaveLength(2);
  const baseline = f.host.authorityWorld.lastSequence;
  waiting = true;
  await engine.continue();
  await idle();
  expect(drafts).toHaveLength(2);
  for (const request of drafts) {
    expect(request.context.trigger.kind).toBe("continue");
    expect(request.context.world.allAiBeat).toEqual({ kind: "advance", eventIds: declarations.map(event => event.eventId) });
    expect(request.context.recentPublicEvents.map(event => event.eventId)).toEqual(expect.arrayContaining(declarations.map(event => event.eventId)));
  }
  expect(drafts[1]!.context.correction?.previousOutput?.operations).toHaveLength(4);
  expect((await f.events()).filter(event => event.sequence > baseline).map(event => event.type)).toEqual(["chat.message"]);
});

function movementRetrievalFixture(scenes: readonly (readonly [string, string])[] = [
    ["Introduction", "A café table in Boston."],
    ["Asking Around the Neighborhood", "The local shopkeeper remembers the previous tenants."],
    ["Hall of Records", "Hall of Records. Records of the property are filed here."],
    ["Approaching Corbitt House", "The Old Corbitt Place stands in a narrow yard."],
    ["The Boston Globe", "The Boston Globe reporter can consult the clippings."],
    ["Exploring the Upper Floor", "The spare bedroom has a bed."],
    ["Descending to the Basement", "A rickety staircase leads to the basement."],
    ["The Floating Knife", "A dagger floats out of the dark."],
    ["Entering Room 4", "The body of Corbitt lies in the hidden chamber."],
    ["Exploring the Ground Floor", "Three diaries are in the storage room cupboard."],
  ], title = "The Haunting", moduleId = scenario.moduleId) {
  const sourceText = scenes.map(([, text]) => text).join("\n");
  let offset = 0;
  const passages = scenes.map(([name, text], i) => {
    const passage = { passageId: `p-${i}`, sourceId: "source", utf16Start: offset, utf16End: offset + text.length,
      headingPath: [name], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] };
    offset = passage.utf16End + 1;
    return passage;
  });
  const anchors = passages.map(({ passageId, sourceId, utf16Start, utf16End }) => ({ passageId, sourceId, utf16Start, utf16End }));
  const blueprint = modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId, revision: scenario.revision, metadata: { ...scenario.metadata, title },
    overview: "Movement regression", sourceDocuments: [{ id: "source", name: "Test passages", mediaType: "text/plain",
      fileSha256: sha256HexUtf8(sourceText), normalizedTextSha256: sha256HexUtf8(sourceText), utf16Length: sourceText.length }],
    passages, chapters: [], locationEdges: [], items: [], npcs: [], pregenCharacters: [], checks: [], clues: [],
    handouts: [], sentinelRules: [], endings: [], keeperNotes: [], diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] }, extensions: {},
    locations: scenes.map(([name], i) => ({ id: `location-${i}`, trueName: name, safePublicName: name,
      aliases: [], keeperOverview: "", conditionalVariants: [], anchors: [anchors[i]] })),
    scenes: scenes.map(([name, text], i) => ({ id: `scene-${i}`, name, synopsis: name, description: text, locationIds: [`location-${i}`],
      npcIds: [], itemIds: [], clueIds: [], handoutIds: [], sourceRefs: [], suggestedCheckIds: [], keeperNotes: "", anchors: [anchors[i]] })),
  });
  return { module: asModulePackageV1View(blueprint), sourceText };
}

it.each([
  { title: "Winter Concert", id: "concert", scene: "A Haunting Melody", useAlias: false },
  { title: "Winter Concert", id: "concert", scene: "The Haunting", useAlias: false },
  { title: "Winter Concert", id: "the-haunting", scene: "Recital", useAlias: false },
  { title: "The Haunting (1920)", id: "edition-2", scene: "Recital", useAlias: false },
  { title: "The Haunting of Hill House", id: "hill-house", scene: "Corbitt Recital", useAlias: false },
  { title: "The Corbitt Jazz Festival", id: "festival", scene: "Recital", additional: ["Walter Corbitt", "Macario"], useAlias: false },
  { title: "The Haunting", id: "haunting", scene: "Recital", useAlias: false },
  { title: "The Haunting", id: "haunting", scene: "Approaching Corbitt House", useAlias: false },
  { title: "鬼屋", id: "house", scene: "Approaching Corbitt House", additional: ["科比特宅"], useAlias: false },
  { title: "The Haunting", id: "chaosium-quickstart", scene: "Approaching Corbitt House", additional: ["Walter Corbitt"], useAlias: true },
  { title: "The Haunting (Quickstart)", id: "quickstart", scene: "Approaching Corbitt House", additional: ["Macario"], useAlias: true },
  { title: "鬼屋", id: "house", scene: "科比特老宅", additional: ["马卡里奥"], useAlias: true },
  { title: "Corbitt House", id: "house", scene: "Recital", additional: ["Walter Corbitt", "The Boston Globe"], useAlias: true },
  { title: "科比特", id: "house", scene: "Recital", additional: ["沃尔特·科比特", "波士顿环球报"], useAlias: true },
  { title: "Quickstart", id: "the_haunting", scene: "Approaching Corbitt House", additional: ["Chapel of Contemplation"], useAlias: true },
  { title: "Quickstart", id: "corbitt.house", scene: "Approaching Corbitt House", additional: ["Macario"], useAlias: true },
  { title: "The Haunting", id: "house", scene: "Approaching Corbitt House", additional: ["Macario"], basement: false, useAlias: false },
])("uses module identity and distinct named landmarks for basement aliases ($title, $id, scene $scene)", async ({ title, id, scene, additional = [], basement = true, useAlias }) => {
  const fixture = movementRetrievalFixture([
    ["Bedroom", "A bed stands beside the window."],
    [basement ? "Descending to the Basement" : "Cellar", "A ladder leads down."],
    [scene, "Macario plays piano."],
    ...additional.map(name => [name, "A named landmark."] as const),
  ], title, id);
  const f = await table(100, fixture.module);
  await f.host.submitConfirmed({ type: "table.action", audience: room, payload: { action: {
    kind: "story.viewpoint", location: "地下室", tableSeatIds: [f.investigatorSeat],
  } } });
  const request = buildSoloKeeperTurnRequest({ ...fixture, provider: "codex", model: "" }, "next",
    { id: "next", kind: "continue" }, f.host.authorityWorld, await f.events());
  const query = request.context.retrieval?.hybridContext?.query;
  expect(query?.queryText).toContain("地下室");
  expect(query?.activeLocationRefs?.includes("location-1")).toBe(useAlias);
  expect(query?.activeSceneId === "scene-1").toBe(useAlias);
  if (!basement) expect(query?.queryText).not.toContain("Descending to the Basement");
});

it("does not cover arrivals with pre-move speech or unpublished real weapon-damage placeholders", async () => {
  const f = await table();
  const requestId = await f.fire();
  const location = "科比特宅正门";
  const moves: SoloKeeperTurnOutput["operations"] = [];
  for (const tableSeatId of [f.investigatorSeat, f.companionSeat]) {
    const quote = `我现在去${location}。`;
    const commandId = await f.host.submitAsAiSeat(tableSeatId, { type: "chat.message", audience: room,
      payload: { message: quote, format: "plain" } });
    const eventId = (await f.events()).find(event => event.causedByCommandId === commandId)!.eventId;
    moves.push({ kind: "viewpoint", location, tableSeatIds: [tableSeatId], basis: [{ tableSeatId, eventId, quote }] });
  }
  const plannedMoves = await f.plan(moves);
  const damage = await f.plan([{ kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id }]);
  expect(damage.some(action => action.weaponDamageWrite && action.proposal.type === "chat.message")).toBe(true);
  const [speech] = await f.plan([{ kind: "observe", location, text: "这扇门漆面已经剥落。" }]);
  expect(speech!.proposal.type).toBe("chat.message");
  const unscopedSpeech = { ...speech!, proposal: { ...speech!.proposal, perceivedAt: undefined } };
  for (const action of plannedMoves) await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  const world = f.host.authorityWorld;
  const pending = [{ location, tableSeatIds: [f.investigatorSeat, f.companionSeat] }];
  expect(keeperPendingArrivals([unscopedSpeech, ...plannedMoves], world)).toEqual(pending);
  expect(keeperPendingArrivals([...plannedMoves, ...damage], world)).toEqual(pending);
  expect(() => validateKeeperArrivals(damage, world, pending)).toThrow("补叙");
  expect(keeperPendingArrivals([...plannedMoves, unscopedSpeech], world)).toBeUndefined();
  expect(keeperPendingArrivals([...plannedMoves, ...damage, speech!], world)).toBeUndefined();
});

it.each(["solo", "shared"])("delivers expanded atomic moves and resumes only uncovered legacy arrivals in the %s engine", async mode => {
  // live-host-12's real departure quotations, rebound to this room's actual
  // own-speaker events. live-host-13's movement-only shape is tested below.
  for (const packet of ["atomic", "legacy", "partial", "auxiliary"] as const) {
    const f = await table();
    const lucySeat = await f.host.createEmptyTableSeat("露西");
    await f.host.assignAiSeat(lucySeat, "investigator", "露西");
    const lucy = f.host.getAiSeat(lucySeat)!;
    await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: lucySeat,
      character: { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: lucy.seatId } } });
    const rows = [
      { actor: f.actor, tableSeatId: f.investigatorSeat, location: "科比特宅", quote: "我照这地址去科比特宅，先看看大门。", text: "正门的铜把手冰凉。" },
      { actor: lucy, tableSeatId: lucySeat, location: "《波士顿环球报》社", quote: "怀特先生，我这就去《波士顿环球报》社，照这个门牌翻旧报的招租栏。", text: "编辑指向招租栏的旧报索引。" },
      { actor: f.companion, tableSeatId: f.companionSeat, location: "档案馆", quote: "我这就去档案馆，按这个地址调阅科比特宅的产权登记，看看诺特先生名下那笔过户援引了哪份文书。", text: "档案员把过户登记簿放到柜台。" },
    ];
    const moves: SoloKeeperTurnOutput["operations"] = [];
    for (const row of rows) {
      const commandId = await f.host.submitAsAiSeat(row.tableSeatId, { type: "chat.message", audience: room,
        payload: { message: row.quote, format: "plain" } });
      const eventId = (await f.events()).find(event => event.causedByCommandId === commandId)!.eventId;
      moves.push({ kind: "viewpoint", location: row.location, tableSeatIds: [row.tableSeatId],
        basis: [{ tableSeatId: row.tableSeatId, eventId, quote: row.quote }] });
    }
    const observations = rows.map(({ location, text }) => ({ kind: "observe" as const, location, text }));
    const output: SoloKeeperTurnOutput = { narration: "", operations: [
      ...(packet === "atomic" ? observations.flatMap((op, index) => [op, moves[index]!]) : moves),
      ...(packet === "partial" ? observations.slice(0, 1)
        : packet === "auxiliary" ? [{ kind: "fact" as const, perceivedAt: rows[0]!.location, text: "咖啡馆的委托已记录。" }] : []),
      { kind: "viewpoint", location: rows[2]!.location, tableSeatIds: [], basis: [] },
    ] };
    // The expanded canonical packet remains strict, and invented movement
    // evidence fails whole-packet preflight before any local answer is sent.
    const firstMove = moves[0]!;
    expect(firstMove.kind).toBe("viewpoint");
    if (firstMove.kind !== "viewpoint") throw new Error("missing movement fixture");
    await expect(f.plan([{ ...firstMove, basis: [{ ...firstMove.basis[0]!, eventId: crypto.randomUUID() }] }, ...observations]))
      .rejects.toThrow("真实事件");
    expect(rows.map(row => tableLocation(f.host.authorityWorld, row.actor.seatId))).toEqual(["同桌", "同桌", "同桌"]);
    const planned = await f.plan(output.operations);
    const validate = (actions: typeof planned) => validateAllAiKeeperProgress(actions, f.host.authorityWorld,
      f.host.getAiSeat(f.keeperSeat)!, [], { kind: "action", eventIds: [] });
    expect(() => validate(planned)).not.toThrow();
    // Moving everybody in one packet must not make a global fact or narration
    // appear valid merely because the pre-turn world was still together.
    const unscoped = await f.plan([...moves, { kind: "fact", text: "档案员说出产权登记的秘密。" }]);
    expect(() => validate(unscoped)).toThrow("分处不同地点");
    if (packet === "atomic") expect(planned.slice(0, 3).map(action => action.proposal.type)).toEqual(["table.action", "table.action", "table.action"]);
    const pending = (packet === "partial" ? rows.slice(1) : rows).map(({ location, tableSeatId }) => ({ location, tableSeatIds: [tableSeatId] }));
    const drafts: SoloKeeperTurnRequest[] = [];
    let failArrival = true;
    const run = async (request: SoloKeeperTurnRequest): Promise<SoloKeeperTurnOutput> => {
      drafts.push(structuredClone(request));
      if (drafts.length === 1) return output;
      expect(request.context.trigger.kind).toBe("continue");
      expect(request.context.world.pendingArrivals).toEqual(pending);
      expect(rows.map(row => tableLocation(f.host.authorityWorld, row.actor.seatId))).toEqual(rows.map(row => row.location));
      if (failArrival) throw new Error("arrival bridge unavailable");
      return { narration: "", operations: observations.filter(op => pending.some(arrival => arrival.location === op.location)) };
    };
    const create = () => {
      const options = { host: f.host, repository: f.repository, module: scenario, provider: "codex" as const, model: "" };
      return mode === "solo" ? new SoloKeeperEngine({ ...options, runTurn: run })
        : new TableAiEngine({ ...options, allAiRounds: false, runKeeper: run, runInvestigator: async () => ({ message: "", decision: "pass" }) });
    };
    let engine = create();
    cleanup.push(() => engine.dispose());
    await engine.start();
    if (packet === "atomic") {
      await vi.waitFor(() => expect(engine.snapshot, engine.snapshot.error).toMatchObject({ status: "idle", pendingCount: 0 }));
      expect(drafts).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
      expect(drafts).toHaveLength(2);
      const beforeRestart = await f.events();
      expect(beforeRestart.filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint"
        && event.payload.action.tableSeatIds.length)).toHaveLength(3);
      engine.dispose();
      engine = create();
      await engine.start();
      expect(engine.snapshot.status).toBe("error");
      expect(await f.events()).toEqual(beforeRestart);
      failArrival = false;
      await engine.continue();
      await vi.waitFor(() => expect(engine.snapshot, engine.snapshot.error).toMatchObject({ status: "idle", pendingCount: 0 }));
      expect(drafts).toHaveLength(3);
    }
    const events = await f.events();
    const committedMoves = events.filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint"
      && event.payload.action.tableSeatIds.length);
    expect(committedMoves).toHaveLength(3);
    const firstAnswer = events.find(event => event.type === "chat.message" && rows.some(row => row.text === event.payload.message))!;
    expect(firstAnswer.sequence).toBeGreaterThan(Math.max(...committedMoves.map(event => event.sequence)));
    for (const row of rows) {
      const projection = f.host.projectForSeat(row.actor.seatId);
      const visible = projection.views.flatMap(view => view.view === "full" ? [view.event] : []);
      const local = buildTableInvestigatorContext(projection.world, visible, row.actor,
        projection.world.latestCharacters.get(projection.world.tableSeats.get(row.tableSeatId)!.characterId!)!);
      expect(local.location).toBe(row.location);
      expect(local.messages.filter(message => message.text === row.text)).toHaveLength(1);
      for (const other of rows.filter(other => other !== row)) expect(local.messages.map(message => message.text)).not.toContain(other.text);
      const ownMove = committedMoves.find(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint"
        && event.payload.action.tableSeatIds.includes(row.tableSeatId))!;
      const answer = events.find(event => event.type === "chat.message" && event.payload.message === row.text)!;
      expect(answer.sequence).toBeGreaterThan(ownMove.sequence);
      expect(answer.perceivedAt).toBe(row.location);
    }
    engine.dispose();
  }
});

it("replays b77b652b, commits the split before one arrival call, then rejoins and follows the V2 house evidence", async () => {
  const fixture = movementRetrievalFixture();
  const f = await table(100, fixture.module);
  const lucySeat = await f.host.createEmptyTableSeat("露西");
  await f.host.assignAiSeat(lucySeat, "investigator", "露西");
  const lucy = f.host.getAiSeat(lucySeat)!;
  await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: lucySeat,
    character: { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: lucy.seatId } } });
  // Exact recorded destinations, quotations and trailing cut. Bind the
  // recording's identifiers to the seats and events in this isolated room.
  const split = [
    { seat: lucy, tableSeatId: lucySeat, location: "科比特宅隔壁", quote: "我先去科比特宅隔壁敲门，问问有没有人亲眼见过马卡里奥一家出事那天的情形。", reply: "隔壁店主放下手里的盘子。" },
    { seat: f.companion, tableSeatId: f.companionSeat, location: "市政档案处", quote: "露西，你问邻居，我去市政档案处查科比特宅的产权登记，看看诺特先生继承之前，这房子登记在谁名下。", reply: "档案员指向一本产权登记簿。" },
    { seat: f.actor, tableSeatId: f.investigatorSeat, location: "科比特宅正门", quote: "露西，我去科比特宅正门，你问完邻居就到门口找我。", reply: "窄院尽头是一扇褪色的门。" },
  ];
  const home = split[2]!.location;
  const calls = new Map<string, number>();
  const arrived: string[] = [];
  const arrivals: SoloKeeperTurnRequest[] = [];
  const positions = () => split.map(({ seat }) => tableLocation(f.host.authorityWorld, seat.seatId));
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, ...fixture, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff",
    runInvestigator: async ({ context }) => {
      const entry = split.find(row => row.seat.seatId === context.actor.seatId)!;
      const pass = calls.get(entry.tableSeatId) ?? 0;
      calls.set(entry.tableSeatId, pass + 1);
      if (pass === 0) return entry.quote;
      if (pass === 1) {
        expect(context.location).toBe(entry.location);
        const heard = context.messages.map(message => message.text);
        expect(heard).toContain(entry.reply);
        for (const other of split.filter(row => row !== entry)) expect(heard).not.toContain(other.reply);
        arrived.push(entry.tableSeatId);
        return entry.location === home ? "我在门口等两位同伴。" : `我现在去${home}会合。`;
      }
      return pass === 2 ? "我现在去一楼查看储藏室。" : pass === 3 ? "我现在去二楼查看卧室。" : "我现在去地下室查看。";
    },
    runKeeper: async request => {
      const { world } = request.context;
      if (world.allAiBeat?.kind === "opening") return { narration: "", operations: [
        { kind: "showScene", sceneId: "scene-0", text: "你们在咖啡馆拿到地址。" },
      ] };
      if (world.pendingArrivals) {
        arrivals.push(structuredClone(request));
        expect(positions()).toEqual(split.map(row => row.location));
        expect(arrived).toHaveLength(0);
        expect((await f.events()).filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint")).toHaveLength(3);
        expect(world.pendingArrivals).toEqual(split.map(({ location, tableSeatId }) => ({ location, tableSeatIds: [tableSeatId] })));
        expect(request.context.correction).toBeUndefined();
        return { narration: "", operations: split.map(({ location, reply }) => ({ kind: "observe", location, text: reply })) };
      }
      const declarations = (await f.events()).filter(event => world.allAiBeat?.eventIds.includes(event.eventId));
      const move = (row: typeof split[number], location: string, quote: string) => ({
        kind: "viewpoint" as const, location, tableSeatIds: [row.tableSeatId],
        basis: [{ tableSeatId: row.tableSeatId, eventId: declarations.find(event => event.sender.seatId === row.seat.seatId)!.eventId, quote }],
      });
      if (!arrivals.length) return { narration: "", operations: [...split.map(row => move(row, row.location, row.quote)),
        { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] }] };
      const call = calls.get(split[0]!.tableSeatId);
      if (call === 2) return { narration: "", operations: [
        ...split.slice(0, 2).map(row => move(row, home, `我现在去${home}会合。`)),
        { kind: "showScene", sceneId: "scene-3", text: "你们在门前会合。" },
      ] };
      const level = call === 3
        ? { location: "一楼", quote: "我现在去一楼查看储藏室。", sceneId: "scene-9", text: "一楼储藏室里立着一只柜子。" }
        : call === 4 ? { location: "二楼", quote: "我现在去二楼查看卧室。", sceneId: "scene-5", text: "你们来到二楼卧室。" }
          : { location: "地下室", quote: "我现在去地下室查看。", sceneId: "scene-6", text: "台阶通向地下室。" };
      return { narration: "", operations: [
        ...split.map(row => move(row, level.location, level.quote)),
        { kind: "showScene", sceneId: level.sceneId, text: level.text },
      ] };
    },
  });
  cleanup.push(() => engine.dispose());
  const idle = () => vi.waitFor(() => expect(engine.snapshot, engine.snapshot.error).toMatchObject({ status: "idle", pendingCount: 0 }));
  await engine.start();
  await idle();
  expect(arrivals).toHaveLength(1);
  expect(arrived.sort()).toEqual(split.map(row => row.tableSeatId).sort());
  expect(positions()).toEqual([home, home, home]);
  expect(arrivals[0]!.context.world.viewpoint?.locationsBySeat).toEqual(Object.fromEntries(split.map(row => [row.seat.seatId, row.location])));
  const retrieval = arrivals[0]!.context.retrieval!;
  expect(retrieval.hybridContext?.query.activeLocationRefs).toEqual(expect.arrayContaining(["location-1", "location-2", "location-3"]));
  for (const row of split) {
    expect(retrieval.hybridContext?.query.queryText).toContain(row.location);
    expect(retrieval.hybridContext?.query.queryText).toContain(row.quote);
  }
  expect(retrieval.evidence.map(chunk => chunk.passageId)).toEqual(expect.arrayContaining(["p-1", "p-2", "p-3"]));
  for (const [location, sceneId] of [[home, "scene-3"], ["一楼", "scene-9"], ["二楼", "scene-5"], ["地下室", "scene-6"]] as const) {
    expect(positions()).toEqual([location, location, location]);
    const world = f.host.authorityWorld;
    expect(world.entities.get(world.activeSceneEntityId!)?.data.soloModuleSceneId).toBe(sceneId);
    const next = buildSoloKeeperTurnRequest({ ...fixture, provider: "codex", model: "" }, "readback", { id: "next", kind: "continue" }, world, await f.events());
    expect(next.context.retrieval?.hybridContext?.query.activeSceneId).toBe(sceneId);
    expect(next.context.retrieval?.hybridContext?.query.queryText).toContain(location);
    const evidenceIds = next.context.retrieval?.evidence.map(chunk => chunk.passageId);
    expect(evidenceIds).toContain(sceneId.replace("scene-", "p-"));
    if (location === "地下室") expect(evidenceIds).toEqual(expect.arrayContaining(["p-7", "p-8"]));
    else { await engine.continue(); await idle(); }
  }
  expect(arrivals).toHaveLength(1);
});

it("keeps the solo relocation when the one automatic arrival reply fails and resumes from it", async () => {
  const f = await table();
  const location = "市政档案处";
  const quote = `我现在去${location}。`;
  const declarationId = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room,
    payload: { message: quote, format: "plain" } });
  const eventId = (await f.events()).find(event => event.causedByCommandId === declarationId)!.eventId;
  const drafts: SoloKeeperTurnRequest[] = [];
  const engine = new SoloKeeperEngine({ host: f.host, repository: f.repository, module: scenario, provider: "codex", model: "",
    runTurn: async request => {
      drafts.push(structuredClone(request));
      if (drafts.length === 1) return { narration: "", operations: [{ kind: "viewpoint", location, tableSeatIds: [f.companionSeat],
        basis: [{ tableSeatId: f.companionSeat, eventId, quote }] }] };
      expect(request.context.world.viewpoint?.locationsBySeat[f.companion.seatId]).toBe(location);
      expect(request.context.world.pendingArrivals).toEqual([{ location, tableSeatIds: [f.companionSeat] }]);
      return { narration: "", operations: [{ kind: "observe", location: drafts.length === 2 ? "同桌" : location, text: "管理员把登记簿递过来。" }] };
    },
  });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
  expect(drafts).toHaveLength(2);
  expect(tableLocation(f.host.authorityWorld, f.companion.seatId)).toBe(location);
  await engine.continue();
  await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  expect(drafts).toHaveLength(3);
  const events = await f.events();
  expect(events.filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint")).toHaveLength(1);
  expect(events.filter(event => event.type === "chat.message" && event.sender.gameRole === "keeper")).toMatchObject([
    { perceivedAt: location, payload: { message: "管理员把登记簿递过来。" } },
  ]);
});

it.each([
  ["我跑向图书馆", "图书馆"],
  ["我走向图书馆。", "图书馆"],
  ["我向图书馆走去。", "图书馆"],
  ["我去图书馆。", "图书馆"],
  ["我看向街角后跑向图书馆。", "图书馆"],
  ["我提到旧案后走向图书馆。", "图书馆"],
  ["我快步跑向图书馆", "图书馆"],
  ["我毫不犹豫地跑向图书馆", "图书馆"],
  ["我没命地跑向图书馆", "图书馆"],
  ["我特别快地跑向图书馆", "图书馆"],
  ["我特别快跑向图书馆", "图书馆"],
  ["我未雨绸缪地走向图书馆", "图书馆"],
  ["我走进老宅", "老宅"],
  ["我冲去警局", "警局"],
  ["去市政厅查档案", "市政厅"],
])("accepts natural own-seat movement: %s", async (message, location) => {
  const f = await table();
  const commandId = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room,
    payload: { message, format: "plain" } });
  const eventId = (await f.events()).find(event => event.causedByCommandId === commandId)!.eventId;
  const [move] = await f.plan([{ kind: "viewpoint", location, tableSeatIds: [f.companionSeat],
    basis: [{ tableSeatId: f.companionSeat, eventId, quote: message }] }]);
  expect(move?.proposal.payload).toMatchObject({ action: { kind: "story.viewpoint", location, tableSeatIds: [f.companionSeat] } });
});

it.each([
  "我不会独自去图书馆。", "我不能独自去图书馆。", "我不想独自去图书馆。",
  "我不打算独自去图书馆。", "我没打算独自去图书馆。", "我未曾独自去图书馆。",
  "我并未独自去图书馆。", "我没有独自去图书馆。", "我不要独自去图书馆。",
  "我不用独自去图书馆。", "我不必独自去图书馆。", "我不准备独自去图书馆。",
  "我没准备独自去图书馆。", "我不会小心翼翼地跑向图书馆。",
  "我看向图书馆。", "我望向图书馆。", "我指向图书馆。", "我说到图书馆。",
  "我瞥向图书馆。", "我瞪向图书馆。", "我朝图书馆看。", "我向图书馆望。", "我说起去图书馆。", "我讨论去图书馆。",
  "我提到图书馆。", "我谈到图书馆。", "我念到图书馆。", "我想到图书馆。", "我想去图书馆。",
  "我想跑向图书馆。", "我看见他跑向图书馆。",
])("rejects modal refusals and non-locomotion toward a place: %s", async message => {
  const f = await table();
  const location = "图书馆";
  const originalLocation = tableLocation(f.host.authorityWorld, f.companion.seatId);
  const commandId = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room,
    payload: { message, format: "plain" } });
  const eventId = (await f.events()).find(event => event.causedByCommandId === commandId)!.eventId;
  // Even a clipped citation cannot discard the speaker's refusal or predicate.
  await expect(f.plan([{ kind: "viewpoint", location, tableSeatIds: [f.companionSeat],
    basis: [{ tableSeatId: f.companionSeat, eventId, quote: location }] }])).rejects.toThrow("否定");
  expect(tableLocation(f.host.authorityWorld, f.companion.seatId)).toBe(originalLocation);
});

it("requires the speaker's affirmative departure for an occupied short-name destination", async () => {
  const f = await table();
  const location = "科比特老宅";
  const declare = async (tableSeatId: string, message: string, quote = message) => {
    const id = await f.host.submitAsAiSeat(tableSeatId, { type: "chat.message", audience: room, payload: { message, format: "plain" } });
    const eventId = (await f.events()).find(event => event.causedByCommandId === id)!.eventId;
    return f.plan([{ kind: "viewpoint", location, tableSeatIds: [tableSeatId], basis: [{ tableSeatId, eventId, quote }] }]);
  };
  for (const { proposal, commandId } of await declare(f.investigatorSeat, "我去科比特老宅。")) {
    await f.host.submitAsAiSeat(f.keeperSeat, proposal, commandId);
  }
  for (const [message, quote] of [["走，去老宅看看", "走，去老宅看看"], ["我这就往老宅去", "我这就往老宅去"],
    ["我去老宅，你看看地图。", "去老宅"], ["我还是留在这里。想了想，我去老宅。", "去老宅"],
    ["我还是去老宅。", "去老宅"], ["我还是回老宅。", "回老宅"], ["那我还是先去老宅。", "去老宅"],
    ["还是去老宅。", "去老宅"], ["咱们还是去老宅。", "去老宅"], ["我去老宅，看看他留下的信。", "去老宅"],
    ["我去老宅...看看门窗。", "去老宅"], ["我去老宅……看看门窗。", "去老宅"],
    ["我去老宅。还是先去老宅。", "去老宅"], ["我去老宅. 你看过地图了吗？", "去老宅"]] as const) {
    const [move] = await declare(f.companionSeat, message, quote);
    expect(move?.proposal.payload).toMatchObject({ action: { kind: "story.viewpoint", location, tableSeatIds: [f.companionSeat] } });
  }
});

it.each(["谁去老宅？我留在这里。", "要不要去老宅", "怎么去老宅", "有人去老宅", "去不去老宅", "去老宅？",
  "我去老宅...吗？", "我去老宅..吗?", "我去老宅……吗？", "我去老宅。还是警局？", "我去老宅。可以吗？",
  "我去老宅。还是先去老宅？", "我去老宅。还是去老宅旁的警局。",
  "我去老宅行不行", "我去老宅，还是去警局", "我去报社，还是去老宅", "我去老宅合适不合适", "我去老宅的事明天再说。", "我去老宅。我先不动。",
  "我去老宅，或者去警局", "我或者去警局，去老宅", "我是去老宅还是去警局", "我去老宅。等等，我决定留下。", "我去老宅。我决定留下。",
  "我去老宅，你还是留在这里。", "我去老宅，查产权登记，看看能不能核实门牌。", "我去老宅！？",
  "我去老宅。我先留在原地。", "我去老宅。我决定原地等你。", "我去老宅。我决定等你。", "我去老宅。我决定留守。",
  "去老宅还是去警局", "我还是去老宅还是去警局", "我去老宅的事先放一放，我还是留在这里。", "我去老宅还是留在这里",
  "我去老宅。我还是留在这里。", "去老宅。我还是留在这里。", "我去老宅。先放一放。", "我去老宅。我就留下。",
  "我去老宅；或者去警局。", "我去老宅，不过我决定留下。", "我去老宅；还是去警局？", "我去老宅。我暂时原地等你。",
  "我去老宅帮房东把阁楼里那几箱旧报纸和楼下的家具都搬出来的事，已经告诉你了。",
  "我去老宅...的事，你记下了。", "我去老宅..的事，你记下了。", "我去老宅……的事，你记下了。",
  "你去老宅。", "我不去老宅。", "我看地图，怀特去老宅。", "我让怀特去老宅。",
  "我命令怀特去老宅。", "我请怀特去老宅。", "我派怀特去老宅。", "请你去老宅。",
  "我不跑向老宅。", "我没有走进老宅。", "我没去老宅。", "我并非去老宅。", "我不是去老宅。",
  "我并没有直接跑向老宅。", "我未曾走进老宅。", "我不愿意立刻快步走进老宅。",
  "我先别跑向老宅。", "我决定别走进老宅。",
  "我去老宅好不好", "我去老宅合不合适", "我去老宅是否可行", "我去老宅的事改天再说。"])(
  "rejects a non-departure to an occupied house: %s", async message => {
    const f = await table();
    const location = "科比特老宅";
    const originalLocation = tableLocation(f.host.authorityWorld, f.companion.seatId);
    await f.host.submitConfirmed({ type: "table.action", audience: room, payload: { action: {
      kind: "story.viewpoint", location, tableSeatIds: [f.investigatorSeat],
    } } });
    const commandId = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room,
      payload: { message, format: "plain" } });
    const eventId = (await f.events()).find(event => event.causedByCommandId === commandId)!.eventId;
    await expect(f.plan([{ kind: "viewpoint", location, tableSeatIds: [f.companionSeat], basis: [
      { tableSeatId: f.companionSeat, eventId, quote: "去老宅" },
    ] }])).rejects.toThrow();
    expect(tableLocation(f.host.authorityWorld, f.companion.seatId)).toBe(originalLocation);
  });

it("replays the two original live-host-10 departure quotes against the occupied house", async () => {
  const f = await table();
  const lucySeat = await f.host.createEmptyTableSeat("露西·谢");
  await f.host.assignAiSeat(lucySeat, "investigator", "露西·谢");
  const say = async (seat: string, message: string) => {
    const command = await f.host.submitAsAiSeat(seat, { type: "chat.message", audience: room, payload: { message, format: "plain" } });
    return (await f.events()).find(event => event.causedByCommandId === command)!;
  };
  const edward = await say(f.companionSeat, "我揣好钥匙，从桌边起身。\n露西，劳驾让我看一眼你抄的门牌号。我这就往老宅去。");
  const lucy = await say(lucySeat, "我翻开记者本，指着刚抄下的门牌号，把本子转向怀特。\n喏，怀特，就这行。我跟你过去。");
  const tony = await say(f.investigatorSeat, "我沿街往科比特老宅去。");
  const location = "科比特老宅";
  const move = (tableSeatId: string, eventId: string, quote: string) => ({
    kind: "viewpoint" as const, location, tableSeatIds: [tableSeatId], basis: [{ tableSeatId, eventId, quote }],
  });
  for (const { proposal, commandId } of await f.plan([move(f.investigatorSeat, tony.eventId, "我沿街往科比特老宅去。")])) {
    await f.host.submitAsAiSeat(f.keeperSeat, proposal, commandId);
  }
  const lead = move(f.companionSeat, edward.eventId, "我这就往老宅去。");
  const follow = move(lucySeat, lucy.eventId, "我跟你过去。");
  await expect(f.plan([follow])).rejects.toThrow("没有明确指向");
  const actions = await f.plan([lead, follow]);
  expect(actions.map(action => action.proposal.payload)).toEqual([
    { action: { kind: "story.viewpoint", location, tableSeatIds: [f.companionSeat], basisEventIds: [edward.eventId] } },
    { action: { kind: "story.viewpoint", location, tableSeatIds: [lucySeat], basisEventIds: [lucy.eventId] } },
  ]);
  for (const { proposal, commandId } of actions) await f.host.submitAsAiSeat(f.keeperSeat, proposal, commandId);
  expect([...f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.values()]).toEqual([location, location, location]);
});

it("delivers a local Keeper prompt to a waiting investigator and reads their action in the same bounded round", async () => {
  const f = await table();
  const location = "科比特老宅";
  const prompt = "托尼，门窗框的状况暂时无法确认。你要留在门前等带钥匙的怀特，还是先沿屋外走一圈？";
  const advanceCalls: SoloKeeperTurnRequest[] = [];
  const investigatorCalls: TableInvestigatorRequest["context"][] = [];
  const actionCalls: SoloKeeperTurnRequest[] = [];
  let continuing = false;
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
    allAiRounds: true, turnTaking: "keeper-handoff",
    runInvestigator: async ({ context }) => {
      const tony = context.actor.seatId === f.actor.seatId;
      const declaration = tony ? "我往科比特老宅去，查看门窗。" : "我留在这儿等诺特答复。";
      if (!continuing) return declaration;
      investigatorCalls.push(context);
      if (context.turnHandoff?.resumption) return "我沿老宅外墙绕一圈。";
      const basis = context.turnHandoff!.visibleBasis.find(item => item.text === declaration)!;
      return { message: "", sleep: { plan: "等守秘人回复", basis: { eventId: basis.eventId, quote: declaration } } };
    },
    runKeeper: async request => {
      const beat = request.context.world.allAiBeat!;
      if (beat.kind === "opening") return { narration: "", operations: [{ kind: "showScene", sceneId: openingSceneId, text: "诺特等在咖啡馆。" }] };
      if (beat.kind === "advance") {
        advanceCalls.push(structuredClone(request));
        if (!request.context.correction) return { narration: prompt, operations: [] };
        return { narration: "", operations: [{ kind: "observe", location, text: prompt }] };
      }
      actionCalls.push(structuredClone(request));
      if (continuing) return { narration: "", operations: [{ kind: "observe", location, text: "外墙一直延伸到街角。" }] };
      const source = request.context.recentPublicEvents.find(event => event.type === "chat.message" && event.sender.seatId === f.actor.seatId)!;
      return { narration: "", operations: [
        { kind: "viewpoint", location, tableSeatIds: [f.investigatorSeat], basis: [
          { tableSeatId: f.investigatorSeat, eventId: source.eventId, quote: "我往科比特老宅去，查看门窗。" },
        ] },
        { kind: "observe", location, text: "你已走到老宅门前。" },
        { kind: "observe", location: "同桌", text: "诺特端起咖啡。" },
      ] };
    },
  });
  cleanup.push(() => engine.dispose());
  const idle = () => vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
  await engine.start();
  await idle();
  continuing = true;
  const baseline = f.host.authorityWorld.lastSequence;
  await engine.continue();
  await idle();
  expect(advanceCalls).toHaveLength(2);
  expect(advanceCalls[1]?.context.correction?.reason).toContain("分处不同地点");
  expect(investigatorCalls.filter(context => context.turnHandoff?.resumption).map(context => context.actor.seatId)).toEqual([f.actor.seatId]);
  expect(investigatorCalls.at(-1)?.messages.map(message => message.text)).toContain(prompt);
  const events = (await f.events()).filter(event => event.sequence > baseline);
  expect(events.map(event => event.type === "chat.message" ? event.payload.message : event.type))
    .toEqual([prompt, "我沿老宅外墙绕一圈。", "外墙一直延伸到街角。"]);
  expect(events[0]?.perceivedAt).toBe(location);
  expect(actionCalls.at(-1)?.context.world.allAiBeat?.eventIds).toEqual([events[1]?.eventId]);
});

const liveEdwardQuote = "我把手从钥匙旁收回，抬眼等诺特先生回答。\n诺特先生，您带了这次委托的书面授权吗？若是带了，请让我先看一眼。";
const liveEdwardReply = { spokenText: "", sleep: { plan: "等诺特先生答复是否带了书面委托。有的话，我先过目。",
  basis: { eventId: "d77eaa2b-b8cc-4c92-97f8-b457b1575eea", quote: liveEdwardQuote } } };

it.each(["corrected citation", "sidecar correction", "pass", "exhausted", "provider failure"])(
  "handles the live-host-08 investigator reply through Keeper readback (%s)", async outcome => {
    const f = await table();
    const lucySeat = await f.host.createEmptyTableSeat("露西");
    await f.host.assignAiSeat(lucySeat, "investigator", "露西");
    await f.host.submitAsAiSeat(lucySeat, { type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: lucySeat,
      character: { ...miniInvestigator, id: "lucy", name: "露西", ownerPeerId: f.host.getAiSeat(lucySeat)!.seatId } } });
    const keeperReply = "诺特把写着地址的纸条转向露西，让她照着抄。他把二十美元预付款放在钥匙旁。纸条上的具体街名和门牌号无法核实，你们可以凭这张纸条找到房子。";
    const oldDeclaration = await f.host.submitAsAiSeat(f.companionSeat, { type: "chat.message", audience: room,
      payload: { message: liveEdwardQuote, format: "plain" } });
    const declaration = (await f.events()).find(event => event.causedByCommandId === oldDeclaration)!;
    await f.host.submitAsAiSeat(f.keeperSeat, { type: "chat.message", audience: room, payload: { message: keeperReply, format: "plain" } });
    const readbacks: string[][] = [];
    const retries: { id: string; reason?: string }[] = [];
    const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: v2Module, provider: "codex", model: "",
      allAiRounds: true, turnTaking: "keeper-handoff",
      runKeeper: async request => {
        const beat = request.context.world.allAiBeat!;
        if (beat.kind === "opening") return { narration: "", operations: [{ kind: "showScene", sceneId: openingSceneId, text: "诺特在咖啡馆等候。" }] };
        readbacks.push(beat.eventIds);
        return { narration: "诺特说他会查一下租客的姓名。", operations: [] };
      },
      runInvestigator: (request, signal) => draftTableInvestigatorTurn(request, signal, { native: false, runWeb: async (_route, payload) => {
        const envelope = { request_id: request.requestId, protocol_version: "1.0" };
        const result = (reply: unknown) => [{ ...envelope, type: "result", result: { reply } }];
        if (request.context.actor.seatId !== f.companion.seatId) return result(request.context.actor.seatId === f.actor.seatId
          ? { spokenText: "我听着。", stageDirection: " ", emotion: "", decision: "" }
          : { spokenText: "", stageDirection: "我在记者本上抄下地址。", emotion: null });
        const view = JSON.parse((payload.pins as { content: string }[])[0]!.content);
        retries.push({ id: request.requestId, reason: view.replyCorrection?.reason });
        expect(view.turnHandoff.visibleBasis).toContainEqual({ eventId: declaration.eventId, text: liveEdwardQuote });
        expect(view.turnHandoff.visibleBasis).not.toContainEqual(expect.objectContaining({ eventId: liveEdwardReply.sleep.basis.eventId }));
        if (outcome === "provider failure") return [{ ...envelope, type: "error", error: { code: "CODEX_NOT_AUTHENTICATED", retryable: false } }];
        if (!request.correction && outcome === "sidecar correction") return [{ ...envelope, type: "error", error: {
          code: "INVESTIGATOR_REPLY_SLEEP_BASIS_EVENT_ID_NOT_VISIBLE", message: "NPC 回复生成失败，未发布替代内容", retryable: true } }];
        if (!request.correction || outcome === "exhausted") return result(liveEdwardReply);
        if (outcome === "pass") return result({ spokenText: " ", stageDirection: "", emotion: "等诺特答复", decision: "pass" });
        return result({ ...liveEdwardReply, sleep: { ...liveEdwardReply.sleep, basis: { ...liveEdwardReply.sleep.basis, eventId: declaration.eventId } } });
      } }),
    });
    cleanup.push(() => engine.dispose());
    await engine.start();
    if (outcome === "provider failure") {
      await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "error", error: expect.stringContaining("CODEX_NOT_AUTHENTICATED") }));
      expect(retries).toHaveLength(1);
      expect(readbacks).toHaveLength(0);
      return;
    }
    await vi.waitFor(() => expect(engine.snapshot).toMatchObject({ status: "idle", pendingCount: 0 }));
    expect(retries).toHaveLength(2);
    expect(retries[0]!.reason).toBeUndefined();
    expect(retries[1]!.id).not.toBe(retries[0]!.id);
    expect(retries[1]!.reason).toContain(outcome === "sidecar correction" ? "sleep.basis.eventId is absent from visibleBasis" : "sleep.basis");
    const events = await f.events();
    expect(readbacks).toHaveLength(1);
    expect(readbacks[0]).toHaveLength(2);
    expect(events.filter(event => readbacks[0]!.includes(event.eventId) && event.type === "chat.message").map(event =>
      event.type === "chat.message" && event.payload.message)).toEqual(expect.arrayContaining(["我听着。", "我在记者本上抄下地址。"]));
    const journal = JSON.parse((await f.repository.getSetting(`tableAi.v1.${f.host.room.id}.${v2Module.moduleId}.${v2Module.revision}`))!);
    const waits = Object.values(journal.waiting ?? {});
    expect(waits).toEqual(["corrected citation", "sidecar correction"].includes(outcome)
      ? [expect.objectContaining({ basis: { eventId: declaration.eventId, quote: liveEdwardQuote } })] : []);
  });

it("rejects invalid weapon bindings and withholds damage on an actual malfunction, even on a successful check", async () => {
  const f = await table(10);
  for (const invalid of [{ ...f.attack, skillId: "skill-library" }, { ...f.attack, weaponInstanceId: "missing" }]) {
    await expect(f.plan([invalid])).rejects.toThrow();
  }
  const utility = await f.plan([{ kind: "check", characterId: f.character.id, skill: "力量", difficulty: "regular", reason: "用撬棍撬开木板" }]);
  expect(utility[0]!.proposal.payload).not.toHaveProperty("weaponInstanceId");
  for (const { proposal, commandId } of await f.plan([f.attack])) await f.host.submitAsAiSeat(f.keeperSeat, proposal, commandId);
  const [request] = f.host.authorityWorld.checkRequests.values();
  const damage = { kind: "weaponDamage", requestId: request!.requestId } as const;
  await expect(f.plan([damage])).rejects.toThrow();
  await f.host.rollAsAiSeat(f.investigatorSeat, { expression: "1d100", reason: f.attack.reason, checkRequestId: request!.requestId,
    target: 65, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0 });
  expect((await f.events()).filter(e => e.type === "dice.result").at(-1)?.payload.characterEffect?.weaponAttack)
    .toMatchObject({ malfunctioned: true, ammoAfter: 5 });
  await expect(f.plan([damage])).rejects.toThrow();
  expect(soloKeeperTurnOutputSchema.safeParse({ narration: "", operations: [{ ...damage, amount: 20 }] }).success).toBe(false);
});

it("binds a uniquely named attack from an older Keeper and keeps an existing player's weapon request", async () => {
  const f = await table();
  const { weaponInstanceId: _instance, skillId: _skill, ...legacy } = f.attack;
  for (const reason of [legacy.reason, "我开枪。"]) {
    for (const { proposal } of await f.plan([{ ...legacy, reason }])) expect(proposal.payload).toMatchObject({ weaponInstanceId, skillId });
  }
  for (const reason of ["检查.38 左轮的射击故障", "我没有用.38 左轮攻击怀特"]) {
    const nonAttack = await f.plan([{ ...legacy, reason }]);
    expect(nonAttack[0]!.proposal.payload).not.toHaveProperty("weaponInstanceId");
  }
  const requestId = "requested-shot";
  await f.host.submitAsAiSeat(f.investigatorSeat, { type: "check.requested", audience: room, payload: {
    requestId, characterId: f.character.id, characterName: f.character.name, skillName: legacy.skill,
    weaponInstanceId, skillId, reason: legacy.reason } });
  const approvals = await f.plan([{ ...legacy, requestId, reason: "准许这次行动。" }]);
  expect(approvals).toHaveLength(1);
  expect(approvals[0]!.proposal).toMatchObject({ type: "check.authorized", payload: { requestId, skillId, weaponInstanceId } });
});

it("binds the first damage write to the original attack target", async () => {
  const f = await table();
  const requestId = await f.fire();
  const damage = { kind: "weaponDamage", requestId } as const;
  await expect(f.plan([{ ...damage, targetCharacterId: f.character.id }])).rejects.toThrow();
  const [hit, settlement] = await f.plan([{ ...damage, targetCharacterId: f.otherCard.id }]);
  await f.host.rollAsAiSeat(f.keeperSeat, hit!.roll!, hit!.commandId);
  const write = weaponDamageCardProposal(settlement!.weaponDamageWrite!, f.host.authorityWorld, await f.events());
  await f.host.submitAsAiSeat(f.keeperSeat, write, settlement!.commandId);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(6);
});

it.each(["托尼用.38 左轮攻击怪物", "托尼用.38 左轮攻击怀特的影子", "托尼用.38 左轮阻止怪物攻击怀特"])(
  "leaves an unconfirmed investigator target to the Keeper (%s)", async reason => {
    const f = await table();
    const requestId = await f.fire(reason);
    const damage = { kind: "weaponDamage", requestId } as const;
    await expect(f.plan([{ ...damage, targetCharacterId: f.otherCard.id }])).rejects.toThrow();
    const actions = await f.plan([damage]);
    expect(actions.filter(action => action.roll)).toHaveLength(1);
    expect(actions.some(action => action.weaponDamageWrite)).toBe(false);
  });

it("rechecks the original target before resuming a legacy pending HP write", async () => {
  const f = await table();
  const requestId = await f.fire();
  const [roll, settlement] = await f.plan([{ kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id }]);
  const targetCharacterId = f.character.id;
  // Reproduce a saved die and pending write created before the target check existed.
  await f.host.rollAsAiSeat(f.keeperSeat, { ...roll!.roll!,
    reason: "武器伤害 " + JSON.stringify({ requestId, targetCharacterId }),
  }, roll!.commandId);
  const pending = { ...settlement!.weaponDamageWrite!, targetCharacterId };
  const history = await f.events();
  expect(() => weaponDamageCardProposal(pending, f.host.authorityWorld, history)).toThrow();
  expect(f.host.authorityWorld.latestCharacters.get(targetCharacterId)?.derived.hitPoints).toBe(10);
});

it.each([false, true])("allows planned damage after an NPC is renamed before the attack (resumed %s)", async resumed => {
  const f = await table();
  const npc = { schemaVersion: 2 as const, entityId: crypto.randomUUID(), revision: 1, kind: "npc" as const, name: "怀特",
    description: "更正过姓名的路人。", artifactIds: [], audience: room, data: {}, extensions: {} };
  await f.host.submitAsAiSeat(f.keeperSeat, { type: "entity.upserted", audience: room, payload: { entity: npc } });
  await f.host.submitAsAiSeat(f.keeperSeat, { type: "entity.upserted", audience: room,
    payload: { entity: { ...npc, revision: 2, name: "林恩" } } });
  const requestId = await f.fire();
  const damage = { kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id } as const;
  const [roll, pending] = await f.plan([damage]);
  expect(pending?.weaponDamageWrite?.targetCharacterId).toBe(f.otherCard.id);
  await f.host.rollAsAiSeat(f.keeperSeat, roll!.roll!, roll!.commandId);
  const writes = resumed ? await f.plan([damage]) : [pending!];
  expect(writes).toHaveLength(1);
  expect(writes[0]!.roll).toBeUndefined();
  const update = weaponDamageCardProposal(writes[0]!.weaponDamageWrite!, f.host.authorityWorld, await f.events(), scenario);
  await f.host.submitAsAiSeat(f.keeperSeat, update, writes[0]!.commandId);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(6);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events(), scenario)).toContainEqual(expect.objectContaining({
    requestId, targetCharacterId: f.otherCard.id, status: "applied", before: 10, after: 6,
  }));
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
});

it.each([
  { name: "托尼", self: true, moduleOnly: false },
  { name: "怀特", self: false, moduleOnly: false },
  { name: "托尼", self: true, moduleOnly: true },
  { name: "怀特", self: false, moduleOnly: true },
])("never automatically deducts investigator HP when NPC $name shares the named attack target (module-only $moduleOnly)", async ({ name, self, moduleOnly }) => {
  const module: ModulePackageV1 = { ...scenario, npcs: moduleOnly ? [{ id: "same-name-npc", name,
    description: "同名的路人。", sourceRefs: [], role: "", motivation: "", traits: [] }] : [] };
  const f = await table(100, module);
  if (!moduleOnly) await f.host.submitAsAiSeat(f.keeperSeat, { type: "entity.upserted", audience: room, payload: { entity: {
    schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "npc", name,
    description: "同名的路人。", artifactIds: [], audience: room, data: {}, extensions: {},
  } } });
  const targetCharacterId = self ? f.character.id : f.otherCard.id;
  const requestId = await f.fire(`我攻击${name}`);
  const damage = { kind: "weaponDamage", requestId } as const;
  await expect(f.plan([{ ...damage, targetCharacterId }])).rejects.toThrow();
  const manual = await f.plan([damage]);
  expect(manual.filter(action => action.roll)).toHaveLength(1);
  expect(manual.some(action => action.weaponDamageWrite)).toBe(false);
  for (const action of manual) {
    if (action.roll) await f.host.rollAsAiSeat(f.keeperSeat, action.roll, action.commandId);
    else await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  }
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events())).toContainEqual(expect.objectContaining({
    requestId, status: "manual", amount: 4,
  }));
});

it.each([
  { name: "托尼", self: true },
  { name: "怀特", self: false },
])("rejects a legacy resumed HP write when NPC $name shares the named attack target", async ({ name, self }) => {
  const f = await table();
  await f.host.submitAsAiSeat(f.keeperSeat, { type: "entity.upserted", audience: room, payload: { entity: {
    schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "npc", name,
    description: "同名的路人。", artifactIds: [], audience: room, data: {}, extensions: {},
  } } });
  const targetCharacterId = self ? f.character.id : f.otherCard.id;
  const requestId = await f.fire(`我攻击${name}`);
  const [damage] = await f.plan([{ kind: "weaponDamage", requestId }]);
  const attack = (await f.events()).find(event => event.type === "dice.result" && event.payload.checkRequestId === requestId)!;
  // Reproduce an older journal which bound the real damage die to the colliding investigator name.
  await f.host.rollAsAiSeat(f.keeperSeat, { ...damage!.roll!,
    reason: "武器伤害 " + JSON.stringify({ requestId, targetCharacterId }),
  }, damage!.commandId);
  const pending = { requestId, targetCharacterId, attackRollEventId: attack.eventId,
    rollCommandId: damage!.commandId, expression: damage!.roll!.expression };
  const history = await f.events();
  expect(() => weaponDamageCardProposal(pending, f.host.authorityWorld, history)).toThrow();
  await expect(f.plan([{ kind: "weaponDamage", requestId, targetCharacterId }])).rejects.toThrow();
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
});

it.each(["托尼", "怀特"])("rejects a shared legacy HP journal when module-only NPC %s collides with the target", async name => {
  const module: ModulePackageV1 = { ...scenario, npcs: [{ id: "unpublished-npc", name,
    description: "模组里尚未出场的路人。", sourceRefs: [], role: "", motivation: "", traits: [] }] };
  const f = await table(100, module);
  const targetCharacterId = name === "托尼" ? f.character.id : f.otherCard.id;
  const requestId = await f.fire(`我攻击${name}`);
  const [damage] = await f.plan([{ kind: "weaponDamage", requestId }]);
  const attack = (await f.events()).find(event => event.type === "dice.result" && event.payload.checkRequestId === requestId)!;
  await f.host.rollAsAiSeat(f.keeperSeat, { ...damage!.roll!,
    reason: "武器伤害 " + JSON.stringify({ requestId, targetCharacterId }),
  }, damage!.commandId);
  const write = { requestId, targetCharacterId, attackRollEventId: attack.eventId,
    rollCommandId: damage!.commandId, expression: damage!.roll!.expression };
  const baseline = f.host.authorityWorld.lastSequence;
  await f.repository.setSetting(`tableAi.v1.${f.host.room.id}.${module.moduleId}.${module.revision}`, JSON.stringify({
    version: 1, paused: false, watermark: baseline, completed: false, turns: [{ tableSeatId: f.keeperSeat,
      assignmentId: f.host.getAiSeat(f.keeperSeat)!.extensions.tableAiAssignmentId, role: "keeper", phase: "applying",
      requestId: crypto.randomUUID(), trigger: { id: "legacy-hp", kind: "continue" }, baseline,
      actions: [{ kind: "event", commandId: crypto.randomUUID(), weaponDamageWrite: write,
        proposal: { type: "chat.message", audience: room, payload: { message: "旧伤害写卡", format: "plain" } } }],
    }],
  }));
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module, provider: "codex", model: "",
    allAiRounds: false, runKeeper: async () => ({ narration: "", operations: [] }), runInvestigator: async () => "我等候。" });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
  expect(engine.snapshot.error).toMatch(/自动 HP 结算|目标确认/);
  expect([...f.host.authorityWorld.entities.values()].some(entity => entity.kind === "npc")).toBe(false);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.lastSequence).toBe(baseline);
});

it("recovers a proofless legacy named-target HP write using the supplied current module", async () => {
  const f = await table();
  const requestId = await f.fire();
  const [damage] = await f.plan([{ kind: "weaponDamage", requestId }]);
  const attack = (await f.events()).find(event => event.type === "dice.result" && event.payload.checkRequestId === requestId)!;
  const targetCharacterId = f.otherCard.id;
  await f.host.rollAsAiSeat(f.keeperSeat, { ...damage!.roll!,
    reason: "武器伤害 " + JSON.stringify({ requestId, targetCharacterId }),
  }, damage!.commandId);
  const pending = { requestId, targetCharacterId, attackRollEventId: attack.eventId,
    rollCommandId: damage!.commandId, expression: damage!.roll!.expression };
  const update = weaponDamageCardProposal(pending, f.host.authorityWorld, await f.events(), scenario);
  await f.host.submitAsAiSeat(f.keeperSeat, update);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(6);
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events())).toContainEqual(expect.objectContaining({
    requestId, status: "applied", targetCharacterId, amount: 4,
  }));
});

it.each([
  { duplicateName: false, target: "attacker" },
  { duplicateName: true, target: "attacker" },
  { duplicateName: true, target: "companion" },
] as const)("withholds initial named-target HP writes for $target (duplicate investigator name $duplicateName)", async ({ duplicateName, target }) => {
  const f = await table();
  if (duplicateName) await f.host.submitAsAiSeat(f.companionSeat, { type: "character.updated", audience: room,
    payload: { character: { ...f.otherCard, name: f.character.name } } });
  const requestId = await f.fire("我攻击托尼");
  const targetCharacterId = target === "attacker" ? f.character.id : f.otherCard.id;
  await expect(f.plan([{ kind: "weaponDamage", requestId, targetCharacterId }])).rejects.toThrow();
  const manual = await f.plan([{ kind: "weaponDamage", requestId }]);
  expect(manual.filter(action => action.roll)).toHaveLength(1);
  expect(manual.some(action => action.weaponDamageWrite)).toBe(false);
  for (const action of manual) {
    if (action.roll) await f.host.rollAsAiSeat(f.keeperSeat, action.roll, action.commandId);
    else await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  }
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events())).toContainEqual(expect.objectContaining({
    requestId, status: "manual", amount: 4,
  }));
});

it.each([
  { duplicateName: false, target: "attacker" },
  { duplicateName: true, target: "attacker" },
  { duplicateName: true, target: "companion" },
] as const)("rejects legacy named-target HP journals for $target (duplicate investigator name $duplicateName)", async ({ duplicateName, target }) => {
  const f = await table();
  if (duplicateName) await f.host.submitAsAiSeat(f.companionSeat, { type: "character.updated", audience: room,
    payload: { character: { ...f.otherCard, name: f.character.name } } });
  const requestId = await f.fire("我攻击托尼");
  const [damage] = await f.plan([{ kind: "weaponDamage", requestId }]);
  const attack = (await f.events()).find(event => event.type === "dice.result" && event.payload.checkRequestId === requestId)!;
  const targetCharacterId = target === "attacker" ? f.character.id : f.otherCard.id;
  // Reproduce an old saved die and pending write which guessed a same-named investigator.
  await f.host.rollAsAiSeat(f.keeperSeat, { ...damage!.roll!,
    reason: "武器伤害 " + JSON.stringify({ requestId, targetCharacterId }),
  }, damage!.commandId);
  const write = { requestId, targetCharacterId, attackRollEventId: attack.eventId,
    rollCommandId: damage!.commandId, expression: damage!.roll!.expression };
  const history = await f.events();
  expect(() => weaponDamageCardProposal(write, f.host.authorityWorld, history, scenario)).toThrow();
  const baseline = f.host.authorityWorld.lastSequence;
  await f.repository.setSetting(`tableAi.v1.${f.host.room.id}.${scenario.moduleId}.${scenario.revision}`, JSON.stringify({
    version: 1, paused: false, watermark: baseline, completed: false, turns: [{ tableSeatId: f.keeperSeat,
      assignmentId: f.host.getAiSeat(f.keeperSeat)!.extensions.tableAiAssignmentId, role: "keeper", phase: "applying",
      requestId: crypto.randomUUID(), trigger: { id: "legacy-same-name-hp", kind: "continue" }, baseline,
      actions: [{ kind: "event", commandId: crypto.randomUUID(), weaponDamageWrite: write,
        proposal: { type: "chat.message", audience: room, payload: { message: "旧伤害写卡", format: "plain" } } }],
    }],
  }));
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: scenario, provider: "codex", model: "",
    allAiRounds: false, runKeeper: async () => ({ narration: "", operations: [] }), runInvestigator: async () => "我等待。" });
  cleanup.push(() => engine.dispose());
  await engine.start();
  await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
  expect(engine.snapshot.error).toMatch(/自动 HP 结算|目标确认/);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.lastSequence).toBe(baseline);
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
});

it.each([
  ["托尼用.38 左轮攻击自己", false],
  ["我攻击自己", true], ["我攻击本人", true], ["我攻击自身", true],
  ["I attack myself", true], ["I attack self", true],
] as const)("allows an explicit reflexive attack %s (duplicate name %s)", async (reason, duplicateName) => {
  const f = await table();
  if (duplicateName) await f.host.submitAsAiSeat(f.companionSeat, { type: "character.updated", audience: room,
    payload: { character: { ...f.otherCard, name: f.character.name } } });
  await f.host.submitAsAiSeat(f.keeperSeat, { type: "entity.upserted", audience: room, payload: { entity: {
    schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "npc", name: f.character.name,
    description: "同名的路人。", artifactIds: [], audience: room, data: {}, extensions: {},
  } } });
  const requestId = await f.fire(reason);
  const [roll, damage] = await f.plan([{ kind: "weaponDamage", requestId, targetCharacterId: f.character.id }]);
  expect(damage?.weaponDamageWrite?.targetCharacterId).toBe(f.character.id);
  await f.host.rollAsAiSeat(f.keeperSeat, roll!.roll!, roll!.commandId);
  const update = weaponDamageCardProposal(damage!.weaponDamageWrite!, f.host.authorityWorld, await f.events());
  await f.host.submitAsAiSeat(f.keeperSeat, update, damage!.commandId);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(6);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
});

it.each(["before", "after"] as const)("rejects a pending HP write when another investigator takes the target's name %s the damage die", async timing => {
  const f = await table();
  const requestId = await f.fire();
  const damage = { kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id } as const;
  const [roll, pending] = await f.plan([damage]);
  const rollDamage = () => f.host.rollAsAiSeat(f.keeperSeat, roll!.roll!, roll!.commandId);
  if (timing === "after") await rollDamage();
  const attacker = f.host.authorityWorld.latestCharacters.get(f.character.id)!;
  await f.host.submitAsAiSeat(f.investigatorSeat, { type: "character.updated", audience: room,
    payload: { character: { ...attacker, name: "怀特" } } });
  expect([...f.host.authorityWorld.latestCharacters.values()].filter(card => card.name === "怀特")).toHaveLength(2);
  await expect(f.plan([damage])).rejects.toThrow(/自动 HP 结算/);
  if (timing === "before") await rollDamage();
  const history = await f.events();
  expect(() => weaponDamageCardProposal(pending!.weaponDamageWrite!, f.host.authorityWorld, history, scenario)).toThrow(/自动 HP 结算/);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.hitPoints).toBe(10);
  expect(f.host.authorityWorld.latestCharacters.get(f.otherCard.id)?.derived.hitPoints).toBe(10);
  expect(history.filter(event => event.type === "dice.result")).toHaveLength(2);
});

it("recovers an interrupted target HP write from the original damage die without rolling or deducting twice", async () => {
  const f = await table();
  const requestId = await f.fire();
  const damage = { kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id } as const;
  const [roll] = await f.plan([damage]);
  await f.host.rollAsAiSeat(f.keeperSeat, roll!.roll!, roll!.commandId);
  await expect(f.plan([{ ...damage, targetCharacterId: f.character.id }])).rejects.toThrow();
  const recovered = await f.plan([damage]);
  expect(recovered).toHaveLength(1);
  expect(recovered[0]!.roll).toBeUndefined();
  const update = weaponDamageCardProposal(recovered[0]!.weaponDamageWrite!, f.host.authorityWorld, await f.events());
  await f.host.submitAsAiSeat(f.keeperSeat, update, recovered[0]!.commandId);
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events())).toContainEqual(expect.objectContaining({
    requestId, status: "applied", targetCharacterId: f.otherCard.id, amount: 4, before: 10, after: 6 }));
  await expect(f.plan([damage])).rejects.toThrow();
  expect((await f.events()).filter(event => event.type === "dice.result")).toHaveLength(2);
});

it("rolls manual damage once for targets without room character HP and never writes the attacker's HP", async () => {
  const f = await table();
  const op = { kind: "weaponDamage", requestId: await f.fire() } as const;
  for (const action of await f.plan([op])) {
    if (action.roll) await f.host.rollAsAiSeat(f.keeperSeat, action.roll, action.commandId);
    else await f.host.submitAsAiSeat(f.keeperSeat, action.proposal, action.commandId);
  }
  expect(keeperWeaponDamageReceipts(f.host.authorityWorld, await f.events())).toContainEqual(expect.objectContaining({
    requestId: op.requestId, amount: 4, status: "manual" }));
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)!.derived.hitPoints).toBe(10);
  await expect(f.plan([op])).rejects.toThrow();
});

it("requires a specific instance for same-named weapons, and uses the real sheet at the time of the attack", async () => {
  const f = await table();
  const twin = writeChargenExtension(f.character, extension => ({ ...extension,
    weapons: [...extension.weapons!, { ...extension.weapons![0]!, instanceId: "second-revolver" }] }));
  await f.host.submitAsAiSeat(f.investigatorSeat, { type: "character.updated", audience: room, payload: { character: twin } });
  const { weaponInstanceId: _instance, skillId: _skill, ...legacy } = f.attack;
  await expect(f.plan([legacy])).rejects.toThrow(/weaponInstanceId/);
  const requestId = await f.fire();
  const changed = writeChargenExtension(f.host.authorityWorld.latestCharacters.get(f.character.id)!, extension => ({
    ...extension, weapons: extension.weapons!.map(item => item.instanceId === weaponInstanceId
      ? { ...item, snapshot: { ...item.snapshot, damage: "2D10" } } : item),
  }));
  await f.host.submitAsAiSeat(f.investigatorSeat, { type: "character.updated", audience: room, payload: { character: changed } });
  await expect(f.plan([{ kind: "weaponDamage", requestId, targetCharacterId: f.otherCard.id }])).rejects.toThrow();
  expect((await f.events()).filter(e => e.type === "dice.result")).toHaveLength(1);
});
