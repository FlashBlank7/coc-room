// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, createRef, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createPublicChargenPreviewDto, createRoomWorldStateV2, isRetiredCharacter, publicPregenV2Schema, readChargenExtension,
  sessionSkillSuccessKey, writeChargenExtension, type Coc7Character, type RoomEventViewV2, type TableSeatV2,
} from "@coc-room/protocol";
import { mergeScopedAiCandidate } from "../../../ai/scoped-character-completion";
import { readCharacterDraftCheckpoint, writeRecoverableCharacterDraft, type CharacterDraftScope } from "../../../data/character-draft-storage";
import { createWizardSession } from "./wizard-session";
import { getRepository } from "../../../data/repository";
import { cardForTable } from "../../../lib/table-seating";
import { applyAgeRulesFromBase, commitClassicRollSet, readClassicRollSetNumber, recordWitnessedCharacteristic } from "../../../lib/rules/chargen-rules-engine";
import { createWeaponInstanceFromCatalog } from "../../../lib/rules/weapon-catalog";
import { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { useAppStore } from "../../../store/app-store";
import { miniHostSeat, miniInvestigator, miniPlayerSeat, miniRoomRecord } from "../../../test/scenarios/mini-investigation";
import { CharactersView } from "../../../views/CharactersView";
import { SharedTableSeatsV2 } from "../../room/v2/SharedTableSeatsV2";
import { TableCheckComposer, type TableCheckComposerHandle } from "../../room/v2/TableCheckComposer";
import { CharacterBriefingEditor } from "../CharacterBriefingEditor";
import { CharacterAiRequestsContext } from "../HostCharacterRequests";
import { CarriedWeaponsList, finalizeCharacterWeapons } from "../weapons/CarriedWeaponsList";
import { CharacterEntrySelector } from "./CharacterEntrySelector";
import { ClassicDiceRollerPanel, recordManualCharacteristicChanges, type PendingClassicRollSet } from "./ClassicDiceRollerPanel";
import { GuidedCharacterWizard } from "./GuidedCharacterWizard";
import { LiveChargenSpectatorModal } from "./LiveChargenSpectatorModal";
import { RoomCharacterWorkbench } from "./RoomCharacterWorkbench";
import { ScopedAiCompletionPanel, type ScopedAiCompletionPanelProps } from "./ScopedAiCompletionPanel";
import { TemplateCharacterPicker } from "./TemplateCharacterPicker";
import { buildWorkbenchPreview } from "./useCharacterWorkbench";

beforeEach(async () => {
  const repository = await getRepository();
  for (const record of await repository.listPersonalCharactersV2()) await repository.deletePersonalCharacterV2(record.characterId);
  window.sessionStorage.clear();
  useAppStore.setState({ currentRoom: undefined, characterTableTarget: undefined, activeView: "characters", events: [], participants: [], paths: {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.getState().leaveRoom(); });

const room = miniRoomRecord("player");
const tableSeat = (character?: Coc7Character): TableSeatV2 => ({
  tableSeatId: "chair-wizard", keeperSeatId: miniHostSeat.seatId, name: "我的座位", gameRole: "investigator",
  occupantKind: "human", occupantSeatId: miniPlayerSeat.seatId, ...(character ? { characterId: character.id } : {}),
});
const tableWorld = (character?: Coc7Character) => ({
  ...createRoomWorldStateV2(room.id), sharedTable: true as const,
  tableSeats: new Map([["chair-wizard", tableSeat(character)]]), seatEpochs: new Map([["chair-wizard", 6]]),
  latestCharacters: new Map(character ? [[character.id, character]] : []),
  characterRevisions: new Map(character ? [[character.id, 14]] : []),
});
const sessionForPlayer = () => new RoomSessionV2({ room, displayName: miniPlayerSeat.displayName, repository: {} as never, transport: {} as never });
const openCharacterSeat = () => {
  useAppStore.setState({ currentRoom: room });
  useAppStore.getState().openTableCharacter(room.id, "chair-wizard");
};
const savePersonal = async (character: Coc7Character, privateNotes = "") => {
  const repository = await getRepository();
  await repository.savePersonalCharacterV2({
    characterId: character.id, revision: 1, character, privateNotes, createdAt: character.updatedAt, updatedAt: character.updatedAt,
  });
  return repository;
};
const button = (name: RegExp | string) => screen.getByRole<HTMLButtonElement>("button", { name });
const identityCompletionScopes = { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };

it("previews late approved scoped candidates in FIFO order and applies only the selected scope", () => {
  const mask = { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };
  const onChange = vi.fn();
  for (const [index, name] of ["先审批的候选", "后审批的候选"].entries()) useAppStore.getState().setLateApprovedScopedDraft({
    jobId: `late-scoped-${index}`, draftId: "late-session", baselineRevision: 4, mask,
    request: { draftId: "late-session", baselineRevision: 4, mask, prompt: "" },
    character: { ...miniInvestigator, name, characteristics: { ...miniInvestigator.characteristics, str: 99 } },
  });
  function ApprovedDraft() {
    const approved = useAppStore(state => state.lateApprovedScopedDraft);
    return <ScopedAiCompletionPanel candidateOnly character={miniInvestigator} onChange={onChange}
      draftId="late-session" baselineRevision={4} initialScopes={mask}
      lateApprovedCompletion={approved} onConsumeLateApprovedCompletion={useAppStore.getState().consumeLateApprovedScopedDraft} />;
  }
  render(<ApprovedDraft />);
  expect(screen.getByText("AI 已补写你选择的内容。")).toBeTruthy();
  expect(screen.queryByText("后审批的候选")).toBeNull();
  fireEvent.click(button("查看并采用"));
  expect(onChange).not.toHaveBeenCalled();
  expect(useAppStore.getState().lateApprovedScopedDraft?.character.name).toBe("后审批的候选");
  expect(screen.getByRole("region", { name: "AI 补全前后对比" }).textContent).toContain("先审批的候选");
  expect(button("查看并采用").disabled).toBe(true);
  fireEvent.click(button("采用这份补全结果"));
  expect(onChange).toHaveBeenCalledOnce();
  expect(onChange.mock.calls[0]![0]).toMatchObject({ name: "先审批的候选", characteristics: miniInvestigator.characteristics });
  fireEvent.click(button("忽略"));
  expect(useAppStore.getState().lateApprovedScopedDraftQueue).toEqual([]);
  expect(screen.queryByText("AI 已补写你选择的内容。")).toBeNull();
});

it("keeps stale approved candidates queued and invalidates their preview after a manual edit", () => {
  const mask = { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };
  const approved = {
    jobId: "stale-late", draftId: "late-session", baselineRevision: 4, mask,
    request: { draftId: "late-session", baselineRevision: 4, mask, prompt: "" },
    character: { ...miniInvestigator, name: "等待审阅的名字" },
  };
  const onChange = vi.fn();
  const consume = vi.fn();
  const props = { character: miniInvestigator, onChange, draftId: "late-session", baselineRevision: 5,
    initialScopes: mask, lateApprovedCompletion: approved, onConsumeLateApprovedCompletion: consume };
  const view = render(<ScopedAiCompletionPanel {...props} />);
  fireEvent.click(button("查看并采用"));
  expect(screen.getByRole("alert").textContent).toContain("角色草稿或补全范围已经变化");
  expect(consume).not.toHaveBeenCalled();
  view.rerender(<ScopedAiCompletionPanel {...props} baselineRevision={4} />);
  fireEvent.click(button("查看并采用"));
  expect(consume).toHaveBeenCalledOnce();
  expect(screen.getByRole("region", { name: "AI 补全前后对比" })).toBeTruthy();
  view.rerender(<ScopedAiCompletionPanel {...props} character={{ ...miniInvestigator, name: "手动保留的名字" }} />);
  expect(screen.queryByRole("region", { name: "AI 补全前后对比" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("uses the live saved scope and era for approved candidates after the notice panel has mounted", () => {
  const mask = { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };
  const session = createWizardSession({ kind: "personal" });
  const consume = vi.fn();
  const onChange = vi.fn();
  const approved = { jobId: "era-late", draftId: "era-session", baselineRevision: 4, mask,
    request: { draftId: "era-session", baselineRevision: 4, mask, prompt: "", eraHint: "modern" as const },
    character: { ...miniInvestigator, name: "现代候选" } };
  const props = { candidateOnly: true, character: miniInvestigator, onChange, draftId: "era-session", baselineRevision: 4,
    draftState: { ...session.aiDraftState, scopeMask: mask }, onConsumeLateApprovedCompletion: consume };
  const view = render(<ScopedAiCompletionPanel {...props} />);
  view.rerender(<ScopedAiCompletionPanel {...props} lateApprovedCompletion={approved}
    draftState={{ ...props.draftState, eraHint: "modern", scopeMask: { ...mask, backstory: true } }} />);
  fireEvent.click(button("查看并采用"));
  expect(screen.getByRole("alert").textContent).toContain("角色草稿或补全范围已经变化");
  expect(consume).not.toHaveBeenCalled();
  view.rerender(<ScopedAiCompletionPanel {...props} lateApprovedCompletion={approved}
    draftState={{ ...props.draftState, eraHint: "modern" }} />);
  fireEvent.click(button("查看并采用"));
  expect(consume).toHaveBeenCalledOnce();
  expect(screen.getByRole("region", { name: "AI 补全前后对比" })).toBeTruthy();
  view.rerender(<ScopedAiCompletionPanel {...props} lateApprovedCompletion={approved}
    draftState={{ ...props.draftState, eraHint: "1920s" }} />);
  expect(screen.queryByRole("region", { name: "AI 补全前后对比" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("keeps witnessed age checks through unrelated raw edits and records live effective overrides without changing the baseline", () => {
  const aged = applyAgeRulesFromBase({ ...miniInvestigator, age: 55 }, { rng: maximum => maximum - 1 });
  const before = readChargenExtension(aged)!;
  const changed = recordManualCharacteristicChanges(aged, { str: 60 });
  expect(readChargenExtension(changed)?.ageAdjustment).toEqual(before.ageAdjustment);
  expect(changed.characteristics.edu).toBe(aged.characteristics.edu);
  expect(readChargenExtension(changed)?.characteristicRolls?.at(-1)).toMatchObject({ characteristic: "str", source: "manual", total: 60 });
  const effective = recordManualCharacteristicChanges(aged, { edu: 50 }, { effectiveValues: true });
  expect(effective.characteristics.edu).toBe(50);
  expect(readChargenExtension(effective)?.baseCharacteristics).toEqual(before.baseCharacteristics);
  expect(readChargenExtension(effective)?.ageAdjustment).toEqual(before.ageAdjustment);
  const editedEducation = recordManualCharacteristicChanges(aged, { edu: 50 });
  expect(readChargenExtension(editedEducation)?.ageAdjustment?.eduChecks).toEqual([]);
});

it("finishes a skipped weapon step with one bound unarmed weapon and keeps unconfirmed rule corrections unchanged", async () => {
  const original = { ...miniInvestigator, derived: { ...miniInvestigator.derived, hitPoints: 1 }, skills: [
    ...miniInvestigator.skills, { id: "own-language", name: "母语", baseSource: "edu" as const, baseValue: 1, value: 1, checked: false },
  ] };
  const complete = vi.fn(async (_card: Coc7Character) => {});
  function Draft() {
    const [character, setCharacter] = useState(original);
    return <GuidedCharacterWizard initialMethod="guided" character={character} onChange={setCharacter} onComplete={complete} />;
  }
  render(<Draft />);
  for (let step = 0; step < 7; step++) fireEvent.click(button("跳过此步"));
  expect(screen.getByRole("region", { name: "可应用的规则调整" })).toBeTruthy();
  fireEvent.click(button("完成并存入我的角色库"));
  await waitFor(() => expect(complete).toHaveBeenCalledOnce());
  const result = complete.mock.calls[0]![0];
  expect(result.derived).toEqual(original.derived);
  expect(result.skills.find(skill => skill.id === "own-language")).toEqual(original.skills.at(-1));
  const weapons = readChargenExtension(result)!.weapons!;
  expect(weapons).toHaveLength(1);
  expect(weapons[0]).toMatchObject({ instanceId: "weapon-unarmed", snapshot: { skillId: "fighting-brawl" } });
  expect(finalizeCharacterWeapons(result)).toEqual(result);
});

it("keeps one existing unarmed binding and records legacy unarmed before opening its attack", async () => {
  const brawl = { id: "legacy-brawl", name: "格斗", specialization: "斗殴", baseValue: 25, value: 55, checked: false };
  const card = { ...miniInvestigator, skills: [...miniInvestigator.skills, brawl] };
  const unarmed = createWeaponInstanceFromCatalog("weapon-unarmed", brawl.id);
  const alreadyBound = writeChargenExtension(card, extension => ({ ...extension, weapons: [unarmed] }));
  expect(readChargenExtension(finalizeCharacterWeapons(alreadyBound))?.weapons).toEqual([unarmed]);
  const session = sessionForPlayer();
  vi.spyOn(session, "world", "get").mockReturnValue(tableWorld(card));
  const submit = vi.spyOn(session, "submitConfirmed").mockResolvedValue("bound");
  const attack = vi.fn();
  render(<CarriedWeaponsList character={card} mode="table" session={session} onAttack={attack} />);
  fireEvent.click(button("攻击"));
  await waitFor(() => expect(attack).toHaveBeenCalledOnce());
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ type: "character.updated", payload: expect.objectContaining({ expectedCharacterRevision: 14, expectedSeatEpoch: 6 }) }));
  expect(submit.mock.invocationCallOrder[0]).toBeLessThan(attack.mock.invocationCallOrder[0]!);
  expect(attack).toHaveBeenCalledWith(expect.objectContaining({ skillId: brawl.id, weaponInstanceId: "weapon-unarmed" }));
});

it("rejects an already visible single-field AI candidate after another draft edit or a draft identity change", async () => {
  const assist = vi.fn(async () => ({ candidate: "候选心爱之物" }));
  const onChange = vi.fn();
  const complete = vi.fn(async () => { throw new Error("unused"); });
  const renderWizard = (character: Coc7Character) => <CharacterAiRequestsContext.Provider value={{ assist, complete }}>
    <GuidedCharacterWizard initialMethod="guided" character={character} onChange={onChange} onComplete={async () => {}} />
  </CharacterAiRequestsContext.Provider>;
  const view = render(renderWizard(miniInvestigator));
  fireEvent.click(button(/7\. 背景与心爱之物/));
  fireEvent.click(button("AI 帮写心爱之物一句"));
  await screen.findByText("候选心爱之物");
  view.rerender(renderWizard({ ...miniInvestigator, name: "改名后的调查员" }));
  fireEvent.click(button("用这段背景"));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(button("AI 帮写心爱之物一句"));
  await screen.findByText("候选心爱之物");
  view.rerender(renderWizard({ ...miniInvestigator, id: "another-draft" }));
  fireEvent.click(button("用这段背景"));
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toContain("之前生成的背景已过期");
});

it("offers the four creation methods and direct card editing", () => {
  const onSelect = vi.fn();
  render(<CharacterEntrySelector onSelect={onSelect} inRoom />);
  for (const [name, method] of [
    [/新手引导车卡/, "guided"], [/选用经典模板卡/, "template"], [/经典投骰车卡/, "classic_dice"],
    [/AI 自动 \/ 补全车卡/, "ai"], [/直接打开完整卡面编辑/, "direct"],
  ] as const) {
    fireEvent.click(button(name));
    expect(onSelect).toHaveBeenLastCalledWith(method);
  }
});

it("lets players skip all seven stages and explicitly add missing recommended values", () => {
  const original = { ...miniInvestigator, name: "新调查员", occupation: "", characteristics: { ...miniInvestigator.characteristics, str: 0 } };
  const complete = vi.fn(async (_character: Coc7Character) => {});
  function Draft() {
    const [character, setCharacter] = useState(original);
    return <GuidedCharacterWizard initialMethod="guided" character={character} onChange={setCharacter} onComplete={complete} />;
  }
  render(<Draft />);
  expect(within(screen.getByRole("navigation", { name: "车卡步骤" })).getAllByRole("button")).toHaveLength(8);
  for (let step = 0; step < 7; step++) fireEvent.click(button("跳过此步"));
  expect(button(/^完成并存入我的角色库/).disabled).toBe(true);
  expect(complete).not.toHaveBeenCalled();
  fireEvent.click(button(/推荐值补齐|补齐最小必填项/));
  expect(button(/^完成并存入我的角色库/).disabled).toBe(false);
});

it("broadcasts only a live public draft, completes locally first, and retries a failed assignment without losing the saved card", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const preview = vi.spyOn(session, "sendChargenPreview").mockReturnValue(true);
  const clearPreview = vi.spyOn(session, "clearChargenPreview").mockReturnValue(true);
  const submit = vi.spyOn(session, "submitConfirmed").mockRejectedValue(new Error("等待房主确认超时"));
  const repository = await getRepository();
  render(<CharactersView session={session} worldV2={tableWorld()} />);
  await waitFor(() => expect(preview).toHaveBeenCalledWith("chair-wizard", expect.objectContaining({ stepLabel: expect.any(String) })));
  const selector = screen.getByRole("region", { name: "选择车卡方式" });
  fireEvent.click(within(selector).getByRole("button", { name: /选用经典模板卡/ }));
  await act(async () => { fireEvent.click(button(/套用好奇的房东助手/)); });
  fireEvent.click(button(/查看总览并微调/));
  await waitFor(() => expect(button(/^完成并存入我的角色库/).disabled).toBe(false));
  fireEvent.click(button(/^完成并存入我的角色库/));
  const assign = await screen.findByRole("button", { name: /将这张卡带入本桌/ });
  const [record] = await repository.listPersonalCharactersV2();
  expect(record?.character.name).toBe("艾达·里德");
  expect(submit).not.toHaveBeenCalled();
  expect(clearPreview).toHaveBeenCalledWith("chair-wizard");
  expect(JSON.stringify(preview.mock.calls)).not.toMatch(/privateNotes|secretHook/);
  fireEvent.click(assign);
  await screen.findByText(/入座未成功/);
  expect((await repository.listPersonalCharactersV2())[0]?.characterId).toBe(record?.characterId);
  fireEvent.click(button(/将这张卡带入本桌/));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ type: "table.seat.character.assigned",
    payload: { expectedSeatEpoch: 6, expectedCharacterRevision: 0 } });
});

it("starts a fresh preview and places the newly saved revision when the previous placement ACK was lost", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const initial = tableWorld();
  const preview = vi.spyOn(session, "sendChargenPreview").mockReturnValue(true);
  vi.spyOn(session, "clearChargenPreview").mockReturnValue(false);
  vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
  const projected = vi.spyOn(session, "projectForSeat").mockReturnValue({ world: initial, views: [] });
  const submit = vi.spyOn(session, "submitConfirmed").mockRejectedValueOnce(Object.assign(new Error("等待房主确认超时"), { code: "PAUSED" })).mockResolvedValue("accepted");
  render(<CharactersView session={session} worldV2={initial} />);
  const firstId = createPublicChargenPreviewDto(preview.mock.calls[0]![1]).draftId;
  fireEvent.click(button(/选用经典模板卡/));
  await act(async () => { fireEvent.click(button(/套用好奇的房东助手/)); });
  fireEvent.click(button(/查看总览并微调/));
  fireEvent.click(button(/^完成并存入我的角色库$/));
  fireEvent.click(await screen.findByRole("button", { name: /将这张卡带入本桌/ }));
  await screen.findByText(/入座未成功/);
  const [original, originalId] = submit.mock.calls[0]!;
  if (original.type !== "table.seat.character.assigned" || !original.payload.character) throw new Error("missing original placement");
  const seated = original.payload.character;
  const world = tableWorld(seated);
  projected.mockReturnValue({ world, views: [{ view: "full", event: { ...original, causedByCommandId: originalId, sequence: 14 } }] as RoomEventViewV2[] });
  fireEvent.click(button(/1\. 构想或选模板/));
  fireEvent.change(screen.getByLabelText("调查员姓名"), { target: { value: "艾达·新版" } });
  await waitFor(() => expect(preview.mock.calls.map(([, raw]) => createPublicChargenPreviewDto(raw)))
    .toContainEqual(expect.objectContaining({ draftId: expect.not.stringMatching(firstId), seq: 1, rollSetNumber: 1 })));
  expect(JSON.stringify(preview.mock.calls)).not.toContain("艾达·新版");
  fireEvent.click(button(/8\. 完成车卡/));
  fireEvent.click(button(/^完成并存入我的角色库$/));
  fireEvent.click(await screen.findByRole("button", { name: /将这张卡带入本桌/ }));
  await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]![1]).not.toBe(originalId);
  expect(submit.mock.calls[1]![0]).toMatchObject({ type: "table.seat.character.assigned", payload: {
    character: { id: seated.id, name: "艾达·新版" }, expectedCharacterRevision: 14,
  } });
  const [record] = await (await getRepository()).listPersonalCharactersV2();
  expect(record?.character.name).toBe("艾达·新版");
  expect(record?.preSessionSnapshots?.map(snapshot => snapshot.character.name)).toEqual(["艾达·里德"]);
});

it("claims a room-published official pregen without a local module package", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const module = { moduleId: "public-pregen-module", revision: 1, title: "从未见过的译名", originTier: "official" as const,
    pregenDirectory: [{ id: "reporter", name: "房间记者", occupation: "采访记者", publicBackstory: "受邀采访。", characteristics: { EDU: 70 }, skills: {}, initialItemIds: [] }] };
  const world = { ...tableWorld(), activeModule: module };
  vi.spyOn(session, "world", "get").mockReturnValue(world);
  vi.spyOn(session, "gameRole", "get").mockReturnValue("investigator");
  const claim = vi.spyOn(session, "claimPregenCharacter").mockResolvedValue("confirmed");
  const submit = vi.spyOn(session, "submitConfirmed");
  render(<CharactersView session={session} worldV2={world} />);
  expect(button("认领本团预设角色").getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("article", { name: "房间记者" })).toHaveTextContent("采访记者");
  fireEvent.click(button("自建新调查员"));
  expect(screen.getByLabelText("三步车卡")).toBeTruthy();
  fireEvent.click(button("从我的角色库选老卡"));
  expect(screen.getByText("📂 带卡入座")).toBeTruthy();
  fireEvent.click(button("认领本团预设角色"));
  await act(async () => { fireEvent.click(button("认领并入座")); });
  expect(claim).toHaveBeenCalledWith("reporter", {});
  expect(submit).not.toHaveBeenCalled();
  expect(await (await getRepository()).listPersonalCharactersV2()).toHaveLength(0);
});

it("allows a summary without stats but respects the host veto and rejects invalid full stats", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const summary = { id: "guest", name: "访客", occupation: "记者", publicBackstory: "", skills: {}, initialItemIds: [] };
  const pregenDirectory = [
    publicPregenV2Schema.parse(summary),
    publicPregenV2Schema.parse({ ...summary, id: "blocked", name: "店主", claimable: false }),
    publicPregenV2Schema.parse({ ...summary, id: "veto", name: "医生", claimable: false, characteristics: miniInvestigator.characteristics }),
    publicPregenV2Schema.parse({ ...summary, id: "invalid", name: "编辑", claimable: true,
      characteristics: { ...miniInvestigator.characteristics, str: 0 } }),
  ];
  const activeModule = { moduleId: "public-directory", revision: 1, title: "雨夜", pregenDirectory };
  const world = { ...tableWorld(), activeModule };
  vi.spyOn(session, "world", "get").mockReturnValue(world);
  vi.spyOn(session, "gameRole", "get").mockReturnValue("investigator");
  const claim = vi.spyOn(session, "claimPregenCharacter").mockRejectedValue(new Error("该预设角色卡仍有核心属性待守秘人在备团台补齐，暂不可直接认领。"));
  render(<CharactersView session={session} worldV2={world} />);
  const claimButton = (name: string) => within(screen.getByRole("article", { name })).getByRole("button", { name: "认领并入座" });
  expect(claimButton("店主")).toBeDisabled();
  expect(claimButton("医生")).toBeDisabled();
  expect(claimButton("编辑")).toBeDisabled();
  expect(claimButton("访客")).toBeEnabled();
  await act(async () => { fireEvent.click(claimButton("访客")); });
  expect(claim).toHaveBeenCalledWith("guest", {});
  expect(screen.getByText("原卡属性不完整或重复，请 KP 核对后再认领。")).toBeVisible();
});

it("waits for the assigned card, then shows the seat receipt without opening the full editor or creating a blank draft", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const activeModule = { moduleId: "book", revision: 2, title: "雨夜",
    pregenDirectory: [{ id: "shop", name: "书店主人", occupation: "店主", publicBackstory: "", characteristics: {}, skills: {}, initialItemIds: [] }] };
  const world = { ...tableWorld(), activeModule };
  const live = vi.spyOn(session, "world", "get").mockReturnValue(world);
  vi.spyOn(session, "gameRole", "get").mockReturnValue("investigator");
  const claim = vi.spyOn(session, "claimPregenCharacter").mockResolvedValue("pending");
  const onCompleted = vi.fn();
  const panel = <RoomCharacterWorkbench open roomSession={session} tableSeatId="chair-wizard" onZoomOut={vi.fn()} onCompleted={onCompleted} />;
  const view = render(panel);
  expect(screen.queryByText("拿手本领")).toBeNull();
  fireEvent.click(button("自建新调查员"));
  fireEvent.click(button("认领本团预设角色"));
  await act(async () => { fireEvent.click(button("认领并入座")); });
  expect(claim).toHaveBeenCalledWith("shop", {});
  expect(screen.queryByText("已带卡入座")).toBeNull();
  expect(readCharacterDraftCheckpoint({ kind: "room", roomId: room.id, seatId: miniPlayerSeat.seatId,
    tableSeatId: "chair-wizard", seatEpoch: 6 }).status).toBe("empty");
  const card = { ...miniInvestigator, id: "pregen:accepted", name: "林默", ownerPeerId: miniPlayerSeat.seatId };
  const confirmed = { ...tableWorld(card), activeModule, pregenClaimEventIdsBySeat: new Map([[miniPlayerSeat.seatId, "accepted"]]),
    claimedPregenIdsBySeat: new Map([[miniPlayerSeat.seatId, "shop"]]) };
  live.mockReturnValue(confirmed);
  vi.spyOn(session, "projectForSeat").mockReturnValue({ world: confirmed, views: [] });
  view.rerender(<RoomCharacterWorkbench open roomSession={session} tableSeatId="chair-wizard" onZoomOut={vi.fn()} onCompleted={onCompleted} />);
  expect(screen.getByLabelText("已认领的调查员")).toHaveTextContent("林默");
  expect(screen.queryByLabelText("姓名")).toBeNull();
  fireEvent.click(button("返回现场"));
  expect(onCompleted).toHaveBeenCalledWith(card.id);
});

it("submits and displays authoritative successes for the exact skill specialization", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const skills = [{ id: "firearms-handgun", name: "射击", specialization: "手枪", value: 65, baseValue: 20, checked: false },
    { id: "firearms-rifle", name: "射击", specialization: "步枪", value: 40, baseValue: 25, checked: false }];
  const card = writeChargenExtension({ ...miniInvestigator, skills }, extension => ({ ...extension, sessionSkillSuccesses: {
    [sessionSkillSuccessKey("session-specializations", skills[0]!.id)]: { sessionId: "session-specializations", skillId: skills[0]!.id,
      skillName: "射击", highestDegree: "extreme", eventId: "skill-success", recordedAt: miniInvestigator.updatedAt },
  } }));
  const world = { ...tableWorld(card), sessionId: "session-specializations" };
  vi.spyOn(session, "world", "get").mockReturnValue(world);
  const submit = vi.spyOn(session, "submitConfirmed").mockResolvedValue("accepted");
  const composer = createRef<TableCheckComposerHandle>();
  render(<><CharactersView session={session} worldV2={world} /><TableCheckComposer ref={composer} session={session} world={world}
    message="瞄准" preset={{ skill: "射击（步枪）", difficulty: "hard" }} /></>);
  await act(async () => { await composer.current!.submitAttached(); });
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ type: "check.requested", payload: expect.objectContaining({ skillId: skills[1]!.id, proposedTarget: 40 }) }));
  const badge = screen.getByText("本局最高：极难");
  expect(within(badge.parentElement!).getByDisplayValue("手枪")).toBeTruthy();
  expect(within(badge.parentElement!).queryByDisplayValue("步枪")).toBeNull();
});

