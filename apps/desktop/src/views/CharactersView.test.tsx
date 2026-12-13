// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRoomWorldStateV2,
  coc7CharacterSchema,
  type RoomEventViewV2,
  type TableSeatV2,
  type Coc7Character,
  type ParticipantV1,
  type RoomEventV1,
} from "@coc-room/protocol";
import { getRepository, type RoomRecord } from "../data/repository";
import { readCharacterDraftCheckpoint } from "../data/character-draft-storage";
import { mergeScopedAiCandidate } from "../ai/scoped-character-completion";
import { CharacterAiRequestsContext } from "../components/characters/HostCharacterRequests";
import type { ScopedAiCompletionPanelProps } from "../components/characters/wizard/ScopedAiCompletionPanel";
import { AiInvestigatorSeatPanel } from "../components/room/v2/AiInvestigatorSeatPanel";
import { SeatMediaTile } from "../components/room/v2/SeatMediaV2";
import { resolveVintagePortraitForSeat } from "../assets/seat-portraits";
import { deriveCoc7Stats } from "../lib/character-derivation";
import { createCoccharPackage, parseCoccharPackage } from "../lib/cocchar-package";
import type { RoomSession } from "../network/RoomSession";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { CharactersView } from "./CharactersView";

const imageMocks = vi.hoisted(() => ({
  generateDraft: vi.fn(),
}));

vi.mock("../lib/codex-image-executor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/codex-image-executor")>();
  return {
    ...actual,
    codexImageExecutor: {
      generateDraft: imageMocks.generateDraft,
      cancel: vi.fn(),
      probeCapabilities: vi.fn(),
      capabilities: async () => ({ installed: false, compatible: false, authenticated: false, imageGeneration: false }),
    },
  };
});

const playerRoom = createRoom("player", "player-local");
const hostPresence: ParticipantV1 = { peerId: playerRoom.hostPeerId, displayName: "Keeper", role: "host" };

beforeEach(async () => {
  window.sessionStorage.clear();
  await clearPersonalCharacterLibrary();
  useAppStore.setState({
    activeView: "characters",
    currentRoom: playerRoom,
    events: [],
    participants: [hostPresence],
    paths: {},
    connectionError: undefined,
  });
});

afterEach(async () => {
  cleanup();
  window.sessionStorage.clear();
  useAppStore.getState().leaveRoom();
  vi.restoreAllMocks();
  await clearPersonalCharacterLibrary();
});

