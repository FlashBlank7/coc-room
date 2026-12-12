import { describe, expect, it } from "vitest";
import { CHARACTER } from "./fixtures.js";

import {
  MAX_KP_WIRE_SOURCE_TEXT_UTF8_BYTES,
  boardV1Schema,
  modulePackageV2Schema,
  peerMessageSchema,
  deriveRoomWorldStateFromViewsV2,
  deriveRoomWorldStateV2,
  npcInteractionSessionV1Schema,
  projectRoomEventFromWorldV2,
  projectRoomEventV2,
  reduceRoomWorldStateV2,
  roomEntityV2Schema,
  roomEventV2Schema,
  rollPercentile,
  type AudienceV2,
  type BoardItemV1,
  type BoardV1,
  type RoomArtifactV2,
  type RoomEntityV2,
  type RoomEventV2,
  type NpcInteractionSessionV1,
  type SeatV2,
} from "../src";

describe("KP private module wire", () => {
  it.each(["offer", "result"])("keeps V2 passages, anchors and source on %s only", kind => {
    const sourceText = "旧宅门后有密室";
    const anchor = { passageId: "P1", sourceId: "doc", utf16Start: 0, utf16End: sourceText.length };
    const timestamp = "2026-12-01T00:00:00.000Z";
    const blueprint = modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: "house", revision: 2,
      metadata: { title: "旧宅", authors: [], language: "zh", summary: "", createdAt: timestamp, updatedAt: timestamp },
      overview: "", extensions: { private: { notes: ["秘密"] } },
      sourceDocuments: [{ id: "doc", name: "旧宅.txt", mediaType: "text/plain", fileSha256: "a".repeat(64),
        normalizedTextSha256: "b".repeat(64), utf16Length: sourceText.length }],
      passages: [{ ...anchor, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      locations: [{ id: "hall", trueName: "密室", safePublicName: "门厅", aliases: [], keeperOverview: "",
        conditionalVariants: [], anchors: [{ ...anchor, exactQuote: sourceText }] }],
      chapters: [], scenes: [], locationEdges: [], items: [], npcs: [], checks: [], clues: [], handouts: [],
      pregenCharacters: [], sentinelRules: [], endings: [], keeperNotes: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    });
    const message = { kind: `v2.keeper.module.${kind}`, requestId: crypto.randomUUID(),
      ...(kind === "result" && { ok: true }), module: { package: blueprint, sourceText } };
    expect(peerMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
    expect(MAX_KP_WIRE_SOURCE_TEXT_UTF8_BYTES).toBe(6_000_000);
    const atLimit = "汉".repeat(MAX_KP_WIRE_SOURCE_TEXT_UTF8_BYTES / 3);
    const acceptsSource = (value: unknown) => peerMessageSchema.safeParse({
      ...message, module: { package: blueprint, sourceText: value },
    }).success;
    expect(acceptsSource(atLimit)).toBe(true);
    expect(acceptsSource(atLimit + "a")).toBe(false);
    expect(acceptsSource("a".repeat(4_000_001))).toBe(true);
    expect(acceptsSource("a".repeat(6_000_000))).toBe(true);
    expect(acceptsSource("a".repeat(6_000_001))).toBe(false);
    expect(acceptsSource(null)).toBe(false);
    expect(acceptsSource(42)).toBe(false);
    expect(acceptsSource(undefined)).toBe(true);
    const withoutSource = { ...message, module: { package: blueprint } };
    expect(peerMessageSchema.parse(withoutSource)).toStrictEqual(withoutSource);
    expect(peerMessageSchema.safeParse({ ...message, module: { sourceText, package: { ...blueprint, passages: [] } } }).success).toBe(false);
  });
});

const HOST: SeatV2 = {
  seatId: "seat-host",
  role: "host",
  displayName: "守秘人",
  peerId: "peer-host",
  extensions: {},
};

const ALICE: SeatV2 = {
  seatId: "seat-alice",
  role: "player",
  displayName: "Alice",
  peerId: "peer-alice",
  extensions: {},
};

const BOB: SeatV2 = {
  seatId: "seat-bob",
  role: "player",
  displayName: "Bob",
  peerId: "peer-bob",
  extensions: {},
};

const ROOM: AudienceV2 = { kind: "room" };
const ALICE_ONLY: AudienceV2 = { kind: "seats", seatIds: [ALICE.seatId] };
const BOB_ONLY: AudienceV2 = { kind: "seats", seatIds: [BOB.seatId] };
const ALICE_AND_BOB: AudienceV2 = {
  kind: "seats",
  seatIds: [ALICE.seatId, BOB.seatId],
};

describe("RoomEventV2 audience views", () => {
  it("returns a payload only to targeted seats and always lets the host inspect it", () => {
    const secret = entityEvent(1, entity("clue-secret", "clue", ALICE_ONLY), ALICE_ONLY);

    expect(projectRoomEventV2(secret, ALICE)).toMatchObject({
      view: "full",
      event: { eventId: secret.eventId, type: "entity.upserted" },
    });
    const bobView = projectRoomEventV2(secret, BOB);
    expect(bobView).toEqual({
      view: "redacted",
      protocolVersion: 2,
      roomId: "room-v2",
      eventId: secret.eventId,
      sequence: 1,
      occurredAt: timestamp(1),
    });
    expect(bobView).not.toHaveProperty("type");
    expect(bobView).not.toHaveProperty("payload");
    expect(bobView).not.toHaveProperty("audience");
    expect(projectRoomEventV2(secret, HOST).view).toBe("full");
  });

  it("replays monotonic event and entity audience expansions", () => {
    const secret = entityEvent(1, entity("clue-expand", "clue", ALICE_ONLY), ALICE_ONLY);
    const expandEvent = event(2, {
      type: "audience.expanded",
      audience: ALICE_AND_BOB,
      payload: {
        target: { kind: "event", eventId: secret.eventId },
        audience: ALICE_AND_BOB,
      },
    });
    const expandEntity = event(3, {
      type: "audience.expanded",
      audience: ROOM,
      payload: {
        target: { kind: "entity", entityId: "clue-expand" },
        audience: ROOM,
      },
    });

    const state = deriveRoomWorldStateV2([expandEntity, secret, expandEvent]);
    // Expanding a content target durably reveals its complete revision
    // history; publishing only a sanitized current value uses a new ID.
    expect(state.eventAudiences.get(secret.eventId)).toEqual(ROOM);
    expect(state.entities.get("clue-expand")?.audience).toEqual(ROOM);
    expect(projectRoomEventFromWorldV2(state, secret, BOB).view).toBe("full");
  });
});

describe("V2 check event evolution", () => {
  it("parses legacy and enriched check events while requiring closure text", () => {
    const legacyRequest = event(1, {
      type: "check.requested",
      audience: ROOM,
      payload: {
        requestId: "check-legacy",
        characterId: "character-legacy",
        characterName: "Legacy Investigator",
        skillName: "Spot Hidden",
        proposedTarget: 55,
        reason: "Search the desk",
      },
    }, ALICE);
    expect(legacyRequest.type).toBe("check.requested");

    const enrichedRequest = event(2, {
      type: "check.requested",
      audience: ROOM,
      payload: {
        requestId: "check-enriched",
        characterId: "character-enriched",
        characterName: "Enriched Investigator",
        skillName: "Spot Hidden",
        proposedTarget: 60,
        goal: "Find who used the room last",
        approach: "Compare dust patterns around every drawer",
        suggestedSkillName: "Spot Hidden",
        reason: "Inspect the desk for recent use",
      },
    }, ALICE);
    expect(enrichedRequest).toMatchObject({
      payload: {
        goal: "Find who used the room last",
        suggestedSkillName: "Spot Hidden",
      },
    });

    const legacyAuthorization = event(3, {
      type: "check.authorized",
      audience: ROOM,
      payload: {
        requestId: "check-legacy",
        target: 55,
        requiredDifficulty: "regular",
        bonusDice: 0,
        penaltyDice: 0,
        note: "Legacy authorization",
      },
    });
    expect(legacyAuthorization.type).toBe("check.authorized");
    expect(event(4, {
      type: "check.authorized",
      audience: ROOM,
      payload: {
        requestId: "check-enriched",
        skillName: "Listen",
        target: 50,
        requiredDifficulty: "hard",
        bonusDice: 0,
        penaltyDice: 0,
        note: "Keeper-selected skill",
      },
    })).toMatchObject({ payload: { skillName: "Listen" } });

    expect(() => event(5, {
      type: "check.closed",
      audience: ROOM,
      payload: { requestId: "check-legacy", outcome: "no-roll", note: "" },
    })).toThrow();
  });

  it("projects a targeted check outcome without leaking its text", () => {
    const outcome = event(1, {
      type: "check.outcome.described",
      audience: ALICE_ONLY,
      payload: { requestId: "check-secret", text: "Only Alice learns what the roll changed." },
    });

    expect(projectRoomEventV2(outcome, ALICE)).toMatchObject({
      view: "full",
      event: { type: "check.outcome.described" },
    });
    const bobView = projectRoomEventV2(outcome, BOB);
    expect(bobView).toMatchObject({ view: "redacted", eventId: outcome.eventId });
    expect(JSON.stringify(bobView)).not.toContain("Only Alice");
  });
});

describe("RoomWorldStateV2 revisions and placement", () => {
  it("replays and clones the host's authoritative current scene", () => {
    const scene = entity("scene-reading-room", "scene", ROOM);
    const created = entityEvent(1, scene, ROOM);
    const focused = event(2, {
      type: "scene.focused",
      audience: ROOM,
      payload: { sceneEntityId: scene.entityId },
    });

    expect(roomEventV2Schema.safeParse({
      ...focused,
      payload: { sceneEntityId: scene.entityId, unexpected: true },
    }).success).toBe(false);

    const beforeFocus = deriveRoomWorldStateV2([created]);
    const afterFocus = reduceRoomWorldStateV2(beforeFocus, focused);
    expect(beforeFocus.activeSceneEntityId).toBeUndefined();
    expect(afterFocus.activeSceneEntityId).toBe(scene.entityId);
    expect(afterFocus.entities).not.toBe(beforeFocus.entities);

    const replayed = deriveRoomWorldStateV2([
      event(3, {
        type: "system.notice",
        audience: ROOM,
        payload: { message: "调查继续", level: "info" },
      }),
      focused,
      created,
    ]);
    expect(replayed.activeSceneEntityId).toBe(scene.entityId);
    expect(replayed.eventAudiences.get(focused.eventId)).toEqual(ROOM);
    expect(replayed.eventAudienceTargets.get(focused.eventId)).toEqual({
      kind: "entity",
      entityId: scene.entityId,
    });
  });

  it("replays the shared canvas location instance as the same authoritative scene focus", () => {
    const published = event(1, { type: "table.action", audience: ROOM, payload: { action: { kind: "activity.location.publish", locationId: "table-location-one", name: "地点A", text: "公开门厅", position: { x: 200, y: 200 } } } });
    const focused = event(2, { type: "scene.focused", audience: ROOM, payload: { sceneEntityId: "table-location-one", announcement: "地点A调查" } });
    const state = deriveRoomWorldStateV2([published, focused]);
    expect(state.activeSceneEntityId).toBe("table-location-one");
    expect(state.entities.has("table-location-one")).toBe(false);
    expect(() => deriveRoomWorldStateV2([published, event(2, { type: "scene.focused", audience: ROOM, payload: { sceneEntityId: "table-location-one" } }, ALICE)])).toThrow(/only the host/i);
    expect(() => deriveRoomWorldStateV2([published, event(2, { type: "scene.focused", audience: ALICE_ONLY, payload: { sceneEntityId: "table-location-one" } })])).toThrow(/room audience/i);
  });

  it("rejects an invalid or unauthorized current-scene focus", () => {
    const location = entity("npc-library", "npc", ROOM);
    const scene = entity("scene-secret-library", "scene", ALICE_ONLY);

    expect(() => deriveRoomWorldStateV2([
      event(1, {
        type: "scene.focused",
        audience: ROOM,
        payload: { sceneEntityId: "scene-missing" },
      }),
    ])).toThrow(/does not exist/i);

    expect(() => deriveRoomWorldStateV2([
      entityEvent(1, location, ROOM),
      event(2, {
        type: "scene.focused",
        audience: ROOM,
        payload: { sceneEntityId: location.entityId },
      }),
    ])).toThrow(/not a scene/i);

    expect(() => deriveRoomWorldStateV2([
      entityEvent(1, scene, ALICE_ONLY),
      event(2, {
        type: "scene.focused",
        audience: ROOM,
        payload: { sceneEntityId: scene.entityId },
      }),
    ])).toThrow(/must use scene .* audience/i);

    expect(() => deriveRoomWorldStateV2([
      entityEvent(1, entity("scene-public", "scene", ROOM), ROOM),
      event(2, {
        type: "scene.focused",
        audience: ROOM,
        payload: { sceneEntityId: "scene-public" },
      }, ALICE),
    ])).toThrow(/only the host/i);
  });

  it("expands current-scene event visibility with its scene entity", () => {
    const scene = entity("scene-expand", "scene", ALICE_ONLY);
    const focused = event(2, {
      type: "scene.focused",
      audience: ALICE_ONLY,
      payload: { sceneEntityId: scene.entityId },
    });
    const state = deriveRoomWorldStateV2([
      entityEvent(1, scene, ALICE_ONLY),
      focused,
      event(3, {
        type: "audience.expanded",
        audience: ROOM,
        payload: {
          target: { kind: "entity", entityId: scene.entityId },
          audience: ROOM,
        },
      }),
    ]);

    expect(state.activeSceneEntityId).toBe(scene.entityId);
    expect(state.eventAudiences.get(focused.eventId)).toEqual(ROOM);
    expect(projectRoomEventFromWorldV2(state, focused, BOB).view).toBe("full");
  });

  it("rejects conflicting artifact revisions", () => {
    const first = artifact("artifact-map", 1);
    const skipped = artifact("artifact-map", 3);
    expect(() => deriveRoomWorldStateV2([
      artifactEvent(1, first),
      artifactEvent(2, skipped),
    ])).toThrow(/artifact artifact-map revision conflict: expected 2, received 3/i);

    const reused = { ...first, title: "conflicting revision" };
    expect(() => deriveRoomWorldStateV2([
      artifactEvent(1, first),
      artifactEvent(2, reused),
    ])).toThrow(/revision conflict/i);
  });

  it("places one location-independent NPC on multiple boards", () => {
    const npc = entity("npc-curator", "npc", ROOM);
    expect(roomEntityV2Schema.safeParse({ ...npc, locationId: "location-secret" }).success).toBe(false);

    const session = event(2, {
      type: "npc.session.upserted",
      audience: ROOM,
      payload: {
        session: {
          schemaVersion: 1,
          sessionId: "npc-session-curator",
          revision: 1,
          npcEntityId: npc.entityId,
          title: "与馆长交谈",
          description: "公开交互",
          status: "active",
          audience: ROOM,
          provider: "codex",
          model: "",
          autoReply: false,
          mode: "shadow",
          pinnedContext: [],
          startedAt: timestamp(2),
          extensions: {},
        },
      },
    });
    const firstItem = item("npc-on-scene", { kind: "entity", entityId: npc.entityId });
    const secondItem = item("npc-on-evidence", { kind: "entity", entityId: npc.entityId });
    const events = [
      entityEvent(1, npc, ROOM),
      session,
      boardEvent(3, board("board-scene", "scene", [firstItem])),
      boardEvent(4, board("board-evidence", "evidence", [secondItem])),
    ];

    const state = deriveRoomWorldStateV2(events);
    expect(state.npcSessions.get("npc-session-curator")?.npcEntityId).toBe(npc.entityId);
    expect(state.boards.get("board-scene")?.items[0]?.reference).toEqual({
      kind: "entity",
      entityId: npc.entityId,
    });
    expect(state.boards.get("board-evidence")?.items[0]?.reference).toEqual({
      kind: "entity",
      entityId: npc.entityId,
    });
    expect(state.entities.get(npc.entityId)).not.toHaveProperty("locationId");
  });

  it("keeps the authoritative human speaker name with an NPC panel message", () => {
    const npc = entity("npc-panel-speaker", "npc", ALICE_ONLY);
    const session = event(2, {
      type: "npc.session.upserted",
      audience: ALICE_ONLY,
      payload: {
        session: {
          schemaVersion: 1,
          sessionId: "npc-session-speaker",
          revision: 1,
          npcEntityId: npc.entityId,
          title: "与门房交谈",
          description: "定向交谈",
          status: "active",
          audience: ALICE_ONLY,
          provider: "codex",
          model: "",
          autoReply: false,
          mode: "shadow",
          pinnedContext: [],
          startedAt: timestamp(2),
          extensions: {},
        },
      },
    });
    const message = event(3, {
      type: "npc.session.message",
      audience: ALICE_ONLY,
      payload: {
        sessionId: "npc-session-speaker",
        messageId: eventId(30),
        role: "human",
        speakerSeatId: ALICE.seatId,
        spokenText: "昨晚是谁关的门？",
      },
    }, ALICE);

    const state = deriveRoomWorldStateV2([
      entityEvent(1, npc, ALICE_ONLY),
      session,
      message,
    ]);

    expect(state.npcMessages.get("npc-session-speaker")?.[0]).toMatchObject({
      speakerSeatId: ALICE.seatId,
      speakerDisplayName: "Alice",
      spokenText: "昨晚是谁关的门？",
    });
  });

  it("enforces the NPC panel lifecycle and makes a closed session terminal", () => {
    const npc = entity("npc-lifecycle", "npc", ALICE_ONLY);
    const active: NpcInteractionSessionV1 = {
      schemaVersion: 1,
      sessionId: "npc-session-lifecycle",
      revision: 1,
      npcEntityId: npc.entityId,
      title: "与门房交谈",
      description: "定向交谈",
      status: "active",
      audience: ALICE_ONLY,
      provider: "codex",
      model: "",
      autoReply: true,
      mode: "shadow",
      pinnedContext: [],
      startedAt: timestamp(2),
      extensions: {},
    };
    expect(npcInteractionSessionV1Schema.safeParse({
      ...active,
      status: "closed",
      endedAt: timestamp(3),
      autoReply: true,
    }).success).toBe(false);

    const paused: NpcInteractionSessionV1 = { ...active, revision: 2, status: "paused", autoReply: false };
    const pausedState = deriveRoomWorldStateV2([
      entityEvent(1, npc, ALICE_ONLY),
      event(2, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: active } }),
      event(3, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: paused } }),
    ]);
    const pausedMessage = event(4, {
      type: "npc.session.message",
      audience: ALICE_ONLY,
      payload: { sessionId: active.sessionId, messageId: eventId(40), role: "human", speakerSeatId: ALICE.seatId, spokenText: "还能听见吗？" },
    }, ALICE);
    expect(() => reduceRoomWorldStateV2(pausedState, pausedMessage)).toThrow(/is not active/i);

    const resumed: NpcInteractionSessionV1 = { ...paused, revision: 3, status: "active" };
    const resumedEvent = event(4, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: resumed } });
    const acceptedMessage = event(5, {
      type: "npc.session.message",
      audience: ALICE_ONLY,
      payload: { sessionId: active.sessionId, messageId: eventId(50), role: "human", speakerSeatId: ALICE.seatId, spokenText: "我们继续。" },
    }, ALICE);
    const closed: NpcInteractionSessionV1 = {
      ...resumed,
      revision: 4,
      status: "closed",
      autoReply: false,
      endedAt: timestamp(6),
    };
    const closedState = deriveRoomWorldStateV2([
      entityEvent(1, npc, ALICE_ONLY),
      event(2, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: active } }),
      event(3, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: paused } }),
      resumedEvent,
      acceptedMessage,
      event(6, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: closed } }),
    ]);
    expect(closedState.npcSessions.get(active.sessionId)).toMatchObject({
      status: "closed",
      autoReply: false,
      endedAt: timestamp(6),
    });
    expect(closedState.npcMessages.get(active.sessionId)).toHaveLength(1);
    expect(() => reduceRoomWorldStateV2(closedState, event(7, {
      type: "npc.session.message",
      audience: ALICE_ONLY,
      payload: { sessionId: active.sessionId, messageId: eventId(70), role: "human", speakerSeatId: ALICE.seatId, spokenText: "结束后追问。" },
    }, ALICE))).toThrow(/is not active/i);
    expect(() => reduceRoomWorldStateV2(closedState, event(7, {
      type: "npc.session.upserted",
      audience: ALICE_ONLY,
      payload: { session: { ...closed, revision: 5, title: "试图改写旧会话" } },
    }))).toThrow(/closed NPC session .* cannot be updated/i);
  });

  it("projects separate audiences for two conversations with the same NPC", () => {
    const npc = entity("npc-two-panels", "npc", ROOM);
    const aliceSession: NpcInteractionSessionV1 = {
      schemaVersion: 1,
      sessionId: "npc-session-alice",
      revision: 1,
      npcEntityId: npc.entityId,
      title: "Alice 与馆长交谈",
      description: "只给 Alice",
      status: "active",
      audience: ALICE_ONLY,
      provider: "codex",
      model: "",
      autoReply: false,
      mode: "shadow",
      pinnedContext: [],
      startedAt: timestamp(2),
      extensions: {},
    };
    const bobSession: NpcInteractionSessionV1 = {
      ...aliceSession,
      sessionId: "npc-session-bob",
      title: "Bob 与馆长交谈",
      description: "只给 Bob",
      audience: BOB_ONLY,
      startedAt: timestamp(5),
    };
    const events = [
      entityEvent(1, npc, ROOM),
      event(2, { type: "npc.session.upserted", audience: ALICE_ONLY, payload: { session: aliceSession } }),
      event(3, {
        type: "npc.session.message",
        audience: ALICE_ONLY,
        payload: { sessionId: aliceSession.sessionId, messageId: eventId(30), role: "human", speakerSeatId: ALICE.seatId, spokenText: "Alice 的秘密问题" },
      }, ALICE),
      event(4, {
        type: "npc.session.upserted",
        audience: ALICE_ONLY,
        payload: { session: { ...aliceSession, revision: 2, status: "closed", endedAt: timestamp(4) } },
      }),
      event(5, { type: "npc.session.upserted", audience: BOB_ONLY, payload: { session: bobSession } }),
      event(6, {
        type: "npc.session.message",
        audience: BOB_ONLY,
        payload: { sessionId: bobSession.sessionId, messageId: eventId(60), role: "human", speakerSeatId: BOB.seatId, spokenText: "Bob 的秘密问题" },
      }, BOB),
    ];
    const authority = deriveRoomWorldStateV2(events);
    expect(authority.npcSessions.get(aliceSession.sessionId)?.status).toBe("closed");
    expect(authority.npcSessions.get(bobSession.sessionId)?.status).toBe("active");

    const aliceWorld = deriveRoomWorldStateFromViewsV2(events.map((candidate) => projectRoomEventV2(candidate, ALICE)));
    const bobWorld = deriveRoomWorldStateFromViewsV2(events.map((candidate) => projectRoomEventV2(candidate, BOB)));
    expect([...aliceWorld.npcSessions.keys()]).toEqual([aliceSession.sessionId]);
    expect(aliceWorld.npcMessages.get(aliceSession.sessionId)?.[0]?.spokenText).toBe("Alice 的秘密问题");
    expect(JSON.stringify([...aliceWorld.npcMessages.values()])).not.toContain("Bob 的秘密问题");
    expect([...bobWorld.npcSessions.keys()]).toEqual([bobSession.sessionId]);
    expect(bobWorld.npcMessages.get(bobSession.sessionId)?.[0]?.spokenText).toBe("Bob 的秘密问题");
    expect(JSON.stringify([...bobWorld.npcMessages.values()])).not.toContain("Alice 的秘密问题");
  });

  it("requires embedded items, edges and fog to use exactly the board audience", () => {
    const privateBoard = board("board-private", "evidence", [
      item("public-note", { kind: "text", text: "leak" }, ROOM),
    ], ALICE_ONLY);
    expect(boardV1Schema.safeParse(privateBoard).success).toBe(false);

    const edgeLeak = board("board-edge-private", "evidence", [
      item("note-a", { kind: "text", text: "A" }, ALICE_ONLY),
      item("note-b", { kind: "text", text: "B" }, ALICE_ONLY),
    ], ALICE_ONLY);
    edgeLeak.edges = [{
      schemaVersion: 1,
      edgeId: "edge-public",
      fromItemId: "note-a",
      toItemId: "note-b",
      kind: "related",
      label: "leak",
      audience: ROOM,
      extensions: {},
    }];
    expect(boardV1Schema.safeParse(edgeLeak).success).toBe(false);

    const publicBoardWithSecretText = board("board-public-secret-text", "evidence", [
      item("secret-text", { kind: "text", text: "诱饵秘密" }, ALICE_ONLY),
    ], ROOM);
    expect(boardV1Schema.safeParse(publicBoardWithSecretText).success).toBe(false);

    const fogLeak = board("board-public-secret-fog", "map", [], ROOM);
    fogLeak.fogMask = {
      schemaVersion: 1,
      maskId: "secret-fog",
      revision: 1,
      mode: "cover-all",
      audience: ALICE_ONLY,
      revealedRegions: [],
      extensions: {},
    };
    expect(boardV1Schema.safeParse(fogLeak).success).toBe(false);
  });

  it("rejects putting a targeted artifact reference on a public board", () => {
    const secret = { ...artifact("artifact-secret", 1), audience: ALICE_ONLY };
    const leakingBoard = board("board-public-leak", "evidence", [
      item("secret-clue", { kind: "artifact", artifactId: secret.artifactId }, ALICE_ONLY),
    ], ROOM);
    expect(() => deriveRoomWorldStateV2([
      artifactEvent(1, secret),
      boardEvent(2, leakingBoard),
    ])).toThrow(/board items embedded in a snapshot must use the board audience/i);
  });

  it("replays additive fog reveals in host sequence order", () => {
    const map = board("board-map", "map", []);
    map.fogMask = {
      schemaVersion: 1,
      maskId: "fog-main",
      revision: 1,
      mode: "cover-all",
      audience: ROOM,
      revealedRegions: [],
      extensions: {},
    };
    const firstReveal = fogEvent(2, 2, 2, "fog-region-entry", 100);
    const secondReveal = fogEvent(3, 3, 3, "fog-region-hall", 500);

    const state = deriveRoomWorldStateV2([
      secondReveal,
      boardEvent(1, map),
      firstReveal,
    ]);
    const finalBoard = state.boards.get(map.boardId);
    expect(finalBoard?.revision).toBe(3);
    expect(finalBoard?.fogMask?.revision).toBe(3);
    expect(finalBoard?.fogMask?.revealedRegions.map(({ regionId }) => regionId)).toEqual([
      "fog-region-entry",
      "fog-region-hall",
    ]);
  });
});

