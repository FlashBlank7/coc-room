// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardV1, ModulePackageV1, RoomArtifactV2, RoomEntityV2, RoomEventV1 } from "@coc-room/protocol";
import { asModulePackageV1View, extractModuleV2Blueprint, modulePackageV2Schema } from "@coc-room/protocol";
import { sha256HexUtf8 } from "../ai/module-retrieval/hybrid-graph-rag";
import { PARSER_ADJUDICATION_EXTENSION_KEY } from "../lib/module-parser";
import { invoke } from "@tauri-apps/api/core";
import { getRepository, type RoomRecord } from "../data/repository";
import { createCocmodPackage } from "../lib/cocmod-package";
import type { RoomSession } from "../network/RoomSession";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { ModulesView } from "./ModulesView";
import { miniModule } from "../test/scenarios/mini-investigation";
import { MODULE_WORKSPACE_STORAGE_KEY, ModuleDraftStorage, moduleGuideNoteDraftKey, moduleWorkspaceCheckpointSchema } from "../data/module-draft-storage";
import { KeeperPreparationReader } from "../components/modules/KeeperPreparationReader";

// Desktop-mode tests drive the Tauri IPC surface directly; only `invoke` and
// `listen` are replaced so the plugin modules keep their real exports.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/event")>(),
  listen: vi.fn(async () => () => undefined),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => undefined), listen: vi.fn(async () => () => undefined) }),
}));

afterEach(async () => {
  cleanup();
  document.head.innerHTML = "";
  useAppStore.setState({ activeView: "lobby", modules: [], pendingRoomModule: undefined, currentRoom: undefined, keeperPreparationTarget: undefined, roomModuleUpgrade: undefined, connectionPhase: 'idle', events: [], parserProvider: "codex" });
  await (await getRepository()).deleteModuleDraft("active-module-editor");
  await (await getRepository()).setSetting("modules.last-opened", "");
  localStorage.removeItem(MODULE_WORKSPACE_STORAGE_KEY);
  vi.restoreAllMocks();
});