describe("CharactersView permissions and editing", () => {
  it("previews a matching approved completion before explicitly applying it to the live draft", async () => {
    useAppStore.setState({ currentRoom: undefined });
    render(<CharactersView />);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    await waitFor(() => expect(readCharacterDraftCheckpoint({ kind: "personal" }).status).toBe("ok"));
    const checkpoint = readCharacterDraftCheckpoint({ kind: "personal" });
    if (checkpoint.status !== "ok" || !checkpoint.draft.wizardSession) throw new Error("Expected current wizard binding");
    const { character, wizardSession } = checkpoint.draft;
    const mask = wizardSession.aiDraftState.scopeMask;
    act(() => useAppStore.getState().setLateApprovedScopedDraft({
      jobId: "matching-live-draft", draftId: wizardSession.draftId, baselineRevision: wizardSession.editRevision, mask,
      request: { draftId: wizardSession.draftId, baselineRevision: wizardSession.editRevision, mask, prompt: "" },
      character: { ...character, name: "审批后的调查员", background: { ...character.background,
        ideologyAndBeliefs: "追查真相", significantPeople: "家人", treasuredPossessions: "旧钢笔" } },
    }));
    const originalName = screen.getByLabelText<HTMLInputElement>("姓名").value;
    fireEvent.click(screen.getByRole("button", { name: "查看并采用" }));
    expect(screen.getByRole("region", { name: "AI 补全前后对比" })).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("姓名").value).toBe(originalName);
    expect(useAppStore.getState().lateApprovedScopedDraftQueue).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "采用这份补全结果" }));
    expect(screen.getByLabelText<HTMLInputElement>("姓名").value).toBe("审批后的调查员");
    expect(await (await getRepository()).listPersonalCharactersV2()).toEqual([]);
  });

  it.each(["direct", "wizard"])("shows late scoped and read-only assist queues in the %s entry", async entry => {
    useAppStore.setState({ currentRoom: undefined });
    render(<CharactersView />);
    fireEvent.click(screen.getByRole("button", { name: entry === "wizard" ? "新建调查员" : "新建我的角色" }));
    const mask = { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };
    const character = createCharacter("late-character", "local-owner", "Late candidate", "Late owner");
    act(() => {
      for (const [index, name] of ["队首补全候选", "第二份补全候选"].entries()) useAppStore.getState().setLateApprovedScopedDraft({
        jobId: `view-late-${index}`, draftId: "old-draft", baselineRevision: 1, mask,
        request: { draftId: "old-draft", baselineRevision: 1, mask, prompt: "" }, character: { ...character, name },
      });
      useAppStore.getState().setLateApprovedCharacterAssist({ jobId: "assist-first", action: "backstory-field",
        actionInput: { field: "significantPeople" }, result: { candidate: "只供审阅的背景" } });
      useAppStore.getState().setLateApprovedCharacterAssist({ jobId: "assist-second", action: "session-titles",
        actionInput: { moduleTitle: "测试模组", publicEnding: "调查完成", publicFacts: [], characterName: "调查员", occupation: "记者", publicHighlights: [] },
        result: { titles: ["第一称号", "第二称号", "第三称号"] } });
    });
    const scopedNotice = screen.getByLabelText("AI 已补写的内容");
    expect(scopedNotice.textContent).toContain("队首补全候选");
    expect(screen.queryByText("第二份补全候选")).toBeNull();
    fireEvent.click(within(scopedNotice).getByRole("button", { name: "查看并采用" }));
    expect(screen.getByRole("alert").textContent).toContain("角色草稿或补全范围已经变化");
    expect(useAppStore.getState().lateApprovedScopedDraftQueue).toHaveLength(2);
    fireEvent.click(within(scopedNotice).getByRole("button", { name: "忽略" }));
    expect(scopedNotice.textContent).toContain("第二份补全候选");
    fireEvent.click(within(scopedNotice).getByRole("button", { name: "忽略" }));
    expect(screen.queryByLabelText("AI 已补写的内容")).toBeNull();
    let assistNotice = screen.getByLabelText("AI 角色草稿");
    fireEvent.click(within(assistNotice).getByText("查看草稿"));
    expect(assistNotice.textContent).toContain("只供审阅的背景");
    fireEvent.click(within(assistNotice).getByRole("button", { name: "忽略" }));
    assistNotice = screen.getByLabelText("AI 角色草稿");
    expect(assistNotice.textContent).toContain("第一称号");
    fireEvent.click(within(assistNotice).getByRole("button", { name: "忽略" }));
    expect(screen.queryByLabelText("AI 角色草稿")).toBeNull();
    expect(await (await getRepository()).listPersonalCharactersV2()).toEqual([]);
  });

  it("keeps a partial full-sheet edit across sidebar remounts without replacing the valid checkpoint", async () => {
    useAppStore.setState({ currentRoom: undefined });
    const first = render(<CharactersView />);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "未填完的调查员" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    const key = window.sessionStorage.key(0)!;
    const original = window.sessionStorage.getItem(key);
    fireEvent.change(screen.getByLabelText(/^年龄/, { selector: 'input[type="number"]' }), { target: { value: "" } });
    expect(window.sessionStorage.getItem(key)).toBe(original);
    first.unmount();

    render(<CharactersView />);
    expect(screen.getByText(/这份草稿还没保存成功/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续编辑草稿" }));
    const age = screen.getByLabelText<HTMLInputElement>(/^年龄/, { selector: 'input[type="number"]' });
    expect(age.value).toBe("0");
    expect(screen.getByLabelText<HTMLInputElement>("姓名").value).toBe("未填完的调查员");
    fireEvent.change(age, { target: { value: "28" } });
    await waitFor(() => expect(readStoredCharacterDraft(key).character.age).toBe(28));
  });

  it("shows one human next step instead of presenting the whole sheet as equally urgent", () => {
    const { session } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    const progress = screen.getByLabelText("角色创建进度");
    expect(progress.textContent).toContain("先写姓名与职业");
    expect(screen.getByRole("link", { name: "继续填写" }).getAttribute("href")).toBe("#character-identity");

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "林蝶" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    expect(progress.textContent).toContain("添加常用技能");

    fireEvent.click(screen.getByRole("button", { name: "添加其他技能" }));
    fireEvent.change(screen.getByLabelText("技能名"), { target: { value: "图书馆使用" } });
    fireEvent.change(screen.getByLabelText("当前值"), { target: { value: "60" } });
    expect(progress.textContent).toContain("可以带入房间");
    expect(screen.getByRole("link", { name: "去带入房间" }).getAttribute("href")).toBe("#character-save-actions");
  });

  it("adds a practical investigation skill starter set in one action", () => {
    const { session } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.click(screen.getByRole("button", { name: "加入常见调查技能" }));

    const names = screen.getAllByLabelText("技能名").map((field) => (field as HTMLInputElement).value);
    expect(names).toEqual(["侦查", "聆听", "图书馆使用", "心理学", "说服", "潜行", "闪避", "斗殴", "急救"]);
    expect((screen.getAllByLabelText("当前值")[6] as HTMLInputElement).value).toBe("25");
  });

  it("lets a player build and submit a complete own character with live derived values", async () => {
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "林蝶" } });
    fireEvent.change(screen.getByLabelText("玩家"), { target: { value: "Alice" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    fireEvent.change(screen.getByLabelText(/^年龄/), { target: { value: "42" } });
    fireEvent.change(screen.getByLabelText("居住地"), { target: { value: "东京" } });
    fireEvent.change(screen.getByLabelText("出生地"), { target: { value: "横滨" } });

    expect(derivedValue("最大 HP")).toContain("10");
    fireEvent.change(screen.getByLabelText(/^体质 CON/), { target: { value: "80" } });
    expect(derivedValue("最大 HP")).toContain("13");
    fireEvent.change(screen.getByLabelText(/^当前生命 HP/), { target: { value: "12" } });

    fireEvent.click(screen.getByRole("button", { name: "添加其他技能" }));
    fireEvent.change(screen.getByLabelText("技能名"), { target: { value: "克苏鲁神话" } });
    fireEvent.change(screen.getByLabelText("基础值"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("当前值"), { target: { value: "20" } });
    fireEvent.click(screen.getByLabelText("成长标记"));
    expect(derivedValue("最大 SAN")).toContain("79");

    fireEvent.click(screen.getByText("伤势与精神状态"));
    fireEvent.click(screen.getByLabelText("重伤"));
    fireEvent.click(screen.getByText("物品与装备"));
    fireEvent.click(screen.getByRole("button", { name: "添加物品" }));
    fireEvent.change(screen.getByLabelText("物品名"), { target: { value: "折叠相机" } });
    fireEvent.change(screen.getByLabelText("数量"), { target: { value: "2" } });
    fireEvent.click(screen.getByLabelText("已装备"));
    fireEvent.change(screen.getByLabelText("描述"), { target: { value: "装有一卷未冲洗的胶片。" } });
    fireEvent.click(screen.getByText("人物背景（可稍后补）"));
    fireEvent.change(screen.getByLabelText("个人描述"), { target: { value: "总穿着深色风衣。" } });
    fireEvent.click(screen.getByText("调查笔记"));
    fireEvent.change(screen.getByLabelText("自由记录"), { target: { value: "在庭院里见过蝶影。" } });

    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const [commandType, commandPayload] = submit.mock.calls[0]!;
    expect(commandType).toBe("character.update");
    const character = (commandPayload as { character: Coc7Character }).character;
    expect(coc7CharacterSchema.parse(character)).toEqual(character);
    expect(character).toMatchObject({
      ownerPeerId: "player-local",
      name: "林蝶",
      playerName: "Alice",
      occupation: "记者",
      age: 42,
      residence: "东京",
      birthplace: "横滨",
      characteristics: { con: 80 },
      derived: { hitPoints: 12, maxHitPoints: 13, maxSanity: 79, movementRate: 7 },
      status: { majorWound: true },
      background: { personalDescription: "总穿着深色风衣。" },
      notes: "在庭院里见过蝶影。",
    });
    expect(character.skills[0]).toMatchObject({ name: "克苏鲁神话", baseValue: 5, value: 20, checked: true });
    expect(character.inventory[0]).toMatchObject({ name: "折叠相机", quantity: 2, equipped: true });
  });

  it("waits for the room to accept a first character, then returns the player to the scene", async () => {
    const v2Room: RoomRecord = {
      ...createRoom("player", "player-v2"),
      id: "character-room-v2",
      protocolVersion: 2,
      localSeatId: "seat-player-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: v2Room, activeView: "characters" });
    const session = new RoomSessionV2({
      room: v2Room,
      displayName: "Alice",
      repository: {} as never,
      transport: {} as never,
    });
    const submitConfirmed = vi.spyOn(session, "submitConfirmed").mockResolvedValue("character-command");
    render(<CharactersView session={session} worldV2={createRoomWorldStateV2(v2Room.id)} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "林蝶" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    fireEvent.click(screen.getByRole("button", { name: "加入常见调查技能" }));
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
    expect(submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "character.updated" }));
  });

  it("finishes a full occupation and interest allocation under public house rules before bringing the character into a V2 room", async () => {
    const v2Room: RoomRecord = { ...createRoom("player", "player-allocation"), id: "allocation-room", protocolVersion: 2, localSeatId: "seat-allocation", hostSeatId: "seat-host-allocation", seatCredentialVersion: 1 };
    useAppStore.setState({ currentRoom: v2Room, activeView: "characters" });
    const session = new RoomSessionV2({ room: v2Room, displayName: "Alice", repository: {} as never, transport: {} as never });
    const submitConfirmed = vi.spyOn(session, "submitConfirmed").mockResolvedValue("accepted");
    const world = { ...createRoomWorldStateV2(v2Room.id), characterBriefing: { text: "回应委托并调查失踪事件。", recommendedSkills: ["侦查"], skillPointMode: "occupation-interest" as const, skillMax: 75 } };
    render(<CharactersView session={session} worldV2={world} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "林蝶" } });
    fireEvent.click(screen.getByRole("button", { name: "按职业点＋兴趣点分配" }));
    fireEvent.change(screen.getByLabelText("选择职业参考"), { target: { value: "记者" } });
    fireEvent.change(screen.getByLabelText(/^教育 EDU/), { target: { value: "60" } });
    const skillIndex = (name: string) => screen.getAllByLabelText("技能名").findIndex((input) => (input as HTMLInputElement).value === name);
    expect((screen.getAllByLabelText(/^基础值/)[skillIndex("母语")] as HTMLInputElement).value).toBe("60");
    expect((screen.getByRole("button", { name: "带入并回到现场" }) as HTMLButtonElement).disabled).toBe(true);
    for (const [name, base] of [["说服", 10], ["侦查", 25], ["聆听", 20]] as const) {
      fireEvent.click(screen.getByRole("button", { name: "添加其他技能" }));
      fireEvent.change(screen.getAllByLabelText("技能名").at(-1)!, { target: { value: name } });
      fireEvent.change(screen.getAllByLabelText("基础值").at(-1)!, { target: { value: String(base) } });
      fireEvent.click(screen.getByLabelText(`${name}是职业技能`));
    }
    fireEvent.change(screen.getAllByLabelText("专攻（可选）")[skillIndex("母语")]!, { target: { value: "日语" } });
    for (const [name, points] of [["艺术/手艺（摄影）", 35], ["历史", 35], ["图书馆使用", 40], ["母语", 5], ["心理学", 40], ["信用评级", 20], ["说服", 30], ["侦查", 35]] as const) fireEvent.change(screen.getByLabelText(`${name}职业投入`), { target: { value: String(points) } });
    fireEvent.change(screen.getByLabelText("聆听兴趣投入"), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("侦查兴趣投入"), { target: { value: "20" } });
    expect(screen.getByLabelText("车卡待修改项").textContent).toContain("侦查超出技能上限 75");
    expect(submitConfirmed).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("侦查兴趣投入"), { target: { value: "15" } });
    expect(screen.getByText("职业点：240 / 240，剩余 0")).toBeTruthy();
    expect(screen.getByText("兴趣点：45 / 100，剩余 55")).toBeTruthy();
    expect(screen.queryByLabelText("车卡待修改项")).toBeNull();
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));
    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    const proposal = submitConfirmed.mock.calls[0]![0];
    if (proposal.type !== "character.updated") throw new Error("Expected character update");
    const character = coc7CharacterSchema.parse(proposal.payload.character);
    expect(character.creation).toMatchObject({ occupationProfile: "记者", occupationFormula: "edu4" });
    expect(character.creation!.occupationSkillIds).toHaveLength(9);
    expect(character.skills.find((skill) => skill.name === "侦查")).toMatchObject({ baseValue: 25, value: 75 });
    const archive = await createCoccharPackage({ character, privateNotes: "调查时使用的私人笔记" });
    const restored = await parseCoccharPackage(archive);
    expect(restored.character.creation).toEqual(character.creation);
    expect(restored.character.skills.find((skill) => skill.name === "母语")).toMatchObject({ baseValue: 60, baseSource: "edu", value: 65 });
  });

  it("selects the most recently used local investigator in a new room and keeps that handoff after remount", async () => {
    const repository = await getRepository();
    const older = createReadyCharacter("personal-older", "seat-from-another-room", "旧日调查员", "Alice");
    const recent = createReadyCharacter("personal-recent", "seat-from-another-room", "林蝶", "Alice");
    await repository.savePersonalCharacterV2({
      characterId: older.id,
      revision: 1,
      character: older,
      privateNotes: "旧角色的笔记",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    await repository.savePersonalCharacterV2({
      characterId: recent.id,
      revision: 1,
      character: recent,
      privateNotes: "庭院里的蝶影只留给自己",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-03T00:00:00.000Z",
    });
    const { session, submit } = createSession("player", "player-local", "Alice");

    const firstVisit = render(<CharactersView session={session} />);
    await waitFor(() => expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("林蝶"));
    expect(screen.getByLabelText("角色创建进度").textContent).toContain("可以带入房间");
    expect(submit).not.toHaveBeenCalled();

    firstVisit.unmount();
    render(<CharactersView session={session} />);
    await waitFor(() => expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("林蝶"));
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    expect((screen.getByLabelText("仅自己可见") as HTMLTextAreaElement).value).toBe("庭院里的蝶影只留给自己");
    fireEvent.change(screen.getByLabelText("居住地"), { target: { value: "东京" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "保存到我的角色库" }) as HTMLButtonElement).disabled).toBe(false));

    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
    const published = (submit.mock.calls[0]![1] as { character: Coc7Character }).character;
    expect(published.name).toBe("林蝶");
    expect(published.ownerPeerId).toBe("player-local");
    expect(JSON.stringify(published)).not.toContain("庭院里的蝶影只留给自己");
  });

  it("offers an explicit local-only recovery after remount and clears it after the character enters the room", async () => {
    const { session, submit } = createSession("player", "player-local", "Alice");
    const firstVisit = render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "未完成的林蝶" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    fireEvent.click(screen.getByRole("button", { name: "加入常见调查技能" }));
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "这段恢复内容绝不能进入房间事件" } });

    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);
    firstVisit.unmount();

    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("未完成的林蝶");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("新调查员");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("未完成的林蝶");
    expect((screen.getByLabelText("仅自己可见") as HTMLTextAreaElement).value).toBe("这段恢复内容绝不能进入房间事件");
    expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);

    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    await waitFor(() => expect(window.sessionStorage.length).toBe(0));
    const published = (submit.mock.calls[0]![1] as { character: Coc7Character }).character;
    expect(published.name).toBe("未完成的林蝶");
    expect(JSON.stringify(published)).not.toContain("这段恢复内容绝不能进入房间事件");
  });

  it("keeps a new personal character editable and recoverable without a current room, then saves only to the personal library", async () => {
    useAppStore.setState({
      currentRoom: undefined,
      events: [],
      participants: [],
      paths: {},
      activeView: "characters",
    });
    const { session, submit } = createSession("player", "detached-player", "Alice");
    const firstVisit = render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    const name = screen.getByLabelText("姓名") as HTMLInputElement;
    expect(name.disabled).toBe(false);
    fireEvent.change(name, { target: { value: "离线角色草稿" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "古书店员" } });
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "只保存在本机的秘密" } });

    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    const recoveryKey = window.sessionStorage.key(0)!;
    expect(readStoredCharacterDraft(recoveryKey)).toMatchObject({
      scope: "personal",
      privateNotes: "只保存在本机的秘密",
      character: { name: "离线角色草稿" },
    });
    firstVisit.unmount();

    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("离线角色草稿");
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("离线角色草稿");
    expect(screen.queryByRole("button", { name: /带入.*房间|更新当前房间角色卡/ })).toBeNull();

    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "保存到我的角色库" }));

    const repository = await getRepository();
    await waitFor(async () => expect(await repository.listPersonalCharactersV2()).toHaveLength(1));
    const [saved] = await repository.listPersonalCharactersV2();
    expect(saved).toMatchObject({
      privateNotes: "只保存在本机的秘密",
      character: { name: "离线角色草稿" },
    });
    expect(window.sessionStorage.getItem(recoveryKey)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it("waits for a slow library before publishing a room edit, retaining its revision and private notes", async () => {
    const own = createCharacter("slow-library-own", "player-local", "已有调查员", "Alice");
    const repository = await getRepository();
    await repository.savePersonalCharacterV2({ characterId: own.id, revision: 1, character: own, privateNotes: "已有的私人线索", createdAt: own.updatedAt, updatedAt: own.updatedAt });
    const records = await repository.listPersonalCharactersV2();
    const pendingRead = createDeferred<typeof records>();
    vi.spyOn(repository, "listPersonalCharactersV2").mockImplementationOnce(() => pendingRead.promise);
    useAppStore.setState({ events: [characterEvent(own, 1)] });
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "读取期间的修改" } });
    const save = screen.getByRole("button", { name: "更新并回到现场" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(submit).not.toHaveBeenCalled();
    await act(async () => pendingRead.resolve(records));
    await waitFor(() => expect(save.disabled).toBe(false));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("读取期间的修改");
    expect((screen.getByLabelText("仅自己可见") as HTMLTextAreaElement).value).toBe("已有的私人线索");
    fireEvent.click(save);
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
    expect(await repository.listPersonalCharactersV2()).toEqual([expect.objectContaining({ revision: 2, privateNotes: "已有的私人线索", character: expect.objectContaining({ name: "读取期间的修改" }) })]);
    expect(JSON.stringify(submit.mock.calls)).not.toContain("已有的私人线索");
  });

  it("can retry a failed initial library read without losing the current draft", async () => {
    const repository = await getRepository();
    vi.spyOn(repository, "listPersonalCharactersV2").mockRejectedValueOnce(new Error("read temporarily unavailable"));
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "等待恢复的调查员" } });
    fireEvent.click(await screen.findByRole("button", { name: "重新读取我的角色库" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "保存到我的角色库" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("等待恢复的调查员");
    expect(submit).not.toHaveBeenCalled();
  });

  it("locks editing, character changes, creation, and navigation while a personal-library save is pending", async () => {
    const own = createCharacter("pending-personal-own", "player-local", "保存前的名字", "Alice");
    const other = createCharacter("pending-personal-other", "other-player", "可切换的角色", "Bob");
    useAppStore.setState({ events: [characterEvent(own, 1), characterEvent(other, 2)] });
    const repository = await getRepository();
    const pendingSave = createDeferred<void>();
    const persistPersonal = repository.savePersonalCharacterV2.bind(repository);
    const savePersonal = vi.spyOn(repository, "savePersonalCharacterV2").mockImplementationOnce(async (record) => {
      await pendingSave.promise;
      await persistPersonal(record);
    });
    const { session } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "等待保存的完整内容" } });
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "保存到我的角色库" }));
    await waitFor(() => expect(savePersonal).toHaveBeenCalledOnce());

    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /可切换的角色/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "新建我的角色" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "回到现场" }) as HTMLButtonElement).disabled).toBe(true);
    useAppStore.getState().setActiveView("room");
    expect(useAppStore.getState().activeView).toBe("characters");

    pendingSave.resolve();
    await waitFor(() => expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(false));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("等待保存的完整内容");
    expect(useAppStore.getState().activeView).toBe("characters");
  });

  it("locks the whole draft while room confirmation is pending and preserves it after confirmation resolves", async () => {
    const other = createCharacter("pending-room-other", "other-player", "旁观调查员", "Bob");
    useAppStore.setState({ events: [characterEvent(other, 1)] });
    const pendingConfirmation = createDeferred<void>();
    const { session, submit } = createSession(
      "player",
      "player-local",
      "Alice",
      () => pendingConfirmation.promise,
    );
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "等待房间确认的林蝶" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    fireEvent.click(screen.getByRole("button", { name: "加入常见调查技能" }));
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "确认期间也不能消失" } });
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());

    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /旁观调查员/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "新建我的角色" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "回到现场" }) as HTMLButtonElement).disabled).toBe(true);
    useAppStore.getState().setActiveView("room");
    expect(useAppStore.getState().activeView).toBe("characters");

    pendingConfirmation.resolve();
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("等待房间确认的林蝶");
    expect((screen.getByLabelText("仅自己可见") as HTMLTextAreaElement).value).toBe("确认期间也不能消失");
    const [saved] = await (await getRepository()).listPersonalCharactersV2();
    expect(saved).toMatchObject({
      privateNotes: "确认期间也不能消失",
      character: { name: "等待房间确认的林蝶" },
    });
  });

  it("keeps the draft and its recovery checkpoint when room confirmation rejects", async () => {
    const pendingConfirmation = createDeferred<void>();
    const { session, submit } = createSession(
      "player",
      "player-local",
      "Alice",
      () => pendingConfirmation.promise,
    );
    const visit = render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "不能因拒绝而丢失" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "记者" } });
    fireEvent.click(screen.getByRole("button", { name: "加入常见调查技能" }));
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "拒绝后仍可恢复" } });
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());

    pendingConfirmation.reject(new Error("房间拒绝了这张角色卡"));
    await waitFor(() => expect(screen.getByText("房间拒绝了这张角色卡")).toBeTruthy());
    expect(useAppStore.getState().activeView).toBe("characters");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("不能因拒绝而丢失");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(false);
    expect(window.sessionStorage.length).toBe(1);
    const recoveryKey = window.sessionStorage.key(0)!;
    expect(readStoredCharacterDraft(recoveryKey)).toMatchObject({
      privateNotes: "拒绝后仍可恢复",
      character: { name: "不能因拒绝而丢失" },
    });

    visit.unmount();
    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("不能因拒绝而丢失");
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("仅自己可见") as HTMLTextAreaElement).value).toBe("拒绝后仍可恢复");
    expect(useAppStore.getState().activeView).toBe("characters");
  });

  it("does not overwrite a formal room character while the recovery decision is pending", async () => {
    const formal = createCharacter("formal-room-character", "player-local", "正式角色名", "Alice");
    useAppStore.setState({ events: [characterEvent(formal, 1)] });
    const { session } = createSession("player", "player-local", "Alice");
    const firstVisit = render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "尚未保存的临时名字" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    firstVisit.unmount();

    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("尚未保存的临时名字");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("正式角色名");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "放弃草稿" }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("正式角色名");
    expect(window.sessionStorage.length).toBe(0);
  });

  it("blocks a recovered room draft whose base version changed and lets the editor use the room latest instead", async () => {
    const original = createCharacter("versioned-room-character", "player-local", "恢复点里的名字", "Alice");
    useAppStore.setState({ events: [characterEvent(original, 1)] });
    const { session } = createSession("player", "player-local", "Alice");
    const firstVisit = render(<CharactersView session={session} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "尚未同步的旧草稿" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    const recoveryKey = window.sessionStorage.key(0)!;
    expect(readStoredCharacterDraft(recoveryKey).baseRoomUpdatedAt).toBe(original.updatedAt);
    firstVisit.unmount();

    const latest = coc7CharacterSchema.parse({
      ...original,
      name: "房间里的最新版",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    useAppStore.setState({ events: [characterEvent(latest, 2)] });
    render(<CharactersView session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));

    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("尚未同步的旧草稿");
    expect(screen.getByLabelText("房间里的角色卡已更新").textContent).toContain("房间里的角色卡已更新");
    expect((screen.getByRole("button", { name: "更新并回到现场" }) as HTMLButtonElement).disabled).toBe(true);

    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "改用房间最新版" }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("房间里的最新版");
    expect(screen.queryByLabelText("房间里的角色卡已更新")).toBeNull();
    fireEvent.change(screen.getByLabelText("居住地"), { target: { value: "最新版上的新修改" } });
    await waitFor(() => expect((screen.getByRole("button", { name: "更新并回到现场" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("preserves invalid and oversized recovery values without touching the formal library", async () => {
    const { session } = createSession("player", "player-local", "Alice");
    const seed = render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "用于取得隔离键的草稿" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    const key = window.sessionStorage.key(0)!;
    seed.unmount();

    window.sessionStorage.setItem(key, "{not-json");
    const invalidVisit = render(<CharactersView session={session} />);
    expect(screen.queryByLabelText("发现未保存的角色草稿")).toBeNull();
    expect(window.sessionStorage.getItem(key)).toBe("{not-json");
    invalidVisit.unmount();

    window.sessionStorage.setItem(key, "x".repeat(512 * 1024 + 1));
    render(<CharactersView session={session} />);
    expect(screen.queryByLabelText("发现未保存的角色草稿")).toBeNull();
    expect(window.sessionStorage.getItem(key)).toBe("x".repeat(512 * 1024 + 1));
    expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);
  });

  it("keeps an unfinished room draft isolated from another player seat until the original seat returns", async () => {
    const { session } = createSession("player", "player-local", "Alice");
    const originalVisit = render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "只属于 Alice 席位" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    const originalKey = window.sessionStorage.key(0)!;
    originalVisit.unmount();

    const otherRoom = { ...playerRoom, localPeerId: "player-bob" };
    useAppStore.setState({ currentRoom: otherRoom, activeView: "characters" });
    const { session: otherSession } = createSession("player", "player-bob", "Bob");
    const otherVisit = render(<CharactersView session={otherSession} />);
    expect(screen.queryByLabelText("发现未保存的角色草稿")).toBeNull();
    expect(window.sessionStorage.getItem(originalKey)).not.toBeNull();
    otherVisit.unmount();

    useAppStore.setState({ currentRoom: playerRoom, activeView: "characters" });
    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("只属于 Alice 席位");
    expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "放弃草稿" }));
    expect(window.sessionStorage.getItem(originalKey)).toBeNull();
    expect(screen.queryByLabelText("发现未保存的角色草稿")).toBeNull();
  });

  it("keeps recovery scopes isolated when one mounted view moves between rooms and returns", async () => {
    const firstRoom = { ...playerRoom, id: "mounted-room-a", localPeerId: "mounted-alice" };
    const secondRoom = { ...playerRoom, id: "mounted-room-b", localPeerId: "mounted-bob" };
    const { session: firstSession } = createSession("player", "mounted-alice", "Alice");
    const { session: secondSession } = createSession("player", "mounted-bob", "Bob");
    useAppStore.setState({ currentRoom: firstRoom, events: [], activeView: "characters" });
    const view = render(<CharactersView session={firstSession} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "A 房间尚未保存" } });
    await waitFor(() => expect(findStoredCharacterDraft("room:mounted-room-a:seat:mounted-alice")?.character.name).toBe("A 房间尚未保存"));

    act(() => {
      useAppStore.setState({ currentRoom: secondRoom, events: [], activeView: "characters" });
      view.rerender(<CharactersView session={secondSession} />);
    });
    await waitFor(() => expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("新调查员"));
    expect(findStoredCharacterDraft("room:mounted-room-b:seat:mounted-bob")).toBeUndefined();

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "B 房间尚未保存" } });
    await waitFor(() => expect(findStoredCharacterDraft("room:mounted-room-b:seat:mounted-bob")?.character.name).toBe("B 房间尚未保存"));

    act(() => {
      useAppStore.setState({ currentRoom: firstRoom, events: [], activeView: "characters" });
      view.rerender(<CharactersView session={firstSession} />);
    });
    await waitFor(() => expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("A 房间尚未保存"));
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("A 房间尚未保存");
    expect(findStoredCharacterDraft("room:mounted-room-b:seat:mounted-bob")?.character.name).toBe("B 房间尚未保存");
  });

  it("does not leak a dirty draft into another seat scope when the mounted room id stays the same", async () => {
    const aliceRoom = { ...playerRoom, id: "shared-mounted-room", localPeerId: "seat-alice" };
    const bobRoom = { ...aliceRoom, localPeerId: "seat-bob" };
    const { session: aliceSession } = createSession("player", "seat-alice", "Alice");
    const { session: bobSession } = createSession("player", "seat-bob", "Bob");
    useAppStore.setState({ currentRoom: aliceRoom, events: [], activeView: "characters" });
    const view = render(<CharactersView session={aliceSession} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "只属于 Alice 的草稿" } });
    await waitFor(() => expect(findStoredCharacterDraft("room:shared-mounted-room:seat:seat-alice")?.character.name).toBe("只属于 Alice 的草稿"));

    act(() => {
      useAppStore.setState({ currentRoom: bobRoom, events: [], activeView: "characters" });
      view.rerender(<CharactersView session={bobSession} />);
    });
    await waitFor(() => expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("新调查员"));
    expect(findStoredCharacterDraft("room:shared-mounted-room:seat:seat-bob")).toBeUndefined();

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "只属于 Bob 的草稿" } });
    await waitFor(() => expect(findStoredCharacterDraft("room:shared-mounted-room:seat:seat-bob")?.character.name).toBe("只属于 Bob 的草稿"));

    act(() => {
      useAppStore.setState({ currentRoom: aliceRoom, events: [], activeView: "characters" });
      view.rerender(<CharactersView session={aliceSession} />);
    });
    await waitFor(() => expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("只属于 Alice 的草稿"));
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("只属于 Alice 的草稿");
    expect(findStoredCharacterDraft("room:shared-mounted-room:seat:seat-bob")?.character.name).toBe("只属于 Bob 的草稿");
  });

  it("tells a returning player that their investigator is already live and offers one clear way back", () => {
    const own = createCharacter("own-live", "player-local", "林蝶", "Alice");
    useAppStore.setState({ events: [characterEvent(own, 1)] });
    const { session } = createSession("player", "player-local", "Alice");

    render(<CharactersView session={session} />);

    const progress = screen.getByLabelText("角色创建进度");
    expect(progress.textContent).toContain("调查员已经在现场");
    expect(progress.textContent).not.toContain("可以带入房间");
    expect(screen.getByRole("button", { name: "回到现场" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "继续跑团" }));
    expect(useAppStore.getState().activeView).toBe("room");
  });

  it("updates an in-room investigator and returns the player to play after the room accepts it", async () => {
    const own = createCharacter("own-update", "player-local", "林蝶", "Alice");
    useAppStore.setState({ events: [characterEvent(own, 1)] });
    const { session, submit } = createSession("player", "player-local", "Alice");

    render(<CharactersView session={session} />);
    fireEvent.change(screen.getByLabelText(/^当前生命 HP/), { target: { value: "8" } });

    expect(screen.getByLabelText("角色创建进度").textContent).toContain("保存这次角色修改");
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "更新并回到现场" }));

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
    expect((submit.mock.calls[0]![1] as { character: Coc7Character }).character.derived.hitPoints).toBe(8);
  });

  it("keeps another player's character read-only for a player", () => {
    const own = createCharacter("own", "player-local", "我的调查员", "Alice");
    const other = createCharacter("other", "other-player", "他人调查员", "Bob");
    useAppStore.setState({ events: [characterEvent(own, 1), characterEvent(other, 2)] });
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: /他人调查员/ }));

    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("他人调查员");
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "添加其他技能" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "更新当前房间角色卡" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("只有角色所有者与主持人可以修改这张角色卡。")).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it("lets the host correct any player's character without changing ownership", async () => {
    const hostRoom = createRoom("host", "host-local");
    const other = createCharacter("other", "other-player", "待修正调查员", "Bob");
    useAppStore.setState({ currentRoom: hostRoom, events: [characterEvent(other, 1)] });
    const { session, submit } = createSession("host", "host-local", "Keeper");
    render(<CharactersView session={session} />);

    expect(screen.getByRole("region", { name: "我的角色库" })).toBeTruthy();
    const roomRoster = screen.getByRole("region", { name: "本房间调查员" });
    expect(roomRoster.textContent).toContain("待修正调查员");
    expect(roomRoster.textContent).toContain("玩家 Bob");
    fireEvent.click(screen.getByRole("button", { name: /待修正调查员/ }));
    const name = screen.getByLabelText("姓名") as HTMLInputElement;
    expect(name.disabled).toBe(false);
    fireEvent.change(name, { target: { value: "已修正调查员" } });
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "更新当前房间角色卡" }));

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const character = (submit.mock.calls[0]![1] as { character: Coc7Character }).character;
    expect(character.name).toBe("已修正调查员");
    expect(character.ownerPeerId).toBe("other-player");
  });

  it("recovers an unfinished host edit of another player's character without changing ownership", async () => {
    const hostRoom = createRoom("host", "host-local");
    const other = createCharacter("host-recovery-other", "other-player", "玩家原角色", "Bob");
    useAppStore.setState({ currentRoom: hostRoom, events: [characterEvent(other, 1)] });
    const { session, submit } = createSession("host", "host-local", "Keeper");
    const firstVisit = render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: /玩家原角色/ }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "KP 尚未保存的修正" } });
    await waitFor(() => expect(window.sessionStorage.length).toBe(1));
    expect(readStoredCharacterDraft(window.sessionStorage.key(0)!).character).toMatchObject({
      name: "KP 尚未保存的修正",
      ownerPeerId: "other-player",
    });
    firstVisit.unmount();

    render(<CharactersView session={session} />);
    expect(screen.getByLabelText("发现未保存的角色草稿").textContent).toContain("KP 尚未保存的修正");
    fireEvent.click(screen.getByRole("button", { name: /继续编辑草稿|继续车卡/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("KP 尚未保存的修正");

    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "更新当前房间角色卡" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const published = (submit.mock.calls[0]![1] as { character: Coc7Character }).character;
    expect(published).toMatchObject({ name: "KP 尚未保存的修正", ownerPeerId: "other-player" });
  });

  it("keeps personal drafting available while an offline room record cannot be updated", async () => {
    useAppStore.setState({ participants: [], paths: {} });
    render(<CharactersView />);

    expect((screen.getByRole("button", { name: "新建我的角色" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(false);
    await waitFor(() => expect((screen.getByRole("button", { name: "保存到我的角色库" }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole("button", { name: "带入当前房间" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("locks room publishing but not the personal draft while the host is offline", () => {
    useAppStore.setState({ participants: [] });
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    expect((screen.getByRole("button", { name: "新建我的角色" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText("姓名") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "带入并回到现场" }) as HTMLButtonElement).disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it("asks before switching characters or starting over and preserves the draft when cancelled", () => {
    const own = createCharacter("switch-own", "player-local", "原调查员", "Alice");
    const other = createCharacter("switch-other", "other-player", "另一位调查员", "Bob");
    useAppStore.setState({ events: [characterEvent(own, 1), characterEvent(other, 2)] });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { session } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "尚未保存的名字" } });
    fireEvent.click(screen.getByRole("button", { name: /另一位调查员/ }));

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("未保存的修改"));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("尚未保存的名字");

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("尚未保存的名字");

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: /另一位调查员/ }));
    expect((screen.getByLabelText("姓名") as HTMLInputElement).value).toBe("另一位调查员");
  });

  it("suspends in-app navigation with the private draft intact and warns before browser close", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { session } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "只改了私人笔记，也不能静默丢失" } });
    useAppStore.getState().setActiveView("room");
    expect(confirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeView).toBe("room");
    expect(JSON.parse(window.sessionStorage.getItem(window.sessionStorage.key(0)!)!).privateNotes).toBe("只改了私人笔记，也不能静默丢失");
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
  });

  it("keeps local saving separate from bringing a character into the room", async () => {
    const { session, submit } = createSession("player", "player-local", "Alice");
    render(<CharactersView session={session} />);

    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "只存在本机的调查员" } });
    fireEvent.change(screen.getByLabelText("职业"), { target: { value: "古书店员" } });
    fireEvent.click(screen.getByRole("button", { name: "添加其他技能" }));
    fireEvent.change(screen.getByLabelText("技能名"), { target: { value: "图书馆使用" } });
    fireEvent.change(screen.getByLabelText("当前值"), { target: { value: "60" } });
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    fireEvent.change(screen.getByLabelText("仅自己可见"), { target: { value: "不能公开的秘密" } });
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "保存到我的角色库" }));

    await waitFor(() => expect((screen.getByRole("button", { name: "保存到我的角色库" }) as HTMLButtonElement).disabled).toBe(true));
    expect(window.sessionStorage.length).toBe(0);
    expect(submit).not.toHaveBeenCalled();

    expect((screen.getByRole("button", { name: "带入并回到现场" }) as HTMLButtonElement).disabled).toBe(false);
    await waitFor(() => expect(screen.queryByText("正在读取我的角色库，稍后即可保存。")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "带入并回到现场" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    const character = (submit.mock.calls[0]![1] as { character: Coc7Character }).character;
    expect(character.name).toBe("只存在本机的调查员");
    expect(JSON.stringify(character)).not.toContain("不能公开的秘密");
  });

  it("round-trips a cocchar created inside the browser realm", async () => {
    const character = createReadyCharacter("browser-cocchar", "player-local", "网页调查员", "Alice");
    const bytes = await createCoccharPackage({ character, privateNotes: "只留在本机" });

    const imported = await parseCoccharPackage(bytes);

    expect(imported.character).toEqual(character);
    expect(imported.privateNotes).toBe("只留在本机");
  });
});

