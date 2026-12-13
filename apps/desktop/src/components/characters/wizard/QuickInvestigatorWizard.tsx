import { useMemo, useState } from "react";
import { type CharacterBriefingV1, type Coc7Character, type SessionZeroBriefV1 } from "@coc-room/protocol";
import { resolveVintagePortraitForSeat } from "../../../assets/seat-portraits";
import { auditCharacterCreation, evaluateCharacterReadiness } from "../../../lib/character-creation-guidance";
import { adjustFastSkillPoints, allocateFastSkillPreset, fastSkillPresets, type FastSkillPresetId } from "../../../lib/character-skill-allocation";
import { canRollQuickSet, quickBudget, quickPointBuy, quickProfile, rankQuickOccupations, rollQuickSet } from "../../../lib/rules/quick-investigator";
import type { OccupationEntry } from "../../../lib/rules/occupation-catalog";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Field";
import { CHARACTERISTIC_DIFF_LABELS as characteristicLabels } from "../../../lib/rules/chargen-rules-engine";
import { ScopedAiCompletionPanel, type ScopedAiCompletionPanelProps } from "./ScopedAiCompletionPanel";

const styles = { balanced: "🔍", field: "👁️", social: "🗣️", academic: "📚" };
const steps = ["选身份原型", "定属性与技能", "领入场动机与信物"];
const flavors: Record<string, string> = {
  journalist: "你习惯在采访结束后，多问最后一个问题。", police_detective: "现场有人说谎，你知道该从哪句问起。",
  doctor: "伤者还没开口，你已经注意到袖口的痕迹。", professor: "一行难辨的批注，让你想起失传多年的手稿。",
  antiquarian: "你一眼就能看出，柜台上的旧物曾属于谁。", soldier_veteran: "局面越混乱，你越能找到带同伴脱身的路。",
};
const personalHooks = ["我答应过一个人，要把真相带回来。", "这件事和我多年前的一次失误有关。", "我来寻找一位失去音讯的朋友。"];
const traits = ["沉着寡言", "过分好奇", "说到做到", "容易心软"];
const keepsakes = ["褪色的合照", "停走的怀表", "一封未寄出的信", "刻着名字的钥匙"];
const chip = "rounded-full border border-brass/30 px-3 py-1.5 text-sm text-zinc-300 hover:bg-brass/10 aria-pressed:border-brass aria-pressed:bg-brass/20 aria-pressed:text-amber-100";
const skillName = (s: Coc7Character["skills"][number]) => s.specialization ? `${s.name}（${s.specialization}）` : s.name;