describe("精确备团版本与 KP 私密升级", () => {
  it.each([
    { kind: "native-path", mode: "aid" }, { kind: "file-name", mode: "reference" },
    { kind: "legacy-name", mode: "reference" },
  ] as const)("recovers a pending $kind source beside an older draft without clearing source identity", async ({ kind, mode }) => {
    const saved = { ...createModulePackage(), moduleId: "legacy-file-recovery-" + kind };
    const storage = new ModuleDraftStorage();
    const source = { mode, rawText: "",
      ...(kind === "native-path" ? { nativeSourcePath: "F:/CodexData/tmp/待解析原文.pdf" }
        : kind === "legacy-name" ? { selectedFileName: "待解析原文.pdf" } : { fileName: "待解析原文.pdf" }) };
    storage.save({
      schemaVersion: 1, draftId: "legacy-file-" + kind, moduleId: saved.moduleId, baseRevision: saved.revision,
      updatedAt: new Date().toISOString(), activeStep: "source", reviewSection: "guide",
      stagedSource: source, sourcePending: true, generateGuide: mode !== "reference",
      rawJsonBuffer: JSON.stringify(saved), rawJsonRevision: 1, isJsonValid: true, lastValidPackage: saved,
      draftSourceText: "上一版原文", reparseCandidate: null, guideNoteDrafts: {},
    });
    const checkpoint = storage.getActive()!;
    expect(moduleWorkspaceCheckpointSchema.safeParse({ ...checkpoint, sourcePending: "true" }).success).toBe(false);
    const { sourcePending: _pending, ...legacyWithoutPending } = checkpoint;
    expect(moduleWorkspaceCheckpointSchema.safeParse(legacyWithoutPending).success).toBe(true);
    useAppStore.setState({ modules: [saved] });
    render(<ModulesView />);
    expect(screen.getByText("导入与解析模组")).toBeVisible();
    expect(screen.getByLabelText("粘贴原始模组文本")).toHaveValue(source.rawText);
    expect(screen.getByText(/待解析原文\.pdf/)).toBeVisible();
    expect((screen.getByLabelText(/生成开场、人物扮演/) as HTMLInputElement).checked).toBe(mode === "reference");
    fireEvent.click(screen.getByRole("button", { name: "返回备团台" }));
    await screen.findByLabelText(`${saved.metadata.title}模组内容浏览`);
    expect(storage.getActive()).toMatchObject({ draftSourceText: "上一版原文", sourcePending: true, stagedSource: source });
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    expect(screen.getByText("导入与解析模组")).toBeVisible();
    expect((screen.getByLabelText(/生成开场、人物扮演/) as HTMLInputElement).checked).toBe(mode === "reference");
    expect(storage.getActive()).toMatchObject({ stagedSource: source, sourcePending: true });
  });

  it.each(["window fallback", "zero-width observer", "sidebar fallback", "measured container"])("updates the reader layout on resize (%s)", async mode => {
    const repository = await getRepository();
    const sourceText = "剧场的走廊中留着一串脚印，调查员可以沿着脚印查看房间。";
    const saved: ModulePackageV1 = { ...createModulePackageWithEntities(), moduleId: "responsive-source-reader",
      sourceDocuments: [{ id: "source-reader", name: "剧场.md", mediaType: "text/markdown" }],
    };
    saved.locations[0]!.sourceRefs = [{ sourceId: "source-reader", start: 0, end: 8, excerpt: sourceText.slice(0, 8) }];
    await repository.saveModule({ package: saved, sourceText });
    const width = window.innerWidth;
    const measured = mode === "measured container";
    const sidebar = mode === "sidebar fallback";
    let resizeContainer: (width: number) => void;
    if (mode !== "window fallback") {
      vi.stubGlobal("ResizeObserver", class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          resizeContainer = width => this.callback([{ target, contentRect: { width } } as ResizeObserverEntry], this);
          resizeContainer(measured ? 780 : 0);
        }
        unobserve() {}
        disconnect() {}
      });
    }
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: measured || sidebar ? 1024 : 800 });
    try {
      useAppStore.setState({ modules: [saved] });
      const view = render(sidebar ? <main><ModulesView /></main> : <ModulesView />);
      await screen.findByLabelText(`${saved.metadata.title}模组内容浏览`);
      fireEvent.click(screen.getByRole("tab", { name: /^地点/ }));
      fireEvent.click(screen.getByText(/核对原文 ·/));
      fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
      const drawer = screen.getByLabelText("原文对照阅读栏");
      expect(drawer.parentElement).toBe(document.body);
      expect(drawer).toHaveClass("fixed");
      expect(drawer.querySelector("mark")).toHaveTextContent(sourceText.slice(0, 8));
      act(() => {
        if (measured) resizeContainer(960);
        else { window.innerWidth = sidebar ? 1184 : 1024; window.dispatchEvent(new Event("resize")); }
      });
      const split = screen.getByLabelText("原文对照阅读栏");
      expect(view.container).toContainElement(split);
      expect(split).not.toHaveClass("fixed");
      act(() => {
        if (measured) resizeContainer(959);
        else { window.innerWidth = sidebar ? 1183 : 800; window.dispatchEvent(new Event("resize")); }
      });
      expect(screen.getByLabelText("原文对照阅读栏").parentElement).toBe(document.body);
      fireEvent.click(screen.getByRole("button", { name: "关闭原文" }));
      expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    } finally {
      window.innerWidth = width;
      vi.unstubAllGlobals();
      await repository.deleteModule(saved.moduleId);
    }
  });

  it.each(["revision", "module"])("loads the host's active package when %s deletion automatically selects it", async kind => {
    const repository = await getRepository();
    const active = { ...createModulePackage(), moduleId: "deletion-active-" + kind,
      metadata: { ...createModulePackage().metadata, title: "房主权威模组" }, overview: "房主确认的内容" };
    const local = { ...active, metadata: { ...active.metadata, title: "冲突的本机副本" }, overview: "本机不同内容" };
    const removed = { ...createModulePackage(), moduleId: kind === "revision" ? active.moduleId : "deletion-removed-" + kind,
      revision: kind === "revision" ? 2 : 1,
      metadata: { ...createModulePackage().metadata, title: "即将删除的模组" } };
    await repository.saveModule({ package: local, sourceText: "本机原文" });
    await repository.saveModule({ package: removed, sourceText: "被删除原文" });
    const session = createV2HostSession(vi.fn(), active, {}, false);
    const fetch = vi.spyOn(session, "getKeeperModule").mockResolvedValue({ package: active, sourceText: "房主原文" });
    useAppStore.setState({ currentRoom: { ...createV2HostRoom(), localRole: "player" },
      modules: kind === "revision" ? [removed] : [removed, local], connectionPhase: "live" });
    try {
      render(<ModulesView session={session} />);
      await screen.findByLabelText(`${removed.metadata.title}模组内容浏览`);
      vi.spyOn(window, "confirm").mockReturnValue(true);
      fireEvent.click(screen.getByLabelText(kind === "revision" ? `删除${removed.metadata.title} v2` : `删除整个模组：${removed.metadata.title}`));
      await screen.findByLabelText(`${active.metadata.title}模组内容浏览`);
      expect(fetch).toHaveBeenCalledOnce();
      expect(new ModuleDraftStorage().getActive()).toMatchObject({ draftSourceText: "房主原文", lastValidPackage: { overview: active.overview } });
      expect((await repository.getModule(active.moduleId))?.sourceText).toBe("本机原文");
    } finally {
      await repository.deleteModule(active.moduleId);
      await repository.deleteModule(removed.moduleId);
    }
  });

  it("recovers a legacy aid source beside an older draft across workshop toggles", async () => {
    const saved = { ...createModulePackage(), moduleId: "legacy-aid-recovery" };
    const storage = new ModuleDraftStorage();
    storage.save({
      schemaVersion: 1, draftId: "legacy-aid", moduleId: saved.moduleId, baseRevision: saved.revision,
      updatedAt: new Date().toISOString(), activeStep: "source", reviewSection: "guide",
      stagedSource: { mode: "aid", rawText: "暂存的新原文", fileName: "新原文.md" }, sourcePending: true,
      rawJsonBuffer: JSON.stringify(saved), rawJsonRevision: 1, isJsonValid: true, lastValidPackage: saved,
      draftSourceText: "上一版原文", reparseCandidate: null, guideNoteDrafts: {},
    });
    useAppStore.setState({ modules: [saved] });
    render(<ModulesView />);
    expect(screen.getByLabelText("粘贴原始模组文本")).toHaveValue("暂存的新原文");
    expect(screen.getByLabelText(/生成开场、人物扮演/)).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "返回备团台" }));
    await screen.findByLabelText(`${saved.metadata.title}模组内容浏览`);
    expect(storage.getActive()).toMatchObject({ draftSourceText: "上一版原文", sourcePending: true,
      stagedSource: { rawText: "暂存的新原文", mode: "aid" } });
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    expect(screen.getByLabelText("粘贴原始模组文本")).toHaveValue("暂存的新原文");
    expect(screen.getByLabelText(/生成开场、人物扮演/)).not.toBeChecked();
  });

  it("keeps the V2 JSON editor mounted on syntax errors and empty input, and resets to the original", async () => {
    const { metadata, moduleId } = createModulePackage();
    const blueprint = modulePackageV2Schema.parse({ schemaVersion: 2, metadata, moduleId, revision: 1,
      overview: "故事概览", extensions: {}, sourceDocuments: [], passages: [], locations: [], chapters: [], scenes: [],
      items: [], locationEdges: [], npcs: [], clues: [], handouts: [], keeperNotes: [],
      checks: [], pregenCharacters: [], sentinelRules: [], endings: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    });
    useAppStore.setState({ modules: [asModulePackageV1View(blueprint)] });
    render(<ModulesView />);
    fireEvent.click(await screen.findByRole("tab", { name: "编辑 V2 JSON" }));
    const editor = screen.getByPlaceholderText<HTMLTextAreaElement>(/高级：在这里查看或编辑/);
    const original = editor.value;
    for (const value of ['{"broken":', ""]) {
      fireEvent.change(editor, { target: { value } });
      expect(screen.getByPlaceholderText(/高级：在这里查看或编辑/)).toBe(editor);
      expect(editor).toHaveValue(value);
      expect(screen.getByRole("alert")).toHaveTextContent("JSON 语法错误");
      expect(screen.getByRole("button", { name: "保存修改" })).toBeDisabled();
      expect(screen.queryByText(/导入、解析或打开一个模组后/)).toBeNull();
      expect(new ModuleDraftStorage().getActive()).toMatchObject({ rawJsonBuffer: value, isJsonValid: false });
    }
    fireEvent.click(screen.getByRole("button", { name: "放弃未保存修改" }));
    expect(editor).toHaveValue(original);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存修改" })).toBeNull();
  });

  it("reconciles a remote keeper's restored same-revision checkpoint without a navigation target", async () => {
    const repository = await getRepository();
    const pkg = { ...createModulePackage(), moduleId: "restored-conflict", overview: "房主的内容" };
    const local = { ...pkg, overview: "旧内容", metadata: { ...pkg.metadata, title: "过期的本机副本" } };
    await repository.saveModule({ package: local, sourceText: "本机原文" });
    try {
      useAppStore.setState({ modules: [local] });
      const first = render(<ModulesView />);
      await screen.findByLabelText(`${local.metadata.title}模组内容浏览`);
      first.unmount();
      const storage = new ModuleDraftStorage();
      expect(storage.getActive()?.draftSourceText).toBe("本机原文");
      const session = createV2HostSession(vi.fn(), pkg, {}, false);
      const fetch = vi.spyOn(session, "getKeeperModule").mockResolvedValue({ package: pkg, sourceText: "房主原文" });
      useAppStore.setState({ currentRoom: { ...createV2HostRoom(), localRole: "player" }, connectionPhase: "live" });
      expect(useAppStore.getState().keeperPreparationTarget).toBeUndefined();
      const view = render(<ModulesView session={session} />);
      expect(screen.queryByLabelText(`${local.metadata.title}模组内容浏览`)).toBeNull();
      // 房间投影每次重建都可能返回一个新对象，同一版的在途读取不能重复发起。
      Object.assign(session.world, { activeModule: { ...session.world.activeModule } });
      view.rerender(<ModulesView session={session} />);
      await screen.findByLabelText(`${pkg.metadata.title}模组内容浏览`);
      expect(fetch).toHaveBeenCalledOnce();
      expect(storage.getActive()).toMatchObject({ draftSourceText: "房主原文", lastValidPackage: { overview: pkg.overview } });
      expect((await repository.getModule(pkg.moduleId))?.sourceText).toBe("本机原文");
    } finally {
      await repository.deleteModule(pkg.moduleId);
    }
  });

  it.each([false, true])("checks a restored JSON-only package without replacing unsaved work (dirty=%s)", async dirty => {
    const pkg = { ...createModulePackage(), moduleId: "json-only-" + dirty };
    const local = { ...pkg, metadata: { ...pkg.metadata, title: "本机编辑稿" } };
    const storage = new ModuleDraftStorage();
    storage.save({
      schemaVersion: 1, moduleId: pkg.moduleId, draftId: "json-only", baseRevision: pkg.revision,
      updatedAt: new Date().toISOString(), activeStep: "review", reviewSection: "guide", stagedSource: null,
      rawJsonBuffer: JSON.stringify(local), rawJsonRevision: 1, isJsonValid: true, lastValidPackage: null,
      draftDirty: dirty, draftSourceText: "本机原文", reparseCandidate: null, guideNoteDrafts: {},
    });
    const session = createV2HostSession(vi.fn(), pkg, {}, false);
    const fetch = vi.spyOn(session, "getKeeperModule").mockResolvedValue(undefined);
    useAppStore.setState({ currentRoom: { ...createV2HostRoom(), localRole: "player" }, connectionPhase: "live" });
    render(<ModulesView session={session} />);
    if (dirty) {
      await screen.findByLabelText("未保存的模组修改");
      expect(fetch).not.toHaveBeenCalled();
    } else {
      expect(screen.queryByLabelText("本机编辑稿模组内容浏览")).toBeNull();
      expect(await screen.findByRole("alert")).toHaveTextContent("房主未提供当前版本");
      expect(screen.queryByLabelText("本机编辑稿模组内容浏览")).toBeNull();
      expect(fetch).toHaveBeenCalledOnce();
    }
    expect(storage.getActive()?.rawJsonBuffer).toBe(JSON.stringify(local));
  });

  it("uses the host's exact active package even when a remote keeper has a conflicting local copy", async () => {
    const repository = await getRepository();
    const pkg = { ...createModulePackage(), moduleId: "authoritative-copy", overview: "来自房主的原文" };
    const local = { ...pkg, overview: "本地副本", metadata: { ...pkg.metadata, title: "同名版本的本地包" } };
    await repository.saveModule({ package: local, sourceText: "本机" });
    const session = createV2HostSession(vi.fn(), pkg, {}, false);
    const fetch = vi.spyOn(session, "getKeeperModule").mockResolvedValue({ package: pkg, sourceText: "房主" });
    useAppStore.setState({ currentRoom: { ...createV2HostRoom(), localRole: "player" }, modules: [local], connectionPhase: "live" });
    useAppStore.getState().openKeeperPreparation(session.world.activeModule);
    render(<ModulesView session={session} />);
    await screen.findByLabelText(`${pkg.metadata.title}模组内容浏览`);
    expect(fetch).toHaveBeenCalledOnce();
    expect(new ModuleDraftStorage().getActive()).toMatchObject({ draftSourceText: "房主", lastValidPackage: { overview: pkg.overview } });
    expect((await repository.getModule(pkg.moduleId))?.sourceText).toBe("本机");
    await repository.deleteModule(pkg.moduleId);
  });

  it.each(["revision", "module"])("queues a .cocmod backup upgrade, then clears it on %s deletion", async kind => {
    const repository = await getRepository();
    const base = { ...createModulePackage(), moduleId: "cocmod-upgrade-" + kind, revision: 3 };
    const updated = { ...base, revision: 6 };
    await repository.saveModule({ package: base, sourceText: "旧版" });
    const session = createV2HostSession(vi.fn(), base);
    const room = createV2HostRoom();
    useAppStore.setState({ currentRoom: room, connectionPhase: "live", modules: [base] });
    render(<ModulesView session={session} />);
    await screen.findByLabelText(`${base.metadata.title}模组内容浏览`);
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    const file = browserSourceFile("备份.cocmod", await createCocmodPackage(updated, { sourceText: "新版" }));
    fireEvent.change(screen.getByLabelText("导入模组包文件"), { target: { files: [file] } });
    await screen.findByRole("button", { name: /刚保存了第 6 版/ });
    expect(screen.getAllByRole("button", { name: /用于本次跑团|应用到当前房间|切换房间模组版本/ })).toHaveLength(1);
    expect(useAppStore.getState().roomModuleUpgrade).toMatchObject({ roomId: room.id, baseRevision: 3,
      selection: { moduleId: base.moduleId, revision: 6 } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByLabelText(kind === "revision" ? `删除${base.metadata.title} v6` : `删除整个模组：${base.metadata.title}`));
    await waitFor(() => expect(useAppStore.getState().roomModuleUpgrade).toBeUndefined());
    expect(screen.queryByRole("button", { name: /刚保存了第 6 版/ })).toBeNull();
    await repository.deleteModule(base.moduleId);
  });

  it("never opens the last workspace instead of an unavailable exact room revision", async () => {
    const other = { ...createModulePackage(), moduleId: "other" };
    useAppStore.setState({ modules: [other] });
    const first = render(<ModulesView />);
    await screen.findByLabelText(`${other.metadata.title}模组内容浏览`);
    first.unmount();
    useAppStore.getState().openKeeperPreparation({ moduleId: "missing", revision: 9, title: "失踪的版本" });
    render(<ModulesView />);
    expect((await screen.findByRole("alert")).textContent).toContain("《失踪的版本》第 9 版暂不可用");
    expect(screen.queryByLabelText(`${other.metadata.title}模组内容浏览`)).toBeNull();
    expect(screen.queryByLabelText("粘贴原始模组文本")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看资料" }));
    await screen.findByLabelText(`${other.metadata.title}模组内容浏览`);
  });

  it("reuses a clean checkpoint across room visits and protects unsaved edits on exact entry", async () => {
    const repository = await getRepository();
    const pkg = { ...createModulePackage(), moduleId: "repeat-entry" };
    await repository.saveModule({ package: pkg, sourceText: "已保存原文" });
    useAppStore.setState({ modules: [pkg] });
    const storage = new ModuleDraftStorage();
    const openFromRoom = async () => {
      useAppStore.getState().openKeeperPreparation({ moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title });
      const view = render(<ModulesView />);
      await screen.findByLabelText(`${pkg.metadata.title}模组内容浏览`);
      return view;
    };
    const first = await openFromRoom();
    const id = storage.getActive()!.draftId;
    first.unmount();
    const second = await openFromRoom();
    expect(storage.getActive()?.draftId).toBe(id);
    fireEvent.click(screen.getByText("高级数据", { exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑底层 JSON" }));
    fireEvent.change(screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。"),
      { target: { value: JSON.stringify({ ...pkg, overview: "工作稿" }) } });
    second.unmount();
    await openFromRoom();
    expect(storage.getActive()?.lastValidPackage?.overview).toBe(pkg.overview);
    expect(storage.list().some(item => item.lastValidPackage?.overview === "工作稿")).toBe(true);
    await repository.deleteModule(pkg.moduleId);
  });

  it.each(["host", "remote", "changed"])("re-extracts a pinned revision with new V2 anchors and applies once (%s)", async mode => {
    const repository = await getRepository();
    const moduleId = "pinned-" + mode;
    const base = { ...createModulePackage(), moduleId, revision: 7 };
    const local = { ...base, revision: mode === "host" ? 10 : 3, metadata: { ...base.metadata, title: "本机另一个版本" } };
    if (mode === "host") await repository.saveModule({ package: base, sourceText: "旧原文" });
    await repository.saveModule({ package: local, sourceText: "本机其他原文" });
    const revision = Math.max(base.revision, local.revision) + 1;
    const sourceText = "密室中的脚印。" + "调查员沿着走廊查看痕迹。".repeat(2000);
    const span = { passageId: "p1", sourceId: "new-doc", utf16Start: 0, utf16End: 6 };
    const blueprint = modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: "parser-assigned", revision: 42,
      metadata: { ...base.metadata, title: "新解析的剧场" }, overview: "调查剧场",
      sourceDocuments: [{ id: span.sourceId, name: "剧场.md", mediaType: "text/markdown", fileSha256: "a".repeat(64),
        normalizedTextSha256: sha256HexUtf8(sourceText), utf16Length: sourceText.length }],
      passages: [{ ...span, utf16End: sourceText.length, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      locations: [{ id: "hall", trueName: "密室", safePublicName: "门厅", aliases: [], keeperOverview: "",
        conditionalVariants: [], anchors: [{ ...span, exactQuote: sourceText.slice(0, 6) }] }],
      chapters: [], scenes: [], locationEdges: [], items: [], npcs: [], checks: [], clues: [], handouts: [],
      pregenCharacters: [], sentinelRules: [], endings: [], keeperNotes: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
      extensions: { [PARSER_ADJUDICATION_EXTENSION_KEY]: { version: 1, entries: ["核对了同名地点 v2_abc123"] } },
    });
    const fetcher = mockSuccessfulBrowserParse(base, { module: blueprint, normalizedText: sourceText });
    const room = { ...createV2HostRoom(), localRole: mode === "host" ? "host" as const : "player" as const };
    const session = createV2HostSession(vi.fn(), base, {}, mode === "host");
    const getKeeperModule = vi.spyOn(session, "getKeeperModule").mockResolvedValue({ package: base, sourceText: "房主原文" });
    let confirm!: () => void;
    const offer = vi.spyOn(session, "provideKeeperModule").mockImplementation(() => new Promise<void>(resolve => { confirm = resolve; }));
    const switchModule = vi.spyOn(session, "switchModule").mockResolvedValue(undefined);
    useAppStore.setState({ currentRoom: room, connectionPhase: "live", modules: [local] });
    useAppStore.getState().openKeeperPreparation(session.world.activeModule);
    render(<ModulesView session={session} />);
    await screen.findByLabelText(`${base.metadata.title}模组内容浏览`);
    expect(getKeeperModule).toHaveBeenCalledTimes(mode === "host" ? 0 : 1);
    expect(screen.getByText("本桌正在使用")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /重新上传原文提取新版本/ }));
    expect(screen.queryByLabelText("导入模组包文件")).toBeNull();
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "新版本" } });
    fireEvent.click(screen.getByRole("button", { name: "重新解析" }));
    await screen.findByLabelText("待采用的新解析结果");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).enableAiAdjudication).toBe(true);
    if (mode === "host") {
      act(() => useAppStore.getState().openKeeperPreparation(session.world.activeModule));
      const suspended = await screen.findByLabelText("已挂起的模组工作区");
      expect(screen.queryByLabelText("待采用的新解析结果")).toBeNull();
      fireEvent.click(within(suspended).getByRole("button", { name: /继续草稿/ }));
      await screen.findByLabelText("待采用的新解析结果");
    }
    fireEvent.click(screen.getByRole("button", { name: /采用新解析结果/ }));
    await screen.findByText(/资料已保留，主持引导未完成/);
    expect(fetcher.mock.calls.length).toBeGreaterThan(1);
    expect(screen.queryByLabelText("粘贴原始模组文本")).toBeNull();
    const report = screen.getByText(/解析处理摘要/).closest("details")!;
    expect(report.open).toBe(false);
    expect(report.textContent).toContain("核对了同名地点");
    expect(report.textContent).not.toContain("v2_");
    fireEvent.click(screen.getByRole("tab", { name: /^地点/ }));
    fireEvent.click(screen.getByText(/核对原文 ·/));
    fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
    expect(screen.getByLabelText("原文对照阅读栏").querySelector("mark")?.textContent).toBe("密室中的脚印");
    expect(screen.getByRole("tab", { name: /^地点/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "确认并保存备团资料" }));
    const button = await screen.findByRole("button", { name: new RegExp(`刚保存了第 ${revision} 版`) });
    const saved = await repository.getModule(moduleId, revision);
    expect(saved?.package.moduleId).toBe(moduleId);
    expect(saved?.sourceText).toBe(sourceText);
    expect(extractModuleV2Blueprint(saved!.package)).toMatchObject({
      moduleId, revision, passages: blueprint.passages, locations: blueprint.locations, sourceDocuments: blueprint.sourceDocuments,
    });
    expect(await repository.getModule(blueprint.moduleId)).toBeUndefined();
    expect(switchModule).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(button);
    if (mode !== "host") {
      await waitFor(() => expect(offer).toHaveBeenCalledOnce());
      expect(offer.mock.calls[0]![0].sourceText).toBe(sourceText);
      expect(extractModuleV2Blueprint(offer.mock.calls[0]![0].package)?.passages).toEqual(blueprint.passages);
      expect(switchModule).not.toHaveBeenCalled();
      if (mode === "changed") Object.assign(session.world, { activeModule: undefined });
      await act(async () => confirm());
    } else expect(offer).not.toHaveBeenCalled();
    await waitFor(() => expect(useAppStore.getState().roomModuleUpgrade).toBeUndefined());
    expect(switchModule).toHaveBeenCalledTimes(mode === "changed" ? 0 : 1);
    if (mode !== "changed") expect(switchModule).toHaveBeenCalledWith({ moduleId, revision, title: blueprint.metadata.title }, base.revision);
    await repository.deleteModule(moduleId);
  });
});