describe("CharactersView AI draft review", () => {
  it("offers the published briefing on the direct sidebar sheet even when no module has been selected", async () => {
    const v2Room: RoomRecord = {
      ...createRoom("player", "general-briefing-player"), id: "general-briefing-room", protocolVersion: 2,
      localSeatId: "general-briefing-seat", hostSeatId: "general-briefing-host", seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: v2Room, characterTableTarget: undefined });
    const session = new RoomSessionV2({ room: v2Room, displayName: "Alice", repository: {} as never, transport: {} as never });
    vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
    const world = { ...createRoomWorldStateV2(v2Room.id), characterBriefing: {
      text: "先到咖啡馆集合。", recommendedSkills: [], keeperNotes: "PRIVATE_BRIEFING_ONLY",
    } };
    const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async () => {
      throw new Error("结束测试请求");
    });
    render(<CharacterAiRequestsContext.Provider value={{ complete, assist: vi.fn(async () => ({})) }}>
      <CharactersView session={session} worldV2={world} />
    </CharacterAiRequestsContext.Provider>);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    fireEvent.click(screen.getByText("AI 自动 / 补全车卡"));
    const panel = within(screen.getByRole("region", { name: "AI 自动与补全车卡" }));
    expect(panel.getByText(/先到咖啡馆集合/)).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "生成补全草稿" }));
    expect(complete.mock.calls[0]?.[0].roomScenarioPublicContext).toEqual({ briefingText: "先到咖啡馆集合。" });
    await screen.findByText("结束测试请求");
  });

  it("uses public room context from the sidebar wizard and automatically resumes its exact in-flight draft", async () => {
    const v2Room: RoomRecord = {
      ...createRoom("player", "sidebar-player"), id: "sidebar-context-job-room", protocolVersion: 2,
      localSeatId: "sidebar-player-seat", hostSeatId: "sidebar-host-seat", seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: v2Room, characterTableTarget: undefined, activeView: "characters" });
    const session = new RoomSessionV2({ room: v2Room, displayName: "Alice", repository: {} as never, transport: {} as never });
    vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
    const activeModule = { moduleId: "sidebar-theatre", revision: 7, title: "旧剧院", era: "1920s",
      publicIntro: "剧院重新开门。", summary: "PRIVATE_MODULE_SUMMARY", keeperNotes: "PRIVATE_KEEPER_NOTES",
      metadata: { publicIntro: "剧院重新开门。", keeperPreparation: "PRIVATE_KEEPER_PREPARATION" } };
    const characterBriefing = { moduleId: "sidebar-theatre", moduleRevision: 7, published: true,
      text: "本团公开背景：受邀调查停演事故。", recommendedSkills: ["侦查"], allowAttributeRerolls: 0,
      keeperNotes: "PRIVATE_BRIEFING_NOTES" };
    const world = { ...createRoomWorldStateV2(v2Room.id), sharedTable: true as const, activeModule, characterBriefing };
    vi.spyOn(session, "world", "get").mockReturnValue(world);
    const generation = createDeferred<void>();
    const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, currentBinding) => {
      await generation.promise;
      return mergeScopedAiCandidate(baseline, { identity: { name: "侧栏完成的调查员" } }, request.mask, { request, currentBinding: currentBinding() });
    });
    const provider = { complete, assist: vi.fn(async () => ({})) };
    const renderCharacters = () => <CharacterAiRequestsContext.Provider value={provider}>
      <CharactersView session={session} worldV2={world} />
    </CharacterAiRequestsContext.Provider>;
    const first = render(renderCharacters());
    fireEvent.click(screen.getByRole("button", { name: "新建调查员" }));
    fireEvent.click(screen.getByRole("button", { name: /AI 自动 \/ 补全车卡/ }));
    expect(useAppStore.getState().characterTableTarget).toBeUndefined();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "使用本团公开背景" }).checked).toBe(true);
    expect(screen.getByRole("complementary", { name: "本团背景与车卡要求" })).toHaveTextContent("本团公开背景：受邀调查停演事故。");
    fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "保留侧栏生成的谨慎记者构想" } });
    fireEvent.change(screen.getByLabelText("AI 车卡性别"), { target: { value: "女性" } });
    for (const name of [/职业与技能分配/, /随身武器与物品/, /背景与心爱之物/]) fireEvent.click(screen.getByRole("checkbox", { name }));
    fireEvent.click(screen.getByRole("button", { name: "生成补全草稿" }));
    expect(complete).toHaveBeenCalledOnce();
    const [request, , currentBinding, options] = complete.mock.calls[0]!;
    expect(request.roomScenarioPublicContext).toEqual({ moduleId: "sidebar-theatre", moduleRevision: "7", moduleTitle: "旧剧院",
      era: "1920s", publicIntro: "剧院重新开门。", briefingText: "本团公开背景：受邀调查停演事故。" });
    expect(JSON.stringify(request)).not.toContain("PRIVATE_");
    expect(request.mask).toEqual({ identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false });
    act(() => { options?.onPhase?.("queued"); });
    expect(screen.getByText("房主已同意，等待生成…")).toBeTruthy();
    const scope = { kind: "room" as const, roomId: v2Room.id, seatId: v2Room.localSeatId!, tableSeatId: "unbound", seatEpoch: 0 };
    await waitFor(() => {
      const saved = readCharacterDraftCheckpoint(scope);
      expect(saved.status).toBe("ok");
      expect(saved.draft?.wizardSession).toMatchObject({ draftId: request.draftId, editRevision: request.baselineRevision,
        method: "ai", aiDraftState: { prompt: "保留侧栏生成的谨慎记者构想", gender: "女性", randomMode: false, scopeMask: request.mask } });
    });
    first.unmount();
    expect(options?.signal?.aborted).toBe(false);
    expect(currentBinding()).toMatchObject({ draftId: request.draftId, baselineRevision: request.baselineRevision });
    act(() => { options?.onPhase?.("running"); });
    render(renderCharacters());
    expect(await screen.findByText("AI 正在生成调查员草稿…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /继续车卡|继续编辑草稿/ })).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>("人物构想").value).toBe("保留侧栏生成的谨慎记者构想");
    expect(screen.getByLabelText<HTMLInputElement>("AI 车卡性别").value).toBe("女性");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /职业与技能分配/ }).checked).toBe(false);
    expect(complete).toHaveBeenCalledOnce();
    await act(async () => { generation.resolve(); });
    expect(await screen.findByRole("region", { name: "AI 补全前后对比" })).toBeTruthy();
    expect(screen.getByText("侧栏完成的调查员")).toBeTruthy();
    expect(readCharacterDraftCheckpoint(scope).draft?.wizardSession?.draftId).toBe(request.draftId);
  });

  it("gives the KP approve and reject actions for a pending AI usage request", () => {
    const hostRoom: RoomRecord = {
      ...createRoom("host", "host-local"),
      id: "character-room-host",
      protocolVersion: 2,
      localSeatId: "seat-host-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: hostRoom, activeView: "characters" });
    const session = new RoomSessionV2({
      room: hostRoom,
      displayName: "Keeper",
      repository: {} as never,
      transport: {} as never,
    });
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(<CharactersView
      session={session}
      worldV2={createRoomWorldStateV2(hostRoom.id)}
      hostCharacterRequests={[{
        jobId: "job-review-0001",
        requesterSeatId: "seat-player-v2",
        requesterName: "Alice",
        playerName: "Alice",
        prompt: "1920 年代的图书馆管理员，擅长图书馆使用与聆听。",
      }]}
      onApproveHostCharacterRequest={onApprove}
      onRejectHostCharacterRequest={onReject}
    />);

    expect(screen.getByText(/结果直接交给玩家/)).toBeTruthy();
    expect(screen.getByText(/想生成：1920 年代的图书馆管理员/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "同意并开始生成" }));
    expect(onApprove).toHaveBeenCalledWith("job-review-0001");
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onReject).toHaveBeenCalledWith("job-review-0001");
  });

  it("offers portrait generation only to the V2 keeper", () => {
    const hostRoom: RoomRecord = {
      ...createRoom("host", "host-local"),
      id: "character-room-portrait",
      protocolVersion: 2,
      localSeatId: "seat-host-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: hostRoom, activeView: "characters" });
    const session = new RoomSessionV2({
      room: hostRoom,
      displayName: "Keeper",
      repository: {} as never,
      transport: {} as never,
    });
    render(<CharactersView session={session} worldV2={createRoomWorldStateV2(hostRoom.id)} />);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    expect(screen.getByRole("button", { name: /生成人设图并保存为头像/ })).toBeTruthy();
    cleanup();

    const playerRoom2: RoomRecord = {
      ...createRoom("player", "player-v2"),
      id: "character-room-portrait-player",
      protocolVersion: 2,
      localSeatId: "seat-player-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: playerRoom2, activeView: "characters" });
    const playerSession = new RoomSessionV2({
      room: playerRoom2,
      displayName: "Alice",
      repository: {} as never,
      transport: {} as never,
    });
    render(<CharactersView session={playerSession} worldV2={createRoomWorldStateV2(playerRoom2.id)} />);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));
    expect(screen.queryByRole("button", { name: /生成人设图并保存为头像/ })).toBeNull();
  });

  it("lets the keeper pick a researched art style and sends its concept prompt", async () => {
    imageMocks.generateDraft.mockRejectedValue(new Error("测试到此为止"));
    const hostRoom: RoomRecord = {
      ...createRoom("host", "host-local"),
      id: "character-room-style",
      protocolVersion: 2,
      localSeatId: "seat-host-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: hostRoom, activeView: "characters" });
    const session = new RoomSessionV2({
      room: hostRoom,
      displayName: "Keeper",
      repository: {} as never,
      transport: {} as never,
    });
    render(<CharactersView session={session} worldV2={createRoomWorldStateV2(hostRoom.id)} />);
    fireEvent.click(screen.getByRole("button", { name: "新建我的角色" }));

    // Every style is offered with its preview image; picking one surfaces its
    // concept set (概念集) and routes its researched prompt into the request.
    expect(screen.getAllByRole("radio")).toHaveLength(6);
    expect((screen.getByAltText("复古胶片画风预览") as HTMLImageElement).src).toContain("/portrait-styles/vintage-photo.webp");
    fireEvent.click(screen.getByRole("radio", { name: /日系动画/ }));
    expect(screen.getByText("赛璐璐平涂 cel shading")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /生成人设图并保存为头像/ }));
    await waitFor(() => expect(imageMocks.generateDraft).toHaveBeenCalledOnce());
    const request = imageMocks.generateDraft.mock.calls[0]![0] as { style?: string };
    expect(request.style).toContain("赛璐璐平涂");
    expect(request.style).toContain("硬边阴影");
    expect(await screen.findByText(/人设图生成失败：测试到此为止/)).toBeTruthy();
  });

  it("shows the live draft stage while waiting and surfaces a KP rejection", async () => {
    const v2Room: RoomRecord = {
      ...createRoom("player", "player-v2"),
      id: "character-room-v2",
      protocolVersion: 2,
      localSeatId: "seat-player-v2",
      hostSeatId: "seat-host-v2",
      seatCredentialVersion: 1,
    };
    useAppStore.setState({ currentRoom: v2Room, activeView: "characters" });
    const session = new RoomSessionV2({
      room: v2Room,
      displayName: "Alice",
      repository: {} as never,
      transport: {} as never,
    });
    const generation = createDeferred<Coc7Character>();
    const requestCharacterDraft = vi.fn(() => generation.promise);
    render(<CharactersView
      session={session}
      worldV2={createRoomWorldStateV2(v2Room.id)}
      requestCharacterDraft={requestCharacterDraft}
      aiDraftStage="已发送申请，等待 KP 同意用房主的 AI 生成"
    />);

    fireEvent.change(screen.getByPlaceholderText(/1920 年代东京/), { target: { value: "谨慎的女记者" } });
    fireEvent.click(screen.getByRole("button", { name: "用 AI 生成草稿" }));
    expect(await screen.findByText("已发送申请，等待 KP 同意用房主的 AI 生成")).toBeTruthy();

    await act(async () => { generation.reject(new Error("KP 拒绝了这次 AI 车卡申请：职业与本团年代不符")); });
    expect(await screen.findByText(/KP 拒绝了这次 AI 车卡申请：职业与本团年代不符/)).toBeTruthy();
    expect(screen.queryByText("已发送申请，等待 KP 同意用房主的 AI 生成")).toBeNull();
  });
});