it("records a live full-sheet attribute edit and leaves derived changes for explicit confirmation", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const world = tableWorld(miniInvestigator);
  const submit = vi.spyOn(session, "submitConfirmed").mockResolvedValue("accepted");
  render(<CharactersView session={session} worldV2={world} />);
  fireEvent.change(screen.getByLabelText(/^体质 CON/), { target: { value: "90" } });
  expect(screen.getByRole("region", { name: "可应用的规则调整" }).textContent).toContain("更新生命、理智与战斗数值");
  await waitFor(() => expect(button("保存到座位并回到现场").disabled).toBe(false));
  fireEvent.click(button("保存到座位并回到现场"));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const proposal = submit.mock.calls[0]![0];
  if (proposal.type !== "character.updated") throw new Error("missing live sheet update");
  const saved = proposal.payload.character;
  expect(saved.characteristics.con).toBe(90);
  expect(saved.derived).toEqual(miniInvestigator.derived);
  expect(readChargenExtension(saved)?.characteristicRolls?.at(-1)).toMatchObject({ characteristic: "con", source: "manual", total: 90 });
});

it("shows a teammate only the witnessed dice, never draft identity or background", () => {
  const preview = {
    ...createPublicChargenPreviewDto({
      seatId: miniPlayerSeat.seatId, draftId: "draft-public", seq: 1, mode: "classic_dice", stepIndex: 1,
      stepLabel: "属性设定", name: "艾达", occupation: "记者", rollSetNumber: 2, characteristics: { str: 75 },
      publicBackstory: "我替剧院修过幕布。",
      recentRoll: { attemptId: "roll-strength", characteristic: "str", formula: "3D6×5", dice: [6, 5, 4],
        total: 75, source: "table_witnessed", roomDiceEventId: "event-roll", rolledAt: miniInvestigator.updatedAt },
    }), privateNotes: "SECRET_NOTES", secretHook: "SECRET_HOOK",
  };
  const onClose = vi.fn();
  render(<LiveChargenSpectatorModal preview={preview} onClose={onClose} />);
  const dialog = screen.getByRole("dialog", { name: /查看调查员投点/ });
  expect(dialog.textContent).toContain("第 2 组投点");
  expect(dialog.textContent).toContain("6、5、4");
  expect(dialog.textContent).not.toMatch(/艾达|记者|我替剧院修过幕布|SECRET_NOTES|SECRET_HOOK/);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("updates the visible seat badge and already open spectator when room previews arrive or clear", () => {
  const session = new RoomSessionV2({ room: miniRoomRecord("host"), displayName: miniHostSeat.displayName, repository: {} as never, transport: {} as never });
  const world = tableWorld();
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} allowInvitations={false} />);
  const publish = (stepLabel: string, revision: number) => act(() => {
    const preview = createPublicChargenPreviewDto({
      seatId: miniPlayerSeat.seatId, draftId: "draft-seat", seq: revision, mode: "guided", stepIndex: revision, stepLabel,
      rollSetNumber: revision, characteristics: revision === 2 ? { str: 90, siz: 40 } : undefined,
    });
    session.onChargenPreviews?.(new Map([[miniPlayerSeat.seatId, {
      kind: "chargen.preview", seatId: miniPlayerSeat.seatId, tableSeatId: "chair-wizard", seatEpoch: 6, revision,
      connectionId: "live-connection", expiresAt: new Date(Date.now() + 30_000).toISOString(), preview,
    }]]));
  });
  publish("选择车卡方式", 1);
  fireEvent.click(button(/正在锚定身份/));
  const spectator = screen.getByRole("dialog", { name: /查看调查员投点/ });
  publish("属性设定", 2);
  expect(spectator.textContent).toContain("第 2 组投点");
  expect(spectator.textContent).toContain("力量 90 / 体型 40");
  act(() => session.onChargenPreviews?.(new Map()));
  expect(spectator.textContent).toContain("尚无公开骰点");
  expect(screen.queryByRole("button", { name: /正在锚定身份/ })).toBeNull();
});

