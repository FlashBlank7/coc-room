// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildSessionZeroExtension, createRoomWorldStateV2, type SessionZeroBriefV1,
} from "@coc-room/protocol";
import { miniHostSeat, miniModule, miniRoomRecord } from "../../../test/scenarios/mini-investigation";
import { getRepository } from "../../../data/repository";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { useAppStore } from "../../../store/app-store";
import { PreGameSetupTable, RoomModuleUpgradeBanner } from "./PreGameSetupTable";

afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.getState().leaveRoom(); });

const publicBrief: SessionZeroBriefV1 = {
  eraSetting: "1925 年的港口", publicPitch: "雨夜，公寓里传来一声敲门声。",
  charCreationRules: { pointBuyBudget: 480, recommendedSkills: ["聆听", "侦查"], attributeCaps: { EDU: 75 } },
  investigatorHooks: [{ id: "neighbor", title: "隔壁的房客", summary: "你认出了那把伞。" }],
  contentWarnings: ["幽闭空间"],
};
const pacing = "开场发卡约 15 分钟，给后续留出 90 分钟。";
function fixture(keeper = false, sessionZeroBrief?: SessionZeroBriefV1) {
  const room = miniRoomRecord("host");
  const world = { ...createRoomWorldStateV2(room.id), sharedTable: true };
  world.activeModule = {
    moduleId: miniModule.moduleId, revision: 1, title: miniModule.metadata.title, sessionZeroBrief,
  };
  const getKeeperModule = vi.fn().mockResolvedValue({ package: {
    ...miniModule, extensions: buildSessionZeroExtension({ ...publicBrief, kpPacingNotes: [pacing] }),
  } });
  const submit = vi.fn().mockResolvedValue("ok");
  const session = { room, world, isHost: true, canKeep: keeper, localSeat: miniHostSeat,
    getKeeperModule, submitConfirmed: submit, switchModule: vi.fn() } as unknown as RoomSessionV2;
  const pick = vi.fn();
  const draw = () => <PreGameSetupTable session={session} activeModule={world.activeModule}
    activePlay={false} expanded onToggle={vi.fn()} onPickModule={pick} seats={<button>我的座位</button>} />;
  return { draw, room, world, session, getKeeperModule, submit, pick };
}

it("omits empty fields and empty collections without hiding seat or module controls", () => {
  const { draw, world } = fixture(false, { investigatorHooks: [], contentWarnings: [], charCreationRules: { recommendedSkills: [], attributeCaps: {} } });
  const view = render(draw());
  expect(screen.queryByLabelText("本团入场卷宗")).toBeNull();
  expect(screen.queryByText(/认领本团预设角色/)).toBeNull();
  expect(screen.getByRole("button", { name: "我的座位" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "取消使用模组" })).toBeEnabled();
  world.activeModule = undefined;
  view.rerender(draw());
  expect(screen.getByRole("button", { name: /选择本桌模组/ })).toBeEnabled();
});

it("lets a host choose a module, follows authoritative revisions, then returns to the empty setup after removal", async () => {
  const { draw, world, session, pick } = fixture();
  world.activeModule = undefined;
  const view = render(draw());
  fireEvent.click(screen.getByRole("button", { name: /选择本桌模组/ }));
  expect(pick).toHaveBeenCalledOnce();
  const selected = { moduleId: "rain", revision: 1, title: "夜雨", era: "1920 年代", publicIntro: "第一晚" };
  world.activeModule = selected;
  view.rerender(draw());
  expect(screen.getByRole("region", { name: "本桌模组" })).toHaveTextContent("第一晚");
  expect(screen.getByText(selected.era)).toBeVisible();
  world.activeModule = { ...selected, revision: 2, publicIntro: "第二晚" };
  view.rerender(draw());
  expect(screen.queryByText("第一晚")).toBeNull();
  expect(screen.getByText("第二晚")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "取消使用模组" }));
  await waitFor(() => expect(session.switchModule).toHaveBeenCalledWith(null));
  world.activeModule = undefined;
  view.rerender(draw());
  expect(screen.queryByRole("region", { name: "本桌模组" })).toBeNull();
  expect(screen.getByRole("button", { name: /选择本桌模组/ })).toBeEnabled();
});

it("renders only public sections for a host playing an investigator, with no keeper read", () => {
  const { draw, getKeeperModule } = fixture(false, publicBrief);
  render(draw());
  const brief = screen.getByRole("article", { name: "本团入场卷宗" });
  for (const text of ["1925 年的港口", "公寓里传来", "480 点", "聆听、侦查", "教育 ≤ 75", "隔壁的房客", "幽闭空间"]) {
    expect(brief).toHaveTextContent(text);
  }
  fireEvent.click(screen.getByText("隔壁的房客"));
  expect(screen.getByText("你认出了那把伞。")).toBeVisible();
  expect(getKeeperModule).not.toHaveBeenCalled();
  expect(document.body).not.toHaveTextContent(pacing);
  expect(screen.queryByText(/推开第一幕/)).toBeNull();
});

