// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildOriginalSourceExtension, type KeeperGuideV1, type ModulePackageV1 } from "@coc-room/protocol";
import { getRepository } from "../../data/repository";
import { miniModule } from "../../test/scenarios/mini-investigation";
import { KeeperGuideContentV2, KeeperGuidePanelV2 } from "./KeeperGuidePanelV2";
import * as keeperRuns from "../../ai/keeper-guide";
import { GuideNote, KeeperPreparationReader } from "./KeeperPreparationReader";
import { useModuleOriginalPdf } from "./useModuleOriginalPdf";
import { ClueDiscoveryGuidance } from "./ClueDiscoveryGuidance";

vi.mock("../module/PdfSourceViewer", () => ({ PdfSourceViewer: ({ originalPdf }: { originalPdf: { fileName?: string } }) => <div>PDF 原件：{originalPdf.fileName}</div> }));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("lets the keeper read the authoritative preparation and inspect stored source context from the live desk", async () => {
  const source = { title: "乐团为什么失踪", text: "乐团被地下室的仪式困住。", kind: "source" as const, sources: [{ sourceId: "source-live-reference", excerpt: "乐团被地下室的仪式困住。" }] };
  const advice = { title: "玩家没找到曲目单时", text: "可以让场务提起昨夜的演出。", kind: "advice" as const, sources: [] };
  const guide: KeeperGuideV1 = { schemaVersion: 1, truth: "旧简版摘要不会替代带出处的参考", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "",
    preparation: { truth: source, hook: { ...source, title: "为什么来到剧院" }, playerBriefing: { ...source, title: "玩家委托" }, essentials: [{ ...source, title: "开场前要记住" }],
      timeline: [], endings: [{ ...source, title: "如何结束仪式" }], cast: [],
      scenes: [{ sceneId: miniModule.scenes[0]!.id, purpose: { ...source, title: "本幕作用" }, openingDraft: "唱片室内只剩雨声。", actions: [], exits: [], pitfalls: [advice] }],
    },
  };
  const modulePackage: ModulePackageV1 = { ...miniModule, moduleId: "module-live-reference-reader", keeperGuide: guide, sourceDocuments: [{ id: "source-live-reference", name: "剧院原文", mediaType: "text/plain" }] };
  await (await getRepository()).saveModule({ package: modulePackage, sourceText: "昨夜剧院停电。乐团被地下室的仪式困住。曲目单可以解除仪式。" });
  const ui = render(<KeeperGuideContentV2 guide={guide} modulePackage={modulePackage} />);
  expect(within(screen.getByLabelText("第一次带这个模组")).queryByText(guide.truth)).toBeNull();
  expect((screen.getByLabelText("旧版补充参考") as HTMLDetailsElement).open).toBe(false);
  const truth = screen.getByRole("heading", { name: "乐团为什么失踪" }).closest("article")!;
  fireEvent.click(within(truth).getByText("展开原文依据（1 处）"));
  fireEvent.click(await within(truth).findByText("查看前后文"));
  expect(within(truth).getByText("昨夜剧院停电。乐团被地下室的仪式困住。曲目单可以解除仪式。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "每一幕怎么带" }));
  expect(screen.getByText(advice.text)).toBeTruthy();
  expect(screen.getByText("主持建议")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "采用为这一幕的玩家开场" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "调查途径与结局" }));
  expect(screen.getByText("如何结束仪式")).toBeTruthy();
  ui.rerender(<KeeperGuideContentV2 guide={guide} modulePackage={{ ...modulePackage, moduleId: "module-without-local-source" }} />);
  const nextTruth = screen.getByRole("heading", { name: "乐团为什么失踪" }).closest("article")!;
  fireEvent.click(within(nextTruth).getByText("展开原文依据（1 处）"));
  expect(within(nextTruth).getByText(/当前未附完整原文/)).toBeTruthy();
  expect(within(nextTruth).queryByText("查看前后文")).toBeNull();
});

it("continues displaying an older guide that has no evidence-backed preparation", () => {
  const guide: KeeperGuideV1 = { schemaVersion: 1, truth: "旧模组真相", hook: "旧委托", clueTrail: [], timeline: [], endings: [], pacing: "旧版节奏建议" };
  render(<KeeperGuideContentV2 guide={guide} modulePackage={miniModule} />);
  expect(screen.getByText("旧模组真相")).toBeTruthy();
  expect(screen.getByText("旧版节奏建议")).toBeTruthy();
});

it("cleans legacy fallback prose and resolves titles without rewriting the stored guide", () => {
  const truth = "<!-- coc-room-pdf-page:1 -->\n[VISIBLE_TEXT]\n旧模组真相\n[/VISIBLE_TEXT]";
  const guide: KeeperGuideV1 = { schemaVersion: 1, truth, hook: "", timeline: [], endings: [], pacing: "",
    clueTrail: [{ title: miniModule.scenes[0]!.id + " 的调查", goal: "[VISUAL_DESCRIPTION]雨夜[/VISUAL_DESCRIPTION]", leadIn: "", keyClues: [], ifStuck: "" }] };
  render(<KeeperGuideContentV2 guide={guide} modulePackage={miniModule} />);
  expect(screen.getByText("旧模组真相")).toBeTruthy();
  expect(screen.getByText("1. " + miniModule.scenes[0]!.name + " 的调查")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/coc-room-pdf|VISIBLE_TEXT|VISUAL_DESCRIPTION/u);
  expect(guide.truth).toBe(truth);
});