it("shows a classic official source tooltip on hover and applies the selected template", async () => {
  const onChange = vi.fn();
  render(<TemplateCharacterPicker character={miniInvestigator} onChange={onChange} />);
  const title = button("好奇的房东助手");
  expect(title.getAttribute("data-source-tier")).toBe("official");
  fireEvent.mouseEnter(title);
  expect(screen.getByRole("tooltip").textContent).toContain("来源：《死去的房客》");
  fireEvent.click(button("套用好奇的房东助手"));
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
  expect(readChargenExtension(onChange.mock.calls[0]![0])?.titles?.[0]?.sourceTier).toBe("official");
});

it("delivers a claimed pregen hook through private notes and clears it when another template is used", async () => {
  const onChange = vi.fn();
  const onTemplatePrivateNotes = vi.fn();
  const publicTemplate = { id: "local-pregen", name: "剧院经理", occupation: "经理", publicBackstory: "经营一座旧剧院。" };
  const onClaimTemplate = vi.fn(async () => ({
    character: { ...miniInvestigator, name: publicTemplate.name, occupation: publicTemplate.occupation },
    privateNotes: "LOCAL_PRIVATE_HOOK",
  }));
  render(<TemplateCharacterPicker character={miniInvestigator} onChange={onChange} publicTemplates={[publicTemplate]}
    onClaimTemplate={onClaimTemplate} onTemplatePrivateNotes={onTemplatePrivateNotes} />);
  const pinned = screen.getByRole("region", { name: "本桌模组预设" });
  fireEvent.click(within(pinned).getByRole("button", { name: "认领剧院经理" }));
  await waitFor(() => expect(onTemplatePrivateNotes).toHaveBeenCalledWith("LOCAL_PRIVATE_HOOK"));
  expect(onClaimTemplate).toHaveBeenCalledWith("local-pregen");
  expect(JSON.stringify(onChange.mock.calls)).not.toContain("LOCAL_PRIVATE_HOOK");
  expect(screen.queryByText("LOCAL_PRIVATE_HOOK")).toBeNull();
  fireEvent.click(button("套用好奇的房东助手"));
  await waitFor(() => expect(onTemplatePrivateNotes).toHaveBeenLastCalledWith(""));
});