describe("ModulesView saved library entry", () => {
  it.each([
    { provider: "codex" as const, bridge: false },
    { provider: "deepseek" as const, bridge: false },
    { provider: "codex" as const, bridge: true },
    { provider: "deepseek" as const, bridge: true },
  ])("opens saved material without AI/bridge requests or new revisions ($provider, bridge=$bridge)", async ({ provider, bridge }) => {
    const repository = await getRepository();
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "module_entry_saved" };
    await repository.saveModule({ package: modulePackage, sourceText: "已经整理的原文" });
    useAppStore.setState({ modules: [modulePackage], parserProvider: provider });
    if (bridge) document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    const parse = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Browsing must not contact AI or the local bridge"));
    vi.mocked(invoke).mockClear();
    const save = vi.spyOn(repository, "saveModule");
    render(<ModulesView />);

    await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
    expect(screen.getByRole("region", { name: "我的备团资料" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "KP 备团台" })).toBeTruthy();
    expect(screen.queryByLabelText("模组原文拖入区")).toBeNull();
    expect(screen.queryByLabelText("拖入已整理模组包")).toBeNull();
    expect(screen.queryByLabelText("粘贴原始模组文本")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("已保存的资料可直接打开，无需再次整理或导入。")).toBeTruthy();
    expect(parse).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    expect(screen.getByText("导入与解析模组")).toBeTruthy();
    expect(screen.queryByLabelText(`${modulePackage.metadata.title}模组内容浏览`)).toBeNull();
    expect(screen.getByRole("button", { name: "导入模组原文" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "新的模组原文" } });
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("新的模组原文");
    expect(parse).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    await repository.deleteModule(modulePackage.moduleId);
  });

  it("returns to the last opened exact revision across remounts and remembers a formal save", async () => {
    const repository = await getRepository();
    const first = { ...createModulePackageWithEntities(), moduleId: "module_entry_first" };
    const previous = { ...first, moduleId: "module_entry_second", metadata: { ...first.metadata, title: "上次查看的旧版" } };
    const latest = { ...previous, revision: 2, metadata: { ...previous.metadata, title: "第二份最新版" } };
    for (const item of [first, previous, latest]) await repository.saveModule({ package: item, sourceText: "已保存原文" });
    useAppStore.setState({ modules: [first, latest] });
    const view = render(<ModulesView />);
    await screen.findByLabelText(`${first.metadata.title}模组内容浏览`);
    fireEvent.click(within(screen.getByLabelText(`已保存模组：${latest.metadata.title}`)).getByText("历史版本、导出与删除"));
    fireEvent.click(await screen.findByLabelText(`打开${previous.metadata.title} v1`));
    await screen.findByLabelText(`${previous.metadata.title}模组内容浏览`);
    await waitFor(async () => expect(JSON.parse((await repository.getSetting("modules.last-opened"))!)).toEqual({ moduleId: previous.moduleId, revision: 1 }));
    view.unmount();

    render(<ModulesView />);
    await screen.findByLabelText(`${previous.metadata.title}模组内容浏览`);
    fireEvent.click(screen.getByText("高级数据", { exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑底层 JSON" }));
    fireEvent.change(screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。"), { target: { value: JSON.stringify({ ...previous, overview: "保存后的新笔记" }) } });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    await waitFor(async () => expect(JSON.parse((await repository.getSetting("modules.last-opened"))!)).toEqual({ moduleId: previous.moduleId, revision: 3 }));
    for (const item of [first, previous]) await repository.deleteModule(item.moduleId);
  });

  it.each([
    ['{"moduleId":"module_entry_fallback","revision":99}', "missing revision"],
    ['{"moduleId":"module_entry_fallback"}', "old reference without revision"],
    ['{"moduleId":"deleted-module","revision":1}', "deleted module"],
    ["invalid json", "invalid reference"],
  ])("opens an available saved package for %s (%s)", async (setting) => {
    const repository = await getRepository();
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "module_entry_fallback", revision: 2 };
    await repository.saveModule({ package: modulePackage, sourceText: "保存的原文" });
    await repository.setSetting("modules.last-opened", setting);
    useAppStore.setState({ modules: [modulePackage] });
    render(<ModulesView />);
    await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
    await waitFor(async () => expect(JSON.parse((await repository.getSetting("modules.last-opened"))!)).toEqual({ moduleId: modulePackage.moduleId, revision: 2 }));
    await repository.deleteModule(modulePackage.moduleId);
  });

  it("prioritizes the pending room package over the last opened package without activating it", async () => {
    const repository = await getRepository();
    const remembered = { ...createModulePackageWithEntities(), moduleId: "module_entry_remembered" };
    const pending = { ...remembered, moduleId: "module_entry_pending", metadata: { ...remembered.metadata, title: "待用于房间" } };
    for (const item of [remembered, pending]) await repository.saveModule({ package: item, sourceText: "保存原文" });
    await repository.setSetting("modules.last-opened", JSON.stringify({ moduleId: remembered.moduleId, revision: 1 }));
    useAppStore.setState({ modules: [remembered, pending], pendingRoomModule: { moduleId: pending.moduleId, revision: 1, title: pending.metadata.title } });
    const submit = vi.fn();
    render(<ModulesView session={{ isHost: true, submit } as unknown as RoomSession} />);
    await screen.findByLabelText(`${pending.metadata.title}模组内容浏览`);
    expect(screen.queryByLabelText("新房间模组交接")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    for (const item of [remembered, pending]) await repository.deleteModule(item.moduleId);
  });

  it("keeps new source input when a saved package becomes available while preparing", async () => {
    const repository = await getRepository();
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "正在准备的新原文" } });
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "module_entry_source" };
    await repository.saveModule({ package: modulePackage, sourceText: "旧原文" });
    act(() => useAppStore.setState({ modules: [modulePackage] }));
    expect(screen.getByText("导入与解析模组")).toBeTruthy();
    expect(screen.queryByLabelText(`${modulePackage.metadata.title}模组内容浏览`)).toBeNull();
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("正在准备的新原文");
    await repository.deleteModule(modulePackage.moduleId);
  });
});