function createRoom(localRole: RoomRecord["localRole"], localPeerId: string): RoomRecord {
  return {
    id: "character-room",
    name: "角色测试房间",
    localRole,
    localPeerId,
    hostPeerId: localRole === "host" ? localPeerId : "host-local",
    inviteToken: "saved-token",
    relayUrl: "ws://127.0.0.1:8787/v1/rooms/character-room/ws",
    lastSeq: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function createSession(
  role: ParticipantV1["role"],
  peerId: string,
  displayName: string,
  submitConfirmed: (_type: string, _payload: unknown) => Promise<void> = async () => undefined,
) {
  const submit = vi.fn(submitConfirmed);
  const session = {
    participant: { peerId, displayName, role },
    isHost: role === "host",
    submit: vi.fn(async (_type: string, _payload: unknown) => undefined),
    submitConfirmed: submit,
  } as unknown as RoomSession;
  return { session, submit };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface StoredCharacterDraft {
  version: number;
  scope: string;
  character: Coc7Character;
  privateNotes: string;
  savedAt: string;
  baseRoomUpdatedAt?: string | null | "unknown";
}

function readStoredCharacterDraft(key: string): StoredCharacterDraft {
  return JSON.parse(window.sessionStorage.getItem(key) ?? "null") as StoredCharacterDraft;
}

function findStoredCharacterDraft(scope: string): StoredCharacterDraft | undefined {
  for (let index = 0; index < window.sessionStorage.length; index += 1) {
    const key = window.sessionStorage.key(index);
    if (!key) continue;
    const stored = readStoredCharacterDraft(key);
    if (stored?.scope === scope || stored?.scope.startsWith(`${scope}:tableSeat:`)) return stored;
  }
  return undefined;
}

function createCharacter(
  id: string,
  ownerPeerId: string,
  name: string,
  playerName: string,
): Coc7Character {
  const characteristics: Coc7Character["characteristics"] = {
    str: 50,
    con: 50,
    siz: 50,
    dex: 50,
    app: 50,
    int: 50,
    pow: 50,
    edu: 50,
    luck: 50,
  };
  return coc7CharacterSchema.parse({
    schemaVersion: 1,
    id,
    ownerPeerId,
    name,
    playerName,
    occupation: "记者",
    age: 25,
    residence: "",
    birthplace: "",
    characteristics,
    derived: deriveCoc7Stats({ characteristics, age: 25, skills: [] }),
    skills: [],
    status: {
      temporaryInsanity: false,
      indefiniteInsanity: false,
      majorWound: false,
      dying: false,
      unconscious: false,
    },
    inventory: [],
    background: {
      personalDescription: "",
      ideologyAndBeliefs: "",
      significantPeople: "",
      meaningfulLocations: "",
      treasuredPossessions: "",
      traits: "",
      injuriesAndScars: "",
      phobiasAndManias: "",
      arcaneTomesSpellsAndArtifacts: "",
      encountersWithStrangeEntities: "",
    },
    notes: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    extensions: {},
  });
}

function characterEvent(character: Coc7Character, sequence: number): RoomEventV1 {
  return {
    protocolVersion: 1,
    roomId: "character-room",
    eventId: `character-event-${sequence}`,
    sequence,
    sender: { peerId: "host-local", displayName: "Keeper", role: "host" },
    type: "character.updated",
    occurredAt: `2026-01-01T00:00:0${sequence}.000Z`,
    payload: { character },
  };
}

function createReadyCharacter(id: string, ownerPeerId: string, name: string, playerName: string): Coc7Character {
  const character = createCharacter(id, ownerPeerId, name, playerName);
  const skills: Coc7Character["skills"] = [{
    id: `${id}-library-use`,
    name: "图书馆使用",
    baseValue: 20,
    value: 60,
    checked: false,
  }];
  return coc7CharacterSchema.parse({
    ...character,
    skills,
    derived: deriveCoc7Stats({
      characteristics: character.characteristics,
      age: character.age,
      skills,
    }),
  });
}

async function clearPersonalCharacterLibrary(): Promise<void> {
  const repository = await getRepository();
  for (const record of await repository.listPersonalCharactersV2()) {
    await repository.deletePersonalCharacterV2(record.characterId);
  }
}

it("updates the library workbench from a general briefing to a mounted revision without changing a manual draft", () => {
  const room = { ...playerRoom, protocolVersion: 2 as const, localSeatId: "reactive-seat", hostSeatId: "host-seat" };
  useAppStore.setState({ currentRoom: room });
  const session = new RoomSessionV2({ room, displayName: "调查员", repository: {} as never, transport: {} as never });
  vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
  const base = createRoomWorldStateV2(room.id);
  const first = { ...base, characterBriefing: { text: "未挂模组时的码头约定", recommendedSkills: [] } };
  const view = render(<CharactersView session={session} worldV2={first} />);
  const banner = () => screen.getByRole("complementary", { name: "本团背景与车卡要求" });
  expect(banner()).toHaveTextContent("未挂模组时的码头约定");
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "手写的角色名" } });
  const activeModule = { moduleId: "reactive-module", revision: 2, title: "海港怪谈", era: "1920s", publicIntro: "寒潮正在逼近。" };
  const brief = { text: "新航班在凌晨到港。", recommendedSkills: [], moduleId: activeModule.moduleId, moduleRevision: 2 };
  view.rerender(<CharactersView session={session} worldV2={{ ...base, activeModule, characterBriefing: brief }} />);
  expect(banner()).toHaveTextContent("《海港怪谈》 · 1920s");
  expect(banner()).toHaveTextContent("寒潮正在逼近。");
  expect(banner()).toHaveTextContent("新航班在凌晨到港。");
  expect(banner()).not.toHaveTextContent("未挂模组时的码头约定");
  expect(screen.getByLabelText("姓名")).toHaveValue("手写的角色名");
  view.rerender(<CharactersView session={session} worldV2={{ ...base, activeModule: { ...activeModule, revision: 3 }, characterBriefing: brief }} />);
  expect(banner()).not.toHaveTextContent("新航班在凌晨到港。");
  expect(screen.getByLabelText("姓名")).toHaveValue("手写的角色名");
});