it("scopes AI completion for a 16岁女性, showing optional rules without changing the locked dice", async () => {
  const onChange = vi.fn();
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(
    async (request, baseline, currentBinding) => mergeScopedAiCandidate(baseline, {
      identity: { name: "艾琳", age: 16, gender: "女性" },
    }, request.mask, { request, currentBinding: currentBinding() }),
  );
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={onChange} requestCompletion={requestCompletion}
    publicScenarioContext={{ moduleTitle: "旧剧院", moduleId: "theatre", moduleRevision: "1" }}
    initialScopes={{ occupationAndSkills: false, weaponsAndGear: false, backstory: false }} />);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "使用本团公开背景" }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /八项属性与幸运/ }).checked).toBe(false);
  fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "根据已投属性补全16岁女性" } });
  fireEvent.click(button("生成补全草稿"));
  await screen.findByText("有几项数值可以按规则调整");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(button(/应用补全候选|采用这份补全结果/));
  const result = onChange.mock.calls[0]![0] as Coc7Character;
  expect(result.age).toBe(16);
  expect(result.characteristics).toEqual(miniInvestigator.characteristics);
});

it("discards an in-flight AI response when the player changes its scope", async () => {
  let resolveRequest!: () => void;
  const pending = new Promise<void>(resolve => { resolveRequest = resolve; });
  const onChange = vi.fn();
  const requestCompletion: NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]> = async (request, baseline) => {
    await pending;
    return mergeScopedAiCandidate(baseline, { identity: { age: 16 } }, request.mask, { request, currentBinding: request });
  };
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={onChange} requestCompletion={requestCompletion}
    initialScopes={{ occupationAndSkills: false, weaponsAndGear: false, backstory: false }} />);
  fireEvent.click(button("生成补全草稿"));
  fireEvent.click(screen.getByRole("checkbox", { name: /八项属性与幸运/ }));
  await act(async () => resolveRequest());
  expect(screen.queryByRole("region", { name: "AI 补全前后对比" })).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("retains witnessed dice and original dice values when the player manually edits a score", async () => {
  const rolling = vi.fn(async () => ({ dice: [6, 4, 2], eventId: "confirmed-str" }));
  const onChange = vi.fn();
  function Draft() {
    const [character, setCharacter] = useState(miniInvestigator);
    return <ClassicDiceRollerPanel character={character} onChange={next => { onChange(next); setCharacter(next); }}
      inRoom roomRollCharacteristic={rolling} briefing={{ text: "", recommendedSkills: [], allowAttributeRerolls: 0 }} />;
  }
  render(<Draft />);
  const strength = screen.getByLabelText("力量 STR").closest("div")!;
  const roll = within(strength).getByRole("button", { name: "投骰" });
  fireEvent.click(roll);
  fireEvent.click(roll);
  await screen.findByText(/桌上公开投骰.*3D6/);
  expect(rolling).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("力量 STR"), { target: { value: 55 } });
  const records = readChargenExtension(onChange.mock.lastCall![0])?.characteristicRolls;
  expect(records).toMatchObject([{ source: "table_witnessed", total: 60, roomDiceEventId: "confirmed-str" }, { source: "manual", total: 55 }]);
});

