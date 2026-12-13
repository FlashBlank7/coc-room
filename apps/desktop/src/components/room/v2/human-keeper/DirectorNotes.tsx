import { extractModuleV2Blueprint, type AnchorRefV2, type ModuleConditionExprV2 } from "@coc-room/protocol";
import { Button } from "../../../ui/Button";
import type { DirectCheckPreset } from "../DirectCheckComposer";
import { SourceLink, type DirectorTools } from "./director-tools";
import { pinFirst } from "./sandbox-decks";

const difficulties = { regular: "常规", hard: "困难", extreme: "极难" };
const refs = (anchors: AnchorRefV2[]) => anchors.map(a => ({ sourceId: a.sourceId, start: a.utf16Start, end: a.utf16End, excerpt: a.exactQuote }));

function conditionText(value: ModuleConditionExprV2, names: ReadonlyMap<string, string>): string {
  switch (value.kind) {
    case "all": return "全部满足（" + value.items.map(item => conditionText(item, names)).join("、") + "）";
    case "any": return "满足其一（" + value.items.map(item => conditionText(item, names)).join("、") + "）";
    case "not": return "不满足（" + conditionText(value.item, names) + "）";
    case "has_clue": return "已获得「" + (names.get(value.clueId) ?? "相关线索") + "」";
    case "at_location": return "在「" + (names.get(value.locationId) ?? "相关地点") + "」";
    case "holds_item": return "持有「" + (names.get(value.itemId) ?? "相关物品") + "」";
    case "day_range": return [value.minDay !== undefined && "从第 " + value.minDay + " 天起",
      value.maxDay !== undefined && "至第 " + value.maxDay + " 天"].filter(Boolean).join(" ") || "不限日期";
    case "flag":
    case "quarantined_ref": return "请对照原文确认剧情条件";
  }
}

export function DirectorNotes({ tools, sceneId, onPrepareCheck }: {
  tools: DirectorTools; sceneId: string; onPrepareCheck?(preset: DirectCheckPreset): void;
}) {
  const { pkg, local, display, names } = tools;
  const guide = pkg.keeperGuide;
  const blueprint = extractModuleV2Blueprint(pkg);
  const prepared = guide?.preparation?.scenes.find(scene => scene.sceneId === sceneId);
  const scene = pkg.scenes.find(scene => scene.id === sceneId);
  const notes = [...(guide?.preparation?.timeline ?? []), ...(guide?.preparation?.endings ?? [])];
  return <div className="grid min-w-0 gap-3 text-xs leading-5 text-zinc-300">
    <h3 className="font-semibold text-brass">建议检定</h3>
    {!pkg.suggestedChecks.length && <p>模组没有预设检定。你可以直接发起检定，也可以等玩家提出行动后再裁定。</p>}
    <div className="grid max-h-[38vh] gap-2 overflow-y-auto">
      {pinFirst(pkg.suggestedChecks, local).map(check => <article aria-label={"检定参考：" + display(check.skill)}
        key={check.id} className="grid gap-1 rounded border border-zinc-800 bg-zinc-950/50 p-2">
        <div className="flex flex-wrap items-center gap-2">
          <b className="mr-auto text-ink">{display(check.skill)} · {difficulties[check.difficulty]}</b>
          {onPrepareCheck && <Button className="h-7 px-2 text-xs" variant="secondary" disabled={tools.disabled}
            onClick={() => onPrepareCheck({ skill: check.skill, difficulty: check.difficulty })}>发起此检定</Button>}
        </div>
        {check.purpose && <p>{display(check.purpose)}</p>}
        {check.onSuccess && <p className="text-emerald-200">成功 · {display(check.onSuccess)}</p>}
        {check.onFailure && <p className="text-amber-200">失败 · {display(check.onFailure)}</p>}
        <SourceLink tools={tools} refs={check.sourceRefs} />
      </article>)}
    </div>
    {scene && <article className="grid gap-1">
      <b className="text-brass">{display(scene.name)} · 主持提示</b>
      {scene.synopsis && <p>{display(scene.synopsis)}</p>}
      {scene.keeperNotes && <p>{display(scene.keeperNotes)}</p>}
      <SourceLink tools={tools} refs={scene.sourceRefs} />
      {prepared && <>
        <p>{display(prepared.purpose.text)}</p>
        <SourceLink tools={tools} refs={prepared.purpose.sources} />
        {prepared.actions.map((action, i) => <details key={i}><summary className="cursor-pointer">{display(action.intent)}</summary>
          {display(action.response.text)} <SourceLink tools={tools} refs={action.response.sources} /></details>)}
        {[...prepared.exits, ...prepared.pitfalls].map((note, i) => <p key={i}>{display(note.text)} <SourceLink tools={tools} refs={note.sources} /></p>)}
      </>}
    </article>}
    {guide?.clueTrail.map((step, i) => <details key={i} open={step.sceneId === sceneId}>
      <summary className="cursor-pointer text-brass">{display(step.title)}</summary>
      {[step.goal, step.leadIn, step.ifStuck].filter(Boolean).map((text, n) => <p key={n}>{display(text)}</p>)}
      {step.keyClues.map((clue, n) => <p key={n}>{display(clue.summary)} {clue.pointsTo && "→ " + display(clue.pointsTo)}</p>)}
      <SourceLink tools={tools} refs={pkg.scenes.find(row => row.id === step.sceneId)?.sourceRefs ?? []} />
    </details>)}
    {guide?.pacing && <p>节奏建议 · {display(guide.pacing)}</p>}
    {guide?.timeline.map((row, i) => <p key={i}><b>{display(row.when)}</b> · {display(row.event)}</p>)}
    {guide?.endings.map((row, i) => <article key={i}>
      <b className="text-brass">可能的结局 · {display(row.title)}</b>
      <p>{display(row.condition)}</p><p>{display(row.outcome)}</p>
    </article>)}
    {notes.map((row, i) => <article key={i}><b>{display(row.title)}</b><p>{display(row.text)}</p><SourceLink tools={tools} refs={row.sources} /></article>)}
    {blueprint?.sentinelRules.map(row => <article key={row.id}>
      <b>{display(row.title)}</b><p>{display(row.summary)}</p>
      {row.triggerCondition && <p>{conditionText(row.triggerCondition, names)}</p>}
      <SourceLink tools={tools} refs={refs(row.anchors)} />
    </article>)}
    {blueprint?.endings.map(row => <article key={row.id}>
      <b className="text-brass">可能的结局 · {display(row.title)}</b>
      <p>{conditionText(row.condition, names)}</p>
      <p>{display(row.keeperEpilogueNotes)}</p><p>{display(row.publicOutcomeDraft)}</p>
      <SourceLink tools={tools} refs={refs(row.anchors)} />
    </article>)}
    {pkg.keeperNotes.map(note => <details key={note.id}>
      <summary className="cursor-pointer text-brass">{display(note.title)}</summary>
      <p className="whitespace-pre-wrap">{display(note.content)}</p>
      <SourceLink tools={tools} refs={note.sourceRefs} />
    </details>)}
  </div>;
}