function aiSeatFixture(existing?: Coc7Character) {
  const room = { ...createRoom("host", "ai-local"), protocolVersion: 2 as const, localSeatId: "ai-host", hostSeatId: "ai-host" };
  const session = new RoomSessionV2({ room, displayName: "KP", repository: {} as never, transport: {} as never });
  const tableSeat: TableSeatV2 = { tableSeatId: "ai-investigator-seat", keeperSeatId: "ai-host", name: "补位",
    ...(existing ? { characterId: existing.id, occupantKind: "ai", occupantSeatId: "ai:ai-investigator-seat", gameRole: "investigator",
      aiAssignmentId: crypto.randomUUID() } as const : { occupantKind: "empty" } as const) };
  const world = { ...createRoomWorldStateV2(room.id), sharedTable: true,
    characterBriefing: { text: "普罗维登斯正在停电。", recommendedSkills: [] },
    tableSeats: new Map([[tableSeat.tableSeatId, tableSeat]]), seatEpochs: new Map([[tableSeat.tableSeatId, 7]]),
    latestCharacters: new Map(existing ? [[existing.id, existing]] : []), characterRevisions: new Map(existing ? [[existing.id, 9]] : []),
  };
  const views: RoomEventViewV2[] = [];
  vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
  vi.spyOn(session, "world", "get").mockReturnValue(world);
  vi.spyOn(session, "projectForSeat").mockImplementation(() => ({ world, views }));
  const submit = vi.spyOn(session, "submitConfirmed").mockImplementation(async (proposal, commandId = crypto.randomUUID()) => {
    if (proposal.type === "table.seat.ai.assigned") {
      const eventId = crypto.randomUUID();
      world.tableSeats.set(tableSeat.tableSeatId, { ...tableSeat, name: proposal.payload.displayName,
        occupantKind: "ai", occupantSeatId: "ai:ai-investigator-seat", gameRole: "investigator", aiAssignmentId: eventId });
      world.seatEpochs.set(tableSeat.tableSeatId, 8);
      views.push({ view: "full", event: { ...proposal, protocolVersion: 2, eventId, roomId: room.id,
        sender: session.localSeat, causedByCommandId: commandId, sequence: 8, occurredAt: new Date().toISOString() } });
    }
    return commandId;
  });
  const onSeated = vi.fn();
  const onPickFromLibrary = vi.fn();
  const draw = (complete: NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>) =>
    <CharacterAiRequestsContext.Provider value={{ complete, assist: async () => ({}) }}>
      <AiInvestigatorSeatPanel roomSession={session} tableSeat={tableSeat}
        seatedInvestigators={[{ displayName: "汤姆", occupation: "退伍军人", topSkills: ["斗殴", "射击"] }]}
        onSeated={onSeated} onPickFromLibrary={onPickFromLibrary} onClose={() => {}} />
    </CharacterAiRequestsContext.Provider>;
  return { draw, world, tableSeat, submit, onSeated, onPickFromLibrary };
}

