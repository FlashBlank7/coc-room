// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asModulePackageV1View,
  buildOriginalSourceExtension,
  buildParserStampExtension,
  buildSessionZeroExtension,
  extractModuleV2Blueprint,
  modulePackageV2Schema,
  type ModulePackageV1,
} from "@coc-room/protocol";
import { miniModule } from "../../test/scenarios/mini-investigation";
import { ModuleBookshelfGrid, type ModuleBookshelfGridProps } from "./ModuleBookshelfGrid";

afterEach(cleanup);

function props(overrides: Partial<ModuleBookshelfGridProps> = {}): ModuleBookshelfGridProps {
  return { modules: [], onImport: vi.fn(), onOpen: vi.fn(), canRerun: () => false, renderDetails: pkg => <button>导出{pkg.metadata.title}</button>, ...overrides };
}

function v2Module(version?: string): ModulePackageV1 {
  return asModulePackageV1View(modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "module-library-v2", revision: 3, metadata: { ...miniModule.metadata, title: "雾港来信" },
    overview: "", sourceDocuments: [], passages: [], chapters: [], scenes: [], locations: [], locationEdges: [],
    items: [], npcs: [], checks: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
    pregenCharacters: [{ id: "pregen-reporter", name: "来访记者", occupation: "记者", characteristics: {}, skills: {}, initialItemIds: [], publicBackstory: "来到雾港调查。", secretHook: "不可出现在书架的秘密", anchors: [] }],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    extensions: {
      ...buildSessionZeroExtension({ eraSetting: "1920 年代 · 雾港", kpPacingNotes: ["主持私密节奏"] }),
      ...buildOriginalSourceExtension({ fileName: "雾港来信.pdf", mimeType: "application/pdf", byteLength: 123, sha256: "a".repeat(64) }),
      ...(version ? buildParserStampExtension({ parserEngineVersion: version, parsedAt: "2026-12-13T00:00:00.000Z" }) : {}),
    },
  }));
}

describe("ModuleBookshelfGrid", () => {
  it("offers an actionable illustrated empty shelf and a clearly unavailable community", () => {
    const config = props();
    render(<ModuleBookshelfGrid {...config} />);
    expect(screen.getByRole("heading", { name: /模组书架/ })).toBeTruthy();
    expect(screen.getByText("书架尚空，故事待启")).toBeTruthy();
    expect(screen.getByText("🌐 模组社区工坊 · 即将开放")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /导入首部模组 \/ PDF/ }));
    expect(config.onImport).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows legacy summaries and counts without inventing PDF or pregen contents", () => {
    render(<ModuleBookshelfGrid {...props({ modules: [miniModule], selectedModuleId: miniModule.moduleId })} />);
    const card = screen.getByLabelText(`已保存模组：${miniModule.metadata.title}`);
    expect(card.getAttribute("aria-current")).toBe("true");
    expect(within(card).getByRole("heading", { name: miniModule.metadata.title })).toBeTruthy();
    expect(within(card).getByText("第 1 版")).toBeTruthy();
    expect(within(card).getByText("旧版解析 · v1")).toBeTruthy();
    expect(within(card).getByText(miniModule.metadata.summary)).toBeTruthy();
    expect(card.textContent).toContain(`${miniModule.scenes.length} 场景`);
    expect(card.textContent).toContain(`${miniModule.locations.length} 地点`);
    expect(card.textContent).toContain(`${miniModule.npcs.length} 人物`);
    expect(screen.queryByText(/含原版 PDF|预设调查员卡/)).toBeNull();
    expect(screen.queryByRole("button", { name: /用新版引擎重跑/ })).toBeNull();
  });

  it("reads the lossless V2 blueprint and its real parser stamp without exposing private hooks", () => {
    const pkg = v2Module("v2.3.1");
    render(<ModuleBookshelfGrid {...props({ modules: [pkg], onRerun: vi.fn(), canRerun: () => true })} />);
    expect(screen.getByText("引擎 v2.3 · 最新")).toBeTruthy();
    expect(screen.getByText("1920 年代 · 雾港")).toBeTruthy();
    expect(screen.getByText("🎭 含 1 张预设调查员卡")).toBeTruthy();
    expect(screen.getByText("📄 含原版 PDF")).toBeTruthy();
    expect(screen.queryByText(/不可出现在书架的秘密|主持私密节奏/)).toBeNull();
    expect(screen.queryByRole("button", { name: /用新版引擎重跑/ })).toBeNull();
    expect(extractModuleV2Blueprint(pkg)?.pregenCharacters[0]?.secretHook).toBe("不可出现在书架的秘密");
  });

  it("offers rerun for an available old engine and preserves package identity across callbacks", () => {
    const pkg = v2Module("v2.0");
    const config = props({ modules: [pkg], onStart: vi.fn(), onRerun: vi.fn(), canRerun: () => true });
    render(<ModuleBookshelfGrid {...config} />);
    expect(screen.getByText("旧版解析 · v2.0")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看资料" }));
    fireEvent.click(screen.getByRole("button", { name: `用这份模组开新团：${pkg.metadata.title}` }));
    fireEvent.click(screen.getByRole("button", { name: /用新版引擎重跑/ }));
    expect(config.onOpen).toHaveBeenCalledWith(pkg);
    expect(config.onStart).toHaveBeenCalledWith(pkg);
    expect(config.onRerun).toHaveBeenCalledWith(pkg);
  });

  it("keeps an unstamped V2 package on the legacy v2.0 badge", () => {
    render(<ModuleBookshelfGrid {...props({ modules: [v2Module()] })} />);
    expect(screen.getByText("旧版解析 · v2.0")).toBeTruthy();
    expect(screen.queryByText("引擎 v2.3 · 最新")).toBeNull();
  });

  it("keeps history and destructive management inside a collapsed details element", () => {
    const config = props({ modules: [miniModule], renderDetails: () => <button>删除整个模组</button> });
    render(<ModuleBookshelfGrid {...config} />);
    const details = screen.getByLabelText(`${miniModule.metadata.title}历史与管理`);
    expect(details.tagName).toBe("DETAILS");
    expect(details.hasAttribute("open")).toBe(false);
    expect(within(details).getByText("历史版本 · 备份导出 · 删除")).toBeTruthy();
    expect(within(details).getByText("删除整个模组")).toBeTruthy();
  });

  it("disables every direct shelf action while its parent is busy", () => {
    const config = props({ modules: [miniModule], disabled: true, onStart: vi.fn(), onRerun: vi.fn(), canRerun: () => true, renderDetails: () => null });
    render(<ModuleBookshelfGrid {...config} />);
    for (const button of screen.getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
    }
    expect(config.onImport).not.toHaveBeenCalled();
    expect(config.onOpen).not.toHaveBeenCalled();
    expect(config.onStart).not.toHaveBeenCalled();
    expect(config.onRerun).not.toHaveBeenCalled();
  });
});
