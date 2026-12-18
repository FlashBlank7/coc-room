import {
  extractModuleV2Blueprint, formatConditionForDisplay, isTruncatedSourceFragment, sanitizeKeeperNoteTitle,
  type AnchorRefV2, type ModulePackageV1,
} from "@coc-room/protocol";
import { ModuleRichText } from "../../../module/ModuleRichText";
import { Button } from "../../../ui/Button";
import type { DirectCheckPreset } from "../DirectCheckComposer";
import { SourceLink, type DirectorTools } from "./director-tools";

const difficulties = { regular: "常规", hard: "困难", extreme: "极难" };
const refs = (anchors: AnchorRefV2[]) => anchors.map(a => ({ sourceId: a.sourceId, start: a.utf16Start, end: a.utf16End, excerpt: a.exactQuote }));
type Sources = Parameters<typeof SourceLink>[0]["refs"];
type Note = { title: string; lines: string[]; sources: Sources; here: boolean };
type Ending = Note & { group: string; condition: string; outcome: string; reward: string; logic?: string };
const normalize = (value: string) => value.normalize("NFKC").toUpperCase().replace(/[\s\p{P}]+/gu, "");
const groups = ["HE", "NE", "BE", "其他结局"];
const endingType = /\b(?:HE|NE|BE)\b/u;
const endingName = (title: string) => normalize(title.normalize("NFKC").toUpperCase().replace(endingType, ""));

function collectNotes(tools: DirectorTools, sceneId: string) {
  const { pkg, local, display, names } = tools;
  const guide = pkg.keeperGuide;
  const blueprint = extractModuleV2Blueprint(pkg);
  const scene = pkg.scenes.find(row => row.id === sceneId);
  const prepared = guide?.preparation?.scenes.find(row => row.sceneId === sceneId);
  const notes = new Map<string, Note>();
  const endings: Ending[] = [];
  const clean = (raw: string) => {
    const text = display(raw).trim();
    return text === "详见原文" ? "" : text;
  };
  const add = (title: string, body: string[], sources: Sources = [], here = false, condition = "") => {
    const lines = [...new Set(body.map(clean).filter(Boolean))];
    const label = clean(title);
    if (!lines.length && !label) return;
    const key = normalize(lines.join("\n") || label) + "|" + condition;
    const previous = notes.get(key);
    if (previous) {
      previous.here ||= here;
      if (!previous.sources.length) previous.sources = sources;
      return;
    }
    if (condition && !lines.includes(condition)) lines.push(condition);
    notes.set(key, { title: lines.includes(label) ? "" : label, lines, sources, here });
  };
  const ending = (raw: string, condition: string, outcome: string, extra = "", sources: Sources = [], reward = "", logic?: string) => {
    const title = clean(raw) || sanitizeKeeperNoteTitle("", outcome || extra, names);
    const group = title.normalize("NFKC").toUpperCase().match(endingType)?.[0] ?? "其他结局";
    const lines = [...new Set([condition, outcome, extra, reward && "理智奖励 · " + reward].filter(line => line && line !== title))];
    const row = { title, condition, outcome, reward, logic, lines, group, sources, here: false };
    const index = endings.findIndex(old => {
      if (old.group !== group || endingName(old.title) !== endingName(title)) return false;
      if (logic && old.logic && logic !== old.logic) return false;
      if (reward && old.reward && normalize(reward) !== normalize(old.reward)) return false;
      if (condition && old.condition && normalize(condition) !== normalize(old.condition)) return false;
      return !outcome || !old.outcome || old.lines.some(line => normalize(line).includes(normalize(outcome)))
        || lines.some(line => normalize(line).includes(normalize(old.outcome)));
    });
    if (index < 0) endings.push(row);
    else {
      const old = endings[index]!;
      const combined = [...old.lines, ...lines].sort((a, b) => b.length - a.length);
      const unique = new Map<string, string>();
      for (const line of combined) {
        const key = normalize(line);
        if (![...unique.keys()].some(other => other.includes(key))) unique.set(key, line);
      }
      old.lines = [...unique.values()];
      if (!old.sources.length) old.sources = sources;
      old.condition ||= condition;
      old.reward ||= reward;
      old.outcome ||= outcome;
    }
  };
  const related = (id: string) => id === sceneId || local.has(id);
  const stageRefs = scene?.sourceRefs ?? pkg.locations.find(row => row.id === sceneId)?.sourceRefs ?? [];
  const near = (sources: Sources) => sources.some(source => stageRefs.some(ref =>
      "start" in source && "end" in source && source.start !== undefined && source.end !== undefined &&
      ref.sourceId === source.sourceId && source.start < ref.end && ref.start < source.end));
  for (const row of blueprint?.endings ?? []) {
    ending(row.title, formatConditionForDisplay(row.condition, names), clean(row.publicOutcomeDraft),
      clean(row.keeperEpilogueNotes), refs(row.anchors), clean(row.sanRewardFormula ?? ""), JSON.stringify(row.condition));
  }
  for (const row of guide?.endings ?? []) ending(row.title, clean(row.condition), clean(row.outcome));
  for (const row of guide?.preparation?.endings ?? []) ending(row.title, "", clean(row.text), "", row.sources);
  const reminders = new Set<string>();
  for (const rule of blueprint?.sentinelRules ?? []) {
    const summary = clean(rule.summary);
    if (isTruncatedSourceFragment(summary)) continue;
    reminders.add(normalize(summary));
    const source = refs(rule.anchors);
    const condition = formatConditionForDisplay(rule.triggerCondition, names);
    if (rule.category === "ending") ending(rule.title, condition, summary, "", source);
    else add(isTruncatedSourceFragment(rule.title) ? "" : rule.title, [summary], source,
      near(source) || related(rule.id) || (rule.triggerCondition?.kind === "at_location" && related(rule.triggerCondition.locationId)), condition);
  }
  for (const row of guide?.timeline ?? []) {
    const text = clean(row.event);
    if (!isTruncatedSourceFragment(text) && !reminders.has(normalize(text))) add(isTruncatedSourceFragment(row.when) ? "" : row.when, [text]);
  }
  for (const row of guide?.preparation?.timeline ?? []) {
    const text = clean(row.text);
    if (!isTruncatedSourceFragment(text) && !reminders.has(normalize(text))) add(row.title, [text], row.sources, near(row.sources));
  }
  if (scene) add(display(scene.name) + " · 主持提示", [scene.synopsis, scene.keeperNotes ?? ""], scene.sourceRefs, true);
  if (prepared) {
    add(prepared.purpose.title, [prepared.purpose.text], prepared.purpose.sources, true);
    for (const action of prepared.actions) add(action.intent, [action.response.text], action.response.sources, true);
    for (const note of [...prepared.exits, ...prepared.pitfalls]) add(note.title, [note.text], note.sources, true);
  }
  for (const step of guide?.clueTrail ?? []) {
    add(step.title, [step.goal, step.leadIn, step.ifStuck, ...step.keyClues.map(clue =>
      [clue.summary, clue.pointsTo].filter(Boolean).join(" → "))],
      pkg.scenes.find(row => row.id === step.sceneId)?.sourceRefs, !!step.sceneId && related(step.sceneId));
  }
  if (guide?.pacing) add("节奏建议", [guide.pacing]);
  const titles = new Set<string>();
  for (const note of pkg.keeperNotes) {
    const content = clean(note.content);
    if (!content || (isTruncatedSourceFragment(content) && !content.includes("\n")) || reminders.has(normalize(content)) ||
      endings.some(row => row.lines.includes(content))) continue;
    const heading = clean(note.title);
    const topic = content.includes("|") ? content.split("\n")[0]!.replace(/\|/gu, " ").trim() : content;
    const title = sanitizeKeeperNoteTitle(titles.has(heading) || heading === content ? "" : heading, topic, names);
    titles.add(heading);
    add(title, [content], note.sourceRefs, note.relatedEntityIds.some(related) || near(note.sourceRefs));
  }
  return { notes: [...notes.values()], endings };
}

