import { describe, expect, it } from "vitest";
import {
  HostEventSequencerV2, createClueDeliveryV2, createPregenSecretNoticeV2, createPublicPregenDirectoryV2,
  createPublicSessionZeroBriefV2, createRoomCommandV2, createStagePresenceV2, deriveRoomWorldStateFromViewsV2,
  deriveRoomWorldStateV2, encodeLegacyChargenViewV2, exportEventsV2ToMarkdown, normalizeLegacyChargenViewV2,
  peerMessageSchema, projectRoomEventFromWorldV2, projectRoomEventV2, projectRoomViewsForSeatV2,
  publicEntityProfileKeyV2, roomEventV2Schema, slice1CompatibilityReasonV2, stageContentsV2, stagePresentationV2,
  type AssetDescriptorV1, type AudienceTargetV2, type RoomEntityV2, type RoomEventProposalV2,
  type RoomEventV2, type SeatV2,
} from "../src";
import { CHARACTER } from "./fixtures";

const room = { kind: "room" } as const;
const seat = (seatId: string, role: SeatV2["role"] = "player"): SeatV2 =>
  ({ seatId, role, displayName: seatId, extensions: {} });
const creator = seat("creator", "host");
const kp = seat("keeper");
const coKp = seat("co-keeper");
const alice = seat("alice");
const bob = seat("bob");
const service = seat("system:table", "host");
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const picture: AssetDescriptorV1 = {
  schemaVersion: 1, assetId: "sha256:" + "a".repeat(64), mediaType: "image/png", byteLength: 500,
};

function mount(moduleId = "house", revision = 1): RoomEventProposalV2 {
  const pregens = Array.from({ length: 6 }, (_, i) => ({
    id: "card" + i, name: "角色" + i, occupation: "店主", initialItemIds: [], publicBackstory: "租住在这里",
    characteristics: { str: 70 }, skills: { 侦查: 55 }, secretHook: "各自的秘密" + i, anchors: [],
  }));
  return { type: "module.switched", audience: room, payload: {
    moduleId, revision, title: "旧宅", pregenDirectory: createPublicPregenDirectoryV2(pregens),
    sessionZeroBrief: createPublicSessionZeroBriefV2({ eraSetting: "1920", publicPitch: "出租房失窃",
      contentWarnings: ["封闭空间"], kpPacingNotes: ["剧透"], charCreationRules: { pointBuyBudget: 460 },
      investigatorHooks: [{ id: "friend", title: "朋友", summary: "受邀前来" }] }),
  } };
}

function table() {
  let sequence = 0;
  const log = new HostEventSequencerV2("room", { createEventId: () => id(++sequence) });
  let n = 10_000;
  const command = (sender: SeatV2, proposal: RoomEventProposalV2, key = id(++n)) =>
    createRoomCommandV2(log.roomId, sender, proposal, key);
  const send = (sender: SeatV2, proposal: RoomEventProposalV2, key?: string) =>
    log.commitCommand(command(sender, proposal, key), sender).event;
  const role = (member: SeatV2, gameRole: "keeper" | "investigator") => send(member, {
    type: "table.member.updated", audience: room, payload: { seatId: member.seatId, gameRole },
  });
  send(creator, { type: "table.opened", audience: room, payload: {} });
  for (const member of [creator, kp, coKp, alice, bob]) {
    send(creator, { type: "table.member.joined", audience: room, payload: {
      seatId: member.seatId, displayName: member.displayName, gameRole: "unassigned",
    } });
    role(member, member === kp || member === coKp ? "keeper" : "investigator");
  }
  const mounted = send(creator, mount());
  const focus = (sceneEntityId: string) => send(kp, { type: "scene.focused", audience: room, payload: { sceneEntityId } });
  const publish = (entityId: string, kind: "npc" | "location", artifactIds: string[] = []) => {
    const entity: RoomEntityV2 = { schemaVersion: 2, entityId, kind, revision: 1, name: entityId,
      description: "已揭示 " + entityId, artifactIds, audience: room, extensions: {},
      data: { sourceRef: { moduleId: "house", revision: 1, kind, id: "source-" + entityId } } };
    send(kp, { type: "entity.upserted", audience: room, payload: { entity } });
    return entity;
  };
  const expand = (target: AudienceTargetV2) => send(kp, {
    type: "audience.expanded", audience: room, payload: { target, audience: room },
  });
  const restored = () => new HostEventSequencerV2(log.roomId, { initialEvents: JSON.parse(JSON.stringify(log.eventsAfter(0))) });
  return { log, mounted, send, command, role, publish, focus, expand, restored };
}

function claim(pregenId = "card0", moduleRevision = 1): RoomEventProposalV2 {
  return { type: "chat.message", audience: room, payload: { message: "认领预设卡", format: "plain",
    pregenClaim: { moduleId: "house", moduleRevision, pregenId } } };
}

