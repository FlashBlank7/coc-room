import { describe, expect, it, vi } from "vitest";

import {
  createRoomWorldStateV2,
  deriveRoomWorldStateFromViewsV2,
  deriveRoomWorldStateV2,
  projectRoomEventFromWorldV2,
  reduceRoomWorldStateV2,
  roomEventV2Schema,
  type AudienceTargetV2,
  type AudienceV2,
  type BoardItemV1,
  type BoardV1,
  type RoomEventV2,
  type RoomEventViewV2,
  type RoomWorldStateV2,
  type SeatV2,
} from "../src";

const HOST: SeatV2 = { seatId: "host", role: "host", displayName: "KP", extensions: {} };
const ALICE: SeatV2 = { seatId: "alice", role: "player", displayName: "Alice", extensions: {} };
const BOB: SeatV2 = { seatId: "bob", role: "player", displayName: "Bob", extensions: {} };
const ROOM: AudienceV2 = { kind: "room" };
const PRIVATE: AudienceV2 = { kind: "seats", seatIds: [ALICE.seatId] };

type EventBody = {
  [Type in RoomEventV2["type"]]: Pick<Extract<RoomEventV2, { type: Type }>, "type" | "payload">;
}[RoomEventV2["type"]];

function event(sequence: number, body: EventBody, audience: AudienceV2 = ROOM, sender = HOST): RoomEventV2 {
  return roomEventV2Schema.parse({
    protocolVersion: 2, roomId: "perf-parity", sequence,
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    occurredAt: "2026-12-07T00:00:00.000Z", sender, audience, ...body,
  });
}

function item(itemId: string): BoardItemV1 {
  return {
    schemaVersion: 1, itemId, reference: { kind: "text", text: itemId }, label: itemId,
    position: { x: 100, y: 200 }, rotationDegrees: 0, scale: 1, zIndex: 0, locked: false,
    audience: ROOM, extensions: {},
  };
}

function board(boardId: string, audience: AudienceV2 = ROOM): BoardV1 {
  return {
    schemaVersion: 1, boardId, revision: 1, kind: "map", name: boardId, description: "",
    audience, logicalSize: { width: 1_000, height: 1_000 }, archived: false,
    items: [], edges: [], extensions: {},
  };
}

function richLog(): RoomEventV2[] {
  const map = board("map");
  map.items = [{ ...item("token"), reference: { kind: "entity", entityId: "investigator-token" } }, item("note")];
  map.fogMask = {
    schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience: ROOM,
    revealedRegions: [], extensions: {},
  };
  const edge = {
    schemaVersion: 1 as const, edgeId: "edge", fromItemId: "token", toItemId: "note",
    kind: "related", label: "connection", audience: ROOM, extensions: {},
  };
  const bodies: [EventBody, AudienceV2?, SeatV2?][] = [
    [{ type: "table.opened", payload: {} }],
    [{ type: "table.member.joined", payload: { seatId: ALICE.seatId, displayName: "Alice", gameRole: "unassigned" } }],
    [{ type: "table.member.joined", payload: { seatId: BOB.seatId, displayName: "Bob", gameRole: "unassigned" } }],
    [{ type: "table.member.updated", payload: { seatId: ALICE.seatId, gameRole: "investigator" } }, ROOM, ALICE],
    [{ type: "table.member.updated", payload: { seatId: BOB.seatId, gameRole: "investigator" } }, ROOM, BOB],
    [{ type: "table.seat.updated", payload: { tableSeatId: "human:bob", name: "Bob's chair" } }],
    [{ type: "chat.message", payload: { message: "Private observation", format: "plain" } }, PRIVATE],
    [{ type: "entity.upserted", payload: { entity: {
      schemaVersion: 2, entityId: "secret", revision: 1, kind: "clue", name: "Secret clue",
      description: "Alice alone knows", audience: PRIVATE, artifactIds: [], data: {}, extensions: {},
    } } }, PRIVATE],
    [{ type: "entity.upserted", payload: { entity: {
      schemaVersion: 2, entityId: "investigator-token", revision: 1, kind: "character", name: "Alice's investigator",
      description: "Public character token", audience: ROOM, artifactIds: [],
      data: { characterId: "alice-character", ownerSeatId: ALICE.seatId }, extensions: {},
    } } }],
    [{ type: "board.created", payload: { board: map } }],
    [{ type: "board.created", payload: { board: board("spare", PRIVATE) } }, PRIVATE],
    [{ type: "audience.expanded", payload: { target: { kind: "board", boardId: "spare" }, audience: ROOM } }],
    [{ type: "board.activated", payload: { boardId: "map" } }],
    [{ type: "chat.message", payload: { message: "Move the token", format: "plain" } }],
    [{ type: "board.item.upserted", payload: { boardId: "map", boardRevision: 2, item: { ...map.items[0]!, position: { x: 500, y: 600 } } } }],
    [{ type: "board.edge.upserted", payload: { boardId: "map", boardRevision: 3, edge } }],
    [{ type: "board.fog.revealed", payload: { boardId: "map", boardRevision: 4, maskId: "fog", maskRevision: 2,
      region: { regionId: "entry", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] },
    } }],
    [{ type: "audience.expanded", payload: { target: { kind: "board-item", boardId: "map", itemId: "token" }, audience: ROOM } }],
    [{ type: "audience.expanded", payload: { target: { kind: "board-edge", boardId: "map", edgeId: "edge" }, audience: ROOM } }],
    [{ type: "audience.expanded", payload: { target: { kind: "fog-mask", boardId: "map", maskId: "fog" }, audience: ROOM } }],
    [{ type: "board.edge.removed", payload: { boardId: "map", boardRevision: 5, edgeId: "edge" } }],
    [{ type: "board.item.removed", payload: { boardId: "map", boardRevision: 6, itemId: "note" } }],
    [{ type: "board.updated", payload: { board: { ...map, revision: 7, name: "Updated map", items: [item("token")] } } }],
    [{ type: "table.member.updated", payload: { seatId: BOB.seatId, gameRole: "keeper" } }, ROOM, BOB],
    [{ type: "chat.message", payload: { message: "Done", format: "markdown" } }],
  ];
  return bodies.map(([body, audience, sender], index) => event(index + 1, body, audience, sender));
}