export function DirectorNotes({ tools, sceneId, onPrepareCheck }: {
  tools: DirectorTools; sceneId: string; onPrepareCheck?(preset: DirectCheckPreset): void;
}) {
  const { pkg, local, display } = tools;
  const { notes, endings } = collectNotes(tools, sceneId);
  const currentCheck = (row: ModulePackageV1["suggestedChecks"][number]) =>
    !tools.stage || local.has(row.id) || tools.checks.some(check => check.skill === row.skill);
  const renderChecks = (checks: ModulePackageV1["suggestedChecks"]) => <div className="grid min-w-0 gap-2">
      {checks.map(check => <article aria-label={"检定参考：" + display(check.skill)}
        key={check.id} className="grid gap-1 rounded border border-zinc-800 bg-zinc-950/50 p-2">
        <div className="flex flex-wrap items-center gap-2">
          <b className="mr-auto text-ink">{display(check.skill)} · {difficulties[check.difficulty]}</b>
          {onPrepareCheck && <Button className="h-7 px-2 text-xs" variant="secondary" disabled={tools.disabled}
            onClick={() => onPrepareCheck({ skill: check.skill, difficulty: check.difficulty })}>发起此检定</Button>}
        </div>
        {check.purpose && <ModuleRichText text={display(check.purpose)} />}
        {check.onSuccess && <ModuleRichText className="text-emerald-200" text={"成功 · " + display(check.onSuccess)} />}
        {check.onFailure && <ModuleRichText className="text-amber-200" text={"失败 · " + display(check.onFailure)} />}
        <SourceLink tools={tools} refs={check.sourceRefs} />
      </article>)}
  </div>;
  const renderNote = (note: Note, i: number) => <article key={i} className="grid min-w-0 gap-1 rounded border border-zinc-800 bg-zinc-950/50 p-2">
    {note.title && <b className="text-brass">{"group" in note && "可能的结局 · "}{note.title}</b>}
    {note.lines.map((text, index) => <ModuleRichText key={index} text={text} />)}
    <SourceLink tools={tools} refs={note.sources} />
  </article>;
  const heading = "cursor-pointer rounded bg-zinc-900 px-2 py-2 font-semibold text-brass";
  return <div className="grid min-w-0 gap-2 text-xs leading-5 text-zinc-300">
    <details open>
      <summary className={heading}>本幕关键检定与事件提醒</summary>
      {!pkg.suggestedChecks.length && <p>模组没有预设检定。你可以直接发起检定，也可以等玩家提出行动后再裁定。</p>}
      {renderChecks(pkg.suggestedChecks.filter(currentCheck))}
      {notes.filter(row => row.here).map(renderNote)}
    </details>
    <details>
      <summary className={heading}>模组时间线与带团备忘</summary>
      {notes.filter(row => !row.here).map(renderNote)}
      {renderChecks(pkg.suggestedChecks.filter(row => !currentCheck(row)))}
    </details>
    <details>
      <summary className={heading}>结局分支速查</summary>
      {!endings.length && <p>模组没有预设结局。</p>}
      {groups.map(group => {
        const rows = endings.filter(row => row.group === group);
        return rows.length > 0 && <section key={group}><h4 className="py-1 font-semibold">{group}</h4>{rows.map(renderNote)}</section>;
      })}
    </details>
  </div>;
}
