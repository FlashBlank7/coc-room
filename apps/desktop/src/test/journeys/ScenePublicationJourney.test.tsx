// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomCommandV2, HostEventSequencerV2, type KeeperGuideV1, type ModulePackageV1, type RoomEventProposalV2, type ScenePublicEntityV1 } from "@coc-room/protocol";
import { KeeperModuleWorkbenchV2 } from "../../components/room/v2/InvestigationWorkspaceV2";
import { generateKeeperGuide } from "../../ai/keeper-guide";
import { getRepository } from "../../data/repository";
import { clickDirector, directorSession, switchDirectorStage } from "./director-session";
import { miniModule, miniHostSeat } from "../scenarios/mini-investigation";

vi.mock("../../ai/keeper-guide", () => ({ generateKeeperGuide: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const condition = { title: "登场时机", text: "KEEPER_ONLY_CONDITION", kind: "advice" as const, sources: [] };
const introductions = (late: boolean): ScenePublicEntityV1[] => [
  { kind: "location", entityId: "location-yangya", name: "扬屋", text: late ? "失踪后，屋内留下散乱的首饰。" : "扬屋是一处接待访客的会面场所。", when: { ...condition, text: late ? "映夜失踪之后再调查房间。" : "调查员初次抵达扬屋。" } },
  { kind: "npc", entityId: "npc-yingye", name: "映夜", text: late ? "映夜已经失踪。" : "映夜正等候你们。", when: condition },
];
function guide(): KeeperGuideV1 {
  return { schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "", preparation: {
    truth: condition, hook: condition, essentials: [condition], playerBriefing: condition, cast: [], timeline: [], endings: [],
    scenes: [false, true].map((late) => ({ sceneId: late ? "scene-later" : "scene-meeting", purpose: condition, openingDraft: late ? "你们再次来到扬屋。" : "你们来听取委托。", publicEntities: introductions(late), actions: [], exits: [], pitfalls: [] })),
  } };
}
function fixture(withGuide = true): ModulePackageV1 {
  return { ...miniModule, moduleId: `module-scene-publications-${withGuide}`, scenes: [false, true].map((late) => ({ ...miniModule.scenes[0]!, id: late ? "scene-later" : "scene-meeting", name: late ? "失踪后调查" : "初次会面", locationIds: ["location-yangya"], npcIds: ["npc-yingye"], clueIds: [], playerDescription: late ? "你们再次来到扬屋。" : "你们来听取委托。" })),
    locations: [{ id: "location-yangya", name: "扬屋", description: "全局私密参考", sourceRefs: [], aliases: [], playerDescription: "GLOBAL_FUTURE_DESCRIPTION：映夜失踪后地上散落首饰。" }],
    npcs: [{ id: "npc-yingye", name: "映夜", description: "KP_SECRET_BIOGRAPHY", playerDescription: "GLOBAL_FUTURE_NPC：映夜已失踪。", role: "委托人", motivation: "秘密目的", traits: [], sourceRefs: [] }],
    ...(withGuide ? { keeperGuide: guide() } : {}),
  };
}
function room(id: string) {
  const authority = new HostEventSequencerV2(id);
  return { authority, ...directorSession(authority, proposal => {
    authority.commitCommand(createRoomCommandV2(id, miniHostSeat, proposal), miniHostSeat);
  }) };
}

function bookmark(sceneId: string) {
  fireEvent.change(screen.getByRole("combobox", { name: /剧情书签/ }), { target: { value: sceneId } });
}

const locationText = () => screen.getByLabelText<HTMLTextAreaElement>("玩家可见介绍：扬屋");
const opening = () => screen.getByLabelText<HTMLTextAreaElement>("玩家可见的开场描述");
const present = switchDirectorStage;

it("keeps unpublished opening drafts per scene across browsing and navigation, including an intentionally empty draft", async () => {
  const modulePackage = fixture();
  const { authority, session, submitConfirmed } = room("room-opening-drafts");
  const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  await waitFor(() => expect(opening().disabled).toBe(false));
  fireEvent.change(opening(), { target: { value: "KP 临场改写：侍女领你们进了会客室。" } });
  fireEvent.click(screen.getByRole("button", { name: "模组场景：失踪后调查" }));
  expect(opening().value).toBe("你们再次来到扬屋。");
  fireEvent.change(opening(), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "模组场景：初次会面" }));
  expect(opening().value).toBe("KP 临场改写：侍女领你们进了会客室。");
  expect(submitConfirmed).not.toHaveBeenCalled();
  const repository = await getRepository();
  const key = `room-publication:${JSON.stringify([authority.world.roomId, modulePackage.moduleId, modulePackage.revision])}`;
  await waitFor(async () => expect(await repository.getSetting(key)).toContain("KP 临场改写"));
  view.unmount();
  const restored = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  await waitFor(() => expect(opening().value).toBe("KP 临场改写：侍女领你们进了会客室。"));
  fireEvent.click(screen.getByRole("button", { name: "模组场景：失踪后调查" }));
  expect(opening().value).toBe("");
  expect(screen.getByRole("button", { name: "切换并呈现新舞台" }).hasAttribute("disabled")).toBe(true);
  const otherRoom = room("room-opening-drafts-other");
  restored.rerender(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={otherRoom.session} world={otherRoom.authority.world} />);
  await waitFor(() => expect(opening().disabled).toBe(false));
  expect(opening().value).toBe("你们来听取委托。");
  clickDirector("模组场景：失踪后调查");
  expect(opening().value).toBe("你们再次来到扬屋。");
  expect(submitConfirmed).not.toHaveBeenCalled();
  expect(otherRoom.submitConfirmed).not.toHaveBeenCalled();
});

it("keeps the same location's later state out of the opening and isolates handwritten copy per scene", async () => {
  const modulePackage = fixture();
  const { authority, session, submitConfirmed } = room("room-stage-isolation");
  const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  const refresh = () => view.rerender(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  await waitFor(() => expect(opening().disabled).toBe(false));
  present();
  await waitFor(() => expect(authority.world.activeSceneEntityId).toBeTruthy());
  refresh();
  const before = submitConfirmed.mock.calls.length;
  const activeSceneId = authority.world.activeSceneEntityId;
  const stageRevision = authority.world.stageRevision;
  expect(screen.getByText("● 当前正处于此场景")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "切换并呈现新舞台" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "更新场景描述" }).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "广播场景状态变化" }).disabled).toBe(true);
  expect(submitConfirmed).toHaveBeenCalledTimes(before);
  fireEvent.change(opening(), { target: { value: "侍女送来了茶水。" } });
  clickDirector("更新场景描述");
  await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(before + 1));
  expect(submitConfirmed.mock.calls.at(-1)![0]).toMatchObject({ type: "entity.upserted", payload: {
    entity: { entityId: activeSceneId, description: "侍女送来了茶水。" }, updateMode: "description", expectedStageRevision: stageRevision,
  } });
  refresh();
  fireEvent.change(opening(), { target: { value: "远处的钟声响起，茶水仍冒着热气。" } });
  const updatedRevision = authority.world.stageRevision;
  clickDirector("广播场景状态变化");
  await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(before + 2));
  expect(submitConfirmed.mock.calls.at(-1)![0]).toMatchObject({ type: "entity.upserted", payload: {
    entity: { entityId: activeSceneId, description: "远处的钟声响起，茶水仍冒着热气。" }, updateMode: "state_change", expectedStageRevision: updatedRevision,
  } });
  expect(authority.world.activeSceneEntityId).toBe(activeSceneId);
  refresh();

  clickDirector("地点舞台：扬屋");
  expect(locationText().value).toBe("");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "切换并呈现新舞台" }).disabled).toBe(true);
  bookmark("scene-meeting");
  expect(locationText().value).toBe(introductions(false)[0]!.text);
  expect(locationText().value).not.toContain("失踪");
  fireEvent.change(locationText(), { target: { value: "你们在扬屋的会客室落座。" } });
  bookmark("scene-later");
  expect(locationText().value).toBe(introductions(true)[0]!.text);
  fireEvent.change(locationText(), { target: { value: "后来调查时，现场的首饰已经被收走。" } });
  bookmark("scene-meeting");
  expect(locationText().value).toBe("你们在扬屋的会客室落座。");
  expect(submitConfirmed).toHaveBeenCalledTimes(before + 2);
  const repository = await getRepository();
  const key = "room-publication:" + JSON.stringify([authority.world.roomId, modulePackage.moduleId, modulePackage.revision]);
  await waitFor(async () => expect(await repository.getSetting(key)).toContain("首饰已经被收走"));
  view.unmount();
  render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  clickDirector("地点舞台：扬屋");
  bookmark("scene-meeting");
  await waitFor(() => expect(locationText().value).toBe("你们在扬屋的会客室落座。"));
  bookmark("scene-later");
  expect(locationText().value).toBe("后来调查时，现场的首饰已经被收走。");
  bookmark("scene-meeting");
  present();
  await waitFor(() => expect(authority.world.entities.get(authority.world.activeSceneEntityId!)?.description).toBe("你们在扬屋的会客室落座。"));
  const focused = submitConfirmed.mock.calls.filter(([proposal]) => proposal.type === "scene.focused");
  expect(focused).toHaveLength(2);
  expect(focused.at(-1)![0]).toMatchObject({ type: "scene.focused", payload: {
    sceneEntity: { kind: "scene", data: { sourceRef: { kind: "location", id: "location-yangya" } } },
    stageContents: { keepNpcIds: [], keepLocationIds: [] },
  } });
  expect(JSON.stringify(submitConfirmed.mock.calls)).not.toMatch(/GLOBAL_FUTURE|KEEPER_ONLY_CONDITION|KP_SECRET|失踪|首饰/);
});