function release(event: RoomEventV2): RoomEventProposalV2 {
  return { type: "system.notice", audience: room, payload: { message: "KP 解除认领", level: "info",
    pregenRelease: { claimEventId: event.eventId, claimantSeatId: event.sender.seatId } } };
}

describe("入场卷宗与权威认领", () => {
  it("只发布六张公开身份牌和入场白名单，旧端元数据也不能夹带私密字段", () => {
    const { log, mounted, command } = table();
    const view = projectRoomEventFromWorldV2(log.world, mounted, alice);
    const legacy = encodeLegacyChargenViewV2(view);
    expect(JSON.stringify([view, legacy])).not.toMatch(/secretHook|anchors|各自的秘密|kpPacingNotes|剧透/u);
    expect(normalizeLegacyChargenViewV2(legacy)).toEqual(view);
    const { activeModule } = deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0));
    expect(activeModule?.pregenDirectory).toHaveLength(6);
    expect(activeModule?.sessionZeroBrief).toMatchObject({ eraSetting: "1920", charCreationRules: { pointBuyBudget: 460 } });
    for (const sessionZeroBrief of [{ kpPacingNotes: ["剧透"] }, { secretHook: "秘密" }, { anchors: [] },
      { investigatorHooks: [{ id: "a", title: "a", summary: "a", anchors: [] }] }]) {
      const payload = { ...activeModule, sessionZeroBrief };
      expect(roomEventV2Schema.safeParse({ ...mounted, payload }).success).toBe(false);
      const cmd = command(kp, mount());
      expect(peerMessageSchema.safeParse({ kind: "v2.command", command: { ...cmd,
        proposal: { type: "module.switched", audience: room, payload } } }).success).toBe(false);
    }
  });

  it("两人同时预检后只有一人可提交，重试幂等，换卡必须经其他 KP 公开解除", () => {
    const { log, command, send, role, restored } = table();
    const first = command(alice, claim()), rival = command(bob, claim());
    expect(log.preflightCommand(first, alice).duplicate).toBe(false);
    expect(log.preflightCommand(rival, bob).duplicate).toBe(false);
    const won = log.commitCommand(first, alice).event;
    expect(log.commitCommand(first, alice)).toEqual({ duplicate: true, event: won });
    expect(() => log.commitCommand(rival, bob)).toThrow(/其他调查员/);
    expect(() => send(alice, claim("card1"))).toThrow(/解除/);
    expect(() => send(bob, claim("card2", 2))).toThrow(/修订/);
    expect(restored().world.claimedPregenIdsBySeat.get("alice")).toBe("card0");
    expect(() => send(bob, release(won))).toThrow();
    role(alice, "keeper");
    expect(() => send(alice, release(won))).toThrow(/另一位 KP/);
    role(alice, "investigator");
    send(kp, release(won));
    send(bob, claim());
    send(alice, claim("card1"));
    expect(() => send(kp, release(won))).toThrow(/已变更/);
    expect([...restored().world.claimedPregenIdsBySeat]).toEqual([["bob", "card0"], ["alice", "card1"]]);
  });

  it("解除与解绑同一事件生效，回放保留历史卡，另一位成员可立即认领", () => {
    const { log, send, restored } = table();
    const won = send(alice, claim());
    const cardId = `pregen:${won.eventId}`;
    const tableSeatId = "human:alice";
    send(service, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId, character: { ...CHARACTER, id: cardId, ownerPeerId: "alice" }, portrait: picture,
    } });
    const previous = log.world;
    const released = send(kp, release(won));
    send(bob, claim());
    expect(previous.tableSeats.get(tableSeatId)?.characterId).toBe(cardId);
    for (const state of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0))]) {
      expect(state.tableSeats.get(tableSeatId)).not.toHaveProperty("characterId");
      expect(state.tableSeats.get(tableSeatId)).not.toHaveProperty("portrait");
      expect(state.latestCharacters.has(cardId)).toBe(true);
      expect(state.seatEpochs.get(tableSeatId)).toBe(released.sequence);
      expect(state.characterRevisions.get(cardId)).toBe(released.sequence);
      expect([...state.claimedPregenIdsBySeat]).toEqual([["bob", "card0"]]);
    }
  });

  it("解除旧认领时保留座位上其他来源的角色卡和写入版本", () => {
    const { log, send } = table();
    const won = send(alice, claim());
    const assigned = send(alice, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: "human:alice", character: { ...CHARACTER, ownerPeerId: "alice" },
    } });
    send(kp, release(won));
    expect(log.world.tableSeats.get("human:alice")?.characterId).toBe(CHARACTER.id);
    expect(log.world.seatEpochs.get("human:alice")).toBe(assigned.sequence);
  });

  it.each([
    ["卸载", "claim"], ["换书", "claim"], ["卸载", "template"], ["换书", "template"],
  ] as const)("%s 时解绑 %s 预设卡，重挂后只绑定新的认领人", (reset, binding) => {
    const { log, send, restored } = table();
    const won = send(alice, claim());
    const cardId = binding === "claim" ? `pregen:${won.eventId}` : "card0";
    const assigned = send(service, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: "human:alice", character: { ...CHARACTER, id: cardId, ownerPeerId: "alice" }, portrait: picture,
    } });
    const personal = send(creator, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: "human:creator", character: { ...CHARACTER, ownerPeerId: "creator" }, portrait: picture,
    } });
    // 同一本书升降修订保留认领与绑卡；只有卸载或换书才解除。
    send(creator, mount("house", 2));
    send(creator, mount("house", 1));
    expect(log.world.tableSeats.get("human:alice")).toMatchObject({ characterId: cardId, portrait: picture });
    expect(log.world.seatEpochs.get("human:alice")).toBe(assigned.sequence);
    expect(log.world.claimedPregenIdsBySeat.get("alice")).toBe("card0");
    const previous = log.world;
    const cleared = send(kp, reset === "卸载"
      ? { type: "module.unmounted", audience: room, payload: {} } : mount("another"));
    for (const state of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0))]) {
      expect(state.tableSeats.get("human:alice")).not.toHaveProperty("characterId");
      expect(state.tableSeats.get("human:alice")).not.toHaveProperty("portrait");
      expect(state.seatEpochs.get("human:alice")).toBe(cleared.sequence);
      expect(state.characterRevisions.get(cardId)).toBe(cleared.sequence);
      expect(state.latestCharacters.has(cardId)).toBe(true);
      expect(state.claimedPregenIdsBySeat.size).toBe(0);
      expect(state.pregenClaimEventIdsBySeat.size).toBe(0);
      expect(state.tableSeats.get("human:creator")).toMatchObject({ characterId: CHARACTER.id, portrait: picture });
      expect(state.seatEpochs.get("human:creator")).toBe(personal.sequence);
      expect(state.characterRevisions.get(CHARACTER.id)).toBe(personal.sequence);
    }
    expect(previous.tableSeats.get("human:alice")).toMatchObject({ characterId: cardId, portrait: picture });
    send(kp, mount());
    const nextClaim = send(bob, claim());
    const nextCardId = `pregen:${nextClaim.eventId}`;
    send(service, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: "human:bob", character: { ...CHARACTER, id: nextCardId, ownerPeerId: "bob" }, portrait: picture,
    } });
    for (const state of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(bob, 0))]) {
      expect(state.tableSeats.get("human:alice")).not.toHaveProperty("characterId");
      expect(state.tableSeats.get("human:alice")).not.toHaveProperty("portrait");
      expect(state.tableSeats.get("human:bob")).toMatchObject({ characterId: nextCardId, portrait: picture });
      expect([...state.claimedPregenIdsBySeat]).toEqual([["bob", "card0"]]);
      expect([...state.tableSeats.values()].filter(seat => seat.characterId === cardId || seat.characterId === nextCardId)
        .map(seat => seat.occupantSeatId)).toEqual(["bob"]);
    }
  });

  it("旧日志中重复认领可读，新权威仍只承认首位有效领卡人", () => {
    const { log, send } = table();
    const first = send(alice, claim());
    const old = { ...first, sender: bob, eventId: id(900), sequence: first.sequence + 1, causedByCommandId: id(901) };
    expect([...deriveRoomWorldStateV2([...log.eventsAfter(0), old]).claimedPregenIdsBySeat]).toEqual([["alice", "card0"]]);
  });

  it.each([true, false])("新旧秘密通知只投给认领本人，含恢复、角色变更、档案和导出，旧格式 %s", legacy => {
    const { log, send, role, expand, command, restored } = table();
    const claimed = send(alice, claim());
    const proposal: RoomEventProposalV2 = legacy ? { type: "system.notice", audience: { kind: "seats", seatIds: ["alice"] },
      payload: { message: "不可告人", level: "info" } } : createPregenSecretNoticeV2(claimed, "不可告人");
    const delivery = command(service, proposal, claimed.eventId);
    // 模拟认领落盘后中断，再从权威记录补发。
    const pending = restored();
    expect(pending.world.deliveredPregenClaimIds.size).toBe(0);
    pending.commitCommand(delivery, service);
    expect(pending.world.deliveredPregenClaimIds.has(claimed.eventId)).toBe(true);
    const notice = log.commitCommand(delivery, service).event;
    expect(log.commitCommand(delivery, service).duplicate).toBe(true);
    expect(() => send(bob, claim("card2"), claimed.eventId)).toThrow(/其他席位/);
    expect(() => expand({ kind: "event", eventId: notice.eventId })).toThrow(/扩大/);
    expect(() => send(alice, claim("card1"))).toThrow();
    expect(projectRoomEventV2(notice, { ...kp, gameRole: "keeper" }, room).view).toBe("redacted");
    expect(projectRoomEventFromWorldV2(log.world, notice, alice).view).toBe("full");
    role(bob, "keeper");
    const restoredLog = restored();
    const all = log.eventsAfter(0).map(event => ({ view: "full" as const, event }));
    for (const viewer of [creator, kp, coKp, bob, seat("ai:outsider"), alice]) {
      const visible = viewer === alice;
      const views = restoredLog.viewsAfter(viewer, 0);
      expect(views[notice.sequence - 1]?.view).toBe(visible ? "full" : "redacted");
      expect(projectRoomViewsForSeatV2(all, viewer)).toEqual(views);
      expect(exportEventsV2ToMarkdown(views).includes("不可告人")).toBe(visible);
      expect(deriveRoomWorldStateFromViewsV2(views).deliveredPregenClaimIds.has(claimed.eventId)).toBe(visible);
      const page = peerMessageSchema.parse({ kind: "v2.sync.page", requestId: id(700), pageIndex: 0, pageCount: 1, views });
      expect(JSON.stringify(page).includes("不可告人")).toBe(visible);
    }
    send(alice, { type: "table.seat.released", audience: room, payload: { tableSeatId: "human:alice" } });
    const next = seat("newcomer");
    send(creator, { type: "table.member.joined", audience: room, payload: {
      seatId: next.seatId, displayName: "新玩家", gameRole: "unassigned", preferredTableSeatId: "human:alice",
    } });
    expect(JSON.stringify(log.viewsAfter(next, 0))).not.toContain("不可告人");
  });

  it("拒绝伪造通知、收件人错配、解除后迟到的交付与跨席位再发", () => {
    const { send, command } = table();
    const won = send(alice, claim());
    const proposal = createPregenSecretNoticeV2(won, "秘密");
    expect(slice1CompatibilityReasonV2(proposal)).toBeTruthy();
    expect(peerMessageSchema.safeParse({ kind: "v2.command", command: command(coKp, proposal) }).success).toBe(false);
    expect(() => send(kp, proposal)).toThrow(/房主/);
    expect(() => send(service, { ...proposal, audience: room })).toThrow();
    expect(() => send(service, createPregenSecretNoticeV2({ ...won, sender: bob }, "秘密"))).toThrow(/认领记录/);
    send(kp, release(won));
    expect(() => send(service, proposal)).toThrow(/认领记录/);
  });

  it("升级保留现场和认领，换书与卸载立即重置；开场后不得换卡", () => {
    const { log, send, focus, publish, restored } = table();
    const won = send(alice, claim());
    publish("A", "location");
    focus("A");
    const session = log.world.sessionId;
    send(creator, mount("house", 2));
    expect(log.world).toMatchObject({ sessionId: session, activeSceneEntityId: "A", sessionPhase: "playing" });
    expect(log.world.claimedPregenIdsBySeat.get("alice")).toBe("card0");
    expect(() => send(kp, release(won))).toThrow(/开场后/);
    expect(() => send(bob, claim("card1", 2))).toThrow(/开场后/);
    send(creator, mount("house", 1));
    expect(log.world.activeSceneEntityId).toBeUndefined();
    expect(() => send(alice, claim("card1"))).toThrow(/解除/);
    focus("A");
    send(creator, mount("another"));
    expect(log.world.sessionId).not.toBe(session);
    expect(log.world.activeSceneEntityId).toBeUndefined();
    expect(log.world.claimedPregenIdsBySeat.size).toBe(0);
    expect(log.world.sessionPhase).toBe("pre_game");
    publish("B", "location");
    focus("B");
    send(creator, { type: "module.unmounted", audience: room, payload: {} });
    expect(restored().world.activeModule).toBeUndefined();
    expect(restored().world.activeSceneEntityId).toBeUndefined();
    expect(deriveRoomWorldStateFromViewsV2(log.viewsAfter(bob, 0)).sessionPhase).toBe("pre_game");
  });
});

