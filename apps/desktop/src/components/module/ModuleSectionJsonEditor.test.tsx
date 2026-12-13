// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asModulePackageV1View, extractModuleV2Blueprint, modulePackageV2Schema,
  ORIGINAL_SOURCE_EXTENSION_KEY, SESSION_ZERO_EXTENSION_KEY,
  type ModulePackageV1, type ModulePackageV2,
} from "@coc-room/protocol";
import { ModuleSectionJsonEditor } from "./ModuleSectionJsonEditor";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function fixture(): ModulePackageV2 {
  const anchor = { sourceId: "source", passageId: "passage", utf16Start: 0, utf16End: 20 };
  return {
    schemaVersion: 2, moduleId: "section-test", revision: 3,
    metadata: { title: "旧宅", authors: ["作者"], language: "zh-CN", summary: "调查旧宅", createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" },
    overview: "原始脉络",
    sourceDocuments: [{ id: "source", name: "原件.pdf", mediaType: "application/pdf", fileSha256: "a".repeat(64), normalizedTextSha256: "b".repeat(64), utf16Length: 100 }],
    passages: [{ ...anchor, utf16End: 100, headingPath: ["开场"], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
    chapters: [],
    scenes: [{ id: "scene", name: "门前", description: "一场调查", sourceRefs: [], synopsis: "进入旧宅", locationIds: ["hall"], npcIds: ["caretaker"], clueIds: [], handoutIds: [], suggestedCheckIds: [], keeperNotes: "" }],
    locations: [{ id: "hall", trueName: "秘密门厅", safePublicName: "门厅", aliases: ["大厅"], keeperOverview: "地点秘密", conditionalVariants: [], anchors: [anchor] }],
    locationEdges: [], items: [],
    npcs: [{ id: "caretaker", trueName: "教团首领", safePublicAlias: "看门人", aliases: [], role: "引路人", coreTruthConstraint: "隐藏身份", roleplayHooks: [], dialogueTopics: [], mergeEvidencePassageIds: [], anchors: [anchor] }],
    pregenCharacters: [{ id: "reporter", name: "记者", occupation: "记者", characteristics: { INT: 70 }, skills: { 侦查: 60 }, initialItemIds: [], publicBackstory: "受邀调查", secretHook: "私密身世", anchors: [] }],
    checks: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: ["保留这条提示"] },
    keeperGuide: { schemaVersion: 1, truth: "幕后真相", hook: "开始调查", pacing: "保持节奏", clueTrail: [], timeline: [], endings: [] },
    extensions: {
      [SESSION_ZERO_EXTENSION_KEY]: { publicPitch: "来调查旧宅", kpPacingNotes: ["秘密节奏"] },
      [ORIGINAL_SOURCE_EXTENSION_KEY]: { fileName: "原件.pdf", mimeType: "application/pdf", byteLength: 100, sha256: "a".repeat(64) },
      "third.party": { nested: { keep: true } },
    },
  };
}

function Harness({ initial, onChange, onDirtyChange, onDraftsChange }: {
  initial: ModulePackageV1; onChange: (next: ModulePackageV1) => void;
  onDirtyChange?: (dirty: boolean) => void; onDraftsChange?: (drafts: Record<string, string>) => void;
}) {
  const [value, setValue] = useState(initial);
  return <ModuleSectionJsonEditor modulePackage={value} onChange={next => { setValue(next); onChange(next); }} onDirtyChange={onDirtyChange} onDraftsChange={onDraftsChange} />;
}

const apply = () => fireEvent.click(screen.getByRole("button", { name: "应用本节修改" }));
const typeOverview = (text: string) => fireEvent.change(screen.getByLabelText("整体脉络 JSON"), { target: { value: text } });
const selectField = (index: number) => fireEvent.change(screen.getByLabelText("编辑内容"), { target: { value: String(index) } });
function chooseFile(value: unknown, text?: () => Promise<string>) {
  fireEvent.change(screen.getByLabelText("导入完整 JSON 文件"), { target: { files: [{ name: "module.json", text: text ?? (() => Promise.resolve(JSON.stringify(value))) }] } });
}

describe("ModuleSectionJsonEditor", () => {
  it("reads the V2 blueprint and preserves its unrelated fields and original references when applying", () => {
    const pkg = fixture();
    const before = JSON.stringify(pkg);
    const onChange = vi.fn();
    const dirty = vi.fn();
    render(<Harness initial={asModulePackageV1View(pkg)} onChange={onChange} onDirtyChange={dirty} />);
    expect(screen.getByRole("tab", { name: "场景 (1)" })).toBeTruthy();
    typeOverview(JSON.stringify("新的脉络"));
    expect(onChange).not.toHaveBeenCalled();
    expect(dirty).toHaveBeenLastCalledWith(true);
    apply();
    const next = extractModuleV2Blueprint(onChange.mock.calls[0]![0])!;
    expect(next.overview).toBe("新的脉络");
    expect(next.moduleId).toBe(pkg.moduleId);
    expect(next.revision).toBe(pkg.revision);
    expect(next.locations).toBe(pkg.locations);
    expect(next.pregenCharacters).toBe(pkg.pregenCharacters);
    expect(next.sourceDocuments).toBe(pkg.sourceDocuments);
    expect(next.passages).toBe(pkg.passages);
    expect(next.extensions).toBe(pkg.extensions);
    expect(next.diagnostics).toBe(pkg.diagnostics);
    expect(modulePackageV2Schema.safeParse(next).success).toBe(true);
    expect(JSON.stringify(pkg)).toBe(before);
    expect(dirty).toHaveBeenLastCalledWith(false);
  });

  it("does no full-package serialization or schema validation while opening, switching or typing", () => {
    const pkg = fixture();
    pkg.npcs = Array.from({ length: 2_000 }, (_, index) => ({ ...pkg.npcs[0]!, id: `npc-${index}`, coreTruthConstraint: "长篇背景".repeat(1_000) }));
    pkg.scenes[0]!.npcIds = ["npc-0"];
    const view = asModulePackageV1View(pkg);
    const stringify = vi.spyOn(JSON, "stringify");
    const parse = vi.spyOn(modulePackageV2Schema, "safeParse");
    render(<ModuleSectionJsonEditor modulePackage={view} onChange={vi.fn()} />);
    typeOverview('"正在输入');
    fireEvent.click(screen.getByRole("tab", { name: "人物 (2000)" }));
    const text = screen.getByLabelText("人物 JSON") as HTMLTextAreaElement;
    expect(JSON.parse(text.value).id).toBe("npc-0");
    expect(text.value.length).toBeLessThan(10_000);
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    expect(JSON.parse(text.value).id).toBe("npc-1");
    expect(parse).not.toHaveBeenCalled();
    expect(stringify.mock.calls.some(call => call[0] === pkg || call[0] === view || call[0] === pkg.npcs)).toBe(false);
  });

  it("keeps drafts between tabs and pages, and discards only the current draft", () => {
    const pkg = fixture();
    pkg.scenes.push({ ...pkg.scenes[0]!, id: "scene-2", name: "二楼" });
    const dirty = vi.fn(); const drafts = vi.fn();
    render(<Harness initial={asModulePackageV1View(pkg)} onChange={vi.fn()} onDirtyChange={dirty} onDraftsChange={drafts} />);
    typeOverview('"未应用的脉络"');
    fireEvent.click(screen.getByRole("tab", { name: "场景 (2)" }));
    const first = (screen.getByLabelText("场景 JSON") as HTMLTextAreaElement).value;
    fireEvent.change(screen.getByLabelText("场景 JSON"), { target: { value: first.replace("门前", "门外") } });
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    expect((screen.getByLabelText("场景 JSON") as HTMLTextAreaElement).value).toContain("二楼");
    fireEvent.click(screen.getByRole("button", { name: "上一项" }));
    expect((screen.getByLabelText("场景 JSON") as HTMLTextAreaElement).value).toContain("门外");
    fireEvent.click(screen.getByRole("button", { name: "放弃本节未保存修改" }));
    expect(dirty).toHaveBeenLastCalledWith(true);
    expect(drafts).toHaveBeenLastCalledWith({ '["overview"]': '"未应用的脉络"' });
    fireEvent.click(screen.getByRole("tab", { name: "概览与入场 Session-0" }));
    expect((screen.getByLabelText("整体脉络 JSON") as HTMLTextAreaElement).value).toBe('"未应用的脉络"');
    fireEvent.click(screen.getByRole("button", { name: "放弃本节未保存修改" }));
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(drafts).toHaveBeenLastCalledWith({});
  });

  it("keeps an oversized single item out of the textarea while allowing other sections", () => {
    const pkg = fixture();
    pkg.overview = "长篇模组".repeat(30_000);
    render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(pkg)} onChange={vi.fn()} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/本项内容较长/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "📥 导出完整 JSON 文件" }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "预设调查员 (1)" }));
    expect((screen.getByLabelText("预设调查员 JSON") as HTMLTextAreaElement).value).toContain("私密身世");
    expect(screen.queryByText(/本项内容较长/)).toBeNull();
  });

  it("restores parent-held drafts once without overwriting current typing", () => {
    const pkg = asModulePackageV1View(fixture()); const onDraftsChange = vi.fn();
    const { rerender } = render(<ModuleSectionJsonEditor modulePackage={pkg} onChange={vi.fn()} initialDrafts={{ '["overview"]': '"恢复的草稿"' }} onDraftsChange={onDraftsChange} />);
    expect((screen.getByLabelText("整体脉络 JSON") as HTMLTextAreaElement).value).toBe('"恢复的草稿"');
    typeOverview('"继续编辑"');
    rerender(<ModuleSectionJsonEditor modulePackage={pkg} onChange={vi.fn()} initialDrafts={{ '["overview"]': '"旧草稿"' }} onDraftsChange={onDraftsChange} />);
    expect((screen.getByLabelText("整体脉络 JSON") as HTMLTextAreaElement).value).toBe('"继续编辑"');
    expect(onDraftsChange).toHaveBeenLastCalledWith({ '["overview"]': '"继续编辑"' });
  });

  it("shows local syntax errors and rejects invalid schema and dangling references on apply", () => {
    const onChange = vi.fn();
    render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(fixture())} onChange={onChange} />);
    typeOverview('"缺少结尾');
    fireEvent.blur(screen.getByLabelText("整体脉络 JSON"));
    expect(screen.getByRole("alert").textContent).toContain("JSON 语法有误");
    typeOverview("{}"); apply();
    expect(screen.getByRole("alert").textContent).toContain("overview");
    fireEvent.click(screen.getByRole("tab", { name: "场景 (1)" }));
    const scene = JSON.parse((screen.getByLabelText("场景 JSON") as HTMLTextAreaElement).value);
    scene.locationIds = ["missing"];
    fireEvent.change(screen.getByLabelText("场景 JSON"), { target: { value: JSON.stringify(scene) } }); apply();
    expect(screen.getByRole("alert").textContent).toContain("locationIds");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("edits Session-0 without replacing other extensions and rejects unknown extension fields", () => {
    const pkg = fixture(); const onChange = vi.fn();
    render(<Harness initial={asModulePackageV1View(pkg)} onChange={onChange} />);
    selectField(2);
    fireEvent.change(screen.getByLabelText("Session-0 入场说明 JSON"), { target: { value: JSON.stringify({ publicPitch: "新的邀请", madeUp: true }) } }); apply();
    expect(screen.getByRole("alert").textContent).toContain("madeUp");
    fireEvent.change(screen.getByLabelText("Session-0 入场说明 JSON"), { target: { value: JSON.stringify({ publicPitch: "新的邀请", kpPacingNotes: ["秘密节奏"] }) } }); apply();
    const next = extractModuleV2Blueprint(onChange.mock.calls[0]![0])!;
    expect(next.extensions[SESSION_ZERO_EXTENSION_KEY]).toEqual({ publicPitch: "新的邀请", kpPacingNotes: ["秘密节奏"] });
    expect(next.extensions[ORIGINAL_SOURCE_EXTENSION_KEY]).toBe(pkg.extensions[ORIGINAL_SOURCE_EXTENSION_KEY]);
    expect(next.extensions["third.party"]).toBe(pkg.extensions["third.party"]);
  });

  it("edits V1 sections without promoting or serializing the entire legacy package", () => {
    const pkg = structuredClone(asModulePackageV1View(fixture()));
    const onChange = vi.fn();
    render(<Harness initial={pkg} onChange={onChange} />);
    typeOverview('"旧版的新脉络"'); apply();
    expect(onChange.mock.calls[0]![0].overview).toBe("旧版的新脉络");
    expect(extractModuleV2Blueprint(onChange.mock.calls[0]![0])).toBeUndefined();
    fireEvent.click(screen.getByRole("tab", { name: "线索与检定" })); selectField(1);
    expect((screen.getByLabelText("检定 JSON") as HTMLTextAreaElement).value).toBe("[]");
    fireEvent.click(screen.getByRole("tab", { name: "预设调查员 (0)" }));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("blocks stale section drafts rather than overwriting external edits", () => {
    const pkg = fixture(); const onChange = vi.fn();
    const { rerender } = render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(pkg)} onChange={onChange} />);
    typeOverview('"我的修改"');
    rerender(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View({ ...pkg, overview: "外部更新" })} onChange={onChange} />);
    apply();
    expect(screen.getByRole("alert").textContent).toContain("已经在其他位置更新");
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["moduleId", "revision", "sourceDocuments", "passages", "original"])("protects %s during complete-file import", async field => {
    const pkg = fixture(); const imported = structuredClone(pkg); const onChange = vi.fn();
    if (field === "moduleId") imported.moduleId = "another-module";
    if (field === "revision") imported.revision += 1;
    if (field === "sourceDocuments") imported.sourceDocuments[0]!.name = "替换.pdf";
    if (field === "passages") imported.passages[0]!.headingPath = ["另一个标题"];
    if (field === "original") delete imported.extensions[ORIGINAL_SOURCE_EXTENSION_KEY];
    render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(pkg)} onChange={onChange} />);
    chooseFile(imported);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/编号和修订号|原件引用/));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("imports a full V2 JSON file losslessly and surfaces syntax, schema, and read failures", async () => {
    const pkg = fixture(); const onChange = vi.fn();
    render(<Harness initial={asModulePackageV1View(pkg)} onChange={onChange} />);
    chooseFile(null, () => Promise.resolve("{"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("JSON 语法有误"));
    chooseFile({ ...pkg, unsupported: true });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("unsupported"));
    chooseFile(null, () => Promise.reject(new Error("读取中断")));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("读取中断"));
    const imported = { ...pkg, overview: "文件中的修改" };
    chooseFile(imported);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(extractModuleV2Blueprint(onChange.mock.calls[0]![0])).toEqual(imported);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("exports the full blueprint instead of its bounded V1 view or unapplied draft", async () => {
    const pkg = fixture(); const createObjectURL = vi.fn((_blob: Blob) => "blob:module");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(pkg)} onChange={vi.fn()} />);
    typeOverview('"未应用"');
    fireEvent.click(screen.getByRole("button", { name: "📥 导出完整 JSON 文件" }));
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
    const result = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsText(blob!);
    });
    expect(JSON.parse(result)).toEqual(pkg);
    expect(click).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith("blob:module"));
    expect(screen.getByRole("button", { name: "📤 导入完整 JSON 文件" }).hasAttribute("disabled")).toBe(true);
  });

  it("ignores a late file read after switching modules and disables mutation controls", async () => {
    let resolve!: (text: string) => void;
    const pending = new Promise<string>(done => { resolve = done; });
    const pkg = fixture(); const onChange = vi.fn();
    const { rerender } = render(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View(pkg)} onChange={onChange} />);
    chooseFile(null, () => pending);
    rerender(<ModuleSectionJsonEditor modulePackage={asModulePackageV1View({ ...pkg, moduleId: "new-module" })} onChange={onChange} disabled />);
    resolve(JSON.stringify(pkg));
    await waitFor(() => expect(screen.getByRole("button", { name: "📤 导入完整 JSON 文件" }).hasAttribute("disabled")).toBe(true));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText("整体脉络 JSON").hasAttribute("disabled")).toBe(true);
  });
});
