// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, reduceRoomWorldStateV2, roomEventV2Schema, type ModulePackageV1, type RoomEventProposalV2, type RoomEventV2 } from "@coc-room/protocol";
import { miniHostSeat, miniPlayerSeat, miniInvestigator, miniModule } from "../../../test/scenarios/mini-investigation";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { moduleClueArtifactId } from "../../../lib/module-clue-id";
import { TableClueSharing, TableStoryTools } from "./TableStoryTools";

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
  it("embeds directly in a director drawer and still opens the requested event controls", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "当前事件" } } });
    render(<TableStoryTools session={t.host} world={t.world} events={t.events} presentation="embedded" focusCause={{ eventId: t.events[0]!.eventId, request: 1 }} />);
    expect(screen.getByRole("region", { name: "线索与剧情裁定" }).tagName).toBe("SECTION");
    await waitFor(() => expect(screen.getByLabelText("触发剧情的事件")).toHaveValue(t.events[0]!.eventId));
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
    fireEvent.click(screen.getByRole("button", { name: "确认发布线索" }));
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
    fireEvent.change(screen.getByLabelText("线索接收角色"), { target: { value: t.other.id } });
    fireEvent.click(screen.getByRole("button", { name: "分享" }));
    await waitFor(() => expect(t.world.tableStory.holders.get(id)?.has(t.other.id)).toBe(true));
    expect(t.world.artifacts.size).toBe(1);
    expect(t.events[1]).toMatchObject({ type: "table.action", payload: { action: { kind: "story.clue.give", artifactId: id, fromCharacterId: miniInvestigator.id, characterIds: [t.other.id] } } });
  });

  it("focuses the clicked actual event, filters unrelated endings, binds day changes and permits a free ending", async () => {
    const t = setup();
    await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "我们找到了倒放的曲序。" } } });
    const cause = t.events[0]!.eventId;
    render(<TableStoryTools session={t.host} world={t.world} modulePackage={t.module} events={t.events} focusCause={{ eventId: cause, request: 1 }} />);
    await waitFor(() => expect(screen.getByLabelText("触发剧情的事件")).toHaveValue(cause));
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
