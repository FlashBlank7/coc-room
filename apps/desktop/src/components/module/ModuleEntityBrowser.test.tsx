// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, modulePackageSchema, type ModulePackageV1 } from "@coc-room/protocol";

import type { RoomSessionV2 } from "../../network/RoomSessionV2";
import { KeeperSceneReconstructionV2 } from "../room/v2/KeeperSceneReconstructionV2";
import { ModuleSourceReaderPane } from "./ModuleSourceReaderPane";
import { ModuleEntityBrowser } from "./ModuleEntityBrowser";

afterEach(cleanup);

describe("ModuleEntityBrowser", () => {
  it.each(["v2_module_opaque_1234", "b8c234e5-2c1b-4aad-b26f-f00a99113322"])("hides opaque module IDs in the advanced record: %s", moduleId => {
    const pkg = createModulePackage();
    pkg.moduleId = moduleId;
    render(<ModuleEntityBrowser modulePackage={pkg} />);
    const record = screen.getByLabelText("整理记录（高级）");
    expect(within(record).getByText("内部编号已隐藏")).toBeTruthy();
    expect(record.textContent).not.toContain(moduleId);
    expect(pkg.moduleId).toBe(moduleId);
  });

  it.each(["v2_source_001", "src-abc12345", "src-001 · 字符 20–80", "v2_source_01.pdf"])("sanitizes source names and non-code metadata without changing stored values: %s", sourceName => {
    const pkg = createModulePackage();
    pkg.metadata.authors = ["npc:eiya", "<!-- coc-room-pdf-vision -->[VISIBLE_TEXT]观止[/VISIBLE_TEXT]"];
    pkg.metadata.source = sourceName;
    pkg.sourceDocuments[0]!.name = sourceName;
    pkg.extensions["org.coc-room.parser"] = {
      provider: "deepseek", model: "deepseek-v4-flash", parsedAt: pkg.metadata.createdAt,
      sourceName, status: "passed", issues: [], usage: {},
    };
    const original = JSON.stringify(pkg);
    render(<ModuleEntityBrowser modulePackage={pkg} />);

    const metadata = screen.getByText("来源").closest("dl")!;
    expect(within(metadata).getByText("映夜太夫、观止")).toBeTruthy();
    expect(within(metadata).getByText("模组原文")).toBeTruthy();
    expect(within(screen.getByLabelText("整理记录（高级）")).getByText("模组原文")).toBeTruthy();
    const files = screen.getByText("查看原始文件记录").parentElement!;
    expect(within(files).getByText("模组原文")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/v2_source_001|src-abc12345|npc:eiya|coc-room-pdf|VISIBLE_TEXT/u);
    expect(JSON.stringify(pkg)).toBe(original);
  });

  it("resolves source IDs to the source title in overview metadata and advanced records", () => {
    const pkg = createModulePackage();
    pkg.sourceDocuments[0]!.id = "src-abc12345";
    pkg.metadata.source = "src-abc12345";
    pkg.extensions["org.coc-room.parser"] = {
      provider: "deepseek", model: "deepseek-v4-flash", parsedAt: pkg.metadata.createdAt,
      sourceName: "src-abc12345", status: "passed", issues: [], usage: {},
    };
    render(<ModuleEntityBrowser modulePackage={pkg} />);

    const metadata = screen.getByText("来源").closest("dl")!;
    expect(within(metadata).getByText("观止-见世之蝶.docx")).toBeTruthy();
    expect(within(screen.getByLabelText("整理记录（高级）")).getByText("观止-见世之蝶.docx")).toBeTruthy();
    expect(document.body.textContent).not.toContain("src-abc12345");
  });

  it("merges legacy NPC stat labels without exposing machine keys or changing the package", () => {
    const pkg = createModulePackage();
    pkg.npcs[0]!.character = { characteristics: { v2_stat_x: 46 }, skills: { "check:spot": 61, v2_check_123: 75, "src-001": 12 } };
    render(<ModuleEntityBrowser modulePackage={pkg} />);
    fireEvent.click(screen.getByRole("tab", { name: /NPC/ }));
    expect(screen.getByText("侦察检定 61")).toBeTruthy();
    expect(screen.getByText("待核对技能 75")).toBeTruthy();
    expect(screen.getByText("待核对技能 46")).toBeTruthy();
    expect(screen.getByRole("tabpanel").textContent).not.toMatch(/v2_|src-001|待核对技能 12/u);
    expect(pkg.npcs[0]!.character.skills.v2_check_123).toBe(75);
  });

  it("resolves check details in cards and lookup without changing source values", () => {
    const pkg = createModulePackage();
    const check = pkg.suggestedChecks[0]!;
    check.purpose = "<!-- coc-room-pdf-page:1 -->询问 npc:eiya，核对 v2_missing_1234";
    check.onSuccess = "[VISIBLE_TEXT]找到 src-abcd[/VISIBLE_TEXT]";
    check.onFailure = "返回 location:ageya，核对 p-1234";
    render(<ModuleEntityBrowser modulePackage={pkg} />);
    fireEvent.click(screen.getByRole("tab", { name: /检定/ }));
    const verify = (element: HTMLElement) => {
      expect(element.textContent).toContain("询问 映夜太夫，核对");
      expect(element.textContent).toContain("返回 扬屋（映夜的处所）");
      expect(element.textContent).not.toMatch(/npc:eiya|v2_missing|src-abcd|p-1234|coc-room-pdf|VISIBLE_TEXT/);
    };
    verify(screen.getByRole("tabpanel"));
    fireEvent.click(screen.getByRole("tab", { name: /关联查询/ }));
    fireEvent.change(screen.getByLabelText("查询起点"), { target: { value: "check" } });
    verify(screen.getByLabelText("所选条目详情"));
    expect(screen.getByLabelText("选择条目").textContent).toContain("询问 映夜太夫");
    expect(check.purpose).toContain("v2_missing_1234");
  });

  it("switches between NPC and location cards and shows the extracted sample entities", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);

    expect(screen.getByText("见世之蝶")).toBeTruthy();
    const directory = screen.getByLabelText("人物与地点速览");
    expect(within(directory).getByRole("button", { name: "映夜太夫" })).toBeTruthy();
    expect(within(directory).getByRole("button", { name: "扬屋（映夜的处所）" })).toBeTruthy();

    fireEvent.click(within(directory).getByRole("button", { name: "映夜太夫" }));
    expect(screen.getByRole("tab", { name: /NPC/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "映夜太夫" })).toBeTruthy();
    expect(screen.getByText("花魁（委托人）")).toBeTruthy();
    expect(screen.getByText("为姐姐蝴蝶复仇")).toBeTruthy();
    expect(screen.getByText("一位举止温雅、神情忧虑的花魁。")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /地点/ }));
    expect(screen.getByRole("heading", { name: "扬屋（映夜的处所）" })).toBeTruthy();
    expect(screen.getByText(/也是她被绑架后的现场/)).toBeTruthy();
    expect(screen.getByText("铺着草榻的雅致会客之所。")).toBeTruthy();
  });

  it("focuses the exact NPC or location card selected from the overview", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);
    const directory = screen.getByRole("article", { name: /速览/ });

    expect(within(directory).queryByTitle("npc:eiya")).toBeNull();
    fireEvent.click(within(directory).getByRole("button", { name: "映夜太夫" }));
    expect(screen.getByRole("tab", { name: /NPC/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement?.getAttribute("id")).toBe("npc:eiya");

    fireEvent.click(screen.getAllByRole("tab")[0]!);
    fireEvent.click(screen.getByRole("button", { name: "扬屋（映夜的处所）" }));
    expect(document.activeElement?.getAttribute("id")).toBe("location:ageya");
  });

  it("searches the active category across body text, IDs, and source excerpts", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);
    fireEvent.click(screen.getByRole("tab", { name: /NPC/ }));

    const search = screen.getByPlaceholderText("搜索名称、正文或原文摘要");
    fireEvent.change(search, { target: { value: "无人匹配" } });
    expect(screen.queryByRole("heading", { name: "映夜太夫" })).toBeNull();
    expect(screen.getByText(/没有与“无人匹配”匹配的内容/)).toBeTruthy();

    fireEvent.change(search, { target: { value: "复仇" } });
    expect(screen.getByRole("heading", { name: "映夜太夫" })).toBeTruthy();

    fireEvent.change(search, { target: { value: "映夜会请他们一见" } });
    expect(screen.getByRole("heading", { name: "映夜太夫" })).toBeTruthy();
  });

  it("marks keeper-only clue text and explains that an empty revealText cannot be shared", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);
    fireEvent.click(screen.getByRole("tab", { name: /线索/ }));

    expect(screen.getByRole("heading", { name: "草榻的印记" })).toBeTruthy();
    expect(screen.getByText("守秘人线索说明")).toBeTruthy();
    expect(screen.getAllByText("守秘人内容").length).toBeGreaterThan(0);
    expect(screen.getByText("尚无玩家可见文本，不能直接公开。")).toBeTruthy();
    expect(screen.getByText("核对原文 · 1 处")).toBeTruthy();
  });

  it("shows human-readable relationship endpoints without requiring internal IDs", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);

    fireEvent.click(screen.getByRole("tab", { name: /关系/ }));
    expect(screen.getByText("映夜太夫")).toBeTruthy();
    expect(screen.getByText("橘弥生")).toBeTruthy();
    expect(screen.queryByText("npc:eiya")).toBeNull();
    expect(screen.queryByText("npc:yayoi")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /文字手记/ }));
    expect(screen.getByRole("heading", { name: "染血的俳句" })).toBeTruthy();
    expect(screen.getByText("蝶自血泊中醒来。")).toBeTruthy();
  });

  it("keeps DeepSeek provenance in a collapsed technical record", () => {
    const modulePackage = createModulePackage();
    modulePackage.extensions["org.coc-room.parser"] = {
      provider: "deepseek",
      model: "deepseek-v4-flash",
      parsedAt: "2026-08-28T03:04:05.000Z",
      sourceName: "观止-见世之蝶.docx",
      status: "needs_review",
      issues: [{ code: "UNRESOLVED_REFERENCE", message: "一条引用需要修正" }],
      usage: { calls: 3, inputTokens: 2_000, outputTokens: 800 },
    };

    render(<ModuleEntityBrowser modulePackage={modulePackage} />);
    const provenance = screen.getByLabelText("整理记录（高级）");

    expect(within(provenance).getByText("DeepSeek API")).toBeTruthy();
    expect(within(provenance).getByText("deepseek-v4-flash")).toBeTruthy();
    expect(within(provenance).getByText("需要人工修正")).toBeTruthy();
    expect(within(provenance).getByText("观止-见世之蝶.docx")).toBeTruthy();
    expect(within(provenance).getByText("3")).toBeTruthy();
    expect(within(provenance).getByText("1 条")).toBeTruthy();
    expect(within(provenance).getAllByText(/2026/).length).toBeGreaterThan(0);
  });

  it("explains an older package without putting provenance in the main reading path", () => {
    render(<ModuleEntityBrowser modulePackage={createModulePackage()} />);

    const record = screen.getByLabelText("整理记录（高级）");
    expect(record.hasAttribute("open")).toBe(false);
    expect(within(record).getByText("旧模组或手工导入，未留下记录")).toBeTruthy();
  });

  it("turns extraction gaps into a three-question keeper readiness check", () => {
    const modulePackage = createModulePackage();
    modulePackage.locations[0] = { ...modulePackage.locations[0]!, playerDescription: "" };

    render(<ModuleEntityBrowser modulePackage={modulePackage} />);

    const review = screen.getByLabelText("开团前检查");
    expect(within(review).getByText("开场从哪里开始")).toBeTruthy();
    expect(within(review).getByText("会遇见谁、去往哪里")).toBeTruthy();
    expect(within(review).getByText("调查能发现什么")).toBeTruthy();
    expect(within(review).getByText(/有 2 项还没有玩家可见介绍/)).toBeTruthy();
    expect(within(review).getByText(/有 1 条线索或手记尚无玩家版正文/)).toBeTruthy();
  });
});