describe("ModulesView browser import", () => {
  it("drops a Markdown source into the same preparation flow without starting AI", async () => {
    const parse = mockSuccessfulBrowserParse(createModulePackage());
    render(<ModulesView />);
    const area = screen.getByRole("region", { name: "模组原文拖入区" });
    const bytes = new TextEncoder().encode("剧场的钟声");
    const file = browserSourceFile("剧场.MARKDOWN", bytes);
    const dataTransfer = { types: ["Files"], files: [file] };

    expect(fireEvent.dragEnter(area, { dataTransfer })).toBe(false);
    expect(screen.getByText("松开即可放入模组原文")).not.toBeNull();
    expect(fireEvent.drop(area, { dataTransfer })).toBe(false);
    expect((await screen.findByRole("status", { name: "原文已放入" })).textContent).toContain("剧场.MARKDOWN");
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("剧场的钟声");
    expect(screen.queryByText("松开即可放入模组原文")).toBeNull();
    expect(parse).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByLabelText("未保存的解析草稿");
    expect(parse).toHaveBeenCalledOnce();
    expect(JSON.parse(String(parse.mock.calls[0]?.[1]?.body))).toMatchObject({
      sourceName: "剧场.MARKDOWN", sourceFile: { name: "剧场.MARKDOWN", dataBase64: btoa(String.fromCharCode(...bytes)) },
    });
  });

  it.each(["drop", "picker"])("decodes GB18030 without changing the original bytes sent by %s", async (route) => {
    const parse = mockSuccessfulBrowserParse(createModulePackage());
    render(<ModulesView />);
    const bytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
    const file = browserSourceFile("module.txt", bytes);
    if (route === "drop") {
      fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files: [file] } });
    } else {
      fireEvent.change(screen.getByLabelText("选择原始模组文本"), { target: { files: [file] } });
    }
    await screen.findByRole("status", { name: "原文已放入" });
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("中文");
    expect(new ModuleDraftStorage().getActive()?.stagedSource?.rawText).toBe("中文");
    expect(parse).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: "开始整理模组" }));
    await screen.findByLabelText("未保存的解析草稿");
    const request = JSON.parse(String(parse.mock.calls[0]?.[1]?.body));
    expect(request).not.toHaveProperty("sourceText");
    expect(request.sourceFile).toMatchObject({ name: "module.txt", byteLength: 4, dataBase64: "1tDOxA==" });
  });

  it.each([
    ["UTF-8 BOM", [0xef, 0xbb, 0xbf, 0xe4, 0xb8, 0xad], "中"],
    ["UTF-16LE BOM", [0xff, 0xfe, 0x2d, 0x4e, 0x3d, 0xd8, 0, 0xde], "中😀"],
    ["UTF-16BE BOM", [0xfe, 0xff, 0x4e, 0x2d, 0xd8, 0x3d, 0xde, 0], "中😀"],
    ["UTF-16LE with one aligned ASCII unit", [0x2d, 0x4e, 0x3d, 0xd8, 0, 0xde, 0x41, 0], "中😀A"],
    ["UTF-16BE with one aligned ASCII unit", [0x4e, 0x2d, 0xd8, 0x3d, 0xde, 0, 0, 0x41], "中😀A"],
  ] as const)("previews %s and sends the decoded text if edited", async (_encoding, rawBytes, expected) => {
    const parse = mockSuccessfulBrowserParse(createModulePackage());
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("选择原始模组文本"), {
      target: { files: [browserSourceFile("encoded.md", Uint8Array.from(rawBytes))] },
    });
    await screen.findByRole("status", { name: "原文已放入" });
    const source = screen.getByLabelText<HTMLTextAreaElement>("粘贴原始模组文本");
    expect(source.value).toBe(expected);
    fireEvent.change(source, { target: { value: `${source.value}（已编辑）` } });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: "开始整理模组" }));
    await screen.findByLabelText("未保存的解析草稿");
    const request = JSON.parse(String(parse.mock.calls[0]?.[1]?.body));
    expect(request.sourceText).toBe(`${expected}（已编辑）`);
    expect(request).not.toHaveProperty("sourceFile");
  });

  it.each(["drop", "picker"])("rejects invalid source files through %s and preserves pasted text", async (route) => {
    render(<ModulesView />);
    const source = screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "必须保留的原文" } });
    const file = new File(["script"], "scenario.exe");
    if (route === "drop") {
      fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files: [file] } });
    } else {
      fireEvent.change(screen.getByLabelText("选择原始模组文本"), { target: { files: [file] } });
    }
    const alert = await screen.findByRole("alert");
    expect(alert.firstElementChild?.textContent).toContain("仅支持 TXT");
    expect(alert.querySelector("details")).toBeNull();
    expect(source.value).toBe("必须保留的原文");
  });

  it.each([
    { label: "multiple files", files: [new File(["a"], "a.txt"), new File(["b"], "b.txt")], message: "一次只能放入一个" },
    { label: "empty file", files: [new File([], "empty.pdf")], message: "文件为空或超过 200 MiB" },
    { label: "oversize PDF", files: [Object.defineProperty(new File(["pdf"], "large.pdf"), "size", { value: 201 * 1024 * 1024 })], message: "文件为空或超过 200 MiB" },
    { label: "oversize document", files: [Object.defineProperty(new File(["zip"], "large.zip"), "size", { value: 101 * 1024 * 1024 })], message: "文件为空或超过 100 MiB" },
  ])("rejects $label without replacing the source", async ({ files, message }) => {
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "原文保留" } });
    fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files } });
    const alert = await screen.findByRole("alert");
    expect(alert.firstElementChild?.textContent).toContain(message);
    expect(alert.querySelector("details")).toBeNull();
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("原文保留");
  });

  it("accepts a dropped PDF and keeps the PDF preview controls available", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    render(<ModulesView />);
    const file = new File(["pdf placeholder"], "keeper-drop.pdf", { type: "application/pdf" });
    fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files: [file] } });
    await screen.findByText(/已选择：keeper-drop.pdf/);
    fireEvent.click(screen.getByText("高级设置与测试工具"));
    expect(screen.getByLabelText("视觉检查页")).not.toBeNull();
    expect(screen.getByText("手选视觉页（最多 4 页）")).not.toBeNull();
    expect(screen.getByText(/PDF 会逐页提取文字/).textContent).toContain("所有低文本页都会自动尝试视觉识别");
    expect(screen.getByText(/PDF 会逐页提取文字/).textContent).toContain("网页解析 PDF 需要 Codex");
    expect(screen.getByText(/复用本机 Codex 登录/).textContent).toContain("整理所需的正文和页图会送到 OpenAI 云端");
    expect(screen.queryByText(/前 4 个低文本页|长边 1600px/)).toBeNull();
  });

  it("rejects dropped folders and keeps existing text when a text file cannot be read", async () => {
    render(<ModulesView />);
    const area = screen.getByRole("region", { name: "模组原文拖入区" });
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "当前原文" } });
    fireEvent.drop(area, { dataTransfer: { types: ["Files"], files: [], items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) }] } });
    expect((await screen.findByRole("alert")).textContent).toContain("不能放入文件夹");
    const file = new File(["text"], "unreadable.md");
    Object.defineProperty(file, "arrayBuffer", { value: async () => { throw new Error("文件读取失败"); } });
    fireEvent.drop(area, { dataTransfer: { types: ["Files"], files: [file] } });
    expect((await screen.findByRole("alert")).textContent).toContain("文件读取失败");
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("当前原文");
    expect(screen.queryByRole("status", { name: "原文已放入" })).toBeNull();
  });

  it("prevents file navigation outside the source area and leaves text drops alone", () => {
    render(<ModulesView />);
    expect(fireEvent.dragOver(document.body, { dataTransfer: { types: ["Files"] } })).toBe(false);
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ["Files"], files: [new File(["a"], "a.txt")] } })).toBe(false);
    expect(fireEvent.drop(document.body, { dataTransfer: { types: ["text/plain"], files: [] } })).toBe(true);
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps the original source while parsing when another file is dropped", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    let complete: ((response: Response) => void) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((resolve) => { complete = resolve; }));
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "正在整理的原文" } });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByRole("button", { name: "停止解析" });
    fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files: [new File(["new"], "new.pdf")] } });
    expect((await screen.findByRole("alert")).textContent).toContain("请等当前操作完成");
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("正在整理的原文");
    expect((screen.getByRole("button", { name: "导入模组原文" }) as HTMLButtonElement).disabled).toBe(true);
    complete?.(new Response(`${JSON.stringify({ type: "result", module: createModulePackage() })}\n`, { status: 200 }));
    await screen.findByLabelText("未保存的解析草稿");
  });

  it("stages a dropped source without discarding an unsaved draft", async () => {
    mockSuccessfulBrowserParse(createModulePackage());
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "未保存草稿的原文" } });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByLabelText("未保存的解析草稿");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: /重新上传原文提取新版本/ }));
    fireEvent.drop(screen.getByRole("region", { name: "模组原文拖入区" }), { dataTransfer: { types: ["Files"], files: [new File(["new"], "new.pdf")] } });
    await screen.findByRole("status", { name: "原文已放入" });
    expect(confirm).not.toHaveBeenCalled();
    expect(new ModuleDraftStorage().getActive()?.lastValidPackage?.metadata.title).toBe(createModulePackage().metadata.title);
    fireEvent.click(screen.getByRole("button", { name: "返回备团台" }));
    expect(screen.getByLabelText("未保存的解析草稿")).not.toBeNull();
    expect(new ModuleDraftStorage().getActive()).toMatchObject({
      draftSourceText: "经本地安全桥整理的模组原文", sourcePending: true,
      stagedSource: { rawText: "", fileName: "new.pdf", mode: "reference" },
      reExtractionTarget: { moduleId: createModulePackage().moduleId, baseRevision: 1 },
    });
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    expect(screen.getByLabelText("粘贴原始模组文本")).toHaveValue("");
    expect(screen.getByLabelText(/生成开场、人物扮演/)).toBeChecked();
    expect(new ModuleDraftStorage().getActive()?.stagedSource?.fileName).toBe("new.pdf");
  });

  it.each(["during-import", "after-import"])("adds keeper reference %s without re-parsing or replacing the base material", async (route) => {
    const modulePackage = createModulePackageWithEntities();
    modulePackage.scenes = [{ ...miniModule.scenes[0]!, clueIds: [], npcIds: modulePackage.npcs.map((npc) => npc.id), locationIds: modulePackage.locations.map((location) => location.id) }];
    modulePackage.sourceDocuments = [{ id: "source-original", name: "原文", mediaType: "text/plain" }];
    const note = { title: "这一切为什么发生", text: "剧院仪式困住了乐团，调查员需要找到曲目单。", kind: "source", sources: [{ sourceId: "source-original", excerpt: "经本地安全桥整理的模组原文" }] };
    const response = {
      type: "result", result: { guide: { truth: note.text, hook: "接受委托", clueTrail: [], timeline: [], endings: [], pacing: "",
        preparation: { truth: note, hook: { ...note, title: "如何介入" }, essentials: [{ ...note, title: "先记住真相" }], playerBriefing: { ...note, title: "玩家背景" }, timeline: [], endings: [], cast: modulePackage.npcs.map((npc) => ({ npcId: npc.id, notes: [note] })),
          scenes: modulePackage.scenes.map((scene) => ({ sceneId: scene.id, purpose: note, openingDraft: "门内传来唱针声。", actions: [], exits: [], pitfalls: [] })),
        },
      } },
    };
    const fetchMock = mockSuccessfulBrowserParse(modulePackage).mockImplementation(async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      const digest = JSON.parse(request.digest);
      const reply = (guide: unknown) => new Response(`${JSON.stringify({ protocol_version: "1.0", request_id: request.id, type: "result", result: { guide } })}\n`, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
      if (digest.workflowStage === "extract") return reply({ facts: [{ id: "fact-truth", category: "truth", sceneIds: [], note }] });
      if (digest.workflowStage === "plan") return reply({ scenes: modulePackage.scenes.map((scene) => ({ sceneId: scene.id, factIds: ["fact-truth"], purpose: "调查剧院", alternativeRoutes: note })) });
      if (digest.workflowStage === "review") return reply({ checks: [{ factId: "fact-truth", verdict: "covered", reason: "已核对" }], findings: [] });
      if (digest.preparationScope !== "scene-publications") return reply(response.result.guide);
      const supplementary = { ...response.result.guide, preparation: { ...response.result.guide.preparation, scenes: response.result.guide.preparation.scenes.map((scene) => ({ ...scene, openingDraft: "不应替换已有开场", publicEntities: [
        { kind: "npc", entityId: "npc-hana", name: "花小路", text: "正在寻找同伴的剧场演员。", when: note },
        { kind: "location", entityId: "location-theater", name: "观止剧场", text: "门内传来唱针声的剧院。", when: note },
      ] })) } };
      return new Response(`${JSON.stringify({ protocol_version: "1.0", request_id: request.id, type: "result", result: { guide: supplementary } })}\n`, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
    });
    render(<ModulesView />);
    if (route === "after-import") {
      fireEvent.click(screen.getByText("高级选项"));
      fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    }
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "原始输入" } });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    if (route === "after-import") {
      const upgrade = await screen.findByRole("button", { name: "补全初次主持引导" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText("第一次带这个模组")).toBeTruthy();
      fireEvent.click(upgrade);
    }
    await screen.findByRole("button", { name: "每一幕怎么带" }, { timeout: 5_000 });
    const reader = screen.getByLabelText("第一次带这个模组");
    expect(within(reader).getByRole("button", { name: "每一幕怎么带" })).toBeTruthy();
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(JSON.parse(second.digest).sources[0].text).toBe("经本地安全桥整理的模组原文");
    expect(useAppStore.getState().modules).toHaveLength(0);
    await waitFor(async () => expect((await (await getRepository()).getModuleDraft("active-module-editor"))?.package.keeperGuide?.preparation?.truth.text).toBe(note.text));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5), { timeout: 5_000 });
    expect(fetchMock.mock.calls.slice(1).map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).digest).workflowStage)).toEqual(["extract", "plan", "draft", "draft"]);
    expect(fetchMock.mock.calls.some(([, init]) => JSON.parse(JSON.parse(String(init?.body)).digest ?? "{}").preparationScope === "scene-publications")).toBe(true);
    await waitFor(async () => {
      const scene = (await (await getRepository()).getModuleDraft("active-module-editor"))?.package.keeperGuide?.preparation?.scenes[0];
      expect(scene?.publicEntities).toHaveLength(2);
      expect(scene?.openingDraft).toBe("门内传来唱针声。");
      expect((await (await getRepository()).getModuleDraft("active-module-editor"))?.package.keeperGuide?.workflow?.stage).toBe("complete");
    });
    const prepared = (await (await getRepository()).getModuleDraft("active-module-editor"))!.package;
    expect(prepared.scenes).toEqual(modulePackage.scenes);
    expect(prepared.npcs).toEqual(modulePackage.npcs);
    expect(prepared.locations).toEqual(modulePackage.locations);
    expect(prepared.clues).toEqual(modulePackage.clues);
    expect(prepared.keeperGuide?.workflow?.audit).toBeUndefined();
  });

  it("keeps the extracted module recoverable when guide generation fails", async () => {
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "module-guide-failure" };
    mockSuccessfulBrowserParse(modulePackage).mockImplementationOnce(async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ protocol_version: "1.0", request_id: request.id, type: "error", error: { code: "LOCAL_AI_FAILED", message: "provider unavailable" } }) + "\n", { status: 200 });
    });
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "要保留的输入" } });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByText(/资料已保留，主持引导未完成/);
    expect((await (await getRepository()).getModuleDraft("active-module-editor"))?.package.moduleId).toBe(modulePackage.moduleId);
    expect((screen.getByRole("button", { name: "确认并保存备团资料" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps real AI disabled on a bridge-less player page while preserving import and mock UI work", async () => {
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "只用于检查玩家页边界的模组原文" },
    });

    expect(screen.getByRole("status", { name: "当前页面不能运行真实模组整理" }).textContent).toContain("没有本地安全桥");
    expect((screen.getByRole("button", { name: "当前页面不能运行真实整理" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "导入已整理的模组包" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByText("高级设置与测试工具"));
    fireEvent.click(screen.getByRole("button", { name: "使用模拟结果测试流程" }));
    expect((await screen.findByLabelText("模拟解析草稿")).textContent).toContain("模拟结果 · 未调用 Codex 或 DeepSeek");
  });

  it("guides a parsed draft through review before it enters the module library", async () => {
    const parse = mockSuccessfulBrowserParse(createModulePackageWithEntities());
    render(<ModulesView />);

    expect(screen.getByText("导入与解析模组")).toBeTruthy();
    expect(screen.getByRole("note", { name: "本次模组整理使用的 AI" }).textContent).toContain("本机登录的 Codex");
    expect(screen.getByRole("note", { name: "本次模组整理使用的 AI" }).textContent).toContain("只有点击按钮才会开始远端模型调用");
    expect(screen.getByRole("button", { name: "导入模组原文" })).not.toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();

    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "旧剧场里传来钟声。调查员需要寻找失踪的演员。" },
    });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByLabelText(/启用 AI 疑难决断/));

    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const unsavedDraft = await screen.findByLabelText("未保存的解析草稿");
    expect(await within(unsavedDraft).findByText("AI 已整理完成 · 等你确认")).not.toBeNull();
    expect(parse).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(parse.mock.calls[0]?.[1]?.body)).enableAiAdjudication).toBe(false);
    expect(screen.getByLabelText("第一次带这个模组")).toBeTruthy();
    expect(screen.queryByLabelText("粘贴原始模组文本")).toBeNull();
    expect(within(unsavedDraft).getByRole("button", { name: "确认并保存备团资料" })).not.toBeNull();
    expect(useAppStore.getState().modules).toHaveLength(0);
    expect(screen.getByText("KP 备团台")).toBeTruthy();

    fireEvent.click(within(unsavedDraft).getByRole("button", { name: "确认并保存备团资料" }));

    await screen.findByLabelText("模组已保存");
    expect(useAppStore.getState().modules).toHaveLength(1);
    expect(screen.queryByLabelText("模组原文拖入区")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /以此模组开团/ }).disabled).toBe(false);
    const savedModuleId = useAppStore.getState().modules[0]?.moduleId;
    if (savedModuleId) await (await getRepository()).deleteModule(savedModuleId);
  });

  it("recovers a parsed draft after a full remount without treating it as a saved module", async () => {
    const modulePackage = createModulePackageWithEntities();
    mockSuccessfulBrowserParse(modulePackage);
    const first = render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "刷新前尚未确认的模组正文" },
    });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByLabelText("未保存的解析草稿");

    await waitFor(async () => {
      expect((await (await getRepository()).getModuleDraft("active-module-editor"))?.package.metadata.title)
        .toBe(modulePackage.metadata.title);
    }, { timeout: 2_000 });
    expect(useAppStore.getState().modules).toHaveLength(0);

    first.unmount();
    render(<ModulesView />);
    const restored = await screen.findByLabelText("未保存的解析草稿");
    expect(new ModuleDraftStorage().getActive()?.lastValidPackage?.moduleId).toBe(modulePackage.moduleId);
    expect(useAppStore.getState().modules).toHaveLength(0);

    fireEvent.click(within(restored).getByRole("button", { name: "确认并保存备团资料" }));
    await screen.findByLabelText("模组已保存");
    expect(useAppStore.getState().modules).toHaveLength(1);
    expect((await (await getRepository()).getModuleDraft("active-module-editor"))?.package.moduleId).toBe(modulePackage.moduleId);
    const savedModuleId = useAppStore.getState().modules[0]?.moduleId;
    if (savedModuleId) await (await getRepository()).deleteModule(savedModuleId);
  });

  it("can discard a recovered draft without adding it to the formal library", async () => {
    const repository = await getRepository();
    const modulePackage = createModulePackageWithEntities();
    await repository.saveModuleDraft({
      draftId: "active-module-editor",
      package: modulePackage,
      sourceText: "仅用于恢复的正文",
      sourceName: "recovery.md",
      warnings: [],
      updatedAt: "2026-08-30T00:00:00.000Z",
    });
    const first = render(<ModulesView />);
    const recovery = await screen.findByLabelText("可恢复的模组草稿");

    fireEvent.click(within(recovery).getByRole("button", { name: "放弃这份草稿" }));

    await waitFor(() => expect(screen.queryByLabelText("可恢复的模组草稿")).toBeNull());
    expect(await repository.getModuleDraft("active-module-editor")).toBeUndefined();
    expect(useAppStore.getState().modules).toHaveLength(0);
    first.unmount();
    render(<ModulesView />);
    await waitFor(() => expect(screen.queryByLabelText("可恢复的模组草稿")).toBeNull());
  });

  it("does not resurrect an old recovery point when its slow write finishes after a formal save", async () => {
    const repository = await getRepository();
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "module-slow-checkpoint" };
    const saveCheckpoint = repository.saveModuleDraft.bind(repository);
    let releaseCheckpoint!: () => void;
    const heldCheckpoint = new Promise<void>((resolve) => { releaseCheckpoint = resolve; });
    const checkpointSpy = vi.spyOn(repository, "saveModuleDraft")
      .mockImplementationOnce(saveCheckpoint)
      .mockImplementationOnce(saveCheckpoint)
      .mockImplementationOnce(async (value) => { await heldCheckpoint; await saveCheckpoint(value); });
    const formalSave = vi.spyOn(repository, "saveModule");
    mockSuccessfulBrowserParse(modulePackage).mockRejectedValue(new Error("provider unavailable"));
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "需要保留的原文" } });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByText(/资料已保留，主持引导未完成/);
    await waitFor(() => expect(checkpointSpy).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "确认并保存备团资料" }));
    await waitFor(() => expect(formalSave).toHaveBeenCalledOnce());
    await act(async () => { releaseCheckpoint(); await heldCheckpoint; });
    await screen.findByLabelText("模组已保存");
    expect(await repository.getModuleDraft("active-module-editor")).toBeUndefined();
    expect((await repository.getModule(modulePackage.moduleId))?.sourceText).toBe("经本地安全桥整理的模组原文");
    await repository.deleteModule(modulePackage.moduleId);
  });

  it("suspends a parsed workspace when the keeper opens saved material", async () => {
    const repository = await getRepository();
    const savedModule = {
      ...createModulePackageWithEntities(),
      moduleId: "module_saved_after_recovery_replace_01",
      metadata: {
        ...createModulePackageWithEntities().metadata,
        title: "正式保存的剧场模组",
      },
    };
    const parsedModule = {
      ...createModulePackageWithEntities(),
      moduleId: "module_unsaved_recovery_replace_01",
      metadata: {
        ...createModulePackageWithEntities().metadata,
        title: "准备放弃的解析草稿",
      },
    };
    await repository.saveModule({ package: savedModule, sourceText: "正式原文" });
    useAppStore.setState({ modules: [savedModule] });
    mockSuccessfulBrowserParse(parsedModule);
    const first = render(<ModulesView />);
    await screen.findByLabelText("正式保存的剧场模组模组内容浏览");

    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "这份草稿稍后会被明确放弃" },
    });
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    await screen.findByLabelText("未保存的解析草稿");
    await waitFor(async () => {
      expect((await repository.getModuleDraft("active-module-editor"))?.package.moduleId)
        .toBe(parsedModule.moduleId);
    });

    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(screen.getByLabelText("已保存模组：正式保存的剧场模组"))
      .getByRole("button", { name: "查看资料" }));

    await screen.findByLabelText("正式保存的剧场模组模组内容浏览");
    expect((await repository.getModuleDraft("active-module-editor"))?.package.moduleId).toBe(parsedModule.moduleId);
    first.unmount();
    render(<ModulesView />);
    await screen.findByLabelText("已挂起的模组工作区");
    fireEvent.click(screen.getByRole("button", { name: /继续草稿：准备放弃的解析草稿/ }));
    await screen.findByLabelText("未保存的解析草稿");
    await repository.deleteModule(savedModule.moduleId);
  });

  it("keeps ZIP image attachments in a reviewable import queue instead of claiming backgrounds exist", async () => {
    const modulePackage = createModulePackageWithEntities();
    mockSuccessfulBrowserParse(modulePackage, {
      warnings: ["Archive includes 2 validated static image attachment(s); attachment bytes were not sent to the text extractor."],
      sourceAttachments: [
        { kind: "image", sha256: "a".repeat(64), mediaType: "image/png", byteLength: 1234, width: 1200, height: 800 },
        { kind: "image", sha256: "b".repeat(64), mediaType: "image/jpeg", byteLength: 2345, width: 900, height: 1200 },
      ],
    });
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "带两张配图的模组正文" },
    });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const reminders = await screen.findByLabelText("解析提醒");
    expect(reminders.textContent).toContain("检测到 2 张安全图片");
    expect(reminders.textContent).toContain("尚未进入模组资源库");
    expect(reminders.textContent).toContain("下方预览");
    expect(reminders.textContent).not.toContain("Archive includes");
    expect(screen.getByLabelText("源 ZIP 图片素材").textContent).toContain("不会设成背景，也不会发给玩家");

    await waitFor(() => expect((screen.getByRole("button", { name: "确认并保存备团资料" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "确认并保存备团资料" }));
    await screen.findByLabelText("模组已保存");
    const saved = useAppStore.getState().modules[0];
    expect(saved?.extensions["org.coc-room.source-attachments.v1"]).toMatchObject({
      status: "detected_not_imported",
      items: [{ sha256: "a".repeat(64) }, { sha256: "b".repeat(64) }],
    });
    if (saved) await (await getRepository()).deleteModule(saved.moduleId);
  });

  it("does not claim packaged boards were copied into a room when importing a cocmod", async () => {
    const modulePackage = {
      ...createModulePackageWithEntities(),
      moduleId: "module_packaged_board_truth_01",
      metadata: {
        ...createModulePackageWithEntities().metadata,
        title: "带预设地图的模组",
      },
    };
    const board: BoardV1 = {
      schemaVersion: 1,
      boardId: "packaged-board",
      revision: 1,
      kind: "map",
      name: "旧宅平面图",
      description: "",
      audience: { kind: "room" },
      logicalSize: { width: 1600, height: 900 },
      archived: false,
      items: [],
      edges: [],
      extensions: {},
    };
    await (await getRepository()).deleteModule(modulePackage.moduleId);
    const bytes = await createCocmodPackage(modulePackage, { boards: [{ id: board.boardId, value: board }] });
    const fileBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(fileBuffer).set(bytes);
    const file = new File([fileBuffer], "module-with-board.cocmod", { type: "application/zip" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => fileBuffer,
    });
    const view = render(<ModulesView />);
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]');
    if (!input) throw new Error("module package input was not rendered");

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      const visibleError = view.container.querySelector(".text-red-300")?.textContent;
      if (visibleError) throw new Error(`cocmod import failed: ${visibleError}`);
      expect(useAppStore.getState().modules.some((item) => item.moduleId === modulePackage.moduleId)).toBe(true);
    });
    const reminders = await screen.findByLabelText("模组处理提醒");
    expect(reminders.textContent).toContain("已保存在这份备团资料中");
    expect(reminders.textContent).toContain("启用模组时不会自动复制到房间或公开");
    expect(reminders.textContent).toContain("再次导出时会原样保留");
    expect(reminders.textContent).not.toContain("已一并导入");
    await (await getRepository()).deleteModule(modulePackage.moduleId);
  });

  it("keeps a simulated draft visibly labeled while letting it be saved to the library", async () => {
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "需要先校对的模组正文" },
    });
    fireEvent.click(screen.getByText("高级设置与测试工具"));
    fireEvent.click(screen.getByRole("button", { name: "使用模拟结果测试流程" }));
    const draftNotice = await screen.findByLabelText("模拟解析草稿");
    expect(within(draftNotice).getByText("模拟结果 · 未调用 Codex 或 DeepSeek")).not.toBeNull();
    expect(within(draftNotice).getByText(/可以直接保存使用/)).not.toBeNull();
    const saveButton = within(draftNotice).getByRole("button", { name: "保存修改" }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    fireEvent.click(screen.getByRole("button", { name: /重新上传原文提取新版本/ }));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "第二份模拟原文" } });
    fireEvent.click(screen.getByText("高级设置与测试工具"));
    fireEvent.click(screen.getByRole("button", { name: "使用模拟结果测试流程" }));

    await screen.findByLabelText("待采用的新解析结果");
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "保留当前审校草稿" }));
    expect(new ModuleDraftStorage().getActive()).toMatchObject({
      stagedSource: { rawText: "需要先校对的模组正文" }, sourcePending: false,
      reparseCandidate: null,
    });
    expect(new ModuleDraftStorage().getActive()?.reExtractionTarget).toBeUndefined();
    expect(within(screen.getByLabelText("模拟解析草稿")).getByText("模拟结果 · 未调用 Codex 或 DeepSeek")).not.toBeNull();
    expect(screen.queryByLabelText("模组已保存")).toBeNull();
    expect(useAppStore.getState().modules).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await screen.findByLabelText("模组已保存");
    expect(useAppStore.getState().modules).toHaveLength(1);
    const savedModuleId = useAppStore.getState().modules[0]?.moduleId;
    if (savedModuleId) await (await getRepository()).deleteModule(savedModuleId);
  });

  it("suspends a draft during main navigation and still guards browser close", async () => {
    mockSuccessfulBrowserParse(createModulePackageWithEntities());
    useAppStore.setState({ activeView: "modules" });
    render(<ModulesView />);
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "离开页面前必须保存的模组正文" },
    });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const unsavedDraft = await screen.findByLabelText("未保存的解析草稿");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    useAppStore.getState().setActiveView("lobby");

    expect(confirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeView).toBe("lobby");
    expect(await within(unsavedDraft).findByText("AI 已整理完成 · 等你确认")).not.toBeNull();

    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);

    fireEvent.click(within(unsavedDraft).getByRole("button", { name: "确认并保存备团资料" }));
    await screen.findByLabelText("模组已保存");

    await waitFor(() => {
      const savedBeforeUnload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(savedBeforeUnload);
      expect(savedBeforeUnload.defaultPrevented).toBe(false);
    });

    confirm.mockClear();
    useAppStore.getState().setActiveView("lobby");
    expect(confirm).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeView).toBe("lobby");
    const cleanBeforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanBeforeUnload);
    expect(cleanBeforeUnload.defaultPrevented).toBe(false);

    const savedModuleId = useAppStore.getState().modules[0]?.moduleId;
    if (savedModuleId) await (await getRepository()).deleteModule(savedModuleId);
  });

  it("carries a reviewed module into a new-room setup without claiming it is already active", async () => {
    const modulePackage = createModulePackageWithEntities();
    useAppStore.setState({ activeView: "modules", modules: [modulePackage] });
    render(<ModulesView />);

    fireEvent.click(await screen.findByRole("button", { name: /以此模组开团/ }));

    expect(useAppStore.getState().activeView).toBe("lobby");
    expect(useAppStore.getState().pendingRoomModule).toEqual({
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      title: modulePackage.metadata.title,
      initialGameRole: "keeper",
    });
  });

  it("does not offer a second confirmation for an old lobby selection", async () => {
    const modulePackage = createModulePackageWithEntities();
    const submit = vi.fn(async () => undefined);
    const session = { isHost: true, submit } as unknown as RoomSession;
    useAppStore.setState({
      activeView: "modules",
      modules: [modulePackage],
      currentRoom: createRoom("host"),
      pendingRoomModule: {
        moduleId: modulePackage.moduleId,
        revision: modulePackage.revision,
        title: modulePackage.metadata.title,
      },
    });
    render(<ModulesView session={session} />);

    await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
    expect(screen.queryByLabelText("新房间模组交接")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认使用并进入现场" })).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it("shows a bridge failure inside the parsing step", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("connection refused"));
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "待解析的模组正文" },
    });

    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const parserPanel = screen.getByLabelText("模组解析步骤");
    const alert = await within(parserPanel).findByRole("alert");
    expect(alert.textContent).toContain("原文和已选页没有丢失");
    expect(alert.textContent).toContain("无法连接本地 AI 桥");
    expect(within(alert).getByRole("button", { name: "重试整理" })).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "改用 DeepSeek" })).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "打开 AI 设置" })).toBeTruthy();
    expect((within(alert).getByText("查看失败原因").closest("details") as HTMLDetailsElement).open).toBe(false);
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("待解析的模组正文");
    expect(screen.queryByLabelText("未保存的解析草稿")).toBeNull();
  });

  it("switches provider after a text parse failure without clearing the prepared source", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("connection refused"));
    render(<ModulesView />);
    const source = screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "必须留在页面里的调查模组原文" } });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const alert = await screen.findByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "改用 DeepSeek" }));

    await waitFor(() => expect(useAppStore.getState().parserProvider).toBe("deepseek"));
    expect(source.value).toBe("必须留在页面里的调查模组原文");
    expect((await screen.findByRole("status")).textContent).toContain("原文和已选页仍保留");
    expect(screen.getByText(/当前解析服务：/).textContent).toContain("DeepSeek API");
    await (await getRepository()).setSetting("moduleParserProvider", "codex");
  });

  it("restores an uploaded PDF and selected visual pages after opening AI settings", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    const bytes = new TextEncoder().encode("bounded-pdf-placeholder");
    const file = new File([bytes], "keeper-pages.pdf", { type: "application/pdf" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    const pages = [2, 4].map((pageNumber) => ({
      pageNumber,
      mediaType: "image/png" as const,
      sha256: String(pageNumber).repeat(64),
      byteLength: 8,
      width: 10,
      height: 20,
      dataBase64: "iVBORw0KGgo=",
    }));
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(`${JSON.stringify({ type: "result", pages })}\n`, {
        status: 200,
        headers: { "Content-Type": "application/x-ndjson" },
      }))
      .mockRejectedValueOnce(new TypeError("connection refused"));
    const first = render(<ModulesView />);
    const input = first.container.querySelector<HTMLInputElement>('input[aria-label="选择原始模组文本"]');
    if (!input) throw new Error("browser source input was not rendered");
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByText(/已选择：keeper-pages\.pdf/);
    fireEvent.click(screen.getByText("高级设置与测试工具"));
    fireEvent.change(screen.getByLabelText("视觉检查页"), { target: { value: "2, 4" } });
    fireEvent.click(screen.getByRole("button", { name: "预览并选中" }));
    await screen.findByAltText("PDF 第 4 页");
    const pageTwo = screen.getByRole<HTMLInputElement>("checkbox", { name: "选择第 2 页进行视觉识图" });
    const pageFour = screen.getByRole<HTMLInputElement>("checkbox", { name: "选择第 4 页进行视觉识图" });
    const pageInput = screen.getByLabelText<HTMLInputElement>("视觉检查页");
    expect(pageTwo.checked && pageFour.checked).toBe(true);
    fireEvent.click(pageFour);
    expect(pageFour.checked).toBe(false);
    expect(pageInput.value).toBe("2");
    expect(new ModuleDraftStorage().getActive()?.stagedSource?.pdfSelectedPages).toEqual([2]);
    fireEvent.click(pageTwo);
    expect(pageInput.value).toBe("");
    expect(screen.getByText(/PDF 会逐页提取文字/).textContent).toContain("所有低文本页都会自动尝试视觉识别");
    fireEvent.change(pageInput, { target: { value: "4" } });
    expect(pageTwo.checked).toBe(false);
    expect(pageFour.checked).toBe(true);
    act(() => useAppStore.setState({ parserProvider: "deepseek" }));
    expect(pageTwo.disabled && pageFour.disabled).toBe(true);
    expect(pageFour.checked).toBe(true);
    expect(screen.getByText(/DeepSeek 当前仅解析提取文本，不支持 PDF 页面视觉识图/)).toBeTruthy();
    act(() => useAppStore.setState({ parserProvider: "codex" }));
    expect(pageTwo.disabled || pageFour.disabled).toBe(false);
    expect(screen.getByText(/PDF 会逐页提取文字/).textContent).toContain("已手选页面，视觉识别只处理所选页");
    expect(screen.queryByText(/所有低文本页都会自动尝试视觉识别/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const alert = await screen.findByRole("alert");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).pdfVisualPageNumbers).toEqual([4]);
    expect(within(alert).queryByRole("button", { name: "改用 DeepSeek" })).toBeNull();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(within(alert).getByRole("button", { name: "打开 AI 设置" }));
    expect(useAppStore.getState().activeView).toBe("settings");
    expect(confirm).not.toHaveBeenCalled();

    first.unmount();
    useAppStore.getState().setActiveView("modules");
    render(<ModulesView />);

    expect(await screen.findByText(/已选择：keeper-pages\.pdf/)).not.toBeNull();
    expect((screen.getByLabelText("视觉检查页") as HTMLInputElement).value).toBe("4");
    expect(screen.getByAltText("PDF 第 2 页")).not.toBeNull();
    expect(screen.getByAltText("PDF 第 4 页")).not.toBeNull();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "选择第 2 页进行视觉识图" }).checked).toBe(false);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "选择第 4 页进行视觉识图" }).checked).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("原文和已选页没有丢失");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops a browser parse through fetch cancellation without keeping a late draft", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    let fetchSignal: AbortSignal | undefined;
    let abortCount = 0;
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
        fetchSignal?.addEventListener("abort", () => {
          abortCount += 1;
        }, { once: true });
      });
    });
    render(<ModulesView />);
    const source = screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement;
    fireEvent.change(source, { target: { value: "需要较长时间整理、但由 KP 主动停止的模组正文" } });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const stop = await screen.findByRole("button", { name: "停止解析" });
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(fetchSignal?.aborted).toBe(true);
    expect(abortCount).toBe(1);
    resolveFetch?.(new Response(`${JSON.stringify({ type: "result", module: createModulePackage() })}\n`, { status: 200 }));

    const stopped = await screen.findByRole("status");
    expect(stopped.textContent).toContain("已停止本次整理");
    expect(stopped.textContent).toContain("没有生成或保存新草稿");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(source.value).toContain("由 KP 主动停止");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("未保存的解析草稿")).toBeNull();
    expect(screen.queryByLabelText("模组已保存")).toBeNull();
    expect(useAppStore.getState().modules).toHaveLength(0);
  });

  it("does not save or display an empty draft when Codex cannot reach its service", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    const failure = {
      type: "error",
      message: "Codex network remained unavailable: private diagnostic",
      error: { code: "CODEX_NETWORK_UNAVAILABLE", retryable: false },
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(`${JSON.stringify(failure)}\n`, {
      status: 200,
      headers: { "Content-Type": "application/x-ndjson" },
    }));
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "待解析但不应生成空草稿的模组正文" },
    });

    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    const parserPanel = screen.getByLabelText("模组解析步骤");
    const alert = await within(parserPanel).findByRole("alert");
    expect(alert.textContent).toContain("Codex 暂时无法连接服务。请检查网络后重试");
    expect(alert.textContent).toContain("本次没有生成或保存空白模组");
    expect(alert.textContent).not.toContain("private diagnostic");
    expect(screen.queryByLabelText("未保存的解析草稿")).toBeNull();
    expect(screen.queryByLabelText("模组已保存")).toBeNull();
    expect(useAppStore.getState().modules).toHaveLength(0);
  });

  it("accepts a DOCX for the web local bridge without persisting a fake path", async () => {
    const { container } = render(<ModulesView />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="选择原始模组文本"]');
    if (!input) throw new Error("browser source input was not rendered");
    const file = new File(["bounded-docx-placeholder"], "keeper-notes.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    fireEvent.change(input, { target: { files: [file] } });

    expect((await screen.findByText(/已选择：keeper-notes\.docx/)).textContent).toContain("只在本次整理中使用");
    expect(screen.queryByText(/C:\\/)).toBeNull();
  });

  it("imports, selects, and opens a cocmod with browsable locations and NPCs", async () => {
    const modulePackage = createModulePackageWithEntities();
    const { container } = render(<ModulesView />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]');
    if (!input) throw new Error("browser module input was not rendered");

    const content = JSON.stringify(modulePackage);
    const file = new File([content], "preview.cocmod.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => content });
    fireEvent.change(input, { target: { files: [file] } });

    const browser = await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
    const savedModule = screen.getByLabelText(`已保存模组：${modulePackage.metadata.title}`);
    expect(savedModule.getAttribute("aria-current")).toBe("true");
    const savedDirectory = within(savedModule).getByLabelText(`${modulePackage.metadata.title}人物与地点`);
    expect(within(savedDirectory).getByText("观止剧场")).not.toBeNull();
    expect(within(savedDirectory).getByText("花小路")).not.toBeNull();
    expect(screen.getByRole("tab", { name: "阅读备团资料" }).getAttribute("aria-selected")).toBe("true");
    expect(useAppStore.getState().modules).toHaveLength(1);
    expect(useAppStore.getState().modules[0]?.moduleId).toBe(modulePackage.moduleId);

    fireEvent.click(within(browser).getByRole("tab", { name: /^地点\s*1$/ }));
    expect(within(browser).getByText("观止剧场")).not.toBeNull();
    fireEvent.click(within(browser).getByRole("tab", { name: /^NPC\s*1$/ }));
    expect(within(browser).getByText("花小路")).not.toBeNull();
  });

  it("scrolls to a newly opened workbench without jumping on every edit", async () => {
    const previousScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 1; });
    try {
      const modulePackage = createModulePackageWithEntities();
      const { container } = render(<ModulesView />);
      const input = container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]');
      if (!input) throw new Error("browser module input was not rendered");
      const content = JSON.stringify(modulePackage);
      const file = new File([content], "scroll-test.cocmod.json", { type: "application/json" });
      Object.defineProperty(file, "text", { value: async () => content });
      fireEvent.change(input, { target: { files: [file] } });

      await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
      expect(scrollIntoView).toHaveBeenCalled();
      const callsAfterOpen = scrollIntoView.mock.calls.length;
      fireEvent.click(screen.getByRole("tab", { name: "检查并修正" }));
      fireEvent.click(screen.getByRole("button", { name: "基本信息" }));
      fireEvent.change(screen.getByLabelText("模组简介"), { target: { value: "编辑时不应跳动" } });
      expect(scrollIntoView).toHaveBeenCalledTimes(callsAfterOpen);
    } finally {
      if (previousScroll) Object.defineProperty(Element.prototype, "scrollIntoView", previousScroll);
      else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });

  it("upgrades an older import without inheriting source from a different revision", async () => {
    const repository = await getRepository();
    const moduleId = "module_revision_upgrade_01";
    const existing = {
      ...createModulePackage(),
      moduleId,
      revision: 4,
      metadata: {
        ...createModulePackage().metadata,
        title: "旧版模组",
        updatedAt: "2026-08-27T01:00:00.000Z",
      },
    };
    await repository.saveModule({ package: existing, sourceText: "本机保存的原始模组正文" });

    const incoming = {
      ...createModulePackageWithEntities(),
      moduleId,
      revision: 2,
      metadata: {
        ...createModulePackageWithEntities().metadata,
        title: "新版导入内容",
      },
    };
    const { container } = render(<ModulesView />);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]');
    if (!input) throw new Error("browser module input was not rendered");
    const content = JSON.stringify(incoming);
    const file = new File([content], "older-revision.cocmod.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => content });
    fireEvent.change(input, { target: { files: [file] } });

    await screen.findByLabelText(`${incoming.metadata.title}模组内容浏览`);
    const imported = useAppStore.getState().modules.find((item) => item.moduleId === moduleId);
    expect(imported?.revision).toBe(5);
    expect(imported?.locations[0]?.name).toBe("观止剧场");
    expect(imported?.npcs[0]?.name).toBe("花小路");
    const stored = (await repository.listModules()).find((item) => item.package.moduleId === moduleId);
    expect(stored?.sourceText).toBe("");
    expect((await repository.getModule(moduleId, 4))?.sourceText).toBe("本机保存的原始模组正文");

    const newerContent = JSON.stringify({
      ...incoming,
      revision: 12,
      metadata: { ...incoming.metadata, title: "上游高版本内容" },
    });
    const newerFile = new File([newerContent], "newer-revision.cocmod.json", { type: "application/json" });
    Object.defineProperty(newerFile, "text", { value: async () => newerContent });
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    fireEvent.change(screen.getByLabelText("导入模组包文件"), { target: { files: [newerFile] } });

    await screen.findByLabelText("上游高版本内容模组内容浏览");
    expect(useAppStore.getState().modules.find((item) => item.moduleId === moduleId)?.revision).toBe(12);
    expect((await repository.getModule(moduleId, 12))?.sourceText).toBe("");
  });

  it("retains only the matching saved revision source when a source-less cocmod is imported", async () => {
    const repository = await getRepository();
    const moduleId = "module_exact_import_source";
    const exact = { ...createModulePackageWithEntities(), moduleId, revision: 2 };
    const latest = { ...exact, revision: 4, metadata: { ...exact.metadata, title: "其他版本的模组" } };
    await repository.saveModule({ package: exact, sourceText: "第二版对应原文" });
    await repository.saveModule({ package: latest, sourceText: "第四版其他原文" });
    useAppStore.setState({ modules: [latest] });
    const bytes = await createCocmodPackage(exact);
    const { container } = render(<ModulesView />);
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]')!;
    const file = new File([Uint8Array.from(bytes).buffer], "matching.cocmod", { type: "application/zip" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByLabelText(`${exact.metadata.title}模组内容浏览`);
    await waitFor(async () => expect((await repository.getModule(moduleId, 5))?.sourceText).toBe("第二版对应原文"));
    expect((await repository.getModule(moduleId, 2))?.sourceText).toBe("第二版对应原文");
    expect((await repository.getModule(moduleId, 4))?.sourceText).toBe("第四版其他原文");
    await repository.deleteModule(moduleId);
  });

  it("opens, exports, edits, and deletes exact historical revisions without overwriting them", async () => {
    const repository = await getRepository();
    const moduleId = "module_ui_revision_history_01";
    const revisionOne = {
      ...createModulePackageWithEntities(),
      moduleId,
      metadata: {
        ...createModulePackageWithEntities().metadata,
        title: "历史修订",
        updatedAt: "2026-08-25T00:00:00.000Z",
      },
    };
    const revisionTwo = {
      ...revisionOne,
      revision: 2,
      overview: "第二版概览",
      metadata: {
        ...revisionOne.metadata,
        title: "当前修订",
        updatedAt: "2026-08-26T00:00:00.000Z",
      },
    };
    await repository.saveModule({ package: revisionOne, sourceText: "source v1" });
    await repository.saveModule({ package: revisionTwo, sourceText: "source v2" });
    useAppStore.setState({ modules: [revisionTwo] });
    vi.spyOn(window, "confirm").mockReturnValue(true);

    render(<ModulesView />);
    fireEvent.click(await screen.findByText("历史版本、导出与删除"));
    fireEvent.click(await screen.findByLabelText("打开历史修订 v1"));
    await screen.findByLabelText("历史修订模组内容浏览");
    expect(screen.getByText("你正在查看已经保存的备团资料；修改后会保留原来的内容作为历史版本。")).not.toBeNull();

    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    const createObjectUrl = vi.fn((_blob: Blob) => "blob:module-history-test");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    let downloadedName = "";
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
    });
    try {
      fireEvent.click(screen.getByLabelText("导出历史修订 v1"));
      await waitFor(() => expect(createObjectUrl).toHaveBeenCalledTimes(1));
      const exported = createObjectUrl.mock.calls[0]![0];
      expect(exported.type).toBe("application/vnd.coc-room.module+zip");
      expect(downloadedName).toMatch(/-v1\.cocmod$/);
    } finally {
      anchorClick.mockRestore();
      Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreateObjectUrl });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevokeObjectUrl });
    }

    fireEvent.click(screen.getByText("高级数据", { exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑底层 JSON" }));
    const edited = { ...revisionOne, overview: "从历史版本产生的新修订" };
    fireEvent.change(screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。"), {
      target: { value: JSON.stringify(edited) },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));

    await waitFor(async () => {
      expect((await repository.getModule(moduleId))?.package.revision).toBe(3);
    });
    expect((await repository.listModules({ moduleId, latestOnly: false })).map((item) => item.package.revision))
      .toEqual([3, 2, 1]);
    expect((await repository.getModule(moduleId, 1))?.package.overview).toBe("");

    const updatedCard = await screen.findByLabelText("已保存模组：历史修订");
    fireEvent.click(within(updatedCard).getByText("历史版本、导出与删除"));
    await within(updatedCard).findByText("第 3 版 · 最新");
    fireEvent.click(within(updatedCard).getByLabelText("删除历史修订 v1"));
    await waitFor(async () => expect(await repository.getModule(moduleId, 1)).toBeUndefined());
    expect((await repository.listModules({ moduleId, latestOnly: false })).map((item) => item.package.revision))
      .toEqual([3, 2]);

    fireEvent.click(screen.getByLabelText("删除整个模组：历史修订"));
    await waitFor(async () => expect(await repository.getModule(moduleId)).toBeUndefined());
  });
});

