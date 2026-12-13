// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { miniModule } from "../../../test/scenarios/mini-investigation";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { KeeperSceneReconstructionV2 } from "./KeeperSceneReconstructionV2";
import { KeeperModuleWorkbenchV2 } from "./InvestigationWorkspaceV2";
import { createSceneJudgmentArtifact } from "./human-keeper/keeper-scene-judgment";

afterEach(cleanup);
function fixture() {
  const modulePackage = structuredClone(miniModule);
  const world: RoomWorldStateV2 = createRoomWorldStateV2("room-scene-ui");
  (world.tableStory.facts as Map<string, string>).set("fact-1", "后台唱片室的幻境仍未解除。");
  const submitConfirmed = vi.fn().mockResolvedValue("saved");
  const getKeeperModule = vi.fn().mockResolvedValue({ package: modulePackage, sourceText: "FULL_ORIGINAL_PRIVATE_TEXT" });
  const session = { isHost: false, canKeep: true, world, localSeat: { role: "player", gameRole: "keeper" }, submitConfirmed, getKeeperModule } as unknown as RoomSessionV2;
  return { modulePackage, world, session, submitConfirmed, getKeeperModule };
}
async function openRecap() {
  fireEvent.click(screen.getByLabelText("现场回顾").querySelector("summary")!);
  await screen.findByRole("button", { name: "刷新回顾" });
}
async function openJudgment() {
  fireEvent.click(screen.getByText("记录现场变化"));
  await screen.findByRole("button", { name: "保存判断" });
}
describe("Keeper scene recap controls", () => {
  it("starts as an optional collapsed recap without loading reference material", () => {
    const f = fixture();
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    expect(screen.getByLabelText("现场回顾").hasAttribute("open")).toBe(false);
    expect(screen.queryByRole("button", { name: "刷新回顾" })).toBeNull();
    expect(screen.queryByText("记录现场变化")).toBeNull();
    expect(f.getKeeperModule).not.toHaveBeenCalled();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("opens the complete module from the recap and removes the source reader on loss of KP access", async () => {
    const f = fixture();
    const sourceId = "book";
    const text = "😀纸门后藏着私密线索。";
    f.modulePackage.clues[0]!.sourceRefs = [{ sourceId, start: 2, end: 5 }];
    const props = { ...f, selectedSourceId: f.modulePackage.scenes[0]!.id, sourceTextBySourceId: new Map([[sourceId, text]]) };
    const view = render(<KeeperSceneReconstructionV2 {...props} />);
    await openRecap();
    fireEvent.click(screen.getByRole("button", { name: "查阅完整模组" }));
    const browser = within(screen.getByLabelText("完整模组"));
    fireEvent.click(browser.getByRole("tab", { name: /线索/ }));
    fireEvent.click(browser.getByText(/核对原文/));
    fireEvent.click(await browser.findByRole("button", { name: /在原文中定位/ }));
    expect(screen.getByLabelText("原文对照阅读栏").querySelector("mark")?.textContent).toBe("纸门后");
    const investigator = { ...f.session, isHost: true, canKeep: false, localSeat: { role: "host", gameRole: "investigator" } } as unknown as RoomSessionV2;
    view.rerender(<KeeperSceneReconstructionV2 {...props} session={investigator} />);
    expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    expect(document.body.textContent).not.toContain("私密线索");
  });
  it("keeps opaque event identifiers out of text and tooltips while retaining the selection key", async () => {
    const f = fixture();
    const scene = f.modulePackage.scenes[0]!;
    const id = "evt-4271";
    (f.world.tableStory.facts as Map<string, string>).set(id, `[VISIBLE_TEXT]${scene.name} 进入 ${scene.id}，核对 src-1234[/VISIBLE_TEXT]`);
    const { container } = render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={scene.id} />);
    await openRecap();
    expect(container.textContent).toContain("进入 " + scene.name);
    expect(container.textContent).not.toMatch(/evt-4271|src-1234|VISIBLE_TEXT/);
    expect(screen.queryByTitle(id)).toBeNull();
    expect(screen.getByLabelText("引用跑团记录（选填）").querySelector(`option[value="${id}"]`)).toBeTruthy();
  });
  it("keeps references readable without allowing writes in a read-only room", async () => {
    const f = fixture();
    render(<KeeperSceneReconstructionV2 {...f} readOnly selectedSourceId={miniModule.scenes[0]!.id} />);
    await openRecap();
    await openJudgment();
    fireEvent.change(screen.getByLabelText("关于谁或什么"), { target: { value: "幻境" } });
    fireEvent.change(screen.getByLabelText("判断依据"), { target: { value: "未解除" } });
    const save = screen.getByRole("button", { name: "保存判断" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "查阅本地点资料" }));
    expect(screen.getByLabelText("本地点资料")).toBeTruthy();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("filters a multi-location reference without changing the table scene or the AI judgment scope", async () => {
    const f = fixture();
    f.modulePackage.scenes[0]!.locationIds = ["location-a", "location-b"];
    f.modulePackage.locations = [{ id: "location-a", name: "休息室", description: "休息室原本资料", aliases: [], sourceRefs: [] }, { id: "location-b", name: "前厅", description: "前厅原本资料", aliases: [], sourceRefs: [] }];
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    await openRecap();
    fireEvent.change(screen.getByLabelText("按地点查阅"), { target: { value: "location-a" } });
    fireEvent.click(screen.getByRole("button", { name: "查阅本地点资料" }));
    const scoped = within(screen.getByLabelText("本地点资料"));
    expect(scoped.queryByRole("option", { name: "前厅" })).toBeNull();
    expect(scoped.queryByText("前厅原本资料", { exact: true })).toBeNull();
    expect(scoped.getAllByRole("option", { name: "休息室" }).length).toBeGreaterThan(0);
    expect(f.submitConfirmed).not.toHaveBeenCalled();
    expect(f.world.activeSceneEntityId).toBeUndefined();
    await openJudgment();
    fireEvent.change(screen.getByLabelText("关于谁或什么"), { target: { value: "幻境" } });
    fireEvent.change(screen.getByLabelText("判断依据"), { target: { value: "未见解除依据" } });
    fireEvent.click(screen.getByRole("button", { name: "保存判断" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed.mock.calls[0]![0].payload.artifact).toMatchObject({ body: "【休息室】未见解除依据", extensions: { "coc-room.scene-judgment": { sourceId: miniModule.scenes[0]!.id } } });
  });
  it("lets a remote human KP save a private condition judgment with its evidence, then opens independent complete reference", async () => {
    const f = fixture();
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    await openRecap();
    expect(screen.getByLabelText("现场回顾").textContent).toContain("幻境仍未解除");
    expect(f.getKeeperModule).not.toHaveBeenCalled();
    await openJudgment();
    fireEvent.change(screen.getByLabelText("关于谁或什么"), { target: { value: "后台幻境" } });
    fireEvent.change(screen.getByLabelText("目前情况"), { target: { value: "sustained" } });
    fireEvent.change(screen.getByLabelText("判断依据"), { target: { value: "没有解除幻境的已确认行动，继续保留原条件。" } });
    fireEvent.change(screen.getByLabelText("引用跑团记录（选填）"), { target: { value: "fact-1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存判断" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed.mock.calls[0]![0]).toMatchObject({ type: "artifact.upserted", audience: { kind: "host" }, payload: { artifact: { audience: { kind: "host" }, extensions: { "coc-room.scene-judgment": { subject: "后台幻境", status: "sustained", basisEventIds: ["fact-1"] } } } } });
    fireEvent.click(screen.getByRole("button", { name: "查阅本地点资料" }));
    expect(screen.getByLabelText("本地点资料")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查阅完整模组" }));
    await waitFor(() => expect(screen.getByText("FULL_ORIGINAL_PRIVATE_TEXT")).toBeTruthy());
    expect(screen.getByLabelText("完整模组")).toBeTruthy();
    expect(screen.getByLabelText("本地点资料")).toBeTruthy();
    expect(f.submitConfirmed).toHaveBeenCalledOnce();
  });
  it("explains and preserves scene-wide same-subject replacement after changing the reference location", async () => {
    const f = fixture();
    const scene = f.modulePackage.scenes[0]!;
    scene.locationIds = ["location-a", "location-b"];
    f.modulePackage.locations = [
      { id: "location-a", name: "休息室", description: "", aliases: [], sourceRefs: [] },
      { id: "location-b", name: "前厅", description: "", aliases: [], sourceRefs: [] },
    ];
    const old = createSceneJudgmentArtifact({ version: 1, moduleId: f.modulePackage.moduleId, revision: f.modulePackage.revision, sourceId: scene.id, subject: "幻境", status: "uncertain", basisEventIds: [] }, "【休息室】尚未确认");
    (f.world.artifacts as Map<string, typeof old>).set(old.artifactId, old);
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={scene.id} />);
    await openRecap();
    fireEvent.change(screen.getByLabelText("按地点查阅"), { target: { value: "location-b" } });
    await openJudgment();
    expect(screen.getByText("同一幕中，再次保存同名对象会替换原判断。所选地点会写入备注。")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("关于谁或什么"), { target: { value: "幻境" } });
    fireEvent.change(screen.getByLabelText("判断依据"), { target: { value: "已经解除" } });
    fireEvent.change(screen.getByLabelText("目前情况"), { target: { value: "resolved" } });
    fireEvent.click(screen.getByRole("button", { name: "保存判断" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed.mock.calls[0]![0]).toMatchObject({ audience: { kind: "host" }, payload: { artifact: {
      artifactId: old.artifactId, revision: old.revision + 1, body: "【前厅】已经解除",
      extensions: { "coc-room.scene-judgment": { sourceId: scene.id, subject: "幻境", status: "resolved" } },
    } } });
  });
  it.each([false, true])("keeps verified source jumps available after opening reference material (parent handles jump: %s)", async parentHandlesJump => {
    const f = fixture();
    const scene = f.modulePackage.scenes[0]!;
    const sourceText = "😀雨敲门";
    const sourceId = "source-script";
    scene.sourceRefs = [{ sourceId, start: 2, end: sourceText.length }];
    const onJumpToSource = parentHandlesJump ? vi.fn() : undefined;
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={scene.id} sourceTextBySourceId={new Map([[sourceId, sourceText]])} onJumpToSource={onJumpToSource} />);
    await openRecap();
    fireEvent.click(screen.getByRole("button", { name: "查阅本地点资料" }));
    fireEvent.click(screen.getByText("查看原文依据"));
    fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
    if (onJumpToSource) {
      expect(onJumpToSource).toHaveBeenCalledWith(expect.objectContaining({ sourceId, start: 2, end: sourceText.length }));
      expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    } else {
      expect(screen.getByLabelText("原文对照阅读栏").querySelector("mark")?.textContent).toBe("雨敲门");
      fireEvent.click(screen.getByLabelText("现场回顾").querySelector("summary")!);
      await waitFor(() => expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull());
      await openRecap();
      expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    }
    expect(f.getKeeperModule).not.toHaveBeenCalled();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("renders no private material for an investigator even when that person owns the network host", () => {
    const f = fixture();
    f.session = { ...f.session, isHost: true, canKeep: false, localSeat: { role: "host", gameRole: "investigator" } } as unknown as RoomSessionV2;
    const { container } = render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    expect(container.textContent).toBe(""); expect(f.getKeeperModule).not.toHaveBeenCalled(); expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("does not render or query references for an AI seat even with keeper capability", () => {
    const f = fixture();
    f.session = { ...f.session, isHost: true, canKeep: true, localSeat: { seatId: "ai:keeper", role: "host", gameRole: "keeper", extensions: {} } } as unknown as RoomSessionV2;
    const { container } = render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    expect(container.textContent).toBe("");
    expect(f.getKeeperModule).not.toHaveBeenCalled();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("does not expose any director workbench query UI to an AI keeper", () => {
    const f = fixture();
    f.session = { ...f.session, canKeep: true, localSeat: { seatId: "ai:keeper", role: "player", gameRole: "keeper", extensions: {} } } as unknown as RoomSessionV2;
    const { container } = render(<KeeperModuleWorkbenchV2 {...f} />);
    expect(container.textContent).toBe("");
    expect(f.getKeeperModule).not.toHaveBeenCalled();
  });
  it("supports the legacy single-player human keeper entry", async () => {
    const f = fixture();
    f.session = { ...f.session, isHost: true, localSeat: { seatId: "legacy-host", role: "host", extensions: {} } } as unknown as RoomSessionV2;
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    await openRecap();
    expect(screen.getByLabelText("现场回顾")).toBeTruthy();
    expect(screen.getByText(/仅真人 KP 可见/)).toBeTruthy();
  });

});