function createModulePackage(): ModulePackageV1 {
  const timestamp = "2026-08-27T00:00:00.000Z";
  const sourceRef = {
    sourceId: "source:butterfly",
    start: 588,
    end: 890,
    excerpt: "映夜会请他们一见，在扬屋中交代离奇死亡的情况。",
  };

  return modulePackageSchema.parse({
    schemaVersion: 1,
    moduleId: "module:butterfly",
    revision: 1,
    metadata: {
      title: "见世之蝶",
      authors: ["观止"],
      language: "zh-CN",
      summary: "明治八年的吉原发生了连续怪死事件。",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    overview: "调查员受映夜太夫委托调查两名游女的离奇死亡。",
    sourceDocuments: [
      {
        id: "source:butterfly",
        name: "观止-见世之蝶.docx",
        mediaType: "text/markdown",
      },
    ],
    chapters: [
      {
        id: "chapter:opening",
        title: "吉原启幕",
        order: 0,
        sceneIds: ["scene:opening"],
        notes: "从扬屋开始调查。",
      },
    ],
    scenes: [
      {
        id: "scene:opening",
        name: "启幕",
        description: "调查员在扬屋与映夜太夫初次见面。",
        sourceRefs: [sourceRef],
        synopsis: "映夜委托调查两名游女的死亡。",
        locationIds: ["location:ageya"],
        npcIds: ["npc:eiya"],
        clueIds: ["clue:tatami"],
        handoutIds: ["handout:haiku"],
        suggestedCheckIds: ["check:spot"],
        keeperNotes: "映夜没有说出真正动机。",
      },
    ],
    locations: [
      {
        id: "location:ageya",
        name: "扬屋（映夜的处所）",
        description: "映夜太夫所在的扬屋，也是她被绑架后的现场。",
        playerDescription: "铺着草榻的雅致会客之所。",
        sourceRefs: [sourceRef],
        aliases: ["扬屋"],
      },
    ],
    npcs: [
      {
        id: "npc:eiya",
        name: "映夜太夫",
        description: "温婉典雅的花魁。",
        playerDescription: "一位举止温雅、神情忧虑的花魁。",
        sourceRefs: [sourceRef],
        role: "花魁（委托人）",
        motivation: "为姐姐蝴蝶复仇",
        traits: ["温婉典雅", "博学多才"],
      },
      {
        id: "npc:yayoi",
        name: "橘弥生",
        description: "映夜的爱慕者。",
        sourceRefs: [sourceRef],
        role: "协力者",
        motivation: "帮助映夜",
        traits: ["痴迷"],
      },
    ],
    clues: [
      {
        id: "clue:tatami",
        name: "草榻的印记",
        description: "困难侦察可发现十指抠进草榻的印记。",
        sourceRefs: [sourceRef],
        revealText: "",
        isCore: false,
      },
    ],
    handouts: [
      {
        id: "handout:haiku",
        name: "俳句手记",
        title: "染血的俳句",
        description: "案发现场留下的文字。",
        content: "蝶自血泊中醒来。",
        sourceRefs: [sourceRef],
      },
    ],
    suggestedChecks: [
      {
        id: "check:spot",
        skill: "侦察",
        difficulty: "hard",
        purpose: "在房间寻找痕迹",
        onSuccess: "发现草榻印记。",
        onFailure: "未发现痕迹。",
        sourceRefs: [sourceRef],
      },
    ],
    keeperNotes: [
      {
        id: "note:culprit",
        title: "真凶与动机",
        content: "映夜是事件主谋。",
        relatedEntityIds: ["npc:eiya"],
        sourceRefs: [sourceRef],
      },
    ],
    relations: [
      {
        id: "relation:devotion",
        fromEntityId: "npc:eiya",
        toEntityId: "npc:yayoi",
        kind: "映夜的爱慕者",
        description: "橘弥生深爱映夜并为她行动。",
        sourceRefs: [sourceRef],
      },
    ],
    extensions: {},
  });
}

describe("KP original text", () => {
  it("coalesces empty excerpts, passes exact offsets to the parent and reuses the same source in lookup", () => {
    const modulePackage = createModulePackage();
    const location = modulePackage.locations[0]!;
    const sourceText = "<!-- coc-room-pdf-page:12 -->\r\n😀\r\n纸门后\n有血迹";
    const start = sourceText.indexOf("纸门");
    const sourceId = modulePackage.sourceDocuments[0]!.id;
    location.sourceRefs = [{ sourceId, start: start + 4, end: sourceText.length }, { sourceId, start, end: start + 3, excerpt: "" }];
    const onJumpToSource = vi.fn();
    render(<ModuleEntityBrowser modulePackage={modulePackage} sourceText={sourceText} onJumpToSource={onJumpToSource} />);
    fireEvent.click(screen.getByRole("tab", { name: /地点/ }));
    fireEvent.click(screen.getByText("核对原文 · 1 处"));
    expect(screen.getByText("观止-见世之蝶.docx · 第 12 页")).toBeTruthy();
    expect(screen.getByText("纸门后 有血迹")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
    expect(onJumpToSource).toHaveBeenCalledWith(expect.objectContaining({ sourceId, start, end: sourceText.length, excerpt: "纸门后\n有血迹" }));
    expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /关联查询/ }));
    fireEvent.click(screen.getByText("查看原文依据"));
    fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
    expect(onJumpToSource).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toMatch(/source:butterfly|字符 \d|技术定位/u);
  });

  it("uses a local drawer when no parent handles jumps and discards stale text on revision change", () => {
    const modulePackage = createModulePackage();
    const sourceText = "😀开场下雨";
    modulePackage.sourceDocuments[0]!.name = "旅馆 v2_source_01.pdf · 字符 20–80";
    modulePackage.clues[0]!.sourceRefs = [{ sourceId: modulePackage.sourceDocuments[0]!.id, start: 2, end: 4 }];
    const ui = render(<ModuleEntityBrowser modulePackage={modulePackage} sourceText={sourceText} />);
    fireEvent.click(screen.getByRole("tab", { name: /线索/ }));
    fireEvent.click(screen.getByText("核对原文 · 1 处"));
    fireEvent.click(screen.getByRole("button", { name: /在原文中定位/ }));
    const pane = screen.getByLabelText("原文对照阅读栏");
    expect(within(pane).getByText("旅馆")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/v2_source_01|字符 20/u);
    expect(pane.querySelector("mark")?.textContent).toBe("开场");
    ui.rerender(<ModuleEntityBrowser modulePackage={{ ...modulePackage, revision: modulePackage.revision + 1 }} />);
    expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
    expect(screen.queryByText(/在原文中定位/)).toBeNull();
    expect(document.body.textContent).not.toContain("😀开场下雨");
  });

  it("highlights exact visible intersections across CRLF, emoji, soft wraps and vision wrappers in split mode", () => {
    const sourceText = "<!-- coc-room-pdf-page:1 -->\r\n😀前天深夜发生了一起诡异的凶杀案。本\r\n地的警察已经焦头烂额，整座城镇的居民都在谈论此事\r\n<!-- coc-room-pdf-page:2 -->\n<!-- coc-room-pdf-vision:2 -->\n[VISIBLE_TEXT]\n雨夜\n[VISUAL_DESCRIPTION]\n黑猫";
    const target = { sourceId: "src-book", start: sourceText.indexOf("案"), end: sourceText.indexOf("猫") };
    const close = vi.fn();
    const ui = render(<ModuleSourceReaderPane mode="split" open sourceText={sourceText} target={target} onClose={close} />);
    const body = screen.getByLabelText("模组原文正文");
    expect(ui.container.contains(body)).toBe(true);
    expect(body.textContent).toContain("凶杀案。本地的警察");
    expect(body.textContent).not.toMatch(/coc-room-pdf|VISIBLE_TEXT|VISUAL_DESCRIPTION/u);
    expect(Array.from(body.querySelectorAll('[data-highlighted="true"]'), node => node.textContent)).toEqual(["案。本", "地的警察已经焦头烂额，整座城镇的居民都在谈论此事", "雨夜", "黑"]);
    body.scrollTo = vi.fn();
    fireEvent.click(screen.getByRole("button", { name: "第 2 页" }));
    expect(screen.getByRole("button", { name: "第 2 页" }).getAttribute("aria-current")).toBe("page");
    expect(body.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    ui.rerender(<ModuleSourceReaderPane open sourceText={sourceText} target={{ ...target, start: sourceText.indexOf("雨") }} onClose={close} />);
    expect(body.scrollTo).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "关闭原文" }));
    expect(close).toHaveBeenCalledOnce();
    ui.rerender(<ModuleSourceReaderPane open={false} onClose={close} />);
    expect(ui.container.textContent).toBe("");
  });
});