describe("ModulesView room publishing controls", () => {
  it("hands a newly reviewed draft straight to the current room without a version-selection detour", async () => {
    mockSuccessfulBrowserParse(createModulePackageWithEntities());
    const submit = vi.fn(async () => undefined);
    const session = { isHost: true, submit } as unknown as RoomSession;
    useAppStore.setState({ currentRoom: createRoom("host") });
    render(<ModulesView session={session} />);

    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "调查员在雨夜来到旧剧场，寻找失踪的演员。" },
    });
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));
    const draftNotice = await screen.findByLabelText("未保存的解析草稿");
    await waitFor(() => expect((within(draftNotice).getByRole("button", { name: "确认并保存备团资料" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(draftNotice).getByRole("button", { name: "确认并保存备团资料" }));

    const saved = await screen.findByLabelText("模组已保存");
    fireEvent.click(within(saved).getByRole("button", { name: /用于本次跑团/ }));

    const modulePackage = useAppStore.getState().modules[0]!;
    await waitFor(() => expect(submit).toHaveBeenCalledWith("module.switch", {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      title: modulePackage.metadata.title,
    }));
    useAppStore.getState().setEvents([createModuleSwitchedEvent(modulePackage)]);
    expect(await screen.findByText("本桌正在使用")).toBeTruthy();

    await (await getRepository()).deleteModule(modulePackage.moduleId);
  });

  it("returns to a V2 room only after the host-confirmed module switch succeeds", async () => {
    const modulePackage = createModulePackageWithEntities();
    let confirmSwitch!: (commandId: string) => void;
    const submit = vi.fn(() => new Promise<string>((resolve) => { confirmSwitch = resolve; }));
    const session = createV2HostSession(submit);
    useAppStore.setState({
      activeView: "modules",
      modules: [modulePackage],
      currentRoom: createV2HostRoom(),
    });
    render(<ModulesView session={session} />);

    fireEvent.click(await screen.findByLabelText(`用于本次跑团并回到现场：${modulePackage.metadata.title}`));

    expect(useAppStore.getState().activeView).toBe("modules");
    expect(submit).toHaveBeenCalledWith({
      type: "module.switched",
      audience: { kind: "room" },
      payload: {
        moduleId: modulePackage.moduleId,
        revision: modulePackage.revision,
        title: modulePackage.metadata.title,
      },
    });

    confirmSwitch("module-switch-command");
    await waitFor(() => expect(useAppStore.getState().activeView).toBe("room"));
  });

  it("has one protected action even for a newer revision opened from the library", async () => {
    const modulePackage = { ...createModulePackageWithEntities(), moduleId: "opened-upgrade", revision: 6 };
    const session = createV2HostSession(vi.fn(), { ...modulePackage, revision: 3 });
    const switchModule = vi.spyOn(session, "switchModule").mockResolvedValue(undefined);
    useAppStore.setState({
      activeView: "modules",
      modules: [modulePackage],
      currentRoom: createV2HostRoom(),
    });
    render(<ModulesView session={session} />);

    const apply = await screen.findByRole("button", { name: /用于本次跑团/ });
    expect(screen.getAllByRole("button", { name: /用于本次跑团|应用到当前房间|切换房间模组版本/ })).toHaveLength(1);
    fireEvent.click(apply);
    await waitFor(() => expect(switchModule).toHaveBeenCalledWith({
      moduleId: modulePackage.moduleId, revision: 6, title: modulePackage.metadata.title,
    }, 3));
  });

  it("keeps the V2 keeper in the module workbench and shows the error when switching fails", async () => {
    const modulePackage = createModulePackageWithEntities();
    const submit = vi.fn().mockRejectedValue(new Error("房间拒绝了这次模组切换"));
    const session = createV2HostSession(submit);
    useAppStore.setState({
      activeView: "modules",
      modules: [modulePackage],
      currentRoom: createV2HostRoom(),
    });
    render(<ModulesView session={session} />);

    fireEvent.click(await screen.findByLabelText(`用于本次跑团并回到现场：${modulePackage.metadata.title}`));

    expect(await screen.findByText("房间拒绝了这次模组切换")).not.toBeNull();
    expect(useAppStore.getState().activeView).toBe("modules");
  });

  it("offers an explicit return to the scene after the saved module is already active", async () => {
    const modulePackage = createModulePackageWithEntities();
    const session = createV2HostSession(vi.fn(), modulePackage);
    useAppStore.setState({
      activeView: "modules",
      modules: [modulePackage],
      currentRoom: createV2HostRoom(),
    });
    render(<ModulesView session={session} />);

    const saved = await screen.findByLabelText("模组已保存");
    fireEvent.click(within(saved).getByRole("button", { name: "回到现场" }));

    expect(useAppStore.getState().activeView).toBe("room");
  });

  it("lets an online host switch modules and publishes only player-visible clue/handout text", async () => {
    const modulePackage = createModulePackageWithPublicContent();
    const submit = vi.fn(async () => undefined);
    const session = { isHost: true, submit } as unknown as RoomSession;
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useAppStore.setState({ modules: [modulePackage], currentRoom: createRoom("host") });
    render(<ModulesView session={session} />);

    fireEvent.click(await screen.findByLabelText(`用于本次跑团：${modulePackage.metadata.title}`));
    await waitFor(() => expect(submit).toHaveBeenCalledWith("module.switch", {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      title: modulePackage.metadata.title,
    }));
    await screen.findByLabelText(`${modulePackage.metadata.title}模组内容浏览`);
    expect(screen.queryByLabelText("公开线索：可公开线索")).toBeNull();
    expect(screen.getByText(/房间当前没有使用你正在查看的这份资料/)).not.toBeNull();

    useAppStore.getState().setEvents([
      createModuleSwitchedEvent(modulePackage),
      createLocationPublishedEvent(modulePackage),
    ]);
    await screen.findByLabelText("房间内容公开");
    fireEvent.change(screen.getByLabelText("公开内容关联地点"), {
      target: { value: "location-public" },
    });

    submit.mockClear();
    fireEvent.click(screen.getByLabelText("公开线索：可公开线索"));
    await waitFor(() => expect(submit).toHaveBeenCalledWith("content.reveal", {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      contentId: "clue-public",
      contentType: "clue",
      title: "可公开线索",
      body: "玩家可见的线索正文",
      locationId: "location-public",
    }));

    submit.mockClear();
    fireEvent.click(screen.getByLabelText("公开手记：玩家手记"));
    await waitFor(() => expect(submit).toHaveBeenCalledWith("content.reveal", {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      contentId: "handout-public",
      contentType: "handout",
      title: "玩家手记",
      body: "玩家可见的手记正文",
      locationId: "location-public",
    }));
  });

  it("disables an empty revealText and never falls back to the keeper description", async () => {
    const modulePackage = createModulePackageWithPublicContent();
    const submit = vi.fn(async () => undefined);
    const session = { isHost: true, submit } as unknown as RoomSession;
    useAppStore.setState({
      modules: [modulePackage],
      currentRoom: createRoom("host"),
      events: [createModuleSwitchedEvent(modulePackage)],
    });
    render(<ModulesView session={session} />);
    await screen.findByLabelText("房间内容公开");

    const button = screen.getByLabelText("公开线索：未公开线索") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("title")).not.toContain("守秘人专用描述，绝不能公开");
    fireEvent.click(button);
    expect(submit).not.toHaveBeenCalled();
  });

  it("updates the existing V2 NPC snapshot without erasing scene presentation or NPC data", async () => {
    const modulePackage = {
      ...createModulePackageWithEntities(),
      npcs: createModulePackageWithEntities().npcs.map((npc) => ({
        ...npc,
        playerDescription: "她把湿伞靠在剧场门边。",
      })),
    };
    const existing: RoomEntityV2 = {
      schemaVersion: 2,
      entityId: "npc-room-hana",
      revision: 4,
      kind: "npc",
      name: "花小路（旧介绍）",
      description: "旧的玩家可见说明",
      artifactIds: ["artifact-hana-portrait"],
      audience: { kind: "room" },
      data: {
        sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "npc", id: "npc-hana" },
        presentedInSceneEntityIds: ["scene-theater"],
        character: { hitPoints: 8, sanity: 42 },
      },
      extensions: { "org.coc-room.npc-stats.v1": { confirmed: true } },
    };
    const submit = vi.fn(async () => "entity-update");
    const session = createV2HostSession(submit, modulePackage, {
      entities: new Map([[existing.entityId, existing]]),
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useAppStore.setState({ modules: [modulePackage], currentRoom: createV2HostRoom() });
    render(<ModulesView session={session} />);

    const publishing = await screen.findByLabelText("地点和人物公开");
    fireEvent.click(within(publishing).getByRole("button", { name: /NPC：花小路/ }));

    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      type: "entity.upserted",
      audience: { kind: "room" },
      payload: {
        entity: expect.objectContaining({
          entityId: existing.entityId,
          revision: 5,
          name: "花小路",
          description: "她把湿伞靠在剧场门边。",
          artifactIds: ["artifact-hana-portrait"],
          data: expect.objectContaining({
            presentedInSceneEntityIds: ["scene-theater"],
            character: { hitPoints: 8, sanity: 42 },
          }),
          extensions: { "org.coc-room.npc-stats.v1": { confirmed: true } },
        }),
      },
    }));
  });

  it("updates one source-matched V2 clue artifact instead of creating duplicate reveals", async () => {
    const modulePackage = createModulePackageWithPublicContent();
    const attachment = {
      schemaVersion: 1 as const,
      assetId: `sha256:${"b".repeat(64)}`,
      mediaType: "image/webp",
      byteLength: 1_024,
      width: 640,
      height: 360,
    };
    const existing: RoomArtifactV2 = {
      schemaVersion: 2,
      artifactId: "artifact-public-clue",
      revision: 3,
      kind: "clue",
      title: "旧线索标题",
      description: "玩家整理的备注",
      body: "旧正文",
      attachments: [attachment],
      audience: { kind: "room" },
      locked: false,
      archived: false,
      extensions: {
        sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "clue", id: "clue-public" },
        playerLayout: { column: 1 },
      },
    };
    const submit = vi.fn(async () => "artifact-update");
    const session = createV2HostSession(submit, modulePackage, {
      artifacts: new Map([[existing.artifactId, existing]]),
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    useAppStore.setState({ modules: [modulePackage], currentRoom: createV2HostRoom() });
    render(<ModulesView session={session} />);

    await screen.findByLabelText("房间内容公开");
    expect(screen.queryByLabelText("公开内容关联地点")).toBeNull();
    expect(screen.queryByText(/同时出现在该地点舞台/)).toBeNull();
    fireEvent.click(screen.getByLabelText("公开线索：可公开线索"));

    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      type: "artifact.upserted",
      audience: { kind: "room" },
      payload: {
        artifact: expect.objectContaining({
          artifactId: existing.artifactId,
          revision: 4,
          title: "可公开线索",
          body: "玩家可见的线索正文",
          description: "玩家整理的备注",
          attachments: [attachment],
          extensions: {
            sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "clue", id: "clue-public" },
            playerLayout: { column: 1 },
          },
        }),
      },
    }));
  });

  it("hides switching and publishing controls from players", () => {
    const modulePackage = createModulePackageWithPublicContent();
    const session = { isHost: false, submit: vi.fn() } as unknown as RoomSession;
    useAppStore.setState({ modules: [modulePackage], currentRoom: createRoom("player") });
    render(<ModulesView session={session} />);

    expect(screen.queryByLabelText(`用于本次跑团：${modulePackage.metadata.title}`)).toBeNull();
    expect(screen.queryByLabelText("公开线索：可公开线索")).toBeNull();
    expect(screen.queryByLabelText("公开手记：玩家手记")).toBeNull();
  });

  it("hides switching and publishing controls while the host is offline", () => {
    const modulePackage = createModulePackageWithPublicContent();
    useAppStore.setState({ modules: [modulePackage], currentRoom: createRoom("host") });
    render(<ModulesView />);

    expect(screen.queryByLabelText(`用于本次跑团：${modulePackage.metadata.title}`)).toBeNull();
    expect(screen.queryByLabelText("公开线索：可公开线索")).toBeNull();
    expect(screen.queryByLabelText("公开手记：玩家手记")).toBeNull();
  });
});

