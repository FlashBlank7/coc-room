// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { miniModule } from "../../../test/scenarios/mini-investigation";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { KeeperSceneReconstructionV2 } from "./KeeperSceneReconstructionV2";
import { KeeperModuleWorkbenchV2 } from "./InvestigationWorkspaceV2";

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
describe("Keeper scene reconstruction controls", () => {
  it("keeps opaque event identifiers out of text and tooltips while retaining the selection key", () => {
    const f = fixture();
    const scene = f.modulePackage.scenes[0]!;
    const id = "evt-4271";
    (f.world.tableStory.facts as Map<string, string>).set(id, `[VISIBLE_TEXT]${scene.name} 进入 ${scene.id}，核对 src-1234[/VISIBLE_TEXT]`);
    const { container } = render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={scene.id} />);
    expect(container.textContent).toContain("进入 " + scene.name);
    expect(container.textContent).not.toMatch(/evt-4271|src-1234|VISIBLE_TEXT/);
    expect(screen.queryByTitle(id)).toBeNull();
    expect(screen.getByLabelText("现场判断事实编号").querySelector(`option[value="${id}"]`)).toBeTruthy();
  });
  it("keeps references readable without allowing writes in a read-only room", () => {
    const f = fixture();
    render(<KeeperSceneReconstructionV2 {...f} readOnly selectedSourceId={miniModule.scenes[0]!.id} />);
    fireEvent.change(screen.getByLabelText("现场判断对象"), { target: { value: "幻境" } });
    fireEvent.change(screen.getByLabelText("现场判断依据"), { target: { value: "未解除" } });
    const save = screen.getByRole("button", { name: "保存 KP 现场判断" });
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "打开地点专属辅助器" }));
    expect(screen.getByLabelText("地点专属辅助器")).toBeTruthy();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });
  it("filters a multi-location reference without changing the table scene or the AI judgment scope", async () => {
    const f = fixture();
    f.modulePackage.scenes[0]!.locationIds = ["location-a", "location-b"];
    f.modulePackage.locations = [{ id: "location-a", name: "休息室", description: "休息室原本资料", aliases: [], sourceRefs: [] }, { id: "location-b", name: "前厅", description: "前厅原本资料", aliases: [], sourceRefs: [] }];
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    fireEvent.change(screen.getByLabelText("按地点查看重建参考"), { target: { value: "location-a" } });
    fireEvent.click(screen.getByRole("button", { name: "打开地点专属辅助器" }));
    const scoped = within(screen.getByLabelText("地点专属辅助器"));
    expect(scoped.queryByRole("option", { name: "前厅" })).toBeNull();
    expect(scoped.queryByText("前厅原本资料", { exact: true })).toBeNull();
    expect(scoped.getAllByRole("option", { name: "休息室" }).length).toBeGreaterThan(0);
    expect(f.submitConfirmed).not.toHaveBeenCalled();
    expect(f.world.activeSceneEntityId).toBeUndefined();
    fireEvent.change(screen.getByLabelText("现场判断对象"), { target: { value: "幻境" } });
    fireEvent.change(screen.getByLabelText("现场判断依据"), { target: { value: "未见解除依据" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 KP 现场判断" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed.mock.calls[0]![0].payload.artifact).toMatchObject({ body: "【休息室】未见解除依据", extensions: { "coc-room.scene-judgment": { sourceId: miniModule.scenes[0]!.id } } });
  });
  it("lets a remote human KP save a private condition judgment with its evidence, then opens independent complete reference", async () => {
    const f = fixture();
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    expect(screen.getByLabelText("当前现场重建").textContent).toContain("幻境仍未解除");
    expect(f.getKeeperModule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("记录或修正现场判断（仅 KP）"));
    fireEvent.change(screen.getByLabelText("现场判断对象"), { target: { value: "后台幻境" } });
    fireEvent.change(screen.getByLabelText("现场判断状态"), { target: { value: "sustained" } });
    fireEvent.change(screen.getByLabelText("现场判断依据"), { target: { value: "没有解除幻境的已确认行动，继续保留原条件。" } });
    fireEvent.change(screen.getByLabelText("现场判断事实编号"), { target: { value: "fact-1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 KP 现场判断" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed.mock.calls[0]![0]).toMatchObject({ type: "artifact.upserted", audience: { kind: "host" }, payload: { artifact: { audience: { kind: "host" }, extensions: { "coc-room.scene-judgment": { subject: "后台幻境", status: "sustained", basisEventIds: ["fact-1"] } } } } });
    fireEvent.click(screen.getByRole("button", { name: "打开地点专属辅助器" }));
    expect(screen.getByLabelText("地点专属辅助器")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开完整原模组辅助器" }));
    await waitFor(() => expect(screen.getByText("FULL_ORIGINAL_PRIVATE_TEXT")).toBeTruthy());
    expect(screen.getByLabelText("独立的完整原模组辅助器")).toBeTruthy();
    expect(screen.getByLabelText("地点专属辅助器")).toBeTruthy();
    expect(f.submitConfirmed).toHaveBeenCalledOnce();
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
  it("supports the legacy single-player human keeper entry", () => {
    const f = fixture();
    f.session = { ...f.session, isHost: true, localSeat: { seatId: "legacy-host", role: "host", extensions: {} } } as unknown as RoomSessionV2;
    render(<KeeperSceneReconstructionV2 {...f} selectedSourceId={miniModule.scenes[0]!.id} />);
    expect(screen.getByLabelText("当前现场重建")).toBeTruthy();
    expect(screen.getByText(/仅真人 KP 可读/)).toBeTruthy();
  });

});