describe("跨舞台资料和定向发行", () => {
  it("切幕一次提交只带勾选的在场人物和地点，拒绝迟到的切幕和退场", () => {
    const { log, send, publish, focus, restored } = table();
    publish("A", "location");
    publish("B", "location");
    focus("A");
    for (const [id, kind] of [["owner", "npc"], ["desk", "location"]] as const) {
      const entity = publish(id, kind);
      send(kp, { type: "entity.upserted", audience: room, payload: { entity: {
        ...entity, revision: 2, data: { ...entity.data, presentedInSceneEntityIds: ["A", "B"] },
      } } });
    }
    const guest = publish("guest", "npc");
    const entry = send(kp, { type: "entity.upserted", audience: room, payload: {
      entity: { ...guest, revision: 2 }, stagePresence: { sceneEntityId: "A", inScene: true },
      presentation: "silent", expectedStageRevision: log.world.stageRevision,
    } });
    expect(stagePresentationV2(entry)).toBe("silent");
    expect(stageContentsV2(log.world)).toEqual({ keepNpcIds: ["owner", "guest"], keepLocationIds: ["desk"] });
    const empty = { keepNpcIds: [], keepLocationIds: [] };
    const transition = (sceneEntityId: string, keepNpcIds: string[], keepLocationIds: string[]): RoomEventProposalV2 => ({
      type: "scene.focused", audience: room, payload: { sceneEntityId, stageContents: { keepNpcIds, keepLocationIds },
        expectedStageRevision: log.world.stageRevision },
    });
    const late = transition("B", [], []);
    const staleExit: RoomEventProposalV2 = { type: "entity.upserted", audience: room, payload: {
      entity: { ...guest, revision: 3 }, stagePresence: { sceneEntityId: "A", inScene: false },
      presentation: "silent", expectedStageRevision: log.world.stageRevision,
    } };
    const before = log.lastSequence;
    for (const proposal of [transition("B", ["desk"], []), transition("B", [], ["guest"]),
      transition("B", ["owner", "owner"], []), transition("B", ["missing"], []), transition("A", [], [])]) {
      expect(() => send(kp, proposal)).toThrow();
    }
    const next = transition("B", ["owner"], ["desk"]);
    const event = send(coKp, next, id(7000));
    expect(send(coKp, next, id(7000))).toEqual(event);
    expect(log.lastSequence).toBe(before + 1);
    expect(stageContentsV2(log.world, "A")).toEqual(empty);
    expect(stageContentsV2(log.world)).toEqual({ keepNpcIds: ["owner"], keepLocationIds: ["desk"] });
    expect(() => send(kp, late)).toThrow(/已变更/);
    send(kp, transition("A", [], []));
    expect(() => send(kp, staleExit)).toThrow(/已变更/);
    expect(() => send(kp, late)).toThrow(/已变更/);
    focus("B");
    focus("A");
    for (const world of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0))]) {
      expect(stageContentsV2(world)).toEqual(empty);
      expect(stageContentsV2(world, "B")).toEqual(empty);
      expect(world.stageAppearanceHistory.get("A")).toEqual(new Set(["owner", "guest"]));
      expect(world.stageAppearanceHistory.get("B")).toEqual(new Set(["owner"]));
      expect(world.entities.get("desk")?.description).toBe("已揭示 desk");
    }
  });

  it("私密预览不改变公开携带来源，也不让玩家回放与房主分歧", () => {
    const { log, send, publish, focus, restored } = table();
    const a = publish("A", "location");
    publish("B", "location");
    const npc = publish("actor", "npc");
    focus("A");
    send(kp, createStagePresenceV2(npc, "A", true));
    const expectedStageRevision = log.world.stageRevision;
    const audience = { kind: "host" } as const;
    send(kp, { type: "entity.upserted", audience, payload: {
      entity: { ...a, entityId: "private", kind: "scene", data: {}, audience },
    } });
    send(kp, { type: "scene.focused", audience, payload: { sceneEntityId: "private" } });
    expect(log.world.activeSceneEntityId).toBe("private");
    expect(log.world.publicStageEntityId).toBe("A");
    const stageContents = { keepNpcIds: ["actor"], keepLocationIds: [] };
    send(coKp, { type: "scene.focused", audience: room, payload: { sceneEntityId: "B", stageContents, expectedStageRevision } });
    for (const state of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0))]) {
      expect(stageContentsV2(state)).toEqual(stageContents);
      expect(stageContentsV2(state, "A").keepNpcIds).toEqual([]);
    }
  });

  it("同模组首次发布冲突不留下孤立名片，舞台更新不允许错误模式或失效名单", () => {
    const { log, send, publish, focus } = table();
    publish("A", "location");
    focus("A");
    const npc = publish("actor", "npc");
    const duplicate = { ...npc, entityId: "another" };
    expect(() => send(coKp, { type: "entity.upserted", audience: room, payload: { entity: duplicate } })).toThrow(/名片/);
    expect(log.world.entities.has("another")).toBe(false);
    const expectedStageRevision = log.world.stageRevision;
    const sceneEntity = { ...npc, kind: "scene" as const, entityId: "new-scene", data: {} };
    const focusNew: RoomEventProposalV2 = { type: "scene.focused", audience: room, payload: {
      sceneEntity, sceneEntityId: sceneEntity.entityId, expectedStageRevision, stageContents: { keepNpcIds: [], keepLocationIds: [] },
    } };
    const upsert = { type: "entity.upserted", audience: room, payload: {
      entity: { ...npc, revision: 2 }, stagePresence: { sceneEntityId: "A", inScene: true }, expectedStageRevision,
    } } as const;
    expect(() => send(kp, { ...upsert, payload: { ...upsert.payload, presentation: "profile" } })).toThrow();
    expect(() => send(kp, { ...upsert, payload: { ...upsert.payload, expectedStageRevision: undefined } })).toThrow();
    expect(stagePresentationV2(send(kp, upsert))).toBe("banner");
    expect(() => send(coKp, focusNew)).toThrow(/已变更/);
    expect(log.world.entities.has("new-scene")).toBe(false);
    send(coKp, { ...focusNew, payload: { ...focusNew.payload, expectedStageRevision: log.world.stageRevision } });
    expect(log.world.entities.get("new-scene")).toEqual(sceneEntity);
    expect(log.world.activeSceneEntityId).toBe("new-scene");
  });

  it("切换 A → B → A 恢复已揭示的地点和名片，退场后历史出现过也不会重新登场", () => {
    const { log, send, focus, publish, restored } = table();
    send(kp, { type: "artifact.upserted", audience: room, payload: { artifact: {
      schemaVersion: 2, artifactId: "portrait", revision: 1, kind: "npc-portrait", title: "画像",
      description: "", body: "", attachments: [picture], audience: room, locked: true, archived: false, extensions: {},
    } } });
    publish("A", "location");
    publish("B", "location");
    publish("owner", "npc", ["portrait"]);
    const npc = () => log.world.entities.get("owner")!;
    const presence = (where: string, present: boolean) => send(kp, createStagePresenceV2(npc(), where, present));
    focus("A");
    presence("A", true);
    const first = log.world;
    focus("B");
    expect(() => presence("A", false)).toThrow(/舞台/);
    expect(() => send(alice, createStagePresenceV2(npc(), "B", true))).toThrow();
    presence("B", true);
    send(kp, { type: "entity.upserted", audience: room, payload: {
      entity: { ...npc(), revision: npc().revision + 1, description: "橙色领结",
        data: { ...npc().data, presentedInSceneEntityIds: ["A", "B"] } },
    } });
    presence("B", false);
    focus("A");
    expect(log.world.currentStagePresence.get("A")?.has("owner")).toBe(true);
    presence("A", false);
    focus("B");
    focus("A");
    expect(first.currentStagePresence.get("A")?.has("owner")).toBe(true);
    const key = publicEntityProfileKeyV2("house", "npc", "source-owner");
    expect(first.publicEntityProfiles.get(key)?.description).toBe("已揭示 owner");
    for (const state of [log.world, restored().world, deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0))]) {
      expect([...state.visitedLocationIds]).toEqual(["A", "B"]);
      expect(state.publicEntityProfiles.get(key)).toMatchObject({ description: "橙色领结", artifactIds: ["portrait"] });
      expect(state.publicEntityProfiles.get(publicEntityProfileKeyV2("house", "location", "source-A"))?.description).toBe("已揭示 A");
      for (const stage of ["A", "B"]) {
        expect(state.currentStagePresence.get(stage)?.size).toBe(0);
        expect(state.stageAppearanceHistory.get(stage)?.has("owner")).toBe(true);
      }
    }
    send(creator, mount("other"));
    expect(log.world.publicEntityProfiles.size + log.world.currentStagePresence.size + log.world.visitedLocationIds.size).toBe(0);
  });

  it("模组线索重放后保留来源，切换模组后拒绝过期的发布和补记指令", () => {
    const { send, log, restored } = table();
    const sourceRef = { moduleId: "house", revision: 1, clueHash: "module-clue-" + "a".repeat(64) };
    const publish = (artifactId: string) => send(kp, { type: "table.action", audience: room, payload: { action: {
      kind: "story.clue.publish", artifactId, title: "旧门", body: "门上有一道划痕。", characterIds: [], sourceRef,
    } } });
    publish("old-door");
    expect(restored().world.artifacts.get("old-door")?.extensions).toEqual({ sourceModuleId: "house", sourceClueHash: sourceRef.clueHash });
    send(creator, mount("garden"));
    expect(() => publish("late-door")).toThrow(/线索来源/);
    for (const sourceModuleId of ["house", "garden"]) {
      expect(() => send(kp, { type: "table.action", audience: room, payload: { action: {
        kind: "story.clue.give", artifactId: "old-door", characterIds: ["investigator"], sourceModuleId,
      } } })).toThrow(/线索来源/);
    }
    expect(log.world.artifacts.has("late-door")).toBe(false);
    expect(restored().world.tableStory.currentMountCardIds.has("old-door")).toBe(false);
  });

  it.each(["clue", "handout"] as const)("私发 %s 后另行公开，私稿、图片和历史始终只给指定席位与 KP", kind => {
    const { log, send, expand, restored } = table();
    const privateDraft = createClueDeliveryV2({
      kind, artifactId: "one", sourceEntityId: "letter", title: "私信", body: "只有甲知道",
      targetSeatIds: ["alice"], attachments: [picture],
    });
    expect(slice1CompatibilityReasonV2(privateDraft)).toBeTruthy();
    const sent = send(kp, privateDraft);
    if (sent.type !== "artifact.upserted") throw new Error();
    const artifact = sent.payload.artifact;
    const revised = { ...artifact, revision: 2, body: "只有甲知道的新版本" };
    send(kp, { type: "artifact.upserted", audience: sent.audience, payload: { artifact: revised } });
    const privateTwo = send(kp, createClueDeliveryV2({
      kind, artifactId: "two", sourceEntityId: "letter", title: "私信", body: "只有乙知道", targetSeatIds: ["bob"],
    }));
    expect(() => expand({ kind: "event", eventId: sent.eventId })).toThrow(/扩大/);
    expect(() => expand({ kind: "artifact", artifactId: "one" })).toThrow(/扩大/);
    expect(() => send(kp, { type: "artifact.upserted", audience: room, payload: { artifact: {
      ...revised, revision: 3, targetSeatIds: undefined, audience: room,
    } } })).toThrow(/私发/);
    const bobOnly = { kind: "seats" as const, seatIds: ["bob"] };
    expect(() => send(kp, { type: "artifact.upserted", audience: bobOnly, payload: { artifact: {
      ...revised, revision: 3, targetSeatIds: ["bob"], audience: bobOnly,
    } } })).toThrow(/更改/);
    expect(() => send(alice, { type: "chat.message", audience: room, payload: {
      message: "引用私密事件", format: "plain", references: [{ kind: "clue", eventId: sent.eventId }],
    } })).toThrow(/public/);
    expect(projectRoomEventV2(sent, bob, room).view).toBe("redacted");
    expect(projectRoomEventV2(privateTwo, alice, room).view).toBe("redacted");
    const published = send(kp, createClueDeliveryV2({
      kind, artifactId: "public", sourceEntityId: "letter", title: "公示", body: "确认公开的内容",
    }));
    expect(published.eventId).not.toBe(sent.eventId);
    const reconnected = restored();
    for (const viewer of [alice, bob, creator, coKp, kp]) {
      const canReadOne = viewer === alice || viewer === kp || viewer === coKp;
      const canReadTwo = viewer === bob || viewer === kp || viewer === coKp;
      const live = projectRoomEventFromWorldV2(log.world, sent, viewer);
      expect(live.view === "full").toBe(canReadOne);
      const views = reconnected.viewsAfter(viewer, 0);
      const wire = JSON.stringify(views.map(view => peerMessageSchema.parse({ kind: "v2.event", view })));
      expect(wire.includes(picture.assetId)).toBe(canReadOne);
      expect(wire.includes("只有甲知道")).toBe(canReadOne);
      expect(wire.includes("只有乙知道")).toBe(canReadTwo);
      const snapshot = deriveRoomWorldStateFromViewsV2(views);
      expect(snapshot.artifacts.get("one")?.revision).toBe(canReadOne ? 2 : undefined);
      expect(snapshot.artifacts.has("two")).toBe(canReadTwo);
      expect(snapshot.artifacts.get("public")).toMatchObject({ revision: 1, body: "确认公开的内容", attachments: [] });
      expect(snapshot.tableStory.facts.has(sent.eventId)).toBe(false);
      expect(snapshot.lastSequence).toBe(published.sequence);
    }
  });

  it("拒绝空或重复目标、受众错配及 PDF 原件混入资料或中继", () => {
    const { send, log } = table();
    const base = { kind: "clue" as const, artifactId: "a", title: "纸条", body: "秘密" };
    for (const targetSeatIds of [[], ["alice", "alice"]]) {
      expect(() => createClueDeliveryV2({ ...base, targetSeatIds })).toThrow();
    }
    const privateNote = createClueDeliveryV2({ ...base, targetSeatIds: ["alice", "bob"] });
    expect(() => send(kp, createClueDeliveryV2({ ...base, targetSeatIds: ["human:alice"] }))).toThrow(/调查员/);
    expect(() => send(kp, { ...privateNote, audience: room })).toThrow();
    expect(() => send(alice, privateNote)).toThrow();
    const pdf = { ...picture, mediaType: "application/pdf" };
    expect(() => createClueDeliveryV2({ ...base, attachments: [pdf] })).toThrow();
    expect(peerMessageSchema.safeParse({ kind: "asset.ready", asset: pdf }).success).toBe(false);
    expect(peerMessageSchema.safeParse({ kind: "asset.ready", asset: picture }).success).toBe(true);
    const delivered = send(kp, privateNote);
    if (delivered.type !== "artifact.upserted") throw new Error();
    const malformed = { ...delivered.payload.artifact, targetSeatIds: [] };
    expect(roomEventV2Schema.safeParse({ ...delivered, payload: { artifact: malformed } }).success).toBe(false);
    for (const viewer of [alice, bob, kp, coKp, creator]) {
      expect(projectRoomEventFromWorldV2(log.world, delivered, viewer).view).toBe(viewer === creator ? "redacted" : "full");
    }
  });

  it("未标记的旧式席位线索也不能通过直接升版公开", () => {
    const { send } = table();
    const audience = { kind: "seats" as const, seatIds: ["alice"] };
    const artifact = { schemaVersion: 2 as const, kind: "clue" as const, artifactId: "legacy", revision: 1,
      title: "线索", description: "", body: "私稿", attachments: [], audience, locked: true, archived: false, extensions: {} };
    send(kp, { type: "artifact.upserted", audience, payload: { artifact } });
    expect(() => send(kp, { type: "artifact.upserted", audience: room,
      payload: { artifact: { ...artifact, body: "公开稿", revision: 2, audience: room } } })).toThrow(/另发公开稿/);
  });
});