describe("ModulesView recovery draft preservation", () => {
  it.each([false, true])("browses saved material and restores a recovery draft without AI/bridge requests (bridge=%s)", async (bridge) => {
    if (bridge) document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Recovery must remain local"));
    vi.mocked(invoke).mockClear();
    const repository = await getRepository();
    const savedModule = {
      ...createModulePackageWithEntities(),
      moduleId: "module_saved_keep_recovery_01",
      metadata: { ...createModulePackageWithEntities().metadata, title: "已保存的正式资料" },
    };
    const recoveryPackage = {
      ...createModulePackageWithEntities(),
      moduleId: "module_recovery_keep_01",
      metadata: { ...createModulePackageWithEntities().metadata, title: "耗时整理的未保存草稿" },
    };
    await repository.saveModule({ package: savedModule, sourceText: "正式原文" });
    await repository.saveModuleDraft({
      draftId: "active-module-editor",
      package: recoveryPackage,
      sourceText: "整晚解析出的草稿原文",
      sourceName: "recovery.md",
      warnings: [],
      updatedAt: "2026-08-30T00:00:00.000Z",
    });
    useAppStore.setState({ modules: [savedModule] });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<ModulesView />);
    await screen.findByLabelText("可恢复的模组草稿");

    fireEvent.click(within(screen.getByLabelText("已保存模组：已保存的正式资料"))
      .getByRole("button", { name: "查看资料" }));
    await screen.findByLabelText("已保存的正式资料模组内容浏览");

    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByLabelText("可恢复的模组草稿")).toBeTruthy();
    expect((await repository.getModuleDraft("active-module-editor"))?.package.moduleId)
      .toBe(recoveryPackage.moduleId);

    fireEvent.click(within(screen.getByLabelText("可恢复的模组草稿"))
      .getByRole("button", { name: "恢复并继续检查" }));
    const restored = await screen.findByLabelText("未保存的解析草稿");
    expect(within(restored).getByText(/已恢复上次未保存的草稿/)).not.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();

    await repository.deleteModule(savedModule.moduleId);
  });

  it("preserves the legacy recovery slot while parsing into an independent workspace", async () => {
    const repository = await getRepository();
    const recoveryPackage = {
      ...createModulePackageWithEntities(),
      moduleId: "module_recovery_reparse_01",
      metadata: { ...createModulePackageWithEntities().metadata, title: "尚未恢复的整理成果" },
    };
    const parsedModule = {
      ...createModulePackageWithEntities(),
      moduleId: "module_new_parse_after_recovery_01",
      metadata: { ...createModulePackageWithEntities().metadata, title: "新的整理结果" },
    };
    await repository.saveModuleDraft({
      draftId: "active-module-editor",
      package: recoveryPackage,
      sourceText: "旧草稿原文",
      sourceName: "recovery.md",
      warnings: [],
      updatedAt: "2026-08-30T00:00:00.000Z",
    });
    const fetchMock = mockSuccessfulBrowserParse(parsedModule);
    render(<ModulesView />);
    await screen.findByLabelText("可恢复的模组草稿");
    fireEvent.click(screen.getByRole("button", { name: /导入\/解析新模组/ }));
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
      target: { value: "覆盖恢复点之前必须先确认的新原文" },
    });

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

    await screen.findByLabelText("未保存的解析草稿");
    expect(confirm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((await repository.getModuleDraft("active-module-editor"))?.package.moduleId).toBe(recoveryPackage.moduleId);
    expect(new ModuleDraftStorage().list().some((entry) => entry.moduleId === recoveryPackage.moduleId)).toBe(true);
    expect(new ModuleDraftStorage().getActive()?.lastValidPackage?.moduleId).toBe(parsedModule.moduleId);
  });
});