it("loads one revision of the original lazily and shares repeated and concurrent requests", async () => {
  const repository = await getRepository();
  const bytes = new Uint8Array([37, 80, 68, 70]);
  const original = { fileName: "原版.pdf", mimeType: "application/pdf" as const, byteLength: bytes.length, sha256: "C".repeat(64) };
  const load = vi.spyOn(repository, "loadModuleOriginalSource").mockResolvedValue({ ...original, sha256: original.sha256.toLowerCase(), bytes });
  const pkg = { ...miniModule, moduleId: "module-original-hook", extensions: buildOriginalSourceExtension(original) };
  const first = renderHook(({ value }: { value: ModulePackageV1 }) => useModuleOriginalPdf(value), { initialProps: { value: pkg } });
  const second = renderHook(() => useModuleOriginalPdf(pkg));
  expect(load).not.toHaveBeenCalled();
  expect(first.result.current).toBe(second.result.current);
  const request = first.result.current!.loadBytes!();
  expect(second.result.current!.loadBytes!()).toBe(request);
  expect(await request).toEqual(bytes);
  expect(await first.result.current!.loadBytes!()).toEqual(bytes);
  expect(load).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledWith(pkg.moduleId, pkg.revision);
  first.rerender({ value: { ...pkg, revision: pkg.revision + 1 } });
  expect(first.result.current).not.toBe(second.result.current);
  await first.result.current!.loadBytes!();
  expect(load).toHaveBeenLastCalledWith(pkg.moduleId, pkg.revision + 1);
});

it("does not offer an undeclared original or load bytes from a different original", async () => {
  const repository = await getRepository();
  const load = vi.spyOn(repository, "loadModuleOriginalSource").mockResolvedValue({ fileName: "另一份.pdf", mimeType: "application/pdf", byteLength: 1, sha256: "b".repeat(64), bytes: new Uint8Array([1]) });
  const original = { fileName: "正确原件.pdf", mimeType: "application/pdf" as const, byteLength: 1, sha256: "a".repeat(64) };
  const absent = renderHook(() => useModuleOriginalPdf(miniModule));
  expect(absent.result.current).toBeUndefined();
  expect(load).not.toHaveBeenCalled();
  const declared = renderHook(() => useModuleOriginalPdf({ ...miniModule, moduleId: "module-original-mismatch", extensions: buildOriginalSourceExtension(original) }));
  expect(await declared.result.current!.loadBytes!()).toBeUndefined();
});

it("shows manual generation progress and retains it when the panel remounts", () => {
  let running = false;
  vi.spyOn(keeperRuns, "isKeeperGuideRunning").mockImplementation(() => running);
  vi.spyOn(keeperRuns, "startKeeperGuideRun").mockImplementation(async options => {
    running = true;
    options.onProgress?.({ fraction: 0.5, stageLabel: "正在整理人物扮演要点", elapsedMs: 28_000 });
  });
  const pkg = { ...miniModule, moduleId: "module-manual-guide-progress" };
  const view = render(<KeeperGuidePanelV2 modulePackage={pkg} />);
  fireEvent.click(screen.getByText("主持参考 · 仅 KP"));
  fireEvent.click(screen.getByRole("button", { name: "生成主持导引" }));
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
  expect(screen.getByRole("status").textContent).toBe("正在整理人物扮演要点");
  expect(screen.getByText("已耗时 00:28")).toBeTruthy();
  view.unmount();
  render(<KeeperGuidePanelV2 modulePackage={pkg} />);
  fireEvent.click(screen.getByText("主持参考 · 仅 KP"));
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("50");
  expect(screen.getByText("已耗时 00:28")).toBeTruthy();
});

it.each(["content", "preparation", "note", "clue"] as const)("passes a supplied PDF through the %s reading entry", entry => {
  const note = { title: "原件引文", text: "曲目单指向地下室。", kind: "source" as const, sources: [{ sourceId: "source-pdf-reference", excerpt: "曲目单指向地下室。" }] };
  const guide: KeeperGuideV1 = { schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "", preparation: { truth: note, hook: { ...note, title: "开场" }, playerBriefing: { ...note, title: "玩家背景" }, essentials: [], timeline: [], endings: [], cast: [], scenes: [], publicClues: [{ clueId: miniModule.clues[0]!.id, text: "已找到曲目单。", when: note }] } };
  const pkg: ModulePackageV1 = { ...miniModule, keeperGuide: guide, sourceDocuments: [{ id: "source-pdf-reference", name: "原文", mediaType: "text/plain" }] };
  const options = { modulePackage: pkg, sourceText: "曲目单指向地下室。", originalPdf: { fileName: "剧院原件.pdf", data: new Uint8Array([1]) } };
  render(entry === "content" ? <KeeperGuideContentV2 {...options} guide={guide} /> : entry === "preparation" ? <KeeperPreparationReader {...options} /> : entry === "clue" ? <ClueDiscoveryGuidance {...options} clueId={miniModule.clues[0]!.id} publicText="已找到曲目单。" /> : <GuideNote {...options} note={note} />);
  const truth = screen.getByRole("heading", { name: note.title }).closest("article")!;
  fireEvent.click(within(truth).getByText("展开原文依据（1 处）"));
  fireEvent.click(within(truth).getByRole("button", { name: "📖 在原文中定位" }));
  expect(screen.getByText("PDF 原件：剧院原件.pdf")).toBeTruthy();
});