it("shares the in-room human KP's verified drawer with the entity browser and removes it on role loss", async () => {
  const modulePackage = createModulePackage();
  const sourceText = "<!-- coc-room-pdf-page:3 -->\n😀纸门后藏着私密线索。";
  const start = sourceText.indexOf("纸");
  modulePackage.clues[0]!.sourceRefs = [{ sourceId: modulePackage.sourceDocuments[0]!.id, start, end: start + 3 }];
  const world = createRoomWorldStateV2("reader-room");
  const getKeeperModule = vi.fn().mockResolvedValue({ package: modulePackage, sourceText });
  const session = { world, canKeep: true, localSeat: { role: "player", gameRole: "keeper" }, getKeeperModule } as unknown as RoomSessionV2;
  const props = { modulePackage, world, selectedSourceId: modulePackage.scenes[0]!.id };
  const ui = render(<KeeperSceneReconstructionV2 {...props} session={session} />);
  expect(getKeeperModule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("现场回顾", { exact: false, selector: "summary" }));
  fireEvent.click(await screen.findByRole("button", { name: "查阅完整模组" }));
  fireEvent.click(screen.getByRole("tab", { name: /线索/ }));
  fireEvent.click(screen.getByText("核对原文 · 1 处"));
  fireEvent.click(await screen.findByRole("button", { name: /在原文中定位/ }));
  expect(screen.getByLabelText("原文对照阅读栏").querySelector("mark")?.textContent).toBe("纸门后");
  const investigator = { ...session, isHost: true, canKeep: false, localSeat: { role: "host", gameRole: "investigator" } } as unknown as RoomSessionV2;
  ui.rerender(<KeeperSceneReconstructionV2 {...props} session={investigator} />);
  expect(document.body.textContent).not.toContain("私密线索");
  expect(screen.queryByLabelText("原文对照阅读栏")).toBeNull();
  expect(getKeeperModule).toHaveBeenCalledOnce();
});