describe("ModulesView desktop parse cancellation", () => {
  it.each([
    { path: "F:\\modules\\keeper.MARKDOWN", inspected: { path: "F:\\modules\\keeper.MARKDOWN", size: 16, text: "原生读取的剧本正文" } },
    { path: "F:\\modules\\keeper.pdf", inspected: { path: "F:\\canonical\\keeper.pdf", size: 16 } },
  ])("inspects the native picker source before preparing $path", async ({ path, inspected }) => {
    await getRepository();
    const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;
    invokeMock.mockImplementation(async (command: unknown) => {
      if (command === "select_module_source") return path;
      if (command === "inspect_selected_module_source") return inspected;
      return undefined;
    });
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      render(<ModulesView />);
      fireEvent.click(screen.getByRole("button", { name: "导入模组原文" }));
      await screen.findByRole("status", { name: "原文已放入" });
      expect(invokeMock).toHaveBeenCalledWith("inspect_selected_module_source", { path });
      expect(invokeMock.mock.calls.some(([command]) => command === "run_module_parser")).toBe(false);
      expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("text" in inspected ? inspected.text : "");
    } finally {
      vi.unstubAllGlobals();
      invokeMock.mockReset();
    }
  });

  it("stops a desktop parse by requesting native cancellation and discarding the run", async () => {
    // Cache the repository before pretending to be the Tauri runtime so data
    // access keeps using the test-safe backend.
    await getRepository();
    const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;
    let rejectParse: ((cause: unknown) => void) | undefined;
    invokeMock.mockImplementation((command: unknown) => {
      if (command === "run_module_parser") {
        return new Promise((_resolve, reject) => { rejectParse = reject; });
      }
      if (command === "cancel_module_parse") return Promise.resolve(true);
      return Promise.resolve(undefined);
    });
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    try {
      render(<ModulesView />);
      fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), {
        target: { value: "桌面端整理到一半必须能停止的模组正文" },
      });
      fireEvent.click(screen.getByRole("button", { name: /开始整理模组|重新解析/ }));

      const stop = await screen.findByRole("button", { name: "停止解析" });
      fireEvent.click(stop);

      await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("cancel_module_parse"));
      rejectParse?.("模组解析已按请求停止，本次结果已丢弃");

      const stopped = await screen.findByRole("status");
      expect(stopped.textContent).toContain("已停止本次整理");
      expect(stopped.textContent).toContain("没有生成或保存新草稿");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByLabelText("未保存的解析草稿")).toBeNull();
      expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value)
        .toContain("必须能停止");
    } finally {
      vi.unstubAllGlobals();
      invokeMock.mockReset();
    }
  });
});