function replayViewsIncrementally(views: readonly RoomEventViewV2[]): RoomWorldStateV2 {
  let state = createRoomWorldStateV2();
  for (const view of views) state = view.view === "full"
    ? reduceRoomWorldStateV2(state, view.event, { replay: true, projected: true })
    : { ...state, lastSequence: view.sequence };
  return state;
}

describe("V2 reducer replay parity and board copying", () => {
  it("matches incremental authority replay and projected seat replay for a rich log", () => {
    const events = richLog();
    const incremental = events.reduce((state, next) => reduceRoomWorldStateV2(state, next, { replay: true }), createRoomWorldStateV2());
    const derived = deriveRoomWorldStateV2([...events].reverse());
    expect(derived).toEqual(incremental);
    expect(derived.boards.get("map")).toMatchObject({ revision: 7, name: "Updated map", edges: [] });
    expect(derived.boards.get("spare")?.audience).toEqual(ROOM);
    for (const viewer of [HOST, ALICE, BOB]) {
      const views = events.map(next => projectRoomEventFromWorldV2(derived, next, viewer));
      const replayed = deriveRoomWorldStateFromViewsV2([...views].reverse());
      expect(replayed).toEqual(replayViewsIncrementally(views));
      if (viewer !== HOST) {
        expect(views.every(view => view.view === "full")).toBe(true);
        expect(replayed).toEqual(derived);
      }
    }
    const aliceViews = events.map(next => projectRoomEventFromWorldV2(derived, next, ALICE));
    expect(aliceViews[6]?.view).toBe("full");
    const restrictedBob = { ...BOB, gameRole: "investigator" as const };
    const bobViews = events.map(next => projectRoomEventFromWorldV2(derived, next, restrictedBob));
    expect(bobViews[6]?.view).toBe("redacted");
    const bobWorld = deriveRoomWorldStateFromViewsV2(bobViews);
    expect([...bobWorld.entities.keys()]).toEqual(["investigator-token"]);
    expect(bobWorld.entities.get("investigator-token")).toEqual(derived.entities.get("investigator-token"));
    expect(bobWorld.boards).toEqual(derived.boards);
    expect(bobWorld.tableSeats).toEqual(derived.tableSeats);
    expect(bobWorld.members).toEqual(derived.members);
    expect(bobWorld.lastSequence).toBe(derived.lastSequence);
    expect(bobWorld.activeBoardId).toBe("map");
    expect(bobWorld.eventAudiences.has(events[6]!.eventId)).toBe(false);
    expect(bobWorld.eventAudiences.has(events[7]!.eventId)).toBe(false);
  });

  it("parses public events once and reuses events parsed at replay boundaries", () => {
    const events = richLog();
    const views: RoomEventViewV2[] = events.map(next => ({ view: "full", event: next }));
    const parse = vi.spyOn(roomEventV2Schema, "parse");
    try {
      reduceRoomWorldStateV2(createRoomWorldStateV2(), events[0]!);
      expect(parse).toHaveBeenCalledTimes(1);
      parse.mockClear();
      deriveRoomWorldStateV2(events);
      deriveRoomWorldStateFromViewsV2(views);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("retains board identities for chat and clones only the board changed by each write", () => {
    const events = richLog();
    let state = createRoomWorldStateV2();
    for (const next of events) {
      const previous = state;
      const snapshot = structuredClone(previous);
      state = reduceRoomWorldStateV2(previous, next, { replay: true });
      expect(previous).toEqual(snapshot);
      const changedBoardId = next.type.startsWith("board.") && next.type !== "board.activated"
        ? ("board" in next.payload ? next.payload.board.boardId : "boardId" in next.payload ? next.payload.boardId : undefined)
        // This log's child expansions repeat ROOM; only the empty spare board publishes new visibility.
        : next.type === "audience.expanded" && next.payload.target.kind === "board" ? next.payload.target.boardId : undefined;
      if (changedBoardId === undefined) expect(state.boards).toBe(previous.boards);
      else expect(state.boards).not.toBe(previous.boards);
      for (const [id, value] of previous.boards) {
        if (id === changedBoardId) {
          const changed = state.boards.get(id)!;
          expect(changed).not.toBe(value);
          expect(changed.items).not.toBe(value.items);
          expect(changed.logicalSize).not.toBe(value.logicalSize);
          if (value.fogMask && changed.fogMask) expect(changed.fogMask).not.toBe(value.fogMask);
        } else expect(state.boards.get(id)).toBe(value);
      }
    }
  });

  it("keeps previous nested board snapshots isolated after an audience expansion", () => {
    const nested = { history: ["initial"] };
    const source = { ...board("private", PRIVATE), extensions: { nested } };
    const created = event(1, { type: "board.created", payload: { board: source } }, PRIVATE);
    const before = deriveRoomWorldStateV2([created]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "board", boardId: "private" }, audience: ROOM,
    } }));
    const previous = before.boards.get("private")!;
    const changed = after.boards.get("private")!;
    changed.logicalSize.width = 500;
    changed.extensions.extra = true;
    expect(changed.extensions.nested).not.toBe(previous.extensions.nested);
    expect(previous.extensions.nested).not.toBe(nested);
    nested.history.push("external mutation");
    expect(previous.logicalSize.width).toBe(1_000);
    expect(previous.extensions).toEqual({ nested: { history: ["initial"] } });
    expect(changed.extensions.nested).toEqual({ history: ["initial"] });
    expect(previous.audience).toEqual(PRIVATE);
    expect(created.type === "board.created" && created.payload.board.audience).toEqual(PRIVATE);
  });

  it("preserves Error identity, hidden metadata and cyclic causes across board snapshots", () => {
    const failure = new TypeError("board extension failed");
    const cause = new RangeError("underlying failure");
    const metadata = { history: ["initial"], owner: failure };
    const annotation = Symbol("hidden metadata");
    Object.defineProperties(failure, {
      name: { value: "BoardTypeError", writable: true, configurable: true },
      cause: { value: cause, writable: true, configurable: true },
      [annotation]: { value: metadata, writable: false, configurable: false },
    });
    Object.defineProperty(cause, "cause", { value: failure, writable: true, configurable: true });
    const source = { ...board("error", PRIVATE), extensions: { failure, cause, metadata } };
    const before = deriveRoomWorldStateV2([event(1, { type: "board.created", payload: { board: source } }, PRIVATE)]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "board", boardId: source.boardId }, audience: ROOM,
    } }));
    const previous = before.boards.get(source.boardId)!.extensions as typeof source.extensions;
    const changed = after.boards.get(source.boardId)!.extensions as typeof source.extensions;
    for (const current of [previous, changed]) {
      expect(current.failure).toBeInstanceOf(TypeError);
      expect(current.cause).toBeInstanceOf(RangeError);
      expect(Object.prototype.toString.call(current.failure)).toBe("[object Error]");
      expect(current.failure.name).toBe("BoardTypeError");
      expect(current.failure.message).toBe(failure.message);
      expect(current.failure.stack).toBe(failure.stack);
      expect(current.cause.message).toBe(cause.message);
      expect(current.cause.stack).toBe(cause.stack);
      expect(Object.getOwnPropertyDescriptor(current.failure, "cause")?.value).toBe(current.cause);
      expect(Object.getOwnPropertyDescriptor(current.cause, "cause")?.value).toBe(current.failure);
      expect(current.metadata.owner).toBe(current.failure);
      expect(Object.getOwnPropertyDescriptor(current.failure, annotation)).toEqual({
        value: current.metadata, enumerable: false, writable: false, configurable: false,
      });
      for (const key of ["name", "message", "stack"]) {
        expect(Object.getOwnPropertyDescriptor(current.failure, key)).toEqual(Object.getOwnPropertyDescriptor(failure, key));
      }
    }
    expect(previous.failure).not.toBe(failure);
    expect(changed.failure).not.toBe(previous.failure);
    expect(changed.cause).not.toBe(previous.cause);
    expect(changed.metadata).not.toBe(previous.metadata);
    changed.metadata.history.push("new snapshot");
    expect(previous.metadata.history).toEqual(["initial"]);
    expect(metadata.history).toEqual(["initial"]);
  });

  it("copies hidden plain-object properties with their descriptors without invoking accessors or constructors", () => {
    const constructor = vi.fn(() => { throw new Error("custom constructor must not run"); });
    const getter = vi.fn(() => { throw new Error("getter must not run"); });
    const customError = new Error("custom stack accessor");
    Object.defineProperty(customError, "stack", { get: getter, configurable: true });
    const metadata = { history: ["initial"] };
    const detail = Object.create({ constructor }) as { message: string; cause: unknown; metadata: typeof metadata };
    Object.defineProperties(detail, {
      message: { value: "hidden message", writable: false, configurable: false },
      cause: { value: detail, writable: true, configurable: true },
      metadata: { value: metadata, writable: false, configurable: false },
      computed: { get: getter, enumerable: false, configurable: true },
    });
    const source = { ...board("hidden", PRIVATE), extensions: { detail, metadata, customError } };
    const before = deriveRoomWorldStateV2([event(1, { type: "board.created", payload: { board: source } }, PRIVATE)]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "board", boardId: source.boardId }, audience: ROOM,
    } }));
    const previous = before.boards.get(source.boardId)!.extensions as typeof source.extensions;
    const changed = after.boards.get(source.boardId)!.extensions as typeof source.extensions;
    for (const current of [previous, changed]) {
      expect(Object.getPrototypeOf(current.detail)).toBe(Object.getPrototypeOf(detail));
      expect(Object.getOwnPropertyDescriptor(current.detail, "message")).toEqual(Object.getOwnPropertyDescriptor(detail, "message"));
      expect(Object.getOwnPropertyDescriptor(current.detail, "computed")).toEqual(Object.getOwnPropertyDescriptor(detail, "computed"));
      expect(Object.getOwnPropertyDescriptor(current.customError, "stack")).toEqual(Object.getOwnPropertyDescriptor(customError, "stack"));
      expect(current.detail.cause).toBe(current.detail);
      expect(current.detail.metadata).toBe(current.metadata);
      expect(Object.getOwnPropertyDescriptor(current.detail, "metadata")).toEqual({
        value: current.metadata, enumerable: false, writable: false, configurable: false,
      });
    }
    expect(previous.detail).not.toBe(detail);
    expect(changed.detail).not.toBe(previous.detail);
    changed.metadata.history.push("new snapshot");
    expect(previous.metadata.history).toEqual(["initial"]);
    expect(metadata.history).toEqual(["initial"]);
    expect(constructor).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();
  });

  it("publishes a populated private board only through a complete snapshot with matching child audiences", () => {
    const privateMap = board("private-map", PRIVATE);
    privateMap.items = ["a", "b"].map(id => ({ ...item(id), audience: PRIVATE, extensions: { nested: { tags: [id] } } }));
    privateMap.edges = [{ schemaVersion: 1, edgeId: "link", fromItemId: "a", toItemId: "b", kind: "related", label: "",
      audience: PRIVATE, extensions: { nested: { tags: ["link"] } } }];
    privateMap.fogMask = { schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience: PRIVATE,
      revealedRegions: [], extensions: { nested: { tags: ["fog"] } } };
    const created = event(1, { type: "board.created", payload: { board: privateMap } }, PRIVATE);
    const before = deriveRoomWorldStateV2([created]);
    const snapshot = structuredClone(before);
    const targets = [
      { kind: "board" as const, boardId: "private-map" },
      { kind: "board-item" as const, boardId: "private-map", itemId: "a" },
      { kind: "board-edge" as const, boardId: "private-map", edgeId: "link" },
      { kind: "fog-mask" as const, boardId: "private-map", maskId: "fog" },
    ];
    for (const target of targets) {
      expect(() => reduceRoomWorldStateV2(before, event(2, {
        type: "audience.expanded", payload: { target, audience: ROOM },
      }))).toThrow(/non-empty board|exceeds board|board and endpoint audience/);
      expect(before).toEqual(snapshot);
    }
    const publishedMap: BoardV1 = {
      ...privateMap, revision: 2, audience: ROOM,
      items: privateMap.items.map(value => ({ ...value, audience: ROOM })),
      edges: privateMap.edges.map(value => ({ ...value, audience: ROOM })),
      fogMask: { ...privateMap.fogMask, audience: ROOM },
    };
    const published = event(2, { type: "board.updated", payload: { board: publishedMap } });
    const after = reduceRoomWorldStateV2(before, published);
    expect(after).toEqual(deriveRoomWorldStateV2([published, created]));
    const current = after.boards.get("private-map")!;
    const previous = before.boards.get("private-map")!;
    expect(current.audience).toEqual(ROOM);
    expect(current.items.every(value => value.audience.kind === "room")).toBe(true);
    expect(current.edges[0]?.audience).toEqual(ROOM);
    expect(current.fogMask?.audience).toEqual(ROOM);
    expect(current.items[0]?.extensions.nested).not.toBe(previous.items[0]?.extensions.nested);
    expect(current.edges[0]?.extensions.nested).not.toBe(previous.edges[0]?.extensions.nested);
    expect(current.fogMask?.extensions.nested).not.toBe(previous.fogMask?.extensions.nested);
    expect(before).toEqual(snapshot);
  });

  it("isolates nested legacy extensions after an audience expansion when a callback prevents structured cloning", () => {
    const legacyCallback = () => "legacy";
    const date = new Date("2026-12-07T00:00:00.000Z");
    const pattern = /clue/gi;
    pattern.lastIndex = 2;
    const annotation = Symbol("annotation");
    const nested = { count: 1, [annotation]: { label: "original" } };
    Object.defineProperty(nested, "__proto__", { value: { label: "own" }, enumerable: true });
    const value = { ...board("legacy", PRIVATE), extensions: { legacyCallback, nested, date, pattern } };
    const before = deriveRoomWorldStateV2([event(1, { type: "board.created", payload: { board: value } }, PRIVATE)]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "board", boardId: "legacy" }, audience: ROOM,
    } }));
    const previous = before.boards.get("legacy")!;
    const changed = after.boards.get("legacy")!;
    const changedNested = changed.extensions.nested as typeof nested;
    const previousNested = previous.extensions.nested as typeof nested;
    changedNested.count = 2;
    expect(previousNested.count).toBe(1);
    changedNested[annotation].label = "updated";
    expect(previousNested[annotation].label).toBe("original");
    expect(Object.getPrototypeOf(changedNested)).toBe(Object.prototype);
    const own = (record: object) => Object.getOwnPropertyDescriptor(record, "__proto__")?.value as { label: string };
    own(changedNested).label = "updated";
    expect(own(previousNested).label).toBe("own");
    expect(changed.extensions.date).not.toBe(previous.extensions.date);
    (changed.extensions.date as Date).setTime(0);
    expect((previous.extensions.date as Date).getTime()).toBe(Date.parse("2026-12-07T00:00:00.000Z"));
    expect((previous.extensions.date as Date).getTime()).toBe(date.getTime());
    const changedPattern = changed.extensions.pattern as RegExp;
    const previousPattern = previous.extensions.pattern as RegExp;
    expect(changedPattern).not.toBe(previousPattern);
    expect([changedPattern.source, changedPattern.flags, changedPattern.lastIndex]).toEqual(["clue", "gi", 2]);
    changedPattern.lastIndex = 5;
    expect(previousPattern.lastIndex).toBe(2);
    expect(value.extensions.nested.count).toBe(1);
    expect(changed.extensions.legacyCallback).toBe(legacyCallback);
    expect(previous.extensions.legacyCallback).toBe(legacyCallback);
    expect(previous).not.toBe(value);
  });

  it.skipIf(typeof SharedArrayBuffer === "undefined")("isolates shared backing bytes on board expansion without a callback", () => {
    const buffer = new SharedArrayBuffer(4);
    const bytes = new Uint8Array(buffer, 1, 2);
    const view = new DataView(buffer, 2, 2);
    bytes.set([5, 6]);
    const value = { ...board("shared-bytes", PRIVATE), extensions: { buffer, bytes, view } };
    const before = deriveRoomWorldStateV2([event(1, { type: "board.created", payload: { board: value } }, PRIVATE)]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "board", boardId: value.boardId }, audience: ROOM,
    } }));
    const previous = before.boards.get(value.boardId)!.extensions as typeof value.extensions;
    const changed = after.boards.get(value.boardId)!.extensions as typeof value.extensions;
    expect(changed.bytes.buffer).toBe(changed.buffer);
    expect(changed.view.buffer).toBe(changed.buffer);
    expect(changed.bytes.byteOffset).toBe(1);
    expect(changed.bytes.byteLength).toBe(2);
    changed.bytes[0] = 9;
    changed.view.setUint8(0, 8);
    expect([...new Uint8Array(changed.buffer)]).toEqual([0, 9, 8, 0]);
    expect([...new Uint8Array(previous.buffer)]).toEqual([0, 5, 6, 0]);
    expect([...new Uint8Array(buffer)]).toEqual([0, 5, 6, 0]);
  });

  it("deeply copies legacy collections and cycles across all board extension namespaces", () => {
    const nested = { count: 1 };
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const sharedBytes = typeof SharedArrayBuffer === "undefined" ? undefined : new Uint8Array(new SharedArrayBuffer(2));
    sharedBytes?.set([5, 6]);
    const graph = {
      nested, array: [nested], map: new Map<object, object>(), set: new Set<object>(),
      bytes, sharedBytes, offsetBytes: new Uint8Array(bytes.buffer, 1, 2), self: undefined as unknown,
    };
    graph.self = graph;
    graph.map.set(nested, nested);
    graph.map.set(graph, graph);
    graph.set.add(nested);
    graph.set.add(graph);
    const audience: AudienceV2 = { kind: "seats", seatIds: [ALICE.seatId, BOB.seatId] };
    const value = board("legacy-collections", audience);
    value.extensions = { legacyCallback: () => "legacy", graph };
    value.items = ["a", "b"].map(id => ({ ...item(id), audience, extensions: { graph } }));
    value.edges = [{ schemaVersion: 1, edgeId: "link", fromItemId: "a", toItemId: "b", kind: "related", label: "",
      audience, extensions: { graph } }];
    value.fogMask = { schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience,
      revealedRegions: [], extensions: { graph } };
    const before = deriveRoomWorldStateV2([event(1, { type: "board.created", payload: { board: value } }, audience)]);
    const after = reduceRoomWorldStateV2(before, event(2, { type: "audience.expanded", payload: {
      target: { kind: "fog-mask", boardId: value.boardId, maskId: "fog" },
      audience: { kind: "seats", seatIds: [BOB.seatId, ALICE.seatId] },
    } }, audience));
    const previous = before.boards.get(value.boardId)!;
    const changed = after.boards.get(value.boardId)!;
    const previousGraph = previous.extensions.graph as typeof graph;
    const changedGraph = changed.extensions.graph as typeof graph;
    expect(previousGraph).not.toBe(graph);
    expect(changedGraph).not.toBe(previousGraph);
    for (const [current, earlier] of [
      [changed.items[0]!.extensions, previous.items[0]!.extensions],
      [changed.edges[0]!.extensions, previous.edges[0]!.extensions],
      [changed.fogMask!.extensions, previous.fogMask!.extensions],
    ]) {
      expect(current).not.toBe(earlier);
      expect(current!.graph).toBe(changedGraph);
    }
    expect(changedGraph.self).toBe(changedGraph);
    expect(changedGraph.array[0]).toBe(changedGraph.nested);
    expect(changedGraph.map.get(changedGraph.nested)).toBe(changedGraph.nested);
    expect(changedGraph.map.get(changedGraph)).toBe(changedGraph);
    expect(changedGraph.set.has(changedGraph.nested)).toBe(true);
    expect(changedGraph.set.has(changedGraph)).toBe(true);
    expect(changedGraph.offsetBytes.buffer).toBe(changedGraph.bytes.buffer);
    expect(changedGraph.offsetBytes.byteOffset).toBe(1);
    expect(changedGraph.offsetBytes).toHaveLength(2);
    changedGraph.nested.count = 2;
    changedGraph.array.push({ count: 3 });
    changedGraph.map.clear();
    changedGraph.set.clear();
    changedGraph.offsetBytes[0] = 9;
    expect(changedGraph.bytes[1]).toBe(9);
    expect(previousGraph.nested.count).toBe(1);
    expect(previousGraph.array).toHaveLength(1);
    expect(previousGraph.map.size).toBe(2);
    expect(previousGraph.set.size).toBe(2);
    expect([...previousGraph.bytes]).toEqual([1, 2, 3, 4]);
    if (changedGraph.sharedBytes && previousGraph.sharedBytes && sharedBytes) {
      changedGraph.sharedBytes[0] = 9;
      expect([...previousGraph.sharedBytes]).toEqual([5, 6]);
      expect([...sharedBytes]).toEqual([5, 6]);
    }
    expect(nested.count).toBe(1);
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });

  it("keeps board identities for equal audiences and preserves changed seat ordering", () => {
    const targets: Extract<AudienceTargetV2, { kind: "board" | "board-item" | "board-edge" | "fog-mask" }>[] = [
      { kind: "board", boardId: "empty" },
      { kind: "board-item", boardId: "map", itemId: "a" },
      { kind: "board-edge", boardId: "map", edgeId: "link" },
      { kind: "fog-mask", boardId: "map", maskId: "fog" },
    ];
    const ordered: AudienceV2 = { kind: "seats", seatIds: [ALICE.seatId, BOB.seatId] };
    const reversed: AudienceV2 = { kind: "seats", seatIds: [BOB.seatId, ALICE.seatId] };
    for (const audience of [ROOM, ordered]) {
      const map = board("map", audience);
      map.items = ["a", "b"].map(id => ({ ...item(id), audience }));
      map.edges = [{ schemaVersion: 1, edgeId: "link", fromItemId: "a", toItemId: "b", kind: "related", label: "", audience, extensions: {} }];
      map.fogMask = { schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience, revealedRegions: [], extensions: {} };
      const events = [
        event(1, { type: "board.created", payload: { board: map } }, audience),
        event(2, { type: "board.created", payload: { board: board("empty", audience) } }, audience),
      ];
      let state = deriveRoomWorldStateV2(events);
      for (const target of targets) {
        const previous = state;
        const expanded = event(state.lastSequence + 1, { type: "audience.expanded", payload: { target, audience } }, audience);
        events.push(expanded);
        state = reduceRoomWorldStateV2(previous, expanded);
        expect(state.boards).toBe(previous.boards);
        expect(state.boards.get("map")).toBe(previous.boards.get("map"));
        expect(state.boards.get("empty")).toBe(previous.boards.get("empty"));
        expect(state.lastSequence).toBe(previous.lastSequence + 1);
        expect(state.eventAudiences.get(expanded.eventId)).toEqual(audience);
      }
      expect(state).toEqual(deriveRoomWorldStateV2(events));
      if (audience.kind !== "seats") continue;
      for (const target of targets) {
        const previous = state;
        const expanded = event(state.lastSequence + 1, { type: "audience.expanded", payload: { target, audience: reversed } }, reversed);
        events.push(expanded);
        state = reduceRoomWorldStateV2(previous, expanded);
        expect(state.boards).not.toBe(previous.boards);
        expect(state.boards.get(target.boardId)).not.toBe(previous.boards.get(target.boardId));
        expect(state.boards.get(target.boardId === "map" ? "empty" : "map")).toBe(previous.boards.get(target.boardId === "map" ? "empty" : "map"));
        const current = state.boards.get(target.boardId)!;
        const actual = target.kind === "board" ? current.audience
          : target.kind === "board-item" ? current.items.find(value => value.itemId === target.itemId)!.audience
          : target.kind === "board-edge" ? current.edges.find(value => value.edgeId === target.edgeId)!.audience
          : current.fogMask!.audience;
        expect(actual).toEqual(reversed);
        expect(previous.boards.get(target.boardId)).not.toEqual(current);
      }
      expect(state).toEqual(deriveRoomWorldStateV2(events));
    }
  });

  it("updates historical event audiences even when the board audience already matches", () => {
    const map = board("map", PRIVATE);
    map.items = ["a", "b"].map(id => ({ ...item(id), audience: PRIVATE }));
    const edge = { schemaVersion: 1 as const, edgeId: "link", fromItemId: "a", toItemId: "b", kind: "related", label: "", audience: PRIVATE, extensions: {} };
    map.fogMask = { schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience: PRIVATE, revealedRegions: [], extensions: {} };
    const region = { regionId: "entry", points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] };
    const events = [
      event(1, { type: "board.created", payload: { board: board("empty", PRIVATE) } }, PRIVATE),
      event(2, { type: "board.updated", payload: { board: { ...board("empty"), revision: 2 } } }),
      event(3, { type: "board.created", payload: { board: map } }, PRIVATE),
      event(4, { type: "board.item.upserted", payload: { boardId: "map", boardRevision: 2, item: map.items[0]! } }, PRIVATE),
      event(5, { type: "board.edge.upserted", payload: { boardId: "map", boardRevision: 3, edge } }, PRIVATE),
      event(6, { type: "board.fog.revealed", payload: { boardId: "map", boardRevision: 4, maskId: "fog", maskRevision: 2, region } }, PRIVATE),
      event(7, { type: "board.updated", payload: { board: {
        ...map, revision: 5, audience: ROOM, items: map.items.map(value => ({ ...value, audience: ROOM })),
        edges: [{ ...edge, audience: ROOM }], fogMask: { ...map.fogMask, revision: 2, audience: ROOM, revealedRegions: [region] },
      } } }),
    ];
    let state = deriveRoomWorldStateV2(events);
    const expansions: [AudienceTargetV2, RoomEventV2][] = [
      [{ kind: "board", boardId: "empty" }, events[0]!],
      [{ kind: "board-item", boardId: "map", itemId: "a" }, events[3]!],
      [{ kind: "board-edge", boardId: "map", edgeId: "link" }, events[4]!],
      [{ kind: "fog-mask", boardId: "map", maskId: "fog" }, events[5]!],
    ];
    for (const [target, historical] of expansions) {
      const previous = state;
      expect(previous.eventAudiences.get(historical.eventId)).toEqual(PRIVATE);
      const expanded = event(state.lastSequence + 1, { type: "audience.expanded", payload: { target, audience: ROOM } });
      events.push(expanded);
      state = reduceRoomWorldStateV2(previous, expanded);
      expect(state.boards).toBe(previous.boards);
      expect(state.eventAudiences.get(historical.eventId)).toEqual(ROOM);
      expect(previous.eventAudiences.get(historical.eventId)).toEqual(PRIVATE);
      expect(state.eventAudiences.get(expanded.eventId)).toEqual(ROOM);
      expect(projectRoomEventFromWorldV2(state, historical, BOB).view).toBe("full");
    }
    expect(state).toEqual(deriveRoomWorldStateV2(events));
  });

  it("keeps schema, room, sequence, duplicate and audience guards at public and replay boundaries", () => {
    const first = event(1, { type: "chat.message", payload: { message: "Hello", format: "plain" } });
    const state = reduceRoomWorldStateV2(createRoomWorldStateV2(), first);
    expect(() => reduceRoomWorldStateV2(state, { ...first, sequence: 2 })).toThrow(/Duplicate V2 event ID/);
    expect(() => reduceRoomWorldStateV2(state, { ...first, roomId: "other" })).toThrow(/different room/);
    expect(() => reduceRoomWorldStateV2(state, first)).toThrow(/does not follow/);
    expect(() => deriveRoomWorldStateV2([first, first])).toThrow(/Duplicate V2 event ID/);
    expect(() => deriveRoomWorldStateV2([{ ...first, protocolVersion: 1 } as unknown as RoomEventV2])).toThrow();
    expect(() => deriveRoomWorldStateFromViewsV2([{ view: "full", event: { ...first, protocolVersion: 1 } } as unknown as RoomEventViewV2])).toThrow();
    const privateBoard = event(1, { type: "board.created", payload: { board: board("private", PRIVATE) } }, PRIVATE);
    const activate = event(2, { type: "board.activated", payload: { boardId: "private" } });
    expect(() => deriveRoomWorldStateV2([privateBoard, activate])).toThrow(/audience/);
    expect(() => deriveRoomWorldStateFromViewsV2([{ view: "full", event: privateBoard }, { view: "full", event: activate }])).toThrow(/audience/);
  });
});