it("flags contradictory house rules before preview and publishes the toggles with the active module revision", async () => {
  const session = new RoomSessionV2({ room: miniRoomRecord("host"), displayName: miniHostSeat.displayName, repository: {} as never, transport: {} as never });
  vi.spyOn(session, "canKeep", "get").mockReturnValue(true);
  const submit = vi.spyOn(session, "submitConfirmed").mockResolvedValue("confirmed");
  const world = { ...tableWorld(), activeModule: { moduleId: "module-test", revision: 3, title: "旧剧院" } };
  render(<CharacterBriefingEditor session={session} world={world} />);
  fireEvent.click(screen.getByText("本团车卡说明与点数要求"));
  fireEvent.click(screen.getByText("设置点数与属性限制"));
  fireEvent.change(screen.getByLabelText("单项属性下限（不含幸运）"), { target: { value: 80 } });
  fireEvent.change(screen.getByLabelText("单项属性上限（不含幸运）"), { target: { value: 60 } });
  expect(screen.getByRole("alert").textContent).toContain("属性下限不能高于上限");
  expect(button("预览本团要求").disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("单项属性上限（不含幸运）"), { target: { value: 90 } });
  fireEvent.click(screen.getByLabelText("启用房规点数限制"));
  fireEvent.change(screen.getByLabelText("允许属性重投次数"), { target: { value: 2 } });
  fireEvent.click(screen.getByLabelText("允许交换两项属性"));
  fireEvent.click(button("预览本团要求"));
  fireEvent.click(button("确认发布给玩家"));
  await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
    type: "room.settings.updated", payload: expect.objectContaining({ characterBriefing: expect.objectContaining({
      moduleId: "module-test", moduleRevision: 3, enforceLimits: false, allowAttributeRerolls: 2, allowAttributeSwap: true,
    }) }),
  })));
});

it("disables RetiredPC originals in the seat picker and clones them as fresh investigators from the personal library", async () => {
  const retired = writeChargenExtension(miniInvestigator, extension => ({
    ...extension, retirement: { kind: "retired", retiredAt: miniInvestigator.updatedAt },
  }));
  await savePersonal(retired, "旧档案的私人笔记");
  const session = sessionForPlayer();
  const seating = render(<SharedTableSeatsV2 session={session} world={tableWorld()} participants={[miniPlayerSeat]} />);
  fireEvent.click(button(/我的座位$/));
  const retiredOption = await screen.findByRole<HTMLOptionElement>("option", { name: /退场.*林默/ });
  fireEvent.change(screen.getByLabelText("我的座位的角色库"), { target: { value: retiredOption.value } });
  expect(button("放到座位").disabled).toBe(true);
  expect(button("以此卡为模板新建角色").disabled).toBe(false);
  expect(() => cardForTable(retired, tableSeat(), tableWorld())).toThrow(/退场/);
  seating.unmount();
  render(<CharactersView />);
  expect(await screen.findByText(/已退场/)).toBeTruthy();
  fireEvent.click(button("以此卡为模板新建角色"));
  const save = button("保存到我的角色库");
  fireEvent.click(save);
  const repository = await getRepository();
  await waitFor(async () => {
    const records = await repository.listPersonalCharactersV2();
    expect(records).toHaveLength(2);
    const fresh = records.find(record => record.characterId !== retired.id)!;
    expect(isRetiredCharacter(fresh.character)).toBe(false);
    expect(fresh.privateNotes).toBe("");
  });
});

it("loads an injured seated card over its personal copy and preserves live resources, ammunition and skill successes on save", async () => {
  await savePersonal(miniInvestigator, "个人库笔记仍保留");
  const live = writeChargenExtension({
    ...miniInvestigator, derived: { ...miniInvestigator.derived, hitPoints: 3, sanity: 27, magicPoints: 1 },
  }, extension => ({
    ...extension, weapons: [{ instanceId: "live-weapon", snapshot: {
      name: "配枪", category: "handgun", skillKey: "firearms-handgun", damage: "1D10", range: "15 米", attacksPerRound: "1",
      capacity: 6, ammo: 1, malfunction: 100, era: "universal",
    } }], sessionSkillSuccesses: { spot: { sessionId: "session-live", skillId: "skill-spot", skillName: "侦查", highestDegree: "hard",
      eventId: "successful-roll", recordedAt: miniInvestigator.updatedAt } },
  }));
  const world = tableWorld(live);
  expect(cardForTable(miniInvestigator, tableSeat(live), world, true).derived.hitPoints).toBe(3);
  openCharacterSeat();
  const session = sessionForPlayer();
  const submit = vi.spyOn(session, "submitConfirmed").mockResolvedValue("confirmed");
  render(<CharactersView session={session} worldV2={world} />);
  expect(screen.queryByRole("region", { name: "选择车卡方式" })).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>(/^当前生命 HP/).value).toBe("3");
  expect(screen.getByLabelText<HTMLInputElement>(/^当前理智 SAN/).value).toBe("27");
  fireEvent.change(screen.getByLabelText("居住地"), { target: { value: "旧剧院旁" } });
  await waitFor(() => expect(button("保存到座位并回到现场").disabled).toBe(false));
  fireEvent.click(button("保存到座位并回到现场"));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const proposal = submit.mock.calls[0]![0];
  expect(proposal.type).toBe("character.updated");
  if (proposal.type !== "character.updated") throw new Error("Expected in-place character update");
  expect(proposal.payload).toMatchObject({ expectedCharacterRevision: 14, expectedSeatEpoch: 6,
    character: { id: live.id, derived: { hitPoints: 3, sanity: 27, magicPoints: 1 } } });
  expect(readChargenExtension(proposal.payload.character)).toMatchObject({
    weapons: [{ snapshot: { ammo: 1 } }], sessionSkillSuccesses: { spot: { highestDegree: "hard" } },
  });
});


it("resumes the exact room wizard step and keeps a separate confirmed discard", async () => {
  openCharacterSeat();
  const world = tableWorld(); const session = sessionForPlayer();
  const visit = render(<CharactersView session={session} worldV2={world} />);
  fireEvent.click(button(/新手引导车卡/));
  fireEvent.change(screen.getByLabelText("调查员姓名"), { target: { value: "保留的调查员" } });
  fireEvent.click(button(/4\. 选择职业/));
  const scope: CharacterDraftScope = { kind: "room", roomId: room.id, seatId: session.localSeat.seatId, tableSeatId: "chair-wizard", seatEpoch: 6 };
  await waitFor(() => expect(readCharacterDraftCheckpoint(scope)).toMatchObject({ status: "ok", draft: { character: { name: "保留的调查员" }, wizardSession: { step: 3 } } }));
  fireEvent.click(button("暂回现场"));
  expect(useAppStore.getState().activeView).toBe("room");
  visit.unmount();
  const openWorkbench = vi.fn();
  const table = render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} onOpenWorkbench={openWorkbench} />);
  fireEvent.click(button(/我的座位/));
  fireEvent.click(button("继续车卡"));
  expect(openWorkbench).toHaveBeenCalledWith("chair-wizard");
  table.unmount();
  openCharacterSeat();
  render(<CharactersView session={session} worldV2={world} />);
  expect(button("继续车卡（第 4 步）")).toBeTruthy();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  fireEvent.click(button("放弃草稿"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(readCharacterDraftCheckpoint(scope).status).toBe("ok");
  fireEvent.click(button("继续车卡（第 4 步）"));
  expect(screen.getByRole("heading", { name: /4\. 选择职业/ })).toBeTruthy();
  expect(readCharacterDraftCheckpoint(scope)).toMatchObject({ status: "ok", draft: { character: { name: "保留的调查员" } } });
});

it("returns AI detours to the selector or exact step while preserving prompt and scope", async () => {
  function Draft() {
    const [character, setCharacter] = useState(miniInvestigator);
    const [session, setSession] = useState(() => createWizardSession({ kind: "personal" }));
    return <GuidedCharacterWizard character={character} onChange={setCharacter} onComplete={async () => {}}
      wizardSession={session} onSessionChange={setSession} />;
  }
  render(<Draft />);
  fireEvent.click(button(/AI 自动 \/ 补全车卡/));
  fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "保留这句人物构想" } });
  fireEvent.change(screen.getByLabelText("AI 车卡性别"), { target: { value: "女性" } });
  fireEvent.click(button("← 返回上一步"));
  expect(screen.getByLabelText("选择车卡方式")).toBeTruthy();
  fireEvent.click(button(/新手引导车卡/));
  fireEvent.click(button(/6\. 随身武器/));
  fireEvent.click(button(/AI 自动 \/ 补全车卡/));
  expect((screen.getByLabelText("人物构想") as HTMLTextAreaElement).value).toBe("保留这句人物构想");
  expect((screen.getByLabelText("AI 车卡性别") as HTMLInputElement).value).toBe("女性");
  fireEvent.click(button("← 返回上一步"));
  expect(screen.getByRole("heading", { name: /6\. 随身武器/ })).toBeTruthy();
});

it("aborts scoped AI and ignores its late result while retaining input and manual values", async () => {
  let resolve!: () => void; const pending = new Promise<void>(done => { resolve = done; });
  const onChange = vi.fn();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, _binding, options) => {
    options?.onPhase?.("running"); await pending;
    return mergeScopedAiCandidate(baseline, { identity: { name: "晚到的名字" } }, request.mask, { request, currentBinding: request });
  });
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={onChange} requestCompletion={requestCompletion}
    initialScopes={identityCompletionScopes} draftId="session-ai" baselineRevision={9} />);
  fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "请保留手动属性" } });
  fireEvent.click(button("生成补全草稿"));
  await screen.findByText("AI 正在生成调查员草稿…");
  const options = requestCompletion.mock.calls[0]![3]!;
  expect(options).toMatchObject({ draftId: "session-ai", baselineRevision: 9 });
  fireEvent.click(button("停止生成，保留草稿"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(options.signal?.aborted).toBe(false);
  expect(screen.getByRole("status").textContent).toContain("AI 正在生成调查员草稿…");
  confirm.mockReturnValue(true);
  fireEvent.click(button("停止生成，保留草稿"));
  expect(options.signal?.aborted).toBe(true);
  expect(screen.getByText("已停止生成，原草稿仍保留。")).toBeTruthy();
  expect((screen.getByLabelText("人物构想") as HTMLTextAreaElement).value).toBe("请保留手动属性");
  await act(async () => { resolve(); });
  expect(screen.queryByLabelText("AI 补全前后对比")).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});