const aiResult = (character: Coc7Character) => ({
  character, preview: character, diff: [], ruleAdjustments: [], suggestions: [], unknownWeaponIds: [],
});
const makeAiCharacter = () => ({ ...createReadyCharacter("generated", "ai-host", "伊芙琳", "AI 调查员"), occupation: "法医" });

it("suggests complementary occupations, prefers live room context, and saves the AI card before seating", async () => {
  const fixture = aiSeatFixture();
  const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>().mockResolvedValue(aiResult(makeAiCharacter()));
  render(fixture.draw(complete));
  expect(screen.getByRole("button", { name: "法医" })).toBeVisible();
  expect(screen.getByRole("button", { name: "报社记者" })).toBeVisible();
  expect(screen.getByRole("button", { name: "古籍学者" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /从已有角色库指派/ }));
  expect(fixture.onPickFromLibrary).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: /结合本团背景生成并入座/ }));
  expect(complete.mock.calls[0]![0]).toMatchObject({ randomMode: true,
    roomScenarioPublicContext: { briefingText: "普罗维登斯正在停电。" }, prompt: expect.stringContaining("汤姆 · 退伍军人 · 斗殴、射击") });
  await waitFor(() => expect(fixture.onSeated).toHaveBeenCalledOnce());
  expect(fixture.submit.mock.calls.map(([event]) => event.type)).toEqual(["table.seat.ai.assigned", "table.seat.character.assigned"]);
  expect(fixture.submit.mock.calls[1]![0]).toMatchObject({ payload: {
    tableSeatId: fixture.tableSeat.tableSeatId, expectedSeatEpoch: 8, expectedCharacterRevision: 0,
    character: { name: "伊芙琳", occupation: "法医", ownerPeerId: "ai:ai-investigator-seat" },
  } });
  const [saved] = await (await getRepository()).listPersonalCharactersV2();
  expect(saved?.character).toMatchObject({ name: "伊芙琳", occupation: "法医" });
});

