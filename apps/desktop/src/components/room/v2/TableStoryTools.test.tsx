// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClueDeliveryV2, createRoomWorldStateV2, reduceRoomWorldStateV2, roomEventV2Schema, type ModulePackageV1, type RoomEventProposalV2, type RoomEventV2 } from "@coc-room/protocol";
import { miniHostSeat, miniPlayerSeat, miniInvestigator, miniModule } from "../../../test/scenarios/mini-investigation";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { moduleClueArtifactId } from "../../../lib/module-clue-id";
import { StoryEventCard, TableClueSharing, TableStoryTools } from "./TableStoryTools";
import { TableActivityCanvas } from "./TableActivities";
import { SeatInventoryDrawerV2 } from "./SeatInventoryDrawerV2";

afterEach(cleanup);

function setup() {
  const other = { ...miniInvestigator, id: "other-character", name: "夏", ownerPeerId: "other-seat" };
  let world = { ...createRoomWorldStateV2("story-tools-room"), latestCharacters: new Map([[miniInvestigator.id, miniInvestigator], [other.id, other]]) };
  const events: RoomEventV2[] = [];
  const submit = (sender: typeof miniHostSeat) => vi.fn(async (proposal: RoomEventProposalV2) => {
    const event = roomEventV2Schema.parse({ protocolVersion: 2, roomId: world.roomId, eventId: crypto.randomUUID(), sequence: events.length + 1, occurredAt: new Date().toISOString(), sender, ...proposal });
    events.push(event); world = { ...reduceRoomWorldStateV2(world, event), latestCharacters: world.latestCharacters };
  });
  const host = { isHost: true, localSeat: miniHostSeat, submitConfirmed: submit(miniHostSeat) } as unknown as RoomSessionV2;
  const player = { isHost: false, localSeat: miniPlayerSeat, submitConfirmed: submit(miniPlayerSeat) } as unknown as RoomSessionV2;
  const module: ModulePackageV1 = structuredClone(miniModule);
  module.clues[0]!.sourceRefs = [{ sourceId: "source-private", start: 0, end: 30, excerpt: "KEEPER_SOURCE_ORIGINAL_NOT_PUBLIC" }];
  module.keeperGuide = { schemaVersion: 1, truth: "KEEPER_TRUTH", hook: "", clueTrail: [], timeline: [], pacing: "", endings: [
    { title: "倒放后果", condition: "第三天，找到倒放的曲序", outcome: "由KP决定的后果草稿" },
    { title: "远海结局", condition: "驾船进入远海", outcome: "UNRELATED_ENDING" },
  ] };
  return { host, player, module, events, other, get world() { return world; } };
}