export function QuickInvestigatorWizard({ character, step, onStep, onChange, onFull, onFinish, brief, briefing,
  inRoom, busy, saved, canSave, ai }: {
  character: Coc7Character;
  step: number;
  onStep(step: number): void;
  onChange(character: Coc7Character): void;
  onFull(): void;
  onFinish(): Promise<void>;
  brief?: SessionZeroBriefV1;
  briefing?: CharacterBriefingV1;
  inRoom: boolean;
  busy: boolean;
  saved: boolean;
  canSave: boolean;
  ai?: Pick<ScopedAiCompletionPanelProps, "draftId" | "baselineRevision" | "publicScenarioContext" | "requestCompletion">;
}) {
  const [style, setStyle] = useState<FastSkillPresetId>("balanced");
  const [error, setError] = useState<string>();
  const [adjustment, setAdjustment] = useState<string>();
  const [aiBusy, setAiBusy] = useState(false);
  const locked = busy || aiBusy || saved;
  const ranked = useMemo(() => rankQuickOccupations(brief, briefing), [brief, briefing]);
  const profile = quickProfile(character);
  const index = profile ? Math.min(2, step) : 0;
  const audit = auditCharacterCreation(character, briefing);
  const { occupation, occupationSpent, interest, interestSpent } = audit.allocation;
  const readiness = evaluateCharacterReadiness(character, briefing);
  const problem = readiness.errors[0] ?? audit.issues[0] ?? (occupation !== occupationSpent || interest !== interestSpent
    ? "选一个技能流派，把剩余点数分完。" : undefined);
  const skills = [...character.skills].sort((a, b) => b.value - a.value).slice(0, 8);
  const budget = quickBudget(brief, briefing);
  const changeStep = (next: number) => { setError(undefined); setAdjustment(undefined); onStep(next); };
  // 只有整套分配可用才替换草稿，切换流派和重掷都重新核对职业点、兴趣点与信用。
  const allocate = (base: Coc7Character | undefined, nextStyle: FastSkillPresetId, selected = profile) => {
    if (!base || !selected) { setError("这组点数不够满足属性下限，请与 KP 核对。"); return false; }
    const result = allocateFastSkillPreset(base, nextStyle, { occupationId: selected.id, briefing });
    if (!result.ok) { setError(result.issues[0] ?? "无法分完技能点，请换一个职业或核对房规。"); return false; }
    setStyle(nextStyle);
    setError(undefined);
    setAdjustment(undefined);
    onChange(result.character);
    return true;
  };
  const choose = (entry: OccupationEntry) => {
    if (profile?.id === entry.id && character.creation) { changeStep(1); return; }
    const base = { ...character, name: character.name.trim() && character.name !== "新调查员" ? character.name : "林安" };
    const initial = profile ? base : quickPointBuy(base, entry, false, brief, briefing);
    if (allocate(initial, style, entry)) changeStep(1);
  };
  const nudge = (id: string, delta: 5 | -5) => {
    const result = adjustFastSkillPoints(character, id, delta, briefing);
    if (!result.ok) { setError(result.issues[0]); return; }
    setError(undefined);
    setAdjustment(result.character.skills.flatMap(skill => {
      const before = character.skills.find(item => item.id === skill.id)?.value;
      return before !== undefined && before !== skill.value ? [`${skillName(skill)} ${before} → ${skill.value}`] : [];
    }).join("，"));
    onChange(result.character);
  };
  const updateStory = (key: keyof Coc7Character["background"], value: string) =>
    onChange({ ...character, background: { ...character.background, [key]: value } });
  const hooks = brief?.investigatorHooks;
  const pick = (key: "traits" | "treasuredPossessions", label: string, values: string[]) =>
    <div className="flex flex-wrap items-center gap-2"><span className="mr-1 text-sm text-brass">{label}</span>
      {values.map(value => <button type="button" className={chip} key={value} aria-pressed={character.background[key] === value}
        onClick={() => updateStory(key, character.background[key] === value ? "" : value)}>{value}</button>)}
    </div>;
  return <section aria-label="三步车卡" className="grid min-w-0 gap-4 rounded-2xl border border-brass/30 bg-gradient-to-br from-brass/5 via-zinc-950 to-zinc-900 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <ol className="flex flex-wrap gap-3 text-sm text-zinc-500">{steps.map((title, i) =>
        <li key={title} aria-current={index === i ? "step" : undefined} className={index === i ? "font-semibold text-brass" : ""}>
          {i + 1} · {title}
        </li>)}</ol>
      <Button type="button" variant="ghost" disabled={locked} onClick={onFull}>切换到完整自由表</Button>
    </header>
    <fieldset disabled={locked} className="grid min-w-0 gap-4">
      {index === 0 && <>
        <h2 className="font-serif text-xl text-ink">这一次，你想扮演谁？</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {ranked.slice(0, 4).map(({ profile: entry, score }) =>
            <button className="group flex flex-col items-start gap-2 rounded-xl border border-brass/30 bg-zinc-950/60 p-4 text-left transition hover:border-brass hover:bg-brass/10 focus-visible:outline-brass"
              key={entry.id} type="button" onClick={() => choose(entry)}>
              <div className="flex w-full items-center justify-between">
                <img alt="" className="h-16 w-16 rounded-full border border-brass/40" src={resolveVintagePortraitForSeat({ occupation: entry.name, seed: entry.id }).dataUri} />
                {score > 0 && <span className="text-xs text-brass">契合本团</span>}
              </div>
              <strong className="font-serif text-lg text-amber-100">{entry.name}</strong>
              <span className="text-sm leading-6 text-zinc-300">{flavors[entry.id] ?? entry.summary}</span>
            </button>)}
        </div>
        <details><summary className="cursor-pointer text-sm text-brass">更多职业</summary>
          <div className="mt-3 flex flex-wrap gap-2">{ranked.slice(4).map(({ profile: entry }) =>
            <button className={chip} type="button" key={entry.id} onClick={() => choose(entry)}>{entry.name}</button>)}</div>
        </details>
      </>}
      {index === 1 && profile && <>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-auto font-serif text-lg text-ink">{profile.name} · 属性 {audit.characteristicSpent} 点</h2>
          <Button type="button" variant="secondary" onClick={() => allocate(quickPointBuy(character, profile, false, brief, briefing), style)}>{budget} 点一键均衡</Button>
          <Button type="button" variant="secondary" onClick={() => allocate(quickPointBuy(character, profile, true, brief, briefing), style)}>侧重职业</Button>
          <Button type="button" variant="secondary" disabled={!canRollQuickSet(character, inRoom, briefing)}
            onClick={() => allocate(rollQuickSet(character), style)}>🎲 重掷一组属性</Button>
        </div>
        <dl className="grid grid-cols-3 gap-1 sm:grid-cols-9">{(Object.keys(characteristicLabels) as Array<keyof typeof characteristicLabels>).map(key =>
          <div key={key} className="rounded-lg bg-zinc-800/60 py-2 text-center">
            <dt className="text-xs text-zinc-400">{characteristicLabels[key]}</dt>
            <dd className="font-serif text-lg tabular-nums text-ink">{character.characteristics[key]}</dd>
          </div>)}</dl>
        <p className="text-xs text-zinc-400">幸运单独计算。{canRollQuickSet(character, inRoom, briefing) ? "重掷在本机完成，会重新分配技能点。" : "本团这张卡的整组重掷次数已用完。"}</p>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">{fastSkillPresets.map(preset =>
          <button type="button" key={preset.id} className={chip} aria-pressed={style === preset.id}
            onClick={() => allocate(character, preset.id)}>{styles[preset.id]} {preset.name}</button>)}</div>
        <p className="text-sm text-zinc-300">职业点 {occupationSpent} / {occupation}　兴趣点 {interestSpent} / {interest}
          <span className="ml-3 text-xs text-zinc-400">微调时自动从其他技能调剂。</span></p>
        <div className="grid gap-2 md:grid-cols-2">{skills.map(skill =>
          <div key={skill.id} className="flex min-w-0 items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1 text-sm">
            <span className="mr-auto break-words">{skillName(skill)}</span>
            <button type="button" aria-label={`${skillName(skill)}减少 5 点`} className="p-2 text-brass" onClick={() => nudge(skill.id, -5)}>−5</button>
            <strong className="min-w-10 text-center tabular-nums">{skill.value}%</strong>
            <button type="button" aria-label={`${skillName(skill)}增加 5 点`} className="p-2 text-brass" onClick={() => nudge(skill.id, 5)}>+5</button>
          </div>)}</div>
        {adjustment && <p role="status" className="text-sm text-amber-100">{adjustment}</p>}
      </>}
      {index === 2 && <>
        <label className="grid gap-1 text-sm">调查员姓名<Input value={character.name} maxLength={160}
          onChange={event => onChange({ ...character, name: event.target.value })} /></label>
        <h2 className="font-serif text-lg text-ink">{character.occupation}为何来到这里？</h2>
        <div className="grid gap-2 sm:grid-cols-3">
          {(hooks?.length ? hooks : personalHooks.map(summary => ({ id: summary, title: "", summary }))).map(hook =>
            <button type="button" key={hook.id} className="rounded-lg border border-brass/30 p-3 text-left text-sm leading-6 hover:bg-brass/10 aria-pressed:border-brass aria-pressed:bg-brass/15"
              aria-pressed={character.background.personalDescription === hook.summary} onClick={() => updateStory("personalDescription", hook.summary)}>
              {hook.title && <strong className="block text-brass">{hook.title}</strong>}{hook.summary}
            </button>)}
        </div>
        <Textarea aria-label="入场动机" rows={2} maxLength={4000} placeholder="也可以写下自己的缘由…" value={character.background.personalDescription}
          onChange={event => updateStory("personalDescription", event.target.value)} />
        {pick("traits", "性格", traits)}
        {pick("treasuredPossessions", "随身信物", keepsakes)}
      </>}
    </fieldset>
    {index === 2 && ai?.requestCompletion && !saved && <details>
      <summary className="cursor-pointer text-sm text-brass">请 AI 润色背景（可选）{aiBusy && " · 正在处理"}</summary>
      <ScopedAiCompletionPanel {...ai} entry="step7-backstory" character={character} onChange={onChange}
        briefing={briefing} onBusyChange={setAiBusy} disabled={busy} />
    </details>}
    {(error || (index > 0 && problem)) && <p role="alert" className="text-sm text-amber-200">{error ?? problem}</p>}
    {index > 0 && <footer className="flex flex-wrap items-center justify-between gap-3">
      <Button type="button" variant="ghost" disabled={locked} onClick={() => changeStep(index - 1)}>上一步</Button>
      {index === 1 ? <Button type="button" disabled={locked || !!problem} onClick={() => changeStep(2)}>下一步 · 领入场动机</Button>
        : <Button type="button" disabled={!canSave || busy || aiBusy || !!problem || (saved && !inRoom)} onClick={() => void onFinish()}>
          {busy ? "正在保存…" : saved ? inRoom ? "再次确认入座" : "已存入我的角色库" : inRoom ? "完成车卡并上桌" : "完成并存入我的角色库"}
        </Button>}
    </footer>}
  </section>;
}