it("shows live scoped AI stages and retains their elapsed timestamps across remounts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  let resolve!: () => void;
  const pending = new Promise<void>(done => { resolve = done; });
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline) => {
    await pending;
    return mergeScopedAiCandidate(baseline, { identity: { name: "持续生成的候选" } }, request.mask, { request, currentBinding: request });
  });
  const props = { character: miniInvestigator, onChange: vi.fn(), requestCompletion,
    draftId: "progress-remount-session", baselineRevision: 3, initialScopes: identityCompletionScopes };
  let view = render(<ScopedAiCompletionPanel {...props} />);
  const progress = (stage: string, elapsed: string) => {
    const status = screen.getByRole("status");
    expect(within(status).getByText(stage)).toBeTruthy();
    expect(status.textContent).toContain(elapsed);
    expect(status.querySelector("svg.lucide-loader-circle.animate-spin, svg.lucide-loader-2.animate-spin")).toBeTruthy();
  };
  try {
    fireEvent.click(button("生成补全草稿"));
    progress("等待房主同意…", "已等待 0 秒");
    const options = requestCompletion.mock.calls[0]![3]!;
    act(() => { vi.advanceTimersByTime(3000); options.onPhase?.("queued"); });
    progress("房主已同意，等待生成…", "已等待 3 秒");
    view.unmount();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(options.signal?.aborted).toBe(false);
    view = render(<ScopedAiCompletionPanel {...props} />);
    progress("房主已同意，等待生成…", "已等待 5 秒");
    act(() => { options.onPhase?.("running"); });
    act(() => { vi.advanceTimersByTime(2000); });
    progress("AI 正在生成调查员草稿…", "已运行 2 秒");
    view.unmount();
    act(() => { vi.advanceTimersByTime(3000); });
    view = render(<ScopedAiCompletionPanel {...props} />);
    progress("AI 正在生成调查员草稿…", "已运行 5 秒");
    expect(screen.getByRole("status").textContent).toContain("累计 10 秒");
    expect(requestCompletion).toHaveBeenCalledOnce();
    await act(async () => { resolve(); });
    expect(screen.queryByText("AI 正在生成调查员草稿…")).toBeNull();
    expect(screen.getByRole("region", { name: "AI 补全前后对比" })).toBeTruthy();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it.each(["success", "error"] as const)("restores a scoped AI %s received while its draft panel is away", async outcome => {
  let resolve!: () => void;
  const pending = new Promise<void>(done => { resolve = done; });
  const onChange = vi.fn();
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, currentBinding) => {
    await pending;
    if (outcome === "error") throw new Error("离开期间的生成失败");
    return mergeScopedAiCandidate(baseline, { identity: { name: "离开期间完成的候选" } }, request.mask, { request, currentBinding: currentBinding() });
  });
  let draftState = { ...createWizardSession({ kind: "personal" }).aiDraftState, scopeMask: identityCompletionScopes };
  const props = { character: miniInvestigator, onChange, requestCompletion,
    draftId: `away-completion-${outcome}`, baselineRevision: 6,
    onDraftStateChange: (state: typeof draftState) => { draftState = state; } };
  const first = render(<ScopedAiCompletionPanel {...props} draftState={draftState} />);
  fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "保留离开前的构想" } });
  fireEvent.click(button("生成补全草稿"));
  first.unmount();
  expect(requestCompletion.mock.calls[0]![3]?.signal?.aborted).toBe(false);
  expect(requestCompletion.mock.calls[0]![2]()).toMatchObject({ draftId: props.draftId, baselineRevision: 6 });
  await act(async () => { resolve(); });
  render(<ScopedAiCompletionPanel {...props} draftState={draftState} />);
  expect(screen.getByLabelText<HTMLTextAreaElement>("人物构想").value).toBe("保留离开前的构想");
  expect(requestCompletion).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.queryByText("等待房主同意…")).toBeNull();
  if (outcome === "success") {
    expect(screen.getByRole("region", { name: "AI 补全前后对比" }).textContent).toContain("离开期间完成的候选");
    fireEvent.click(button("采用这份补全结果"));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "离开期间完成的候选", characteristics: miniInvestigator.characteristics }));
  } else expect(screen.getByRole("alert").textContent).toContain("离开期间的生成失败");
});

it("defaults to public room context and omits it from the request when the player opts out", async () => {
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, currentBinding) =>
    mergeScopedAiCandidate(baseline, { identity: { name: "公开背景候选" } }, request.mask, { request, currentBinding: currentBinding() }));
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={vi.fn()} requestCompletion={requestCompletion}
    draftId="context-toggle-session" baselineRevision={2} initialScopes={identityCompletionScopes}
    publicScenarioContext={{ moduleId: "theatre", moduleRevision: "4", moduleTitle: "旧剧院", publicIntro: "剧院重新开门。" }}
    briefing={{ moduleId: "theatre", moduleRevision: 4, text: "本团公开背景：调查停演事故。", recommendedSkills: [], allowAttributeRerolls: 0 }} />);
  const contextToggle = screen.getByRole<HTMLInputElement>("checkbox", { name: "使用本团公开背景" });
  expect(contextToggle.checked).toBe(true);
  expect(screen.getByLabelText("AI 自动与补全车卡").textContent).toContain("旧剧院");
  expect(screen.getByLabelText("AI 自动与补全车卡").textContent).toContain("本团公开背景：调查停演事故。");
  fireEvent.click(button("生成补全草稿"));
  await screen.findByRole("region", { name: "AI 补全前后对比" });
  expect(requestCompletion.mock.calls[0]![0].roomScenarioPublicContext).toEqual({ moduleId: "theatre", moduleRevision: "4",
    moduleTitle: "旧剧院", publicIntro: "剧院重新开门。", briefingText: "本团公开背景：调查停演事故。" });
  fireEvent.click(contextToggle);
  expect(contextToggle.checked).toBe(false);
  fireEvent.change(screen.getByLabelText("人物年代"), { target: { value: "modern" } });
  fireEvent.click(button("生成补全草稿"));
  await screen.findByRole("region", { name: "AI 补全前后对比" });
  expect(requestCompletion.mock.calls[1]![0]).toMatchObject({ eraHint: "modern" });
  expect(requestCompletion.mock.calls[1]![0]).not.toHaveProperty("roomScenarioPublicContext");
});

it("offers independent era selection when no public room context is available", async () => {
  const requestCompletion = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, currentBinding) =>
    mergeScopedAiCandidate(baseline, { identity: { name: "独立构想的调查员" } }, request.mask, { request, currentBinding: currentBinding() }));
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={vi.fn()} requestCompletion={requestCompletion}
    draftId="no-room-context-session" baselineRevision={1} initialScopes={identityCompletionScopes} />);
  expect(screen.queryByRole("checkbox", { name: "使用本团公开背景" })).toBeNull();
  fireEvent.change(screen.getByLabelText("人物年代"), { target: { value: "1920s" } });
  fireEvent.click(button("生成补全草稿"));
  await screen.findByRole("region", { name: "AI 补全前后对比" });
  expect(requestCompletion.mock.calls[0]![0]).toMatchObject({ eraHint: "1920s" });
  expect(requestCompletion.mock.calls[0]![0]).not.toHaveProperty("roomScenarioPublicContext");
});

it("commits each confirmed room roll before the next request fails", async () => {
  let rejectNext!: (error: Error) => void; const pending = new Promise<{ dice: number[]; eventId: string }>((_done, reject) => { rejectNext = reject; });
  const onChange = vi.fn();
  const roller = vi.fn().mockResolvedValueOnce({ dice: [3, 4, 5], eventId: "witnessed-event" }).mockImplementationOnce(() => pending);
  function Draft() {
    const [character, setCharacter] = useState(miniInvestigator);
    return <ClassicDiceRollerPanel character={character} inRoom onChange={next => { onChange(next); setCharacter(next); }} roomRollCharacteristic={roller} />;
  }
  render(<Draft />);
  fireEvent.click(button("一键全投（仅投可用项）"));
  await waitFor(() => expect(roller).toHaveBeenCalledTimes(2));
  expect(onChange).toHaveBeenCalledOnce();
  expect(readChargenExtension(onChange.mock.calls[0]![0])?.characteristicRolls).toEqual(expect.arrayContaining([expect.objectContaining({ roomDiceEventId: "witnessed-event", characteristic: "str", total: 60 })]));
  await act(async () => { rejectNext(new Error("第二项断线")); });
  expect(onChange).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert").textContent).toContain("第二项断线");
});