describe("TableStoryTools event-based keeper flow", () => {
  it("distinguishes public visibility from selected clue holders and existing-card attribution", async () => {
    const t = setup();
    const ui = render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await screen.findByLabelText("线索名");
    expect(screen.getByText("这条线索将向全桌公开。勾选实际获得线索的调查员。")).toBeVisible();
    fireEvent.click(screen.getByLabelText("林默"));
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.events).toHaveLength(1));
    expect(t.events[0]).toMatchObject({ audience: { kind: "room" }, payload: { action: { kind: "story.clue.publish", characterIds: [miniInvestigator.id] } } });
    ui.rerender(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await screen.findByRole("button", { name: "标记所选角色已获得" });
    fireEvent.click(screen.getByLabelText("夏"));
    fireEvent.click(screen.getByRole("button", { name: "标记所选角色已获得" }));
    await waitFor(() => expect(t.events).toHaveLength(2));
    expect(t.events[1]).toMatchObject({ audience: { kind: "room" }, payload: { action: { kind: "story.clue.give", characterIds: [t.other.id] } } });
    expect(t.world.artifacts.size).toBe(1);
    ui.rerender(<TableClueSharing session={t.player} world={t.world} artifact={[...t.world.artifacts.values()][0]!} />);
    expect(screen.getByText("线索内容全桌可见。")).toBeInTheDocument();
  });

  it("does not reuse a private delivery or copy its text when preparing public clue attribution", async () => {
    const t = setup();
    const id = await moduleClueArtifactId(t.module, t.module.clues[0]!.id);
    await t.host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: t.module.moduleId, revision: t.module.revision, title: t.module.metadata.title } });
    await t.host.submitConfirmed(createClueDeliveryV2({ artifactId: id, kind: "clue", sourceEntityId: t.module.clues[0]!.id, title: "PRIVATE_DELIVERY_TITLE", body: "PRIVATE_DELIVERY_BODY", targetSeatIds: [miniPlayerSeat.seatId] }));
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await screen.findByLabelText("线索名");
    expect(screen.getByLabelText("线索名")).toHaveValue("倒放的曲序");
    expect(screen.getByLabelText("玩家可见描述（可空）")).toHaveValue(t.module.clues[0]!.revealText);
    expect(screen.queryByText(/PRIVATE_DELIVERY/u)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.events).toHaveLength(3));
    expect(t.events[2]).toMatchObject({ audience: { kind: "room" }, payload: { action: { kind: "story.clue.publish", artifactId: expect.not.stringMatching(id) } } });
    expect(t.world.artifacts.get(id)?.audience).toEqual({ kind: "seats", seatIds: [miniPlayerSeat.seatId] });
  });

  it("reuses a public delivery from the matching current module when marking who obtained it", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: t.module.moduleId, revision: t.module.revision, title: t.module.metadata.title } });
    await t.host.submitConfirmed(createClueDeliveryV2({ artifactId: "public-delivery", kind: "clue", sourceEntityId: t.module.clues[0]!.id, title: "公开确认的曲目", body: "全桌已经看到的内容" }));
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await screen.findByRole("button", { name: "标记所选角色已获得" });
    expect(screen.getByLabelText("线索名")).toHaveValue("公开确认的曲目");
    fireEvent.click(screen.getByLabelText("林默"));
    fireEvent.click(screen.getByRole("button", { name: "标记所选角色已获得" }));
    await waitFor(() => expect(t.events).toHaveLength(3));
    expect(t.events[2]).toMatchObject({ audience: { kind: "room" }, payload: { action: { kind: "story.clue.give", artifactId: "public-delivery", characterIds: [miniInvestigator.id] } } });
    expect(t.world.artifacts.size).toBe(1);
  });

  it("lets KP edit a public clue before issuing a separate copy without changing the original", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: t.module.moduleId, revision: t.module.revision, title: t.module.metadata.title } });
    await t.host.submitConfirmed(createClueDeliveryV2({ artifactId: "first", kind: "clue", sourceEntityId: t.module.clues[0]!.id, title: "曲目", body: "第一段" }));
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await screen.findByRole("button", { name: "标记所选角色已获得" });
    const text = screen.getByLabelText("玩家可见描述（可空）");
    expect(text).not.toHaveAttribute("readonly");
    fireEvent.change(text, { target: { value: "第二段" } });
    expect(screen.getByText(/原来的线索会保留/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.world.artifacts.size).toBe(2));
    expect(t.world.artifacts.get("first")?.body).toBe("第一段");
    expect(t.events.at(-1)).toMatchObject({ audience: { kind: "room" }, payload: { action: {
      kind: "story.clue.publish", artifactId: expect.not.stringMatching(/^first$/), body: "第二段",
    } } });
  });

  it("cleans clue seeds and publication while preserving manual editing until confirmation", async () => {
    const t = setup();
    t.module.locations.push({ id: "v2_location_007", name: "图书馆", description: "秘密", aliases: [], sourceRefs: [] });
    const clue = t.module.clues[0]!;
    clue.name = "[VISIBLE_TEXT]公开线索 v2_location_007[/VISIBLE_TEXT]<!-- coc-room-pdf-page -->";
    clue.revealText = "find v2_location_007, ask v2_npc_001 <!-- coc-room-pdf-page -->";
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} presentation="embedded" />);
    fireEvent.click(screen.getByRole("button", { name: /公开线索/ }));
    await screen.findByLabelText("线索名");
    expect(screen.getByLabelText("线索名")).toHaveValue("公开线索 图书馆");
    expect(screen.getByLabelText("玩家可见描述（可空）")).toHaveValue("find 图书馆, ask 相关对象");
    const edited = "手写 find v2_location_007, ask v2_npc_001 <!-- coc-room-pdf-page -->";
    fireEvent.change(screen.getByLabelText("线索名"), { target: { value: edited } });
    fireEvent.change(screen.getByLabelText("玩家可见描述（可空）"), { target: { value: edited } });
    expect(screen.getByLabelText("线索名")).toHaveValue(edited);
    expect(screen.getByLabelText("玩家可见描述（可空）")).toHaveValue(edited);
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.events).toHaveLength(1));
    expect(t.events[0]).toMatchObject({ payload: { action: { title: "手写 find 图书馆, ask 相关对象", body: "手写 find 图书馆, ask 相关对象" } } });
    expect(clue.revealText).toContain("v2_npc_001");
  });

  it("cleans historical public clue and ending cards without resolving private package names", async () => {
    const t = setup();
    const raw = "find v2_location_007, ask v2_npc_001 <!-- coc-room-pdf-page -->";
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.clue.publish", artifactId: "public-clue", title: raw, body: raw, characterIds: [] } } });
    const event = t.events[0]!;
    if (event.type !== "table.action") throw new Error("Expected table action");
    const ui = render(<StoryEventCard session={t.player} world={t.world} modulePackage={t.module} event={event} />);
    expect(screen.getByRole("heading")).toHaveTextContent("获得线索 · find 相关对象, ask 相关对象");
    expect(ui.container.textContent).not.toMatch(/v2_location|v2_npc|coc-room-pdf/u);
    expect(t.world.artifacts.get("public-clue")?.body).toBe(raw);
    ui.rerender(<StoryEventCard session={t.player} world={t.world} modulePackage={t.module} event={{ ...event, payload: { action: { kind: "story.ending", causeEventId: event.eventId, title: raw, text: raw } } }} />);
    expect(ui.container.textContent).not.toMatch(/v2_location|v2_npc|coc-room-pdf/u);
  });

  it("cleans historical inventory cards and drawer labels without changing the stored item", () => {
    const t = setup();
    const location = { locationId: "hall", name: "[VISIBLE_TEXT]大厅 v2_location_007[/VISIBLE_TEXT]", text: "", position: { x: 0, y: 0 } };
    const item = { itemId: "key", name: "钥匙 v2_item_001", description: "<!-- coc-room-pdf-page:3 -->刻着 v2_item_002", holder: { kind: "location" as const, locationId: "hall" } };
    const world = { ...t.world, tableActivities: { ...t.world.tableActivities, locations: { hall: location } },
      tableInventory: { ...t.world.tableInventory, items: { key: item } } };
    const event = roomEventV2Schema.parse({ protocolVersion: 2, roomId: world.roomId, eventId: crypto.randomUUID(), sequence: 1,
      occurredAt: new Date().toISOString(), sender: miniHostSeat, type: "table.action", audience: { kind: "room" },
      payload: { action: { kind: "inventory.item.publish", ...item } } });
    if (event.type !== "table.action") throw new Error("Expected table action");
    const ui = render(<StoryEventCard session={t.player} world={t.world} event={event} />);
    expect(screen.getByLabelText("物品事件：钥匙 相关对象")).toHaveTextContent("刻着 相关对象");
    ui.rerender(<StoryEventCard session={t.player} world={world} event={event} />);
    expect(screen.getByText("当前放置地点：大厅 相关对象")).toBeInTheDocument();
    const seat = { tableSeatId: "chair", keeperSeatId: miniHostSeat.seatId, name: "座位", characterId: miniInvestigator.id };
    const held = { ...item, holder: { kind: "seat" as const, tableSeatId: seat.tableSeatId } };
    const heldWorld = { ...world, tableSeats: new Map([[seat.tableSeatId, seat]]),
      latestCharacters: new Map([[miniInvestigator.id, { ...miniInvestigator, name: "[VISIBLE_TEXT]夏 v2_npc_001[/VISIBLE_TEXT]" }]]),
      tableActivities: { ...world.tableActivities, characterLocations: { [miniInvestigator.id]: location.locationId } },
      tableInventory: { ...world.tableInventory, items: { key: held } } };
    ui.rerender(<StoryEventCard session={t.player} world={heldWorld} event={event} />);
    expect(screen.getByText("当前持有人：夏 相关对象 · 当前所在地：大厅 相关对象")).toBeInTheDocument();
    expect(screen.getByText("公开至：大厅 相关对象")).toBeInTheDocument();
    render(<SeatInventoryDrawerV2 session={t.host} world={world} onClose={vi.fn()}
      moduleItems={[{ name: item.name, description: item.description, sourceItemId: "key", sourceModuleId: "book", sourceRevision: 1 }]} />);
    expect(screen.getByLabelText("公开道具：钥匙 相关对象")).toHaveTextContent("大厅 相关对象");
    expect(screen.getByLabelText("模组道具：钥匙 相关对象")).toBeInTheDocument();
    expect(screen.getByLabelText("公开外观")).toHaveValue("刻着 相关对象");
    expect(document.body.textContent).not.toMatch(/v2_item|v2_location|v2_npc|coc-room-pdf|VISIBLE_TEXT/u);
    expect(world.tableInventory.items.key.name).toBe("钥匙 v2_item_001");
  });

  it("cleans public canvas descriptions without resolving private module labels", () => {
    const t = setup();
    const secret = { id: "v2_location_private_123", name: "KEEPER_PRIVATE_LOCATION_NAME" };
    t.module.locations.push({ ...secret, aliases: [], description: "", sourceRefs: [] });
    const world = { ...t.world, tableActivities: { ...t.world.tableActivities, locations: {
      public: { locationId: "public", name: "[VISIBLE_TEXT]前厅[/VISIBLE_TEXT]", text: `<!-- coc-room-pdf-page:4 -->公开描述 ${secret.id}`, position: { x: 100, y: 100 } },
    } } };
    const ui = render(<TableActivityCanvas session={t.player} world={world} modulePackage={t.module} />);
    fireEvent.click(screen.getByRole("button", { name: "地点：前厅" }));
    expect(screen.getByText("公开描述 相关资料")).toBeInTheDocument();
    expect(ui.container.textContent).not.toContain("VISIBLE_TEXT");
    expect(ui.container.textContent).not.toContain("coc-room-pdf-page");
    expect(ui.container.textContent).not.toContain(secret.name);
    expect(ui.container.textContent).not.toContain(secret.id);
    expect(world.tableActivities.locations.public.text).toContain(secret.id);
  });

  it("shows human fact labels and strips markers while retaining the submitted cause ID", async () => {
    const t = setup();
    const scene = t.module.scenes[0]!;
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: `[VISIBLE_TEXT]前往 ${scene.id}；npc_unresolved_123[/VISIBLE_TEXT]` } } });
    const cause = t.events[0]!.eventId;
    const ui = render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} events={t.events} focusCause={{ eventId: cause, request: 1 }} />);
    await waitFor(() => expect(screen.getByLabelText("根据哪件事推进剧情？")).toHaveValue(cause));
    expect(screen.getByRole("option", { name: `前往 ${scene.name}；已记录事件` })).toHaveValue(cause);
    expect(ui.container.textContent).not.toContain("VISIBLE_TEXT");
    expect(ui.container.textContent).not.toContain("npc_unresolved_123");
    fireEvent.click(screen.getByRole("button", { name: "确认调整天数" }));
    await waitFor(() => expect(t.events[1]).toMatchObject({ payload: { action: { causeEventId: cause } } }));
    expect(t.events[0]).toMatchObject({ payload: { action: { text: expect.stringContaining(scene.id) } } });
  });

  it("shows whole-passage source text, page badges and names while keeping it out of publication", async () => {
    const t = setup();
    const sourceId = "source-private";
    const excerpt = "😀KEEPER_PASSAGE_ONLY";
    const sourceText = `<!-- coc-room-pdf-page:7 -->\n${excerpt}`;
    const start = sourceText.indexOf(excerpt);
    t.module.sourceDocuments = [{ id: sourceId, name: "剧院原稿.pdf", mediaType: "text/plain" }];
    t.module.clues[0]!.sourceRefs = [{ sourceId, start, end: sourceText.length }];
    const jump = vi.fn();
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} sourceTextBySourceId={new Map([[sourceId, sourceText]])} onJumpToSource={jump} />);
    fireEvent.click(screen.getByText("线索与剧情裁定"));
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await waitFor(() => expect(screen.getByLabelText("线索名")).toHaveValue("倒放的曲序"));
    expect(screen.getByText(excerpt)).toBeInTheDocument();
    expect(screen.getByText("剧院原稿.pdf · 第 7 页")).toBeInTheDocument();
    expect(screen.queryByText(sourceId)).toBeNull();
    fireEvent.click(screen.getByText("模组原文 · 仅 KP 可见"));
    fireEvent.click(screen.getByRole("button", { name: "📖 在原文中定位" }));
    expect(jump).toHaveBeenCalledWith(expect.objectContaining({ sourceId, start, end: sourceText.length }));
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.world.artifacts.size).toBe(1));
    expect(JSON.stringify(t.events)).not.toContain("KEEPER_PASSAGE_ONLY");
    expect(JSON.stringify(t.events)).not.toContain(sourceId);
  });

  it("embeds directly in a director drawer and still opens the requested event controls", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "当前事件" } } });
    render(<TableStoryTools session={t.host} world={t.world} events={t.events} presentation="embedded" focusCause={{ eventId: t.events[0]!.eventId, request: 1 }} />);
    expect(screen.getByRole("region", { name: "线索与剧情裁定" }).tagName).toBe("SECTION");
    await waitFor(() => expect(screen.getByLabelText("根据哪件事推进剧情？")).toHaveValue(t.events[0]!.eventId));
    expect((screen.getByText("事件与结局").closest("details") as HTMLDetailsElement).open).toBe(true);
    expect(screen.getByRole("button", { name: "新建线索" })).toBeVisible();
  });
  it("retains clue source evidence after editing its public title and publishes only an opaque identity", async () => {
    const t = setup();
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} />);
    fireEvent.click(screen.getByText("线索与剧情裁定"));
    fireEvent.click(screen.getByRole("button", { name: "倒放的曲序" }));
    await waitFor(() => expect(screen.getByLabelText("线索名")).toHaveValue("倒放的曲序"));
    fireEvent.change(screen.getByLabelText("线索名"), { target: { value: "一张曲目表" } });
    expect(screen.getByText("KEEPER_SOURCE_ORIGINAL_NOT_PUBLIC")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("林默"));
    fireEvent.click(screen.getByRole("button", { name: "向全桌公开线索" }));
    await waitFor(() => expect(t.world.artifacts.size).toBe(1));
    const action = t.events[0]!.type === "table.action" && t.events[0]!.payload.action;
    expect(action).toMatchObject({ kind: "story.clue.publish", title: "一张曲目表", artifactId: await moduleClueArtifactId(t.module, t.module.clues[0]!.id) });
    expect(JSON.stringify(t.events)).not.toContain("KEEPER_SOURCE");
    expect(JSON.stringify(action)).not.toContain(t.module.clues[0]!.id);
  });

  it("shares the same renamed public card to another investigator without making a duplicate", async () => {
    const t = setup(); const id = await moduleClueArtifactId(t.module, t.module.clues[0]!.id);
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.clue.publish", artifactId: id, title: "一张曲目表", body: "公开内容", characterIds: [miniInvestigator.id] } } });
    render(<TableClueSharing session={t.player} world={t.world} artifact={t.world.artifacts.get(id)!} />);
    fireEvent.change(screen.getByLabelText("告知的调查员"), { target: { value: t.other.id } });
    fireEvent.click(screen.getByRole("button", { name: "记录线索分享" }));
    await waitFor(() => expect(t.world.tableStory.holders.get(id)?.has(t.other.id)).toBe(true));
    expect(t.world.artifacts.size).toBe(1);
    expect(t.events[1]).toMatchObject({ type: "table.action", payload: { action: { kind: "story.clue.give", artifactId: id, fromCharacterId: miniInvestigator.id, characterIds: [t.other.id] } } });
  });

  it("focuses the clicked actual event, filters unrelated endings, binds day changes and permits a free ending", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "我们找到了倒放的曲序。" } } });
    const cause = t.events[0]!.eventId;
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} events={t.events} focusCause={{ eventId: cause, request: 1 }} />);
    await waitFor(() => expect(screen.getByLabelText("根据哪件事推进剧情？")).toHaveValue(cause));
    expect((screen.getByText("线索与剧情裁定").closest("details") as HTMLDetailsElement).open).toBe(true);
    fireEvent.click(screen.getByText("模组依据与可选后果 · 仅 KP 可见"));
    expect(screen.getByRole("article", { name: "剧情参考：倒放后果" })).toBeVisible();
    expect(screen.queryByText("UNRELATED_ENDING")).toBeNull();
    expect(t.events).toHaveLength(1);
    fireEvent.change(screen.getByLabelText("事件后天数"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "确认调整天数" }));
    await waitFor(() => expect(t.world.tableActivities.day).toBe(3));
    expect(t.events[1]).toMatchObject({ type: "table.action", payload: { action: { kind: "activity.day.set", day: 3, causeEventId: cause } } });
    fireEvent.change(screen.getByLabelText("结局标题"), { target: { value: "KP 的自由结局" } });
    fireEvent.change(screen.getByLabelText("给玩家的结局"), { target: { value: "不采用候选，按桌上实际发生的事收尾。" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "确认公布结局" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "确认公布结局" }));
    await waitFor(() => expect(t.world.tableStory.endings.get(cause)).toBe("KP 的自由结局"));
    expect(t.events[2]).toMatchObject({ type: "table.action", payload: { action: { kind: "story.ending", causeEventId: cause } } });
  });

  it("never renders keeper source references or ending controls to a player", () => {
    const t = setup();
    const ui = render(<TableStoryTools session={t.player} world={t.world} modulePackage={t.module} events={[]} />);
    expect(ui.container).toBeEmptyDOMElement();
    expect(screen.queryByText("KEEPER_SOURCE_ORIGINAL_NOT_PUBLIC")).toBeNull();
    expect(screen.queryByText("事件与结局")).toBeNull();
  });
});