function entity(
  entityId: string,
  kind: RoomEntityV2["kind"],
  audience: AudienceV2,
): RoomEntityV2 {
  return {
    schemaVersion: 2,
    entityId,
    revision: 1,
    kind,
    name: entityId,
    description: "visible only to its audience",
    artifactIds: [],
    audience,
    data: {},
    extensions: {},
  };
}

function artifact(artifactId: string, revision: number): RoomArtifactV2 {
  return {
    schemaVersion: 2,
    artifactId,
    revision,
    kind: "map-background",
    title: "地图",
    description: "",
    body: "",
    attachments: [],
    asset: {
      schemaVersion: 1,
      assetId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/webp",
      byteLength: 1_024,
      width: 1_920,
      height: 1_080,
    },
    audience: ROOM,
    locked: false,
    archived: false,
    extensions: {},
  };
}

function item(
  itemId: string,
  reference: BoardItemV1["reference"],
  audience: AudienceV2 = ROOM,
): BoardItemV1 {
  return {
    schemaVersion: 1,
    itemId,
    reference,
    label: itemId,
    position: { x: 1_000, y: 2_000 },
    rotationDegrees: 0,
    scale: 1,
    zIndex: 0,
    locked: false,
    audience,
    extensions: {},
  };
}

function board(
  boardId: string,
  kind: BoardV1["kind"],
  items: BoardItemV1[],
  audience: AudienceV2 = ROOM,
): BoardV1 {
  return {
    schemaVersion: 1,
    boardId,
    revision: 1,
    kind,
    name: boardId,
    description: "",
    audience,
    logicalSize: { width: 10_000, height: 10_000 },
    archived: false,
    items,
    edges: [],
    extensions: {},
  };
}

