// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ModulePackageV1 } from "@coc-room/protocol";
import { miniModule } from "../../test/scenarios/mini-investigation";
import { SceneEntityGuidance } from "./SceneEntityGuidance";
import { ClueDiscoveryGuidance } from "./ClueDiscoveryGuidance";

afterEach(cleanup);

it.each([true, false])("humanizes JSON conditions and introduction branches with compact=%s without changing chosen drafts", compact => {
  const scene = miniModule.scenes[0]!;
  // 条件必须引用真实地点，避免未知引用降级为说明文字而漏测格式化。
  const location = { id: "location-hidden", name: "剧院侧门", description: "", aliases: [], sourceRefs: [] };
  const modulePackage: ModulePackageV1 = { ...miniModule, locations: [...miniModule.locations, location] };
  const rawCondition = JSON.stringify({ kind: "all", items: [{ kind: "at_location", locationId: location.id }], description: `<!-- coc-room-pdf-page:2 -->等 ${scene.id}` });
  const entry = { kind: "npc" as const, entityId: "npc-actor", name: "[VISIBLE_TEXT]演员[/VISIBLE_TEXT]", text: `<!-- coc-room-pdf-vision:2 -->在 ${scene.id} 登场`, when: { title: scene.id, text: rawCondition, kind: "advice" as const, sources: [] } };
  const choose = vi.fn();
  const view = render(<SceneEntityGuidance modulePackage={modulePackage} compact={compact} name={scene.id} text="" legacyText={`[VISIBLE_TEXT]旧介绍 ${scene.id}[/VISIBLE_TEXT]`} entries={[entry]} onChoose={choose} />);
  expect(view.container.textContent).toContain(scene.name);
  expect(view.container.textContent).toContain(`位于「${location.name}」`);
  expect(view.container.textContent).not.toMatch(/"kind"|location-hidden|coc-room-pdf|VISIBLE_TEXT/u);
  expect(view.container.textContent).not.toContain(scene.id);
  fireEvent.click(screen.getByRole("button", { name: `采用本幕介绍：${scene.name}` }));
  expect(choose).toHaveBeenCalledWith(entry.text, entry.name);
  expect(entry.when.text).toBe(rawCondition);
});

it.each(["scene", "clue"])("passes verified text and source jumps through %s condition guidance", kind => {
  const sourceId = "private-source";
  const excerpt = "😀演员只在调查员询问后回答。";
  const sourceText = `前文\n${excerpt}\n后文`;
  const note = { title: "登场条件", text: "等调查员询问。", kind: "source" as const, sources: [{ sourceId, excerpt }] };
  const modulePackage: ModulePackageV1 = { ...miniModule, sourceDocuments: [{ id: sourceId, name: "主持原稿", mediaType: "text/plain" }] };
  const jump = vi.fn();
  const options = { sourceTextBySourceId: new Map([[sourceId, sourceText]]), onJumpToSource: jump };
  if (kind === "scene") {
    render(<SceneEntityGuidance {...options} modulePackage={modulePackage} name="演员" text="演员抬头。" entries={[{ kind: "npc", entityId: "actor", name: "演员", text: "演员抬头。", when: note }]} />);
  } else {
    const clue = miniModule.clues[0]!;
    const when = { ...note, text: JSON.stringify({ kind: "has_clue", clueId: clue.id }) };
    modulePackage.keeperGuide = { schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "", preparation: {
      truth: note, hook: note, essentials: [note], playerBriefing: note, timeline: [], cast: [], scenes: [], endings: [], publicClues: [{ clueId: clue.id, text: clue.revealText!, when }],
    } };
    const guidance = render(<ClueDiscoveryGuidance compact modulePackage={modulePackage} clueId={clue.id} publicText={clue.revealText!} />);
    expect(guidance.container.textContent).toContain(`已获得线索「${clue.name}」`);
    guidance.rerender(<ClueDiscoveryGuidance {...options} modulePackage={modulePackage} clueId={clue.id} publicText={clue.revealText!} />);
  }
  expect(screen.getByText(excerpt)).toBeTruthy();
  expect(screen.queryByText(sourceId)).toBeNull();
  fireEvent.click(screen.getByText(/展开原文依据/u));
  fireEvent.click(screen.getByRole("button", { name: "📖 在原文中定位" }));
  const start = sourceText.indexOf(excerpt);
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({ sourceId, start, end: start + excerpt.length }));
});