describe("ModulesView error visibility", () => {
  it("pins failures to the viewport with a dismiss action instead of hiding them at the page bottom", async () => {
    const view = render(<ModulesView />);
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="导入模组包文件"]');
    if (!input) throw new Error("module package input was not rendered");
    const file = new File(["{}"], "big.cocmod.json", { type: "application/json" });
    Object.defineProperty(file, "size", { value: 17 * 1024 * 1024 });

    fireEvent.change(input, { target: { files: [file] } });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("已拒绝导入");
    expect(alert.className).toContain("fixed");

    fireEvent.click(within(alert).getByRole("button", { name: "知道了" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ModulesView durable workspaces", () => {
  it("starts with both optional tasks enabled in the collapsed workshop controls", () => {
    render(<ModulesView />);
    expect(screen.getByText("高级选项").closest("details")?.open).toBe(false);
    fireEvent.click(screen.getByText("高级选项"));
    expect(screen.getByLabelText<HTMLInputElement>(/生成开场、人物扮演/).checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(/启用 AI 疑难决断/).checked).toBe(true);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByLabelText("模组工作台模式")).toBeNull();
  });

  it("retains in-memory source through remount when local checkpoints are blocked", () => {
    const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Quota exceeded", "QuotaExceededError"); });
    const view = render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "配额失败也不能丢失的原文" } });
    expect(screen.getByRole("alert").textContent).toContain("草稿检查点未能保存");
    view.unmount();
    render(<ModulesView />);
    expect((screen.getByLabelText("粘贴原始模组文本") as HTMLTextAreaElement).value).toBe("配额失败也不能丢失的原文");
    expect(screen.getByRole("alert").textContent).toContain("草稿检查点未能保存");
    storage.mockRestore();
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "恢复可写后保留的原文" } });
    expect(new ModuleDraftStorage().getActive()?.stagedSource?.rawText).toBe("恢复可写后保留的原文");
  });

  it("restores invalid JSON, the last valid package, source and interactive step after remount", async () => {
    const pkg = createModulePackageWithEntities();
    mockSuccessfulBrowserParse(pkg);
    const view = render(<ModulesView />);
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "保留原文和未完成审校" } });
    fireEvent.click(screen.getByRole("button", { name: "开始整理模组" }));
    await screen.findByLabelText("未保存的解析草稿");
    fireEvent.click(screen.getByText("高级数据", { exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑底层 JSON" }));
    fireEvent.change(screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。"), { target: { value: '{"unfinished":' } });
    const checkpoint = new ModuleDraftStorage().getActive()!;
    expect(checkpoint).toMatchObject({ rawJsonBuffer: '{"unfinished":', isJsonValid: false, activeStep: "review", reviewSection: "json", lastValidPackage: { moduleId: pkg.moduleId } });
    view.unmount();
    render(<ModulesView />);
    expect(new ModuleDraftStorage().getActive()?.draftSourceText).toBe("经本地安全桥整理的模组原文");
    expect(screen.queryByLabelText("粘贴原始模组文本")).toBeNull();
    expect((screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。") as HTMLTextAreaElement).value).toBe('{"unfinished":');
    expect(new ModuleDraftStorage().getActive()?.activeStep).toBe("review");
  });

  it("keeps parsing through unmount and restores the live task and final result", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    let finish!: (response: Response) => void;
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, options) => {
      signal = options?.signal ?? undefined;
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    const view = render(<ModulesView />);
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "跨页继续整理" } });
    fireEvent.click(screen.getByRole("button", { name: "开始整理模组" }));
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    view.unmount();
    expect(signal?.aborted).toBe(false);
    render(<ModulesView />);
    expect(screen.getByRole("button", { name: "停止解析" })).toBeTruthy();
    await act(async () => finish(new Response(`${JSON.stringify({ type: "result", module: createModulePackage() })}\n`)));
    await screen.findByLabelText("未保存的解析草稿");
    expect(new ModuleDraftStorage().getActive()?.lastValidPackage?.moduleId).toBe(createModulePackage().moduleId);
    expect(screen.queryByRole("button", { name: "停止解析" })).toBeNull();
  });

  it("stages reparsing until explicit adoption and leaves the current raw buffer untouched", async () => {
    const pkg = createModulePackage();
    const candidate = { ...pkg, metadata: { ...pkg.metadata, title: "新解析候选" } };
    const fetch = mockSuccessfulBrowserParse(pkg);
    render(<ModulesView />);
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "原文" } });
    fireEvent.click(screen.getByRole("button", { name: "开始整理模组" }));
    await screen.findByLabelText("未保存的解析草稿");
    fireEvent.click(screen.getByText("高级数据", { exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑底层 JSON" }));
    fireEvent.change(screen.getByPlaceholderText("高级：在这里查看或编辑模组的底层 JSON 数据。"), { target: { value: "invalid current draft" } });
    fireEvent.click(screen.getByRole("button", { name: /重新上传原文提取新版本/ }));
    fireEvent.click(screen.getByText("高级选项"));
    fireEvent.click(screen.getByLabelText(/生成开场、人物扮演/));
    fireEvent.change(screen.getByLabelText("粘贴原始模组文本"), { target: { value: "新原文" } });
    fetch.mockResolvedValueOnce(new Response(`${JSON.stringify({ type: "result", module: candidate })}\n`));
    fireEvent.click(screen.getByRole("button", { name: "重新解析" }));
    await screen.findByLabelText("待采用的新解析结果");
    expect(new ModuleDraftStorage().getActive()?.rawJsonBuffer).toBe("invalid current draft");
    expect(new ModuleDraftStorage().getActive()?.reparseCandidate?.metadata.title).toBe("新解析候选");
    fireEvent.click(screen.getByRole("button", { name: "采用新解析结果覆盖当前草稿" }));
    expect(new ModuleDraftStorage().getActive()?.lastValidPackage?.metadata.title).toBe("新解析候选");
    expect(new ModuleDraftStorage().getActive()?.reparseCandidate).toBeNull();
  });

  it("disables PDF visual controls under DeepSeek and keeps file bytes out of checkpoints", async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    useAppStore.setState({ parserProvider: "deepseek" });
    const fetch = vi.spyOn(globalThis, "fetch");
    render(<ModulesView />);
    fireEvent.change(screen.getByLabelText("选择原始模组文本"), { target: { files: [new File(["private-pdf-bytes"], "test.pdf")] } });
    await screen.findByRole("status", { name: "原文已放入" });
    fireEvent.click(screen.getByText("高级设置与测试工具"));
    expect((screen.getByLabelText("视觉检查页") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "预览并选中" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("DeepSeek 当前仅解析提取文本，不支持 PDF 页面视觉识图；如需识图请切换为本地 Codex。")).toBeTruthy();
    expect(localStorage.getItem(MODULE_WORKSPACE_STORAGE_KEY)).not.toContain("private-pdf-bytes");
    expect(new ModuleDraftStorage().getActive()?.stagedSource?.fileName).toBe("test.pdf");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("isolates unfinished guide notes by scene and restores them after returning", () => {
    const note = { title: "本幕目的", text: "原始说明", kind: "advice" as const, sources: [] };
    const pkg: ModulePackageV1 = { ...miniModule, keeperGuide: {
      schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "",
      preparation: { truth: note, hook: note, essentials: [note], playerBriefing: note, cast: [], timeline: [], endings: [],
        scenes: [{ sceneId: "scene-a", purpose: note, openingDraft: "", actions: [], exits: [], pitfalls: [] }, { sceneId: "scene-b", purpose: { ...note, text: "第二幕说明" }, openingDraft: "", actions: [], exits: [], pitfalls: [] }] },
    } };
    let drafts = {};
    const props = { modulePackage: pkg, onChangeNote: vi.fn(), onNoteDraftChange: (key: string, value: unknown) => { drafts = { ...drafts, [key]: value }; } };
    const view = render(<KeeperPreparationReader {...props} noteDrafts={drafts} />);
    fireEvent.click(screen.getByRole("button", { name: "每一幕怎么带" }));
    fireEvent.click(screen.getByRole("button", { name: "修改这条参考" }));
    fireEvent.change(screen.getByLabelText("修改：本幕目的"), { target: { value: "只属于第一幕的未完成笔记" } });
    expect(drafts).toHaveProperty(moduleGuideNoteDraftKey(pkg.moduleId, pkg.revision, "scene-a", "purpose"));
    view.rerender(<KeeperPreparationReader {...props} noteDrafts={drafts} />);
    fireEvent.change(screen.getByLabelText("主持引导场景"), { target: { value: "scene-b" } });
    expect(screen.queryByLabelText("修改：本幕目的")).toBeNull();
    expect(screen.getByText("第二幕说明")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("主持引导场景"), { target: { value: "scene-a" } });
    expect((screen.getByLabelText("修改：本幕目的") as HTMLTextAreaElement).value).toBe("只属于第一幕的未完成笔记");
  });
});

function mockSuccessfulBrowserParse(
  modulePackage: ModulePackageV1,
  extras: Record<string, unknown> = {},
) {
  document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
  return vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("未配置后续模型响应")).mockResolvedValueOnce(new Response(`${JSON.stringify({
    request_id: "module-view-real-parse",
    type: "result",
    module: modulePackage,
    normalizedText: "经本地安全桥整理的模组原文",
    issues: [],
    warnings: [],
    usage: { calls: 1 },
    ...extras,
  })}\n`, {
    status: 200,
    headers: { "Content-Type": "application/x-ndjson" },
  }));
}

function browserSourceFile(name: string, bytes: Uint8Array): File {
  const buffer = Uint8Array.from(bytes).buffer;
  const file = new File([buffer], name);
  // The test DOM's Blob implementation doesn't provide arrayBuffer().
  Object.defineProperty(file, "arrayBuffer", { value: async () => buffer.slice(0) });
  return file;
}

function createModulePackage(): ModulePackageV1 {
  const timestamp = "2026-08-27T00:00:00.000Z";
  return {
    schemaVersion: 1,
    moduleId: "module_preview_import_01",
    revision: 1,
    metadata: {
      title: "导入测试模组",
      authors: [],
      language: "zh-CN",
      summary: "",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    overview: "",
    sourceDocuments: [],
    chapters: [],
    scenes: [],
    locations: [],
    npcs: [],
    clues: [],
    handouts: [],
    suggestedChecks: [],
    keeperNotes: [],
    relations: [],
    extensions: {},
  };
}

function createModulePackageWithEntities(): ModulePackageV1 {
  return {
    ...createModulePackage(),
    locations: [
      {
        id: "location-theater",
        name: "观止剧场",
        description: "调查开始的剧场。",
        aliases: ["剧场"],
        sourceRefs: [],
      },
    ],
    npcs: [
      {
        id: "npc-hana",
        name: "花小路",
        description: "剧场中的关键人物。",
        role: "剧场演员",
        motivation: "寻找失踪的同伴",
        traits: ["谨慎"],
        sourceRefs: [],
      },
    ],
  };
}

function createModulePackageWithPublicContent(): ModulePackageV1 {
  return {
    ...createModulePackage(),
    moduleId: "module_public_content_01",
    metadata: {
      ...createModulePackage().metadata,
      title: "公开内容测试模组",
    },
    locations: [{
      id: "location-public",
      name: "公开书房",
      description: "KP 私密地点说明",
      playerDescription: "一间安静的旧书房。",
      aliases: [],
      sourceRefs: [],
    }],
    clues: [
      {
        id: "clue-private",
        name: "未公开线索",
        description: "守秘人专用描述，绝不能公开",
        revealText: "   ",
        isCore: true,
        sourceRefs: [],
      },
      {
        id: "clue-public",
        name: "可公开线索",
        description: "守秘人补充说明，不应进入公开事件",
        revealText: "玩家可见的线索正文",
        isCore: false,
        sourceRefs: [],
      },
    ],
    handouts: [
      {
        id: "handout-public",
        name: "手记实体",
        title: "玩家手记",
        description: "守秘人手记说明，不应进入公开事件",
        content: "玩家可见的手记正文",
        sourceRefs: [],
      },
    ],
  };
}

function createModuleSwitchedEvent(modulePackage: ModulePackageV1): RoomEventV1 {
  return {
    protocolVersion: 1,
    roomId: "room-module-test",
    eventId: "00000000-0000-4000-8000-000000000001",
    sequence: 1,
    sender: { peerId: "host-peer", displayName: "守秘人", role: "host" },
    occurredAt: "2026-08-27T00:00:00.000Z",
    type: "module.switched",
    payload: {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      title: modulePackage.metadata.title,
    },
  };
}

function createLocationPublishedEvent(modulePackage: ModulePackageV1): RoomEventV1 {
  return {
    protocolVersion: 1,
    roomId: "room-module-test",
    eventId: "00000000-0000-4000-8000-000000000002",
    sequence: 2,
    sender: { peerId: "host-peer", displayName: "守秘人", role: "host" },
    occurredAt: "2026-08-27T00:01:00.000Z",
    type: "location.published",
    payload: {
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      location: {
        id: "location-public",
        name: "公开书房",
        description: "一间安静的旧书房。",
      },
    },
  };
}

function createRoom(localRole: "host" | "player"): RoomRecord {
  return {
    id: "room-module-test",
    name: "模组测试房间",
    localRole,
    localPeerId: localRole === "host" ? "host-peer" : "player-peer",
    hostPeerId: "host-peer",
    inviteToken: "01234567890123456789012345678901",
    joinToken: localRole === "player" ? "abcdefghijklmnopqrstuvwxyz123456" : undefined,
    relayUrl: "ws://127.0.0.1:8787/v1/rooms/room-module-test/ws",
    lastSeq: 0,
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
  };
}

function createV2HostRoom(): RoomRecord {
  return {
    ...createRoom("host"),
    protocolVersion: 2,
    localSeatId: "seat-host",
    hostSeatId: "seat-host",
    seatCredentialVersion: 1,
  };
}

function createV2HostSession(
  submit: (...args: unknown[]) => Promise<unknown>,
  activeModule?: ModulePackageV1,
  world: {
    entities?: ReadonlyMap<string, RoomEntityV2>;
    artifacts?: ReadonlyMap<string, RoomArtifactV2>;
  } = {},
  isHost = true,
): RoomSessionV2 {
  const session = Object.create(RoomSessionV2.prototype) as RoomSessionV2;
  Object.defineProperties(session, {
    localSeat: {
      value: {
        seatId: "seat-host",
        role: "host",
        displayName: "守秘人",
        peerId: "host-peer",
        extensions: {},
      },
    },
    world: {
      value: {
        activeModule: activeModule ? {
          moduleId: activeModule.moduleId,
          revision: activeModule.revision,
          title: activeModule.metadata.title,
        } : undefined,
        entities: world.entities ?? new Map(),
        artifacts: world.artifacts ?? new Map(),
      },
    },
    isHost: { value: isHost },
    canKeep: { value: true },
    gameRole: { value: "keeper" },
    submit: { value: submit },
    submitConfirmed: { value: submit },
  });
  return session;
}