it("SessionZeroBriefCard keeps one richer hook per normalized title", () => {
  const { draw } = fixture(false, { investigatorHooks: [
    { id: "one", title: " 「两天没露面  的房客」 ", summary: "信。" },
    { id: "two", title: "“两天没露面 的房客”", summary: "他没取走那封信。" },
  ] });
  render(draw());
  expect(screen.getAllByText(/两天没露面/)).toHaveLength(1);
  expect(screen.getByText("他没取走那封信。")).toBeTruthy();
});

it("keeps pacing folded and drops it immediately on role or module revision changes", async () => {
  const { draw, world, session } = fixture(true, { publicPitch: "在门口等我。" });
  const view = render(draw());
  const memo = await screen.findByText(/守秘人开场控场备忘/);
  expect(memo.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(memo);
  expect(screen.getByText(pacing)).toBeVisible();
  expect(screen.queryByText(/推荐技能/)).toBeNull();
  world.activeModule = { ...world.activeModule!, revision: 2 };
  view.rerender(draw());
  expect(document.body).not.toHaveTextContent(pacing);
  world.activeModule = { ...world.activeModule, revision: 1 };
  view.rerender(draw());
  await screen.findByText(pacing);
  Object.assign(session, { canKeep: false });
  view.rerender(draw());
  expect(document.body).not.toHaveTextContent(pacing);
});

it("presents scenes[0] and its edited public text only, never synopsis, notes or a later chapter's scene", async () => {
  const { draw, getKeeperModule, submit } = fixture(true);
  const opening = { ...miniModule.scenes[0]!, name: "導入 · 幕后真名", playerDescription: "敲门声又响了。" };
  getKeeperModule.mockResolvedValue({ package: { ...miniModule,
    chapters: [{ sceneIds: ["later"] }], scenes: [opening, { ...opening, id: "later", name: "走廊" }],
  } });
  render(draw());
  const input = await screen.findByLabelText("第一幕公开描述");
  expect(input).toHaveValue("敲门声又响了。");
  const title = screen.getByLabelText("第一幕公开幕名");
  expect(title).toHaveValue("導入");
  fireEvent.change(title, { target: { value: "開幕場景" } });
  fireEvent.change(input, { target: { value: "你敲开了公寓的门。" } });
  const button = screen.getByRole("button", { name: /推开第一幕/ });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  const entity = submit.mock.calls[0]![0].payload.entity;
  expect(entity).toMatchObject({ name: "開幕場景", description: "你敲开了公寓的门。", data: { sourceRef: { id: opening.id } } });
  expect(submit.mock.calls[1]![0]).toMatchObject({ type: "scene.focused", payload: { sceneEntityId: entity.entityId } });
  expect(JSON.stringify(submit.mock.calls)).not.toContain(opening.synopsis);
});

it("requires a handwritten public opening when only the keeper has a description, and rejects stale publication", async () => {
  const { draw, world, submit } = fixture(true);
  render(draw());
  const input = await screen.findByLabelText("第一幕公开描述");
  expect(input).toHaveValue("");
  const button = screen.getByRole("button", { name: /推开第一幕/ });
  expect(button).toBeDisabled();
  fireEvent.change(input, { target: { value: "门开了。" } });
  world.activeModule = undefined;
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();
});

it("shares a single upgrade action and rechecks the baseline after the library read", async () => {
  const { room, session, world } = fixture(true);
  const selection = { moduleId: miniModule.moduleId, revision: 2, title: miniModule.metadata.title };
  useAppStore.getState().enterRoom(room);
  useAppStore.getState().setRoomModuleUpgrade({ roomId: room.id, selection, baseRevision: 1 });
  const repository = await getRepository();
  const read = vi.spyOn(repository, "getModule").mockImplementation(async () => {
    world.activeModule = { ...selection, revision: 3 };
    return { package: { ...miniModule, revision: 2 }, sourceText: "" };
  });
  render(<RoomModuleUpgradeBanner session={session} />);
  const action = screen.getByRole("button", { name: /本桌改用第 2 版/ });
  fireEvent.click(action);
  fireEvent.click(action);
  await waitFor(() => expect(useAppStore.getState().roomModuleUpgrade).toBeUndefined());
  expect(read).toHaveBeenCalledTimes(1);
  expect(session.switchModule).not.toHaveBeenCalled();
});