it.each(["cancelled", "changed seat", "changed scenario"])("does not save or seat a late AI result when %s", async condition => {
  const fixture = aiSeatFixture();
  const result = createDeferred<ReturnType<typeof aiResult>>();
  const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>().mockReturnValue(result.promise);
  render(fixture.draw(complete));
  fireEvent.click(screen.getByRole("button", { name: /结合本团背景生成并入座/ }));
  expect(screen.getByRole("status")).toHaveTextContent("已用 0 秒");
  if (condition === "cancelled") {
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    expect(complete.mock.calls[0]![3]?.signal?.aborted).toBe(true);
  } else if (condition === "changed seat") fixture.world.seatEpochs.set(fixture.tableSeat.tableSeatId, 10);
  else fixture.world.characterBriefing = { text: "换成新的背景", recommendedSkills: [] };
  await act(async () => result.resolve(aiResult(makeAiCharacter())));
  expect(fixture.submit).not.toHaveBeenCalled();
  expect(fixture.onSeated).not.toHaveBeenCalled();
  expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);
});

it("retains the seated AI card until the replacement candidate is explicitly accepted", async () => {
  const current = { ...makeAiCharacter(), id: "ai-current", name: "桌上的原卡" };
  const fixture = aiSeatFixture(current);
  const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>().mockResolvedValue(aiResult(makeAiCharacter()));
  render(fixture.draw(complete));
  expect(screen.getByRole("button", { name: /一键绘制专属头像/ })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /换一个构想/ }));
  const confirm = await screen.findByRole("button", { name: "确认换卡并入座" });
  expect(fixture.submit).not.toHaveBeenCalled();
  expect(screen.getByText(/当前席位的角色仍在桌上/)).toBeVisible();
  fireEvent.click(confirm);
  await waitFor(() => expect(fixture.onSeated).toHaveBeenCalledOnce());
  expect(fixture.submit.mock.calls[0]![0]).toMatchObject({ type: "table.seat.character.assigned", payload: {
    expectedCharacterId: current.id, expectedCharacterRevision: 9, expectedSeatEpoch: 7,
  } });
});