it("organizes only the current scene of an old package in place and preserves an in-progress handwritten introduction", async () => {
  const modulePackage = fixture(false);
  const { authority, session, submitConfirmed } = room("room-stage-generation");
  let finish!: (guide: KeeperGuideV1) => void;
  vi.mocked(generateKeeperGuide).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  clickDirector("地点舞台：扬屋");
  bookmark("scene-meeting");
  await waitFor(() => expect(locationText().disabled).toBe(false));
  expect(locationText().value).toBe("");
  fireEvent.click(screen.getByText("人物和地点介绍"));
  clickDirector("让 AI 起草本幕人物和地点介绍");
  await waitFor(() => expect(generateKeeperGuide).toHaveBeenCalledOnce());
  expect(vi.mocked(generateKeeperGuide).mock.calls[0]![0].modulePackage.scenes.map((scene) => scene.id)).toEqual(["scene-meeting"]);
  expect(vi.mocked(generateKeeperGuide).mock.calls[0]![0].preparationScope).toBe("scene-publications");
  fireEvent.change(locationText(), { target: { value: "KP 手写的会面场所。" } });
  finish(guide());
  await screen.findByText("可在地点或人物卡中选用。");
  expect(locationText().value).toBe("KP 手写的会面场所。");
  expect(submitConfirmed).not.toHaveBeenCalled();
  expect(modulePackage.keeperGuide).toBeUndefined();
  present();
  await waitFor(() => expect(authority.world.activeSceneEntityId).toBeTruthy());
  view.rerender(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  clickDirector(/人物牌堆/);
  expect(screen.getByLabelText<HTMLTextAreaElement>("玩家可见介绍：映夜").value).toBe("映夜正等候你们。");
  fireEvent.click(screen.getByText("其他介绍与登场时机"));
  expect(screen.getByText("KEEPER_ONLY_CONDITION")).toBeTruthy();
  clickDirector("让 TA 登场");
  await waitFor(() => expect(session.getPublicEntityProfile("npc", "npc-yingye")?.description).toBe("映夜正等候你们。"));
  expect(JSON.stringify(submitConfirmed.mock.calls)).not.toMatch(/GLOBAL_FUTURE|KEEPER_ONLY_CONDITION|KP_SECRET/);
});

it("publishes the chosen player-known alias and keeps a handwritten name scoped to its scene", async () => {
  const modulePackage = fixture();
  modulePackage.npcs[0]!.name = "KP_SECRET_REAL_NAME";
  modulePackage.keeperGuide!.preparation!.scenes[0]!.publicEntities = [introductions(false)[0]!,
    { kind: "npc", entityId: "npc-yingye", name: "蒙面访客", text: "一位蒙面访客正在等候。", when: condition },
    { kind: "npc", entityId: "npc-yingye", name: "蝴蝶", text: "访客自称蝴蝶。", when: { ...condition, text: "KEEPER_ONLY_NAME_CONDITION" } },
  ];
  const { authority, session, submitConfirmed } = room("room-public-alias");
  const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  const name = () => screen.getByLabelText<HTMLInputElement>("公开名称：KP_SECRET_REAL_NAME");
  await waitFor(() => expect(opening().disabled).toBe(false));
  present();
  await waitFor(() => expect(authority.world.activeSceneEntityId).toBeTruthy());
  view.rerender(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} session={session} world={authority.world} />);
  clickDirector(/人物牌堆/);
  expect(name().value).toBe("");
  expect(screen.getByLabelText<HTMLTextAreaElement>("玩家可见介绍：KP_SECRET_REAL_NAME").value).toBe("");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "让 TA 登场" }).disabled).toBe(true);
  fireEvent.click(screen.getByText("其他介绍与登场时机"));
  clickDirector("采用这段介绍：蝴蝶");
  expect(name().value).toBe("蝴蝶");
  fireEvent.change(name(), { target: { value: "自称蝴蝶的访客" } });
  clickDirector(/舞台与换场/);
  clickDirector("模组场景：失踪后调查");
  clickDirector(/人物牌堆/);
  expect(name().value).toBe("映夜");
  clickDirector(/舞台与换场/);
  clickDirector("模组场景：初次会面");
  clickDirector(/人物牌堆/);
  expect(name().value).toBe("自称蝴蝶的访客");
  expect(screen.getByLabelText<HTMLTextAreaElement>("玩家可见介绍：KP_SECRET_REAL_NAME").value).toBe("访客自称蝴蝶。");
  expect(session.getPublicEntityProfile("npc", "npc-yingye")).toBeUndefined();
  clickDirector("让 TA 登场");
  await waitFor(() => expect(session.getPublicEntityProfile("npc", "npc-yingye")).toMatchObject({
    name: "自称蝴蝶的访客", description: "访客自称蝴蝶。",
  }));
  expect(JSON.stringify(submitConfirmed.mock.calls)).not.toMatch(/KP_SECRET|KEEPER_ONLY|GLOBAL_FUTURE/);
});