it("preserves the same live editor, draft and AI job when zoomed out by button or Escape", async () => {
  const session = sessionForPlayer();
  const world = { ...tableWorld(), characterBriefing: { text: "随调查队在港口会合。", recommendedSkills: [] } };
  vi.spyOn(session, "world", "get").mockReturnValue(world);
  vi.spyOn(session, "isAuthenticated", "get").mockReturnValue(true);
  const preview = vi.spyOn(session, "sendChargenPreview").mockReturnValue(true);
  const clear = vi.spyOn(session, "clearChargenPreview").mockReturnValue(true);
  useAppStore.setState({ currentRoom: room, activeView: "room" });
  let resolveJob!: () => void;
  const deferred = new Promise<void>(resolve => { resolveJob = resolve; });
  const complete = vi.fn<NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]>>(async (request, baseline, currentBinding) => {
    await deferred;
    return mergeScopedAiCandidate(baseline, { identity: { name: "回桌后收到的候选" } }, request.mask, { request, currentBinding: currentBinding() });
  });
  const chat = vi.fn();
  function Table() {
    const [open, setOpen] = useState(true);
    return <CharacterAiRequestsContext.Provider value={{ complete, assist: async () => ({}) }}>
      <button onClick={() => setOpen(true)}>打开车卡台</button><button onClick={chat}>桌边闲聊</button>
      <RoomCharacterWorkbench open={open} roomSession={session} tableSeatId="chair-wizard" onZoomOut={() => setOpen(false)} />
    </CharacterAiRequestsContext.Provider>;
  }
  render(<Table />);
  expect(screen.getByRole("complementary", { name: "本团背景与车卡要求" })).toHaveTextContent("随调查队在港口会合。");
  fireEvent.click(button(/新手引导车卡/));
  fireEvent.change(screen.getByLabelText("调查员姓名"), { target: { value: "我的未定稿姓名" } });
  fireEvent.click(button(/4\. 选择职业/));
  fireEvent.click(button(/暂时收起，回到现场/));
  expect(screen.queryByRole("dialog", { name: "现场车卡" })).toBeNull();
  fireEvent.click(button("桌边闲聊"));
  expect(chat).toHaveBeenCalledOnce();
  fireEvent.click(button("打开车卡台"));
  expect(screen.getByRole("heading", { name: /4\. 选择职业/ })).toBeVisible();
  fireEvent.click(button(/1\. 构想或选模板/));
  expect(screen.getByLabelText("调查员姓名")).toHaveValue("我的未定稿姓名");
  fireEvent.click(button(/AI 自动 \/ 补全车卡/));
  const prompt = screen.getByLabelText("人物构想");
  fireEvent.change(prompt, { target: { value: "生成一个港口来客" } });
  for (const name of [/职业与技能分配/, /随身武器与物品/, /背景与心爱之物/]) fireEvent.click(screen.getByRole("checkbox", { name }));
  fireEvent.click(button("生成补全草稿"));
  const [request, , , options] = complete.mock.calls[0]!;
  expect(request.roomScenarioPublicContext).toEqual({ briefingText: "随调查队在港口会合。" });
  act(() => options?.onPhase?.("running"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(prompt).not.toBeVisible();
  expect(prompt).toBeInTheDocument();
  expect(options?.signal?.aborted).toBe(false);
  expect(clear).not.toHaveBeenCalled();
  expect(JSON.stringify(preview.mock.calls)).not.toMatch(/我的未定稿姓名|生成一个港口来客/);
  fireEvent.click(button("打开车卡台"));
  expect(screen.getByLabelText("人物构想")).toBe(prompt);
  expect(prompt).toHaveValue("生成一个港口来客");
  expect(screen.getByText("AI 正在生成调查员草稿…")).toBeVisible();
  await act(async () => resolveJob());
  expect(await screen.findByText("回桌后收到的候选")).toBeVisible();
  expect(complete).toHaveBeenCalledOnce();
});

it("publishes witnessed set metadata and sends only dice from the live room draft", async () => {
  openCharacterSeat();
  const session = sessionForPlayer();
  const world = tableWorld();
  const views: RoomEventViewV2[] = [];
  vi.spyOn(session, "projectForSeat").mockImplementation(() => ({ world, views }));
  vi.spyOn(session, "clearChargenPreview").mockReturnValue(true);
  const preview = vi.spyOn(session, "sendChargenPreview").mockReturnValue(true);
  const roll = vi.spyOn(session, "rollDiceConfirmed").mockImplementation(async (payload, audience, commandId) => {
    views.push({ view: "full", event: { type: "dice.result", eventId: crypto.randomUUID(), causedByCommandId: commandId,
      payload: { chargenMeta: payload.chargenMeta, result: { kind: "standard", rolls: payload.expression === "3d6" ? [6, 6, 6] : [1, 1] } },
    } } as RoomEventViewV2);
    return commandId ?? "confirmed-roll";
  });
  render(<CharactersView session={session} worldV2={world} />);
  fireEvent.click(button(/新手引导车卡/));
  fireEvent.change(screen.getByLabelText("调查员姓名"), { target: { value: "DO_NOT_SEND_NAME" } });
  fireEvent.click(button(/2\. 属性设定/));
  fireEvent.click(button(/重新投一组属性/));
  await waitFor(() => expect(roll).toHaveBeenCalledTimes(9));
  expect(roll.mock.calls.map(([payload]) => payload.chargenMeta)).toEqual(
    ["str", "con", "siz", "dex", "app", "int", "pow", "edu", "luck"].map(characteristic => ({ rollSetNumber: 2, characteristic })),
  );
  await waitFor(() => expect(preview.mock.calls.at(-1)?.[1]).toMatchObject({
    rollSetNumber: 2, characteristics: { str: 90, siz: 40, luck: 90 }, recentRoll: { characteristic: "luck", source: "table_witnessed", dice: [6, 6, 6] },
  }));
  expect(JSON.stringify(preview.mock.calls)).not.toMatch(/DO_NOT_SEND_NAME|"name"|"occupation"|"age"|"weapons"|"publicBackstory"/);
});

it("keeps the confirmed spectator set until the first reroll arrives, then shows only the new partial set", async () => {
  const session = sessionForPlayer();
  const keys = ["str", "con", "siz", "dex", "app", "int", "pow", "edu", "luck"] as const;
  const confirmed = commitClassicRollSet(miniInvestigator, keys.map(key => recordWitnessedCharacteristic(key,
    ["siz", "int", "edu"].includes(key) ? [2, 2] : [2, 2, 2], { roomDiceEventId: `previous-${key}` })), 2);
  const step = { mode: "guided", stepIndex: 1, stepLabel: "属性设定" } as const;
  const baselinePreview = buildWorkbenchPreview(session, confirmed, step, "reroll-preview", 1);
  expect(buildWorkbenchPreview(session, confirmed, { ...step, pendingRollSet: { rollSetNumber: 3, records: [] } }, "reroll-preview", 1))
    .toEqual(baselinePreview);
  let confirmFirst!: (result: { dice: number[]; eventId: string }) => void;
  let rejectSecond!: (error: Error) => void;
  const roller = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { confirmFirst = resolve; }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSecond = reject; }));
  const pendingChanged = vi.fn();
  function Draft() {
    const [character, setCharacter] = useState(confirmed);
    const [pendingRollSet, setPendingRollSet] = useState<PendingClassicRollSet>();
    const preview = buildWorkbenchPreview(session, character, { ...step, pendingRollSet }, "reroll-preview", 1);
    return <><ClassicDiceRollerPanel character={character} inRoom onChange={setCharacter} roomRollCharacteristic={roller}
      briefing={{ text: "", recommendedSkills: [], allowFullSetRerolls: -1 }}
      onPendingRollSetChange={pending => { pendingChanged(pending); setPendingRollSet(pending); }} />
      <LiveChargenSpectatorModal preview={preview} onClose={() => {}} /></>;
  }
  render(<Draft />);
  const spectator = within(screen.getByRole("dialog", { name: "查看调查员投点" }));
  const scores = () => [...spectator.getByLabelText("八项属性与幸运").querySelectorAll("dd")].map(cell => cell.textContent);
  const oldScores = scores();
  expect(oldScores).toEqual(["30", "30", "50", "30", "30", "50", "30", "50", "30"]);
  fireEvent.click(button(/重新投一组属性/));
  expect(spectator.getByText("第 2 组投点")).toBeVisible();
  expect(scores()).toEqual(oldScores);
  expect(pendingChanged).not.toHaveBeenCalled();
  await act(async () => confirmFirst({ dice: [6, 6, 6], eventId: "new-first-roll" }));
  expect(roller).toHaveBeenCalledTimes(2);
  expect(spectator.getByText("第 3 组投点")).toBeVisible();
  expect(scores()).toEqual(["90", "—", "—", "—", "—", "—", "—", "—", "—"]);
  expect(spectator.getByText(/刚投出 力量/)).toHaveTextContent("90");
  await act(async () => rejectSecond(new Error("新组投骰断开")));
  expect(spectator.getByText("第 2 组投点")).toBeVisible();
  expect(scores()).toEqual(oldScores);
});

it.each([false, true])("rerolls a complete set without editing identity, inRoom=%s", async (inRoom) => {
  const onChange = vi.fn<(character: Coc7Character) => void>();
  let count = 0;
  const roller = vi.fn(async (key: keyof Coc7Character["characteristics"]) => ({
    dice: ["siz", "int", "edu"].includes(key) ? [3, 4] : [3, 4, 5], eventId: `set-roll-${++count}`,
  }));
  function Draft() {
    const [character, setCharacter] = useState(miniInvestigator);
    return <ClassicDiceRollerPanel character={character} inRoom={inRoom} onChange={next => { onChange(next); setCharacter(next); }}
      roomRollCharacteristic={roller} />;
  }
  render(<Draft />);
  const reroll = button(/重新投一组属性/);
  expect(screen.getByText("当前：第 1 组投点")).toBeVisible();
  fireEvent.click(reroll);
  expect(await screen.findByText("当前：第 2 组投点")).toBeVisible();
  const first = onChange.mock.calls[0]![0];
  expect(readClassicRollSetNumber(first)).toBe(2);
  expect(first).toMatchObject({ name: miniInvestigator.name, occupation: miniInvestigator.occupation, background: miniInvestigator.background });
  expect(readChargenExtension(first)?.characteristicRolls).toHaveLength(9);
  if (inRoom) {
    expect(roller).toHaveBeenCalledTimes(9);
    expect(roller).toHaveBeenCalledWith("str", 2);
    expect(roller).toHaveBeenCalledWith("luck", 2);
    expect(reroll).toBeDisabled();
  } else {
    expect(roller).not.toHaveBeenCalled();
    fireEvent.click(reroll);
    expect(await screen.findByText("当前：第 3 组投点")).toBeVisible();
    expect(reroll).toBeEnabled();
  }
});