function entityEvent(
  sequence: number,
  value: RoomEntityV2,
  audience: AudienceV2,
): RoomEventV2 {
  return event(sequence, {
    type: "entity.upserted",
    audience,
    payload: { entity: value },
  });
}

function artifactEvent(sequence: number, value: RoomArtifactV2): RoomEventV2 {
  return event(sequence, {
    type: "artifact.upserted",
    audience: value.audience,
    payload: { artifact: value },
  });
}

function boardEvent(sequence: number, value: BoardV1): RoomEventV2 {
  return event(sequence, {
    type: "board.created",
    audience: value.audience,
    payload: { board: value },
  });
}

function fogEvent(
  sequence: number,
  boardRevision: number,
  maskRevision: number,
  regionId: string,
  offset: number,
): RoomEventV2 {
  return event(sequence, {
    type: "board.fog.revealed",
    audience: ROOM,
    payload: {
      boardId: "board-map",
      boardRevision,
      maskId: "fog-main",
      maskRevision,
      region: {
        regionId,
        points: [
          { x: offset, y: offset },
          { x: offset + 100, y: offset },
          { x: offset + 100, y: offset + 100 },
        ],
      },
    },
  });
}

function event(
  sequence: number,
  body: Pick<RoomEventV2, "type" | "audience" | "payload">,
  sender: SeatV2 = HOST,
): RoomEventV2 {
  return roomEventV2Schema.parse({
    protocolVersion: 2,
    roomId: "room-v2",
    eventId: eventId(sequence),
    sequence,
    sender,
    occurredAt: timestamp(sequence),
    ...body,
  });
}