describe("文字行动和检定共用裁定记录", () => {
  function actionTable() {
    const fixture = table();
    const { send } = fixture;
    send(alice, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: "human:alice", character: { ...CHARACTER, ownerPeerId: "alice" },
    } });
    const chat = (member: SeatV2) => send(member, { type: "chat.message", audience: room,
      payload: { format: "plain", message: "我想检查房门" } });
    const message = chat(alice);
    const action = { sourceMessageId: message.eventId, actionCorrelationId: "check-door" };
    const request = (requestId: string, link: Partial<typeof action> = action): RoomEventProposalV2 => ({
      type: "check.requested", audience: room, payload: { requestId, characterName: CHARACTER.name,
        characterId: CHARACTER.id, skillName: "聆听", reason: "检查门", ...link },
    });
    const approve = (requestId: string, link: Partial<typeof action> = {}): RoomEventProposalV2 => ({
      type: "check.authorized", audience: room, payload: { requestId, skillName: "侦查",
        target: 50, requiredDifficulty: "regular", penaltyDice: 0, bonusDice: 0, note: "", ...link },
    });
    return { ...fixture, chat, action, message, request, approve };
  }

  it("两个 KP 不得重复发起或批准，改技能与转场保留行动来源", () => {
    const { log, send, request, approve, action, message, publish, focus, chat } = actionTable();
    expect(() => send(alice, request("bad", { sourceMessageId: chat(bob).eventId }))).toThrow(/本人|调查员/);
    expect(() => send(kp, request("bad", { sourceMessageId: id(901) }))).toThrow(/聊天/);
    const original = send(kp, request("first"));
    expect(() => send(coKp, request("second", { sourceMessageId: message.eventId }))).toThrow(/已有/);
    expect(() => send(alice, request("third", { actionCorrelationId: action.actionCorrelationId }))).toThrow(/已有/);
    expect(() => send(kp, approve("first", { actionCorrelationId: "other" }))).toThrow(/不符/);
    publish("A", "location");
    focus("A");
    const approval = send(coKp, approve("first", action));
    expect(() => send(kp, approve("first"))).toThrow(/already authorized/);
    for (const event of [original, approval]) {
      const view = { view: "full" as const, event };
      expect(normalizeLegacyChargenViewV2(encodeLegacyChargenViewV2(view))).toEqual(view);
    }
    const state = deriveRoomWorldStateFromViewsV2(log.viewsAfter(alice, 0));
    expect(state.checkAuthorizations.get("first")).toMatchObject({ ...action, skillName: "侦查" });
    expect(state.checkRequestIdsByAction.get(message.eventId)).toBe("first");
  });

  it("撤回或免骰裁定后拒绝迟到的审批，语音发起仍可省略消息", () => {
    const { log, send, request, approve, restored } = actionTable();
    send(alice, request("withdraw"));
    send(alice, { type: "check.closed", audience: room, payload: { requestId: "withdraw", outcome: "cancelled", note: "撤回" } });
    expect(() => send(kp, approve("withdraw"))).toThrow(/closed/);
    expect(() => send(kp, request("repeat"))).toThrow(/已有/);
    const shortcut = { actionCorrelationId: "voice" };
    send(kp, request("skip", shortcut));
    send(kp, { type: "check.closed", audience: room, payload: { requestId: "skip", outcome: "no-roll", note: "直接通过" } });
    expect(() => send(coKp, request("skip2", shortcut))).toThrow(/已有/);
    send(alice, request("new", { actionCorrelationId: "oral" }));
    send(kp, approve("new"));
    expect(restored().world.checkAuthorizations.get("new")?.actionCorrelationId).toBe("oral");
    send(kp, request("legacy", {}));
    expect(log.world.checkRequests.has("legacy")).toBe(true);
  });
});