it("locks explicit zero and retains the previous complete set if a new witnessed set fails", async () => {
  const onChange = vi.fn();
  const roller = vi.fn().mockResolvedValueOnce({ dice: [6, 6, 6], eventId: "partial-set" }).mockRejectedValue(new Error("房间投骰断开"));
  const panel = (limit: number) => <ClassicDiceRollerPanel character={miniInvestigator} inRoom
    briefing={{ text: "", recommendedSkills: [], allowFullSetRerolls: limit }} onChange={onChange} roomRollCharacteristic={roller} />;
  const view = render(panel(0));
  expect(button(/重新投一组属性/)).toBeDisabled();
  expect(screen.getByText("KP 已锁定本桌属性重投（可在房间车卡规则中调整）")).toBeVisible();
  view.rerender(panel(-1));
  fireEvent.click(button(/重新投一组属性/));
  expect(await screen.findByRole("alert")).toHaveTextContent("房间投骰断开");
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByText("当前：第 1 组投点")).toBeVisible();
  expect(screen.getByLabelText("力量 STR")).toHaveValue(miniInvestigator.characteristics.str);
});


it("deduplicates a witnessed event when a room replays the same confirmation", async () => {
  const onChange = vi.fn();
  function Draft() {
    const [character, setCharacter] = useState(miniInvestigator);
    return <ClassicDiceRollerPanel character={character} briefing={{ text: "", recommendedSkills: [], allowAttributeRerolls: -1 }}
      inRoom roomRollCharacteristic={async () => ({ dice: [3, 4, 5], eventId: "same-room-event" })}
      onChange={next => { setCharacter(next); onChange(next); }} />;
  }
  render(<Draft />);
  const strength = screen.getByLabelText("力量 STR").closest("div")!;
  fireEvent.click(within(strength).getByRole("button", { name: "投骰" }));
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
  fireEvent.click(within(strength).getByRole("button", { name: "重投" }));
  await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
  expect(readChargenExtension(onChange.mock.calls[1]![0])?.characteristicRolls?.filter(record => record.roomDiceEventId === "same-room-event")).toHaveLength(1);
});


it("restores an unapplied AI preview without replacing the manual draft", async () => {
  let saved = createWizardSession({ kind: "personal" }).aiDraftState;
  saved = { ...saved, scopeMask: { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false } };
  const onChange = vi.fn();
  const requestCompletion: NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]> = async (request, baseline) =>
    mergeScopedAiCandidate(baseline, { identity: { name: "恢复的候选姓名" } }, request.mask, { request, currentBinding: request });
  const first = render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={onChange} requestCompletion={requestCompletion}
    draftId="preview-session" baselineRevision={4} draftState={saved} onDraftStateChange={state => { saved = state; }} />);
  fireEvent.click(button("生成补全草稿"));
  await screen.findByLabelText("AI 补全前后对比");
  expect(saved.candidatePreview?.name).toBe("恢复的候选姓名");
  first.unmount();
  render(<ScopedAiCompletionPanel character={miniInvestigator} onChange={onChange} draftId="preview-session" baselineRevision={4} draftState={saved} />);
  expect(screen.getByLabelText("AI 补全前后对比")).toBeTruthy();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(button("采用这份补全结果"));
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "恢复的候选姓名", characteristics: miniInvestigator.characteristics }));
});


it("defaults the step seven AI helper to background only", () => {
  render(<GuidedCharacterWizard initialMethod="guided" character={miniInvestigator} onChange={vi.fn()} onComplete={async () => {}} />);
  fireEvent.click(button(/7\. 背景与心爱之物/));
  const panel = screen.getByLabelText("AI 自动与补全车卡");
  expect((within(panel).getByLabelText(/基础身份/) as HTMLInputElement).checked).toBe(false);
  expect((within(panel).getByLabelText(/八项属性与幸运/) as HTMLInputElement).checked).toBe(false);
  expect((within(panel).getByLabelText(/职业与技能分配/) as HTMLInputElement).checked).toBe(false);
  expect((within(panel).getByLabelText(/随身武器与物品/) as HTMLInputElement).checked).toBe(false);
  expect((within(panel).getByLabelText(/背景与心爱之物/) as HTMLInputElement).checked).toBe(true);
});

function WizardWithSession() {
  const [session, setSession] = useState(() => createWizardSession({ kind: "personal" }));
  return <GuidedCharacterWizard character={miniInvestigator} onChange={vi.fn()} onComplete={async () => {}}
    wizardSession={session} onSessionChange={setSession} />;
}

function openStepSevenAi() {
  fireEvent.click(button(/7\. 背景与心爱之物/));
  fireEvent.click(screen.getByText(/AI 帮写背景（选择要补写的背景）/));
  return within(screen.getByLabelText("AI 自动与补全车卡"));
}

it("preserves a customized step seven scope after leaving and reopening with an empty prompt", () => {
  render(<WizardWithSession />);
  fireEvent.click(button(/新手引导车卡/));
  const first = openStepSevenAi();
  fireEvent.click(first.getByLabelText(/随身武器与物品/));
  expect(first.getByLabelText<HTMLTextAreaElement>("人物构想").value).toBe("");
  fireEvent.click(button("上一步"));
  expect(screen.queryByLabelText("AI 自动与补全车卡")).toBeNull();
  const reopened = openStepSevenAi();
  expect(reopened.getByLabelText<HTMLInputElement>(/随身武器与物品/).checked).toBe(true);
  expect(reopened.getByLabelText<HTMLInputElement>(/基础身份/).checked).toBe(false);
  expect(reopened.getByLabelText<HTMLInputElement>(/背景与心爱之物/).checked).toBe(true);
});

it("starts the step seven helper at background-only even after entering a full-card prompt, then restores full-card scope", () => {
  render(<WizardWithSession />);
  fireEvent.click(button(/AI 自动 \/ 补全车卡/));
  fireEvent.change(screen.getByLabelText("人物构想"), { target: { value: "生成一位旧剧院记者" } });
  fireEvent.click(button("← 返回上一步"));
  fireEvent.click(button(/新手引导车卡/));
  const backstory = openStepSevenAi();
  expect(backstory.getByLabelText<HTMLTextAreaElement>("人物构想").value).toBe("生成一位旧剧院记者");
  for (const field of [/基础身份/, /八项属性与幸运/, /职业与技能分配/, /随身武器与物品/]) {
    expect(backstory.getByLabelText<HTMLInputElement>(field).checked).toBe(false);
  }
  expect(backstory.getByLabelText<HTMLInputElement>(/背景与心爱之物/).checked).toBe(true);
  fireEvent.click(button(/AI 自动 \/ 补全车卡/));
  const full = within(screen.getByLabelText("AI 自动与补全车卡"));
  expect(full.getByLabelText<HTMLTextAreaElement>("人物构想").value).toBe("生成一位旧剧院记者");
  expect(full.getByLabelText<HTMLInputElement>(/基础身份/).checked).toBe(true);
  expect(full.getByLabelText<HTMLInputElement>(/职业与技能分配/).checked).toBe(true);
  expect(full.getByLabelText<HTMLInputElement>(/随身武器与物品/).checked).toBe(true);
});


it("invalidates an AI candidate when the shared draft is edited in the full sheet", async () => {
  const session = createWizardSession({ kind: "personal" });
  session.entry = "guided"; session.method = "ai"; session.editRevision = 10;
  session.aiDraftState = { ...session.aiDraftState, scopeMask: { identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false }, candidatePreview: { ...miniInvestigator, name: "旧 AI 候选" } };
  writeRecoverableCharacterDraft({ kind: "personal" }, miniInvestigator, "", null, undefined, session);
  render(<CharactersView />);
  fireEvent.click(button(/继续车卡/));
  expect(screen.getByLabelText("AI 补全前后对比")).toBeTruthy();
  fireEvent.click(button("直接打开完整卡面编辑"));
  fireEvent.change(screen.getByLabelText("姓名"), { target: { value: "完整卡面里的新修改" } });
  fireEvent.click(button("切换车卡方式"));
  expect(screen.queryByLabelText("AI 补全前后对比")).toBeNull();
  expect(readCharacterDraftCheckpoint({ kind: "personal" })).toMatchObject({ status: "ok", draft: { character: { name: "完整卡面里的新修改" }, wizardSession: { aiDraftState: { candidatePreview: null } } } });
});


it("keeps the first room method selector open when StrictMode replays mount effects", async () => {
  openCharacterSeat();
  const session = sessionForPlayer(); const world = tableWorld();
  render(<StrictMode><CharactersView session={session} worldV2={world} /></StrictMode>);
  const scope: CharacterDraftScope = { kind: "room", roomId: room.id, seatId: session.localSeat.seatId, tableSeatId: "chair-wizard", seatEpoch: 6 };
  await waitFor(() => expect(readCharacterDraftCheckpoint(scope).status).toBe("ok"));
  expect(screen.queryByLabelText("发现未保存的角色草稿")).toBeNull();
  expect(screen.getByLabelText("选择车卡方式")).toBeTruthy();
  fireEvent.click(button(/新手引导车卡/));
  expect(screen.getByLabelText("调查员姓名")).toBeTruthy();
});