it("bundles nine distinct occupation SVGs and falls back to the matching seat illustration", () => {
  const mappings = { "私家侦探": "detective", 法医: "doctor", 报社记者: "journalist", 古籍学者: "scholar",
    巡警: "police", 神秘学家: "occultist", 探险家: "explorer", 艺术家: "artist", "": "traveler" };
  const uris = Object.entries(mappings).map(([occupation, id]) => {
    const portrait = resolveVintagePortraitForSeat({ occupation, occupantKind: "ai" });
    expect(portrait.id).toBe(id);
    expect(portrait.dataUri).toMatch(/^data:image\/svg\+xml;utf8,/);
    const svg = new DOMParser().parseFromString(decodeURIComponent(portrait.dataUri.split(",")[1]!), "image/svg+xml");
    expect(svg.documentElement.tagName).toBe("svg");
    expect(svg.querySelector("parsererror")).toBeNull();
    return portrait.dataUri;
  });
  expect(new Set(uris).size).toBe(9);
  const seat: TableSeatV2 = { tableSeatId: "gallery-ai", keeperSeatId: "keeper", name: "AI", occupantSeatId: "ai:gallery-ai", occupantKind: "ai" };
  render(<SeatMediaTile seat={seat} displayName="AI" occupation="法医" />);
  expect(screen.getByRole("img", { name: /年代肖像 · 医生/ })).toHaveAttribute("src",
    resolveVintagePortraitForSeat({ occupation: "法医", occupantKind: "ai", seed: seat.tableSeatId }).dataUri);
  expect(screen.queryByText("A")).toBeNull();
});

function derivedValue(label: string): string {
  return screen.getByText(label).parentElement?.textContent ?? "";
}

describe("三步车卡", () => {
  it("opens on occupations, lets a solo player roll and rebalance, and saves a complete personal card", async () => {
    useAppStore.setState({ currentRoom: undefined, characterTableTarget: undefined });
    render(<CharactersView />);
    expect(screen.getByLabelText("三步车卡")).toBeVisible();
    expect(screen.queryByLabelText("职业")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^记者/ }));
    expect(screen.getByText(/职业点 240 \/ 240/)).toBeVisible();
    expect(screen.getByText(/兴趣点 120 \/ 120/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /重掷一组属性/ }));
    expect(readCharacterDraftCheckpoint({ kind: "personal" }).draft?.character.extensions).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "480 点一键均衡" }));
    for (const label of ["现场侦查流", "交涉社交流", "学术神秘流", "均衡调查流"]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
      expect(screen.getAllByRole("button", { name: /增加 5 点$/ })).toHaveLength(8);
      expect(screen.getByText(/职业点 240 \/ 240/)).toHaveTextContent("兴趣点 120 / 120");
    }
    const up = screen.getAllByRole("button", { name: /增加 5 点$/ })[0]!;
    fireEvent.click(up);
    expect(screen.getByText(/→/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    fireEvent.change(screen.getByLabelText("调查员姓名"), { target: { value: "徐文" } });
    fireEvent.click(screen.getByText("过分好奇"));
    fireEvent.click(screen.getByText("停走的怀表"));
    fireEvent.click(screen.getByText("我来寻找一位失去音讯的朋友。"));
    const save = screen.getByRole("button", { name: "完成并存入我的角色库" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    const repo = await getRepository();
    await waitFor(async () => expect(await repo.listPersonalCharactersV2()).toHaveLength(1));
    const saved = (await repo.listPersonalCharactersV2())[0]!;
    expect(coc7CharacterSchema.parse(saved.character)).toMatchObject({ name: "徐文", occupation: "记者",
      characteristics: { edu: 60, int: 60 }, derived: { maxHitPoints: 12, hitPoints: 12, sanity: 60 },
      background: { traits: "过分好奇", treasuredPossessions: "停走的怀表", personalDescription: "我来寻找一位失去音讯的朋友。" } });
    expect(readCharacterDraftCheckpoint({ kind: "personal" }).status).toBe("empty");
  });

  it("keeps the chosen occupation and points when switching to the full sheet", async () => {
    useAppStore.setState({ currentRoom: undefined, characterTableTarget: undefined });
    render(<CharactersView />);
    fireEvent.click(screen.getByRole("button", { name: /^医生/ }));
    fireEvent.click(screen.getByRole("button", { name: "切换到完整自由表" }));
    expect(screen.getByLabelText("职业")).toHaveValue("医生");
    expect(screen.getByLabelText("姓名")).toHaveValue("林安");
    expect(screen.queryByLabelText("三步车卡")).toBeNull();
  });

  it("ranks by public hooks, respects actual room limits, persists then retries a single seat command", async () => {
    const room: RoomRecord = { ...createRoom("player", "quick-local"), protocolVersion: 2,
      localSeatId: "quick-player", hostSeatId: "quick-host", seatCredentialVersion: 1 };
    useAppStore.setState({ currentRoom: room });
    const seat: TableSeatV2 = { tableSeatId: "chair", name: "我的座位", gameRole: "investigator",
      occupantKind: "human", occupantSeatId: room.localSeatId, keeperSeatId: "quick-host" };
    const world = { ...createRoomWorldStateV2(room.id), sharedTable: true, tableSeats: new Map([["chair", seat]]),
      activeModule: { moduleId: "archives", revision: 3, title: "档案室", sessionZeroBrief: {
        charCreationRules: { recommendedSkills: ["神秘学"], pointBuyBudget: 480 },
        investigatorHooks: [{ id: "file", title: "旧卷宗", summary: "你要查一份失踪案的记录。", recommendedOccupations: ["图书馆员"] }],
      } },
      characterBriefing: { text: "本团的属性限制", characteristicBudget: 440, recommendedSkills: [], allowFullSetRerolls: 0 } };
    const session = new RoomSessionV2({ room, displayName: "Alice", repository: {} as never, transport: {} as never });
    vi.spyOn(session, "world", "get").mockReturnValue(world);
    vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
    vi.spyOn(session, "projectForSeat").mockReturnValue({ world, views: [] });
    vi.spyOn(session, "sendChargenPreview").mockReturnValue(true);
    const submit = vi.spyOn(session, "submitConfirmed").mockRejectedValueOnce(new Error("连接中断")).mockResolvedValue("ok");
    const onCompleted = vi.fn();
    render(<CharactersView session={session} worldV2={world} workbench={{ tableSeatId: "chair", onCompleted }} />);
    const button = (name: string | RegExp) => screen.getByRole("button", { name });
    expect(button(/图书馆员/)).toHaveTextContent("契合本团");
    fireEvent.click(button(/图书馆员/));
    expect(button(/重掷一组属性/)).toBeDisabled();
    expect(button("440 点一键均衡")).toBeEnabled();
    fireEvent.click(button(/下一步/));
    fireEvent.click(button(/旧卷宗/));
    expect(screen.getByLabelText("入场动机")).toHaveValue("你要查一份失踪案的记录。");
    await waitFor(() => expect(button("完成车卡并上桌")).toBeEnabled());
    fireEvent.click(button("完成车卡并上桌"));
    expect(await screen.findByText(/入座还没确认/)).toBeVisible();
    expect(onCompleted).not.toHaveBeenCalled();
    expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(1);
    fireEvent.click(button("再次确认入座"));
    await waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
    expect(submit.mock.calls[0]![0]).toMatchObject({ type: "table.seat.character.assigned", payload: {
      tableSeatId: "chair", character: { occupation: "图书馆员", background: { personalDescription: "你要查一份失踪案的记录。" } },
    } });
    expect(JSON.stringify(submit.mock.calls)).not.toContain("privateNotes");
  });

  it("keeps private notes when adopting a late AI draft and warns before export", async () => {
    const room = { ...createRoom("player", "late-local"), protocolVersion: 2 as const, localSeatId: "late-player", hostSeatId: "late-host" };
    useAppStore.setState({ currentRoom: room, characterTableTarget: undefined });
    const session = new RoomSessionV2({ room, displayName: "Alice", repository: {} as never, transport: {} as never });
    const lateApprovedDraft = createReadyCharacter("new-draft", "late-player", "新角色", "Alice");
    render(<CharactersView session={session} worldV2={createRoomWorldStateV2(room.id)} lateApprovedDraft={lateApprovedDraft}
      requestCharacterDraft={vi.fn()} />);
    fireEvent.click(screen.getByText("只给自己看的笔记"));
    const notes = screen.getByLabelText("仅自己可见");
    await waitFor(() => expect(notes).toBeEnabled());
    fireEvent.change(notes, { target: { value: "仅保存在本机的动机" } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByText("载入这份草稿，保留私人笔记"));
    expect(screen.getByLabelText("姓名")).toHaveValue("新角色");
    expect(screen.getByLabelText("仅自己可见")).toHaveValue("仅保存在本机的动机");
    expect(screen.getByRole("button", { name: "备份角色卡（含私人笔记）" })).toBeVisible();
  });
});