function eventId(sequence: number): string {
  return `20000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

function timestamp(sequence: number): string {
  return `2026-08-29T12:00:${String(sequence).padStart(2, "0")}.000Z`;
}


describe("seat removal and module selection replay", () => {
  function seatedInvestigators() {
    const history: RoomEventV2[] = [];
    const append = (body: Pick<RoomEventV2, "type" | "audience" | "payload">, sender: SeatV2 = HOST) => {
      const next = event(history.length + 1, body, sender);
      history.push(next);
      return next;
    };
    const cards = [ALICE, BOB].map(seat => ({ ...CHARACTER, id: `card-${seat.seatId}`, name: seat.displayName, ownerPeerId: seat.seatId }));
    append({ type: "table.opened", audience: ROOM, payload: {} });
    for (const [index, seat] of [ALICE, BOB].entries()) {
      append({ type: "table.member.joined", audience: ROOM, payload: { seatId: seat.seatId, displayName: seat.displayName, gameRole: "unassigned" } });
      append({ type: "table.member.updated", audience: ROOM, payload: { seatId: seat.seatId, gameRole: "investigator" } }, seat);
      append({ type: "table.seat.character.assigned", audience: ROOM, payload: { tableSeatId: `human:${seat.seatId}`, character: cards[index] } }, seat);
    }
    const remove = () => append({ type: "table.seat.removed", audience: ROOM, payload: { tableSeatId: `human:${ALICE.seatId}` } });
    return { history, append, cards, remove };
  }

  it.each([ROOM, ALICE_ONLY])("cancels pending seat requests with audience %j and preserves closed, rolled and unrelated checks", audience => {
    const { history, append, cards, remove } = seatedInvestigators();
    const request = (requestId: string, index = 0) => append({ type: "check.requested", audience: index ? ROOM : audience,
      payload: { requestId, characterId: cards[index]!.id, characterName: cards[index]!.name, skillName: "图书馆使用", reason: "Search" } }, index ? BOB : ALICE);
    const authorize = (requestId: string) => append({ type: "check.authorized", audience,
      payload: { requestId, target: 70, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "Proceed" } });
    request("pending");
    request("authorized"); authorize("authorized");
    request("closed");
    append({ type: "check.closed", audience, payload: { requestId: "closed", outcome: "declined", note: "No roll needed" } });
    request("rolled"); authorize("rolled");
    append({ type: "dice.result", audience, payload: { checkRequestId: "rolled", reason: "Search", result: rollPercentile({ target: 70, requiredDifficulty: "regular", rng: () => 2 }) } }, ALICE);
    request("bob", 1);
    const before = deriveRoomWorldStateV2(history);
    const removal = remove();
    const after = reduceRoomWorldStateV2(before, removal);
    for (const requestId of ["pending", "authorized"]) expect(after.checkClosures.get(requestId)).toMatchObject({ requestId, outcome: "cancelled", closedBySeatId: HOST.seatId, closedAt: removal.occurredAt });
    expect(after.checkClosures.get("closed")).toEqual(before.checkClosures.get("closed"));
    expect(after.checkAuthorizations.get("rolled")).toEqual(before.checkAuthorizations.get("rolled"));
    expect(after.checkClosures.has("rolled")).toBe(false);
    expect(after.checkClosures.has("bob")).toBe(false);
    expect(after.tableChecks.inbox).toEqual(["bob"]);
    expect(after.tableSeats.has(`human:${ALICE.seatId}`)).toBe(false);
    expect(after.members.has(ALICE.seatId)).toBe(false);
    expect(after.latestCharacters.get(cards[0]!.id)?.ownerPeerId).toBe(HOST.seatId);
    expect(after.tableSeats.get(`human:${BOB.seatId}`)).toEqual(before.tableSeats.get(`human:${BOB.seatId}`));
    expect(after.latestCharacters.get(cards[1]!.id)).toEqual(before.latestCharacters.get(cards[1]!.id));
    expect(before.checkClosures.has("pending")).toBe(false);
    expect(deriveRoomWorldStateV2(history)).toEqual(after);
    for (const viewer of [ALICE, BOB]) {
      const projected = deriveRoomWorldStateFromViewsV2(history.map(item => projectRoomEventV2(item, viewer)));
      expect(projected.tableSeats.has(`human:${ALICE.seatId}`)).toBe(false);
      expect(projected.latestCharacters.get(cards[0]!.id)?.ownerPeerId).toBe(HOST.seatId);
      expect(projected.checkClosures.has("pending")).toBe(audience.kind === "room" || viewer === ALICE);
      expect(projected.checkRequests.has("pending")).toBe(audience.kind === "room" || viewer === ALICE);
      expect(projected.tableChecks.inbox).toEqual(["bob"]);
    }
    const lateAuthorization = event(history.length + 1, { type: "check.authorized", audience,
      payload: { requestId: "pending", target: 70, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "Late" } });
    expect(() => reduceRoomWorldStateV2(after, lateAuthorization)).toThrow(/closed/);
    const lateRoll = event(history.length + 1, { type: "dice.result", audience, payload: { checkRequestId: "authorized", reason: "Late roll",
      result: rollPercentile({ target: 70, requiredDifficulty: "regular", rng: () => 2 }) } }, ALICE);
    expect(() => reduceRoomWorldStateV2(after, lateRoll)).toThrow(/closed/);
  });

  it.each(["queued", "ready", "choosing", "rolling"] as const)("cancels a removed participant's %s table checks and advances only the remaining queue", phase => {
    const { history, append, cards, remove } = seatedInvestigators();
    const create = (id: string, indexes: number[], direct = true) => append({ type: "table.action", audience: ROOM,
      payload: { action: { kind: "checkTable.create", id, skill: "图书馆使用", reason: "Search", ...(direct ? { orderSelection: "direct" } : {}),
        participants: indexes.map(index => ({ seatId: cards[index]!.ownerPeerId, characterId: cards[index]!.id, characterName: cards[index]!.name, target: 70, difficulty: "regular", bonusDice: 0, penaltyDice: 0 })) } } });
    create("complete", [0]);
    append({ type: "table.action", audience: ROOM, payload: { action: { kind: "checkTable.skip", id: "complete", note: "Already done" } } });
    create("cancelled", [0]);
    append({ type: "table.action", audience: ROOM, payload: { action: { kind: "checkTable.cancel", id: "cancelled" } } });
    if (phase === "queued") create("bob-active", [1]);
    create("affected", phase === "ready" || phase === "choosing" ? [0, 1] : [0], phase !== "ready");
    create("affected-queued", [0]);
    create("bob-next", [1]);
    const before = deriveRoomWorldStateV2(history);
    expect(before.tableChecks.checks.get("affected")?.phase).toBe(phase);
    const removal = remove();
    const after = reduceRoomWorldStateV2(before, removal);
    for (const id of ["affected", "affected-queued"]) expect(after.tableChecks.checks.get(id)).toMatchObject({ phase: "cancelled", deadline: undefined });
    for (const id of ["complete", "cancelled", ...(phase === "queued" ? ["bob-active"] : [])]) expect(after.tableChecks.checks.get(id)).toEqual(before.tableChecks.checks.get(id));
    expect(after.tableChecks.checks.get("bob-next")?.phase).toBe(phase === "queued" ? "queued" : "rolling");
    expect(before.tableChecks.checks.get("affected")?.phase).toBe(phase);
    expect(deriveRoomWorldStateV2(history)).toEqual(after);
    expect(deriveRoomWorldStateFromViewsV2(history.map(item => projectRoomEventV2(item, BOB)))).toEqual(after);
  });

  it("retains recorded rolls when removal cancels a partially rolled group check", () => {
    const { history, append, cards, remove } = seatedInvestigators();
    append({ type: "table.action", audience: ROOM, payload: { action: { kind: "checkTable.create", id: "partial", skill: "图书馆使用", reason: "Search", orderSelection: "direct",
      participants: cards.map(card => ({ seatId: card.ownerPeerId, characterId: card.id, characterName: card.name, target: 70, difficulty: "regular", bonusDice: 0, penaltyDice: 0 })) } } });
    for (const [index, seat] of [ALICE, BOB].entries()) append({ type: "table.action", audience: ROOM,
      payload: { action: { kind: "checkTable.choose", id: "partial", position: index + 1 } } }, seat);
    append({ type: "table.action", audience: ROOM, payload: { action: { kind: "checkTable.advance", id: "partial", lottery: [ALICE.seatId, BOB.seatId] } } });
    append({ type: "dice.result", audience: ROOM, payload: { tableCheckId: "partial", reason: "Search",
      result: rollPercentile({ target: 70, requiredDifficulty: "regular", rng: () => 2 }) } }, ALICE);
    const before = deriveRoomWorldStateV2(history);
    const after = reduceRoomWorldStateV2(before, remove());
    expect(after.tableChecks.checks.get("partial")).toEqual({ ...before.tableChecks.checks.get("partial"), phase: "cancelled", deadline: undefined });
    expect(after.tableChecks.checks.get("partial")?.rolls).toHaveLength(1);
    expect(deriveRoomWorldStateV2(history)).toEqual(after);
  });

  it("preserves another investigator's check initiated by a removed co-KP", () => {
    const { history, append, cards, remove } = seatedInvestigators();
    append({ type: "table.member.updated", audience: ROOM, payload: { seatId: ALICE.seatId, gameRole: "keeper" } }, ALICE);
    const coKeeper = { ...ALICE, gameRole: "keeper" as const };
    for (const [index, card] of cards.entries()) append({ type: "check.requested", audience: index ? BOB_ONLY : ALICE_ONLY,
      payload: { requestId: index ? "co-keeper-for-bob" : "co-keeper-own", characterId: card.id, characterName: card.name, skillName: "图书馆使用", reason: "Search" } }, coKeeper);
    append({ type: "check.authorized", audience: BOB_ONLY, payload: { requestId: "co-keeper-for-bob", target: 70, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "Proceed" } }, coKeeper);
    const before = deriveRoomWorldStateV2(history);
    const after = reduceRoomWorldStateV2(before, remove());
    expect(after.checkClosures.get("co-keeper-own")?.outcome).toBe("cancelled");
    expect(after.checkClosures.has("co-keeper-for-bob")).toBe(false);
    expect(after.checkRequests.get("co-keeper-for-bob")).toEqual(before.checkRequests.get("co-keeper-for-bob"));
    expect(after.checkAuthorizations.get("co-keeper-for-bob")).toEqual(before.checkAuthorizations.get("co-keeper-for-bob"));
    expect(deriveRoomWorldStateV2(history)).toEqual(after);
    const projected = deriveRoomWorldStateFromViewsV2(history.map(item => projectRoomEventV2(item, BOB)));
    expect(projected.checkClosures.has("co-keeper-for-bob")).toBe(false);
    expect(projected.checkAuthorizations.get("co-keeper-for-bob")).toEqual(before.checkAuthorizations.get("co-keeper-for-bob"));
  });

  it.each(["empty", "ai"] as const)("preserves the existing pending-roll guard when manually removing an %s seat", occupantKind => {
    const { history, append } = seatedInvestigators();
    append({ type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: "manual", name: "Manual" } });
    if (occupantKind === "ai") append({ type: "table.seat.ai.assigned", audience: ROOM, payload: { tableSeatId: "manual", displayName: "AI", gameRole: "investigator" } });
    const card = { ...CHARACTER, id: "manual-card", ownerPeerId: occupantKind === "ai" ? "ai:manual" : HOST.seatId };
    append({ type: "table.seat.character.assigned", audience: ROOM, payload: { tableSeatId: "manual", character: card } });
    append({ type: "check.requested", audience: ROOM, payload: { requestId: "manual-pending", characterId: card.id, characterName: card.name, skillName: "图书馆使用", reason: "Search" } });
    const before = deriveRoomWorldStateV2(history);
    const removal = append({ type: "table.seat.removed", audience: ROOM, payload: { tableSeatId: "manual" } });
    expect(() => reduceRoomWorldStateV2(before, removal)).toThrow(/未完成的检定/);
    expect(before.checkClosures.has("manual-pending")).toBe(false);
    expect(before.tableSeats.has("manual")).toBe(true);
  });

  it("physically removes chairs, preserves tombstones across replay and rejects late updates", () => {
    const created = event(1, { type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: "old-chair", name: "Old" } });
    const removed = event(2, { type: "table.seat.removed", audience: ROOM, payload: { tableSeatId: "old-chair", expectedEpoch: 1, removedBySeatId: HOST.seatId } });
    const state = deriveRoomWorldStateV2([created, removed]);
    expect(state.tableSeats.has("old-chair")).toBe(false);
    expect(state.removedTableSeatIds.has("old-chair")).toBe(true);
    expect(state.seatEpochs.get("old-chair")).toBe(2);
    const stale = event(3, { type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: "old-chair", name: "Late rename" } });
    expect(() => reduceRoomWorldStateV2(state, stale)).toThrow();
    const replay = deriveRoomWorldStateV2([created, removed, stale]);
    expect(replay.lastSequence).toBe(3);
    expect(replay.tableSeats.has("old-chair")).toBe(false);
    expect(() => reduceRoomWorldStateV2(state, event(3, { type: "table.seat.claimed", audience: ROOM, payload: { tableSeatId: "old-chair" } }, ALICE))).toThrow();
  });

  it("uses an empty preferred chair, falls back from an occupied preference and preserves reservations", () => {
    const setup = [
      event(1, { type: "table.opened", audience: ROOM, payload: {} }),
      event(2, { type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: "reserved", name: "Reserved" } }),
      event(3, { type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: "preferred", name: "Preferred" } }),
      event(4, { type: "table.member.joined", audience: ROOM, payload: { seatId: ALICE.seatId, displayName: "Alice", gameRole: "unassigned", preferredTableSeatId: "preferred" } }),
      event(5, { type: "table.member.joined", audience: ROOM, payload: { seatId: BOB.seatId, displayName: "Bob", gameRole: "unassigned", preferredTableSeatId: "preferred", createNewSeat: true } }),
    ];
    const state = deriveRoomWorldStateV2(setup);
    expect(state.tableSeats.get("preferred")?.occupantSeatId).toBe(ALICE.seatId);
    expect(state.tableSeats.get(`human:${BOB.seatId}`)?.occupantSeatId).toBe(BOB.seatId);
    expect(state.tableSeats.get("reserved")?.occupantSeatId).toBeUndefined();
    const fallback = deriveRoomWorldStateV2([...setup.slice(0, 4), event(5, { type: "table.member.joined", audience: ROOM, payload: { seatId: BOB.seatId, displayName: "Bob", gameRole: "unassigned", preferredTableSeatId: "missing" } })]);
    expect(fallback.tableSeats.get("reserved")?.occupantSeatId).toBe(BOB.seatId);
  });

  it("does not synthesize a tombstoned human chair on a later member join", () => {
    const chair = `human:${ALICE.seatId}`;
    const state = deriveRoomWorldStateV2([
      event(1, { type: "table.opened", audience: ROOM, payload: {} }),
      event(2, { type: "table.seat.updated", audience: ROOM, payload: { tableSeatId: chair, name: "Reserved" } }),
      event(3, { type: "table.seat.removed", audience: ROOM, payload: { tableSeatId: chair } }),
      event(4, { type: "table.member.joined", audience: ROOM, payload: { seatId: ALICE.seatId, displayName: "Alice", gameRole: "unassigned", preferredTableSeatId: chair } }),
    ]);
    expect(state.tableSeats.has(chair)).toBe(false);
    expect(state.tableSeats.get(`${chair}:1`)?.occupantSeatId).toBe(ALICE.seatId);
  });

  it("retains custom briefing on switch and unmount while clearing stale module-scoped guidance", () => {
    const briefing = { text: "Custom guidance", recommendedSkills: [] };
    const settings = event(1, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: briefing } });
    const switched = event(2, { type: "module.switched", audience: ROOM, payload: { moduleId: "module-b", revision: 2, title: "B" } });
    const unmounted = event(3, { type: "module.unmounted", audience: ROOM, payload: {} });
    const custom = deriveRoomWorldStateV2([settings, switched, unmounted]);
    expect(custom.activeModule).toBeUndefined();
    expect(custom.characterBriefing).toEqual(briefing);
    const scopedSettings = event(1, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: { ...briefing, moduleId: "module-a", moduleRevision: 1 } } });
    expect(deriveRoomWorldStateV2([scopedSettings, switched]).characterBriefing).toBeUndefined();
    const matching = event(1, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: { ...briefing, moduleId: "module-b", moduleRevision: 2 } } });
    expect(deriveRoomWorldStateV2([matching, switched]).characterBriefing?.moduleId).toBe("module-b");
    expect(deriveRoomWorldStateV2([matching, switched, unmounted]).characterBriefing).toBeUndefined();
  });

  it.each(["switch", "revision", "unmount"] as const)("restores unscoped briefing and latest house rules after module intro %s", (transition) => {
    const original = { text: "All investigators know one another.", recommendedSkills: ["Library Use"], allowFullSetRerolls: 0, allowAttributeRerolls: 0, allowAttributeSwap: false };
    const published = { ...original, moduleId: "module-a", moduleRevision: 1, text: "Module A introduction", characteristicMin: 15, characteristicBudget: 480, enforceLimits: true };
    const history = [
      event(1, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: original } }),
      event(2, { type: "module.switched", audience: ROOM, payload: { moduleId: "module-a", revision: 1, title: "A" } }),
      event(3, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: published } }),
    ];
    const before = deriveRoomWorldStateV2(history);
    const changed = transition === "unmount"
      ? event(4, { type: "module.unmounted", audience: ROOM, payload: {} })
      : event(4, { type: "module.switched", audience: ROOM, payload: { moduleId: transition === "revision" ? "module-a" : "module-b", revision: 2, title: "Next" } });
    const { moduleId: _moduleId, moduleRevision: _moduleRevision, ...expected } = published;
    expected.text = original.text;
    expect(reduceRoomWorldStateV2(before, changed).characterBriefing).toEqual(expected);
    expect(deriveRoomWorldStateV2([...history, changed]).characterBriefing).toEqual(expected);
    expect(before.characterBriefing).toEqual(published);
  });

  it("preserves explicitly zero rerolls and false rules when a scoped intro has no earlier unscoped text", () => {
    const rules = { recommendedSkills: [], allowFullSetRerolls: 0, allowAttributeRerolls: 0, allowAttributeSwap: false, enforceLimits: false };
    const settings = event(1, { type: "room.settings.updated", audience: ROOM, payload: { defaultVisibility: "public", characterBriefing: { ...rules, text: "Module-only intro", moduleId: "module-a", moduleRevision: 1 } } });
    const unmounted = event(2, { type: "module.unmounted", audience: ROOM, payload: {} });
    expect(deriveRoomWorldStateV2([settings, unmounted]).characterBriefing).toEqual({ ...rules, text: "" });
  });
});
