// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getRepository, MemoryRepository } from "../data/repository";
import { WEB_TRIAL_SAMPLE_MODULE_ID, WEB_TRIAL_SAMPLE_TITLE } from "../lib/web-trial-sample";
import { useAppStore } from "../store/app-store";
import { ModulesView } from "./ModulesView";

vi.mock("../data/repository", async (importOriginal) => {
  const repository = await importOriginal<typeof import("../data/repository")>();
  return { ...repository, getRepository: vi.fn() };
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ activeView: "lobby", modules: [], pendingRoomModule: undefined });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("opens the prewritten sample without AI and only removes its local records", async () => {
  vi.stubEnv("MODE", "trial");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const repository = new MemoryRepository();
  vi.mocked(getRepository).mockResolvedValue(repository);

  render(<ModulesView />);
  const open = screen.getByRole("button", { name: "载入试玩样例" });
  fireEvent.click(open);

  const reader = await screen.findByLabelText("第一次带这个模组");
  expect(within(reader).getByText("主持人知道的真相")).toBeTruthy();
  expect(within(reader).queryByRole("button", { name: /补充.*主持引导/ })).toBeNull();
  const start = screen.getAllByRole("button", { name: `用这份模组开新团：${WEB_TRIAL_SAMPLE_TITLE}` })[0]!;
  fireEvent.click(start);
  expect(useAppStore.getState().pendingRoomModule).toMatchObject({ moduleId: WEB_TRIAL_SAMPLE_MODULE_ID, revision: 1 });

  const stored = (await repository.getModule(WEB_TRIAL_SAMPLE_MODULE_ID))!;
  const cards = await repository.listPersonalCharactersV2();
  expect(stored.package).toMatchObject({
    scenes: [expect.objectContaining({ name: "潮汐馆记录室" })],
    npcs: [expect.objectContaining({ name: "卢弦" })],
    clues: [expect.objectContaining({ name: "点钟表背面的旧字", revealText: expect.stringContaining("沈澄") })],
    suggestedChecks: [expect.objectContaining({ skill: "侦查" })],
  });
  expect(stored.sourceText).toContain(stored.package.keeperGuide?.truth);
  expect(cards.map(({ character }) => character.name)).toEqual(["姜弥", "何照"]);

  const edited = { ...stored.package, revision: 2, overview: "用户补上的主持笔记" };
  await repository.saveModule({ ...stored, package: edited });
  const ownModule = { ...stored.package, moduleId: "my-module", metadata: { ...stored.package.metadata, title: "自备模组" }, extensions: {} };
  await repository.saveModule({ ...stored, package: ownModule });
  const ownCard = { ...cards[0]!, characterId: "my-card", character: { ...cards[0]!.character, id: "my-card", extensions: {} } };
  await repository.savePersonalCharacterV2(ownCard);
  await repository.savePersonalCharacterV2({ ...cards[0]!, revision: 2, privateNotes: "用户补上的角色笔记" });

  fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
  fireEvent.click(screen.getByRole("button", { name: "载入试玩样例" }));
  await screen.findByText(`《${WEB_TRIAL_SAMPLE_TITLE}》 · 第 2 版`);
  expect((await repository.getModule(WEB_TRIAL_SAMPLE_MODULE_ID))?.package.overview).toBe(edited.overview);
  expect(await repository.listPersonalCharactersV2()).toHaveLength(3);
  expect((await repository.listPersonalCharactersV2()).find(({ characterId }) => characterId === cards[0]!.characterId)?.privateNotes).toBe("用户补上的角色笔记");

  fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
  fireEvent.click(screen.getByRole("button", { name: "移除本机样例" }));
  await waitFor(() => expect(useAppStore.getState().modules.map(item => item.moduleId)).toEqual([ownModule.moduleId]));
  expect((await repository.listModules()).map(({ package: module }) => module.moduleId)).toEqual([ownModule.moduleId]);
  expect((await repository.listPersonalCharactersV2()).map(({ characterId }) => characterId)).toEqual([ownCard.characterId]);
  expect(useAppStore.getState().pendingRoomModule).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "返回备团台" }));
  await screen.findByLabelText("自备模组模组内容浏览");
  expect(screen.queryByLabelText(`${WEB_TRIAL_SAMPLE_TITLE}模组内容浏览`)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
