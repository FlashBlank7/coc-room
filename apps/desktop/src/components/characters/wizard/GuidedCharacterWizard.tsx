import type { CharacterWizardSession } from "../../../data/character-draft-storage";
import { useContext, useEffect, useRef, useState } from "react";
import { coc7CharacterSchema, readChargenExtension, writeChargenExtension,
  type CharacterBriefingV1, type Coc7Character, type PublicChargenPreviewDto } from "@coc-room/protocol";
import { evaluateCharacterReadiness } from "../../../lib/character-creation-guidance";
import { describeCharacteristic } from "../../../lib/characteristic-bands";
import { allocateRecommendedSkills, applyOccupationProfile, auditSkillAllocation } from "../../../lib/character-skill-allocation";
import { applyAgeRulesFromBase, assignQuickFireArray, captureChargenBaseline, CORE_CHARACTERISTIC_KEYS, readClassicRollSetNumber,
  QUICK_FIRE_ARRAY, recordWitnessedCharacteristic, updateBaseCharacteristics, validateQuickFireAssignment, type QuickFireAssignment } from "../../../lib/rules/chargen-rules-engine";
import { generateSingleFieldBackstoryCandidate } from "../../../ai/scoped-character-completion";
import { CharacterAiRequestsContext } from "../HostCharacterRequests";
import { TitleBadgesBar } from "../badges/TitleBadgesBar";
import { createWeaponInstanceFromCatalog, ensureUnarmedWeapon, WEAPON_CATALOG } from "../../../lib/rules/weapon-catalog";
import { occupationCatalog, type OccupationFormula } from "../../../lib/rules/occupation-catalog";
import { pickRandomInspiration, type InspirationField } from "../../../lib/rules/backstory-inspirations";
import { createRulesCatalogs } from "../../../lib/rules/cocrules-pack";
import { CharacterSkillAllocationFields, CharacterSkillBudgetEditor } from "../CharacterSkillAllocation";
import { WeaponCatalogPanel } from "../weapons/WeaponCatalogPanel";
import { CarriedWeaponsList, finalizeCharacterWeapons } from "../weapons/CarriedWeaponsList";
import { Button } from "../../ui/Button";
import { Field, Input, Textarea } from "../../ui/Field";
import { ApplicableRulesBanner } from "./ApplicableRulesBanner";
import { ScopedAiCompletionPanel, type ScopedAiCompletionPanelProps } from "./ScopedAiCompletionPanel";
import { CharacterEntrySelector, type CharacterEntryMethod } from "./CharacterEntrySelector";
import { ClassicDiceRollerPanel, characteristicLabels, recordManualCharacteristicChanges, type PendingClassicRollSet, type RoomCharacteristicRoller } from "./ClassicDiceRollerPanel";
import { TemplateCharacterPicker, type ClaimedCharacterTemplate, type PublicCharacterTemplate } from "./TemplateCharacterPicker";
import { defaultWizardAiScope, type WizardAiEntry, type WorkbenchWizardSession } from "./wizard-session";
import { workbenchScenarioLines } from "./useCharacterWorkbench";

export type WizardPreviewState = Pick<PublicChargenPreviewDto, "mode" | "stepIndex" | "stepLabel"> & { pendingRollSet?: PendingClassicRollSet };
export interface GuidedCharacterWizardProps {
  character: Coc7Character;
  wizardSession?: WorkbenchWizardSession;
  onSessionChange?(session: WorkbenchWizardSession): void;
  onChange(character: Coc7Character): void;
  /** Resolves only after the completed card is durably saved in the personal library. */
  onComplete(character: Coc7Character): Promise<void | Coc7Character>;
  /** Independent seat operation. Failure never undoes personal-library completion. */
  onAssign?(character: Coc7Character): Promise<void>;
  onCancel?(): void;
  onDirectEdit?(): void;
  initialMethod?: CharacterEntryMethod;
  briefing?: CharacterBriefingV1;
  briefingInContextBanner?: boolean;
  inRoom?: boolean;
  partyOccupations?: readonly string[];
  publicTemplates?: readonly PublicCharacterTemplate[];
  onClaimTemplate?(templateId: string): Promise<Coc7Character | ClaimedCharacterTemplate>;
  onTemplatePrivateNotes?(value: string): void;
  roomRollCharacteristic?: RoomCharacteristicRoller;
  onPreviewChange?(state: WizardPreviewState, status: "editing" | "ai_pending" | "finished"): void;
  aiCompletionProps?: Omit<ScopedAiCompletionPanelProps, "character" | "onChange" | "briefing" | "disabled" | "entry">;
}
const steps = [
  ["构想或选模板", "可选"], ["属性设定", "必填"], ["年龄调整", "推荐"], ["选择职业", "必填"],
  ["分配技能", "推荐"], ["随身武器", "推荐"], ["背景与心爱之物", "推荐"], ["完成车卡", "总览定稿"],
] as const;
const formulaLabels: Record<OccupationFormula, string> = {
  "EDU*4": "教育 × 4", "EDU*2+STR*2": "教育 × 2 ＋ 力量 × 2", "EDU*2+DEX*2": "教育 × 2 ＋ 敏捷 × 2",
  "EDU*2+APP*2": "教育 × 2 ＋ 外貌 × 2", "EDU*2+POW*2": "教育 × 2 ＋ 意志 × 2", "EDU*2+INT*2": "教育 × 2 ＋ 智力 × 2",
};
const backgroundFields = [
  ["treasuredPossessions", "心爱之物", "treasuredPossessions"],
  ["ideologyAndBeliefs", "思想与信念", "ideologyBeliefs"],
  ["significantPeople", "重要之人", "significantPeople"],
  ["meaningfulLocations", "意义非凡之地", "meaningfulLocations"], ["traits", "特质", "traits"],
] as const;
const fingerprint = (card: Coc7Character) => JSON.stringify({ ...card, updatedAt: "" });
const selectClass = "min-h-9 rounded border border-zinc-700 bg-zinc-950 p-2 text-sm text-zinc-200";
type BackgroundCandidate = { text: string; binding?: { draftId: string; revision: number } };

export function GuidedCharacterWizard({ character, onChange, onComplete, onAssign, onCancel, onDirectEdit,
  initialMethod, briefing, briefingInContextBanner, inRoom = false, partyOccupations = [], publicTemplates, onClaimTemplate, onTemplatePrivateNotes,
  roomRollCharacteristic, onPreviewChange, aiCompletionProps, wizardSession, onSessionChange }: GuidedCharacterWizardProps) {
  const [entryOpen, setEntryOpen] = useState(wizardSession ? wizardSession.entry === "selector" : initialMethod === undefined);
  const [method, setMethod] = useState<CharacterEntryMethod>(wizardSession ? wizardSession.method === "classic" ? "classic_dice" : wizardSession.method : initialMethod ?? "guided");
  const [step, setStep] = useState(Math.min(7, wizardSession?.step ?? (initialMethod === "classic_dice" ? 1 : 0)));
  const [returnStep, setReturnStep] = useState<number | null>(wizardSession?.returnStep ?? null);
  const rollSetNumber = readClassicRollSetNumber(character);
  const [pendingRollSet, setPendingRollSet] = useState<PendingClassicRollSet>();
  const returnMethod = useRef<CharacterEntryMethod>("guided");
  const backstoryAiDraft = useRef<{ draftId: string; baseline: string; state: CharacterWizardSession["aiDraftState"] }>();
  const sessionRef = useRef(wizardSession); sessionRef.current = wizardSession;
  const sessionCallback = useRef(onSessionChange); sessionCallback.current = onSessionChange;
  useEffect(() => {
    const current = sessionRef.current;
    if (!current) return;
    const next = { ...current, entry: entryOpen ? "selector" as const : "guided" as const,
      method: method === "classic_dice" ? "classic" as const : method === "direct" ? "guided" as const : method, step, returnStep, rollSetNumber };
    if (JSON.stringify(next) !== JSON.stringify(current)) sessionCallback.current?.(next);
  }, [entryOpen, method, step, returnStep, rollSetNumber]);
  const [attributesMode, setAttributesMode] = useState<"dice" | "quick" | "manual">("dice");
  const [occupationEra, setOccupationEra] = useState<"all" | "1920s" | "modern">("all");
  const [assignment, setAssignment] = useState<QuickFireAssignment>({});
  const [catalogs, setCatalogs] = useState(createRulesCatalogs);
  const [candidates, setCandidates] = useState<Partial<Record<keyof Coc7Character["background"], BackgroundCandidate>>>({});
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [assigning, setAssigning] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [fieldPending, setFieldPending] = useState<string>();
  const [attributesBusy, setAttributesBusy] = useState(false);
  const [templatesBusy, setTemplatesBusy] = useState(false);
  const [completed, setCompleted] = useState<Coc7Character>();
  const flight = useRef(false);
  const assistFlight = useRef(false);
  const assistController = useRef<AbortController>();
  useEffect(() => () => { assistController.current?.abort(); }, []);
  const aiRequests = useContext(CharacterAiRequestsContext);
  const live = useRef(character); live.current = character;
  const draftVersion = useRef({ fingerprint: "", revision: 0 });
  if (draftVersion.current.fingerprint !== fingerprint(character)) draftVersion.current = { fingerprint: fingerprint(character), revision: draftVersion.current.revision + 1 };
  const previewCallback = useRef(onPreviewChange); previewCallback.current = onPreviewChange;
  const scenarioPrompt = workbenchScenarioLines(aiCompletionProps?.publicScenarioContext).join("\n");
  const liveScenario = useRef(scenarioPrompt); liveScenario.current = scenarioPrompt;
  const completedCurrent = !!completed && fingerprint(completed) === fingerprint(character);
  const busy = saving || assigning || attributesBusy || templatesBusy;
  const mode = method === "direct" ? "manual" : method;
  useEffect(() => {
    previewCallback.current?.({ mode, stepIndex: step, stepLabel: entryOpen ? "选择车卡方式" : method === "ai" ? "AI 自动 / 补全车卡" : steps[step]![0], pendingRollSet },
      completedCurrent ? "finished" : aiBusy || fieldPending ? "ai_pending" : "editing");
  }, [mode, method, step, aiBusy, fieldPending, completedCurrent, entryOpen, pendingRollSet]);
  const change = (next: Coc7Character) => {
    setCompleted(undefined); setError(undefined); setNotice(undefined);
    setCandidates(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => character.background[key as keyof Coc7Character["background"]] === next.background[key as keyof Coc7Character["background"]])));
    onChange(next);
  };
  const applyCandidate = (key: keyof Coc7Character["background"]) => {
    const candidate = candidates[key];
    if (!candidate) return;
    const { binding } = candidate;
    if (binding && (binding.draftId !== live.current.id || binding.revision !== draftVersion.current.revision)) {
      setCandidates(previous => ({ ...previous, [key]: undefined }));
      setNotice("草稿已修改，之前生成的背景已过期，请重新生成。"); return;
    }
    change({ ...character, background: { ...character.background, [key]: candidate.text } });
    setCandidates(previous => ({ ...previous, [key]: undefined }));
  };
  const offerInspiration = (key: keyof Coc7Character["background"], value: string) => {
    setCandidates(previous => ({ ...previous, [key]: { text: value } }));
  };
  const attempt = (action: () => void) => {
    try { setError(undefined); action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const chooseMethod = (next: CharacterEntryMethod) => {
    if (busy) return;
    if (next === "direct" && onDirectEdit) { onDirectEdit(); return; }
    if (next === "ai" || next === "template") { setReturnStep(entryOpen ? null : step); returnMethod.current = method; }
    setEntryOpen(false); setMethod(next);
    if (entryOpen && next === "classic_dice") setStep(1);
  };
  const recommendSkills = () => attempt(() => {
    const result = allocateRecommendedSkills(character, { briefing, includeWeaponSkills: true });
    change(result.character); setNotice([...result.conflicts, ...result.issues].join("\n") || "已分配推荐技能，保留已有手动投入。");
  });
  const fillRequired = () => attempt(() => {
    let next = { ...character, name: !character.name.trim() || /^(新调查员|未命名(?:调查员)?)$/u.test(character.name.trim()) ? "林安" : character.name };
    const changes: Partial<Coc7Character["characteristics"]> = {};
    CORE_CHARACTERISTIC_KEYS.forEach((key, index) => { if (!Number.isInteger(next.characteristics[key]) || next.characteristics[key] <= 0) changes[key] = QUICK_FIRE_ARRAY[index]!; });
    if (!Number.isInteger(next.characteristics.luck) || next.characteristics.luck <= 0) changes.luck = 50;
    if (Object.keys(changes).length) next = recordManualCharacteristicChanges(next, changes);
    if (!next.occupation.trim()) next = applyOccupationProfile(next, "journalist");
    change(next); setNotice("已补上缺少的姓名、属性与职业，请核对后完成。");
  });
  const applyQuickFire = async () => {
    if (flight.current || busy) return;
    flight.current = true; setAttributesBusy(true); setError(undefined);
    const baseline = character;
    try {
      if (!validateQuickFireAssignment(assignment).complete) throw new Error("请先正确分配八项属性。");
      let next: Coc7Character;
      const existingLuck = [...(readChargenExtension(character)?.characteristicRolls ?? [])].reverse().find(record => record.characteristic === "luck");
      if (existingLuck) {
        next = writeChargenExtension(updateBaseCharacteristics(character, assignment), extension => ({ ...extension, characteristicMethod: "quick_fire" }));
      } else if (inRoom) {
        if (!roomRollCharacteristic) throw new Error("暂时无法在桌上投幸运。恢复连接后再试。");
        const result = await roomRollCharacteristic("luck", rollSetNumber);
        const luck = recordWitnessedCharacteristic("luck", result.dice, { roomDiceEventId: result.eventId });
        next = writeChargenExtension(updateBaseCharacteristics(character, { ...assignment, luck: luck.total }), extension => ({ ...extension, characteristicMethod: "quick_fire", characteristicRolls: [...(extension.characteristicRolls ?? []), luck] }));
      } else {
        const assigned = assignQuickFireArray(character, assignment);
        next = writeChargenExtension(updateBaseCharacteristics(character, { ...assignment, luck: assigned.characteristics.luck }), extension => ({ ...extension,
          characteristicMethod: "quick_fire", characteristicRolls: readChargenExtension(assigned)?.characteristicRolls,
        }));
      }
      if (live.current !== baseline) throw new Error("草稿已发生变化，请核对属性后重新分配。");
      change(next);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { flight.current = false; setAttributesBusy(false); }
  };
  const generateField = async (key: keyof Coc7Character["background"]) => {
    if (!aiRequests?.assist || assistFlight.current || busy) return;
    const controller = new AbortController(); assistController.current = controller;
    assistFlight.current = true; setFieldPending(key); setError(undefined);
    const binding = { draftId: character.id, revision: draftVersion.current.revision };
    try {
      const candidate = await generateSingleFieldBackstoryCandidate({
        field: key, characterName: character.name, occupation: character.occupation, currentValue: character.background[key],
        ...(scenarioPrompt && { prompt: `结合本桌公开背景撰写这一栏：\n${scenarioPrompt}`.slice(0, 20_000) }),
      }, request => aiRequests.assist(request, { signal: controller.signal, draftId: wizardSession?.draftId ?? binding.draftId, baselineRevision: wizardSession?.editRevision ?? binding.revision }), {
        getCurrentValue: () => live.current.background[key],
        getCurrentBinding: () => ({ draftId: live.current.id, baselineRevision: draftVersion.current.revision }),
      });
      if (controller.signal.aborted) return;
      if (candidate && liveScenario.current === scenarioPrompt) setCandidates(previous => ({ ...previous, [key]: { text: candidate, binding } }));
      else setNotice("草稿已修改，之前生成的背景已过期，请重新生成。");
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (assistController.current === controller) { assistController.current = undefined; assistFlight.current = false; setFieldPending(undefined); } }
  };
  const finish = async () => {
    if (flight.current || completedCurrent) return;
    const readiness = evaluateCharacterReadiness(character, briefing);
    if (!readiness.ready) { setError(readiness.errors.join("\n")); return; }
    flight.current = true; setSaving(true); setError(undefined);
    try {
      const prepared = finalizeCharacterWeapons(character);
      const finalized = coc7CharacterSchema.parse(captureChargenBaseline({ ...prepared, updatedAt: new Date().toISOString() }, { replace: true }));
      onChange(finalized);
      const saved = await onComplete(finalized);
      setCompleted(saved ? coc7CharacterSchema.parse(saved) : finalized); setNotice("车卡已完成，已保存到我的角色库。");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { flight.current = false; setSaving(false); }
  };
  const assign = async () => {
    if (flight.current || !completed || !completedCurrent || !onAssign) return;
    flight.current = true; setAssigning(true); setError(undefined);
    try { await onAssign(completed); setNotice("已放入当前座位，我的角色库中的角色卡已保留。"); }
    catch (cause) { setError(`入座未成功：${cause instanceof Error ? cause.message : String(cause)}。已完成的卡仍在我的角色库，可稍后重试。`); }
    finally { flight.current = false; setAssigning(false); }
  };
  const returnFromDetour = () => {
    if (returnStep === null) setEntryOpen(true);
    else setStep(returnStep);
    setMethod(returnMethod.current === "ai" || returnMethod.current === "template" ? "guided" : returnMethod.current);
    setReturnStep(null);
  };
  const aiPanel = (entry: WizardAiEntry) => {
    const draftId = wizardSession?.draftId ?? character.id;
    const full = entry === "full-ai";
    const baseline = full ? "" : JSON.stringify([character, wizardSession?.editRevision ?? draftVersion.current.revision, briefing, aiCompletionProps?.publicScenarioContext]);
    const priorBackstory = backstoryAiDraft.current?.draftId === draftId ? backstoryAiDraft.current : undefined;
    const fullDraft = wizardSession?.aiDraftState;
    // The first visit can reuse the character idea, never the full-card mask
    // or its candidate. Later visits keep this helper's own draft.
    const backstoryDraft = priorBackstory ? {
      ...priorBackstory.state,
      candidatePreview: priorBackstory.baseline === baseline ? priorBackstory.state.candidatePreview : null,
    } : fullDraft && { ...fullDraft, scopeMask: defaultWizardAiScope(entry), candidatePreview: null };
    return <ScopedAiCompletionPanel key={`${draftId}:${entry}`} {...aiCompletionProps} entry={entry}
      character={character} onChange={change} briefing={briefing} disabled={busy}
      draftId={draftId} baselineRevision={wizardSession?.editRevision}
      draftState={full ? fullDraft : backstoryDraft}
      onDraftStateChange={aiDraftState => {
        if (!full) { backstoryAiDraft.current = { draftId, baseline, state: aiDraftState }; return; }
        const current = sessionRef.current;
        if (current) sessionCallback.current?.({ ...current, aiDraftState });
      }}
      initialScopes={full ? { characteristics: !readChargenExtension(character)?.characteristicMethod, ...aiCompletionProps?.initialScopes }
        : undefined}
      onBusyChange={value => { setAiBusy(value); aiCompletionProps?.onBusyChange?.(value); }} />;
  };
  const picker = <TemplateCharacterPicker character={character} onChange={change} publicTemplates={publicTemplates} onClaimTemplate={onClaimTemplate} onTemplatePrivateNotes={onTemplatePrivateNotes} onBusyChange={setTemplatesBusy} disabled={busy} />;
  const readiness = evaluateCharacterReadiness(character, briefing);
  const allocation = auditSkillAllocation(character, briefing);
  const recommendCurrent = () => {
    if (step === 0) attempt(() => change({ ...character, name: character.name.trim() && character.name !== "新调查员" ? character.name : "林安", background: { ...character.background, personalDescription: character.background.personalDescription || pickRandomInspiration("conceptPrompts") } }));
    else if (step === 1) { setAttributesMode("quick"); setAssignment(Object.fromEntries(CORE_CHARACTERISTIC_KEYS.map((key, index) => [key, QUICK_FIRE_ARRAY[index]!]))); setNotice("已推荐一组属性。确认分配时会投幸运，已有的幸运骰点会保留。"); }
    else if (step === 2) attempt(() => change(applyAgeRulesFromBase(character)));
    else if (step === 3) attempt(() => change(applyOccupationProfile(character, "journalist")));
    else if (step === 4) recommendSkills();
    else if (step === 5) attempt(() => {
      const current = ensureUnarmedWeapon(readChargenExtension(character)?.weapons);
      const profileId = readChargenExtension(character)?.occupationRef?.profileId;
      const recommended = WEAPON_CATALOG.filter(item => item.recommendedForOccupations?.includes(profileId ?? ""));
      const extras = recommended.slice(0, 1).filter(item => !current.some(weapon => weapon.ref?.entryId === item.id)).map(item => createWeaponInstanceFromCatalog(item));
      change(writeChargenExtension(character, extension => ({ ...extension, weapons: [...current, ...extras] })));
    });
    else if (step === 6) backgroundFields.filter(([key]) => !character.background[key].trim()).forEach(([key, , inspiration]) => offerInspiration(key, pickRandomInspiration(inspiration)));
    else fillRequired();
  };
  if (entryOpen) return <CharacterEntrySelector onSelect={chooseMethod} inRoom={inRoom} disabled={busy} />;
  return <section aria-label="调查员车卡向导" className="grid gap-5">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-lg font-semibold text-zinc-100">{inRoom ? "现场车卡" : "我的角色库车卡"}</h2>
      <p className="text-xs text-zinc-400">各方式共用当前草稿。先完成并保存，再选择是否入桌。</p></div>
      {onCancel && <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>返回我的角色库</Button>}</header>
    <details><summary className="cursor-pointer text-sm text-brass">切换车卡方式（保留当前草稿）</summary><div className="mt-3"><CharacterEntrySelector onSelect={chooseMethod} inRoom={inRoom} disabled={busy} /></div></details>
    {!briefingInContextBanner && briefing?.text && <aside aria-label="本桌公开车卡说明" className="whitespace-pre-wrap rounded border border-brass/30 p-3 text-sm text-zinc-300">{briefing.text}</aside>}
    <nav aria-label="车卡步骤" className="flex flex-wrap gap-2">{steps.map(([title, kind], index) => <button key={title} type="button" disabled={busy}
      aria-current={step === index ? "step" : undefined} className={`rounded border px-2 py-1 text-xs ${step === index ? "border-brass text-brass" : "border-zinc-700 text-zinc-400"}`}
      onClick={() => { setStep(index); if (method === "ai" || method === "template") setMethod("guided"); }}>{index + 1}. {title} · {kind}</button>)}</nav>
    {error && <p role="alert" className="whitespace-pre-wrap text-sm text-red-300">{error}</p>}
    {notice && <p role="status" className="whitespace-pre-wrap text-sm text-amber-200">{notice}</p>}
    {method === "ai" ? <><Button type="button" variant="ghost" onClick={returnFromDetour}>← 返回上一步</Button>{aiPanel("full-ai")}<Button type="button" variant="secondary" disabled={busy || aiBusy} onClick={() => { setMethod("guided"); setStep(7); }}>查看总览并完成车卡</Button></>
      : method === "template" ? <><Button type="button" variant="ghost" onClick={returnFromDetour}>← 返回上一步</Button>{picker}<Button type="button" variant="secondary" disabled={busy} onClick={() => { setMethod("guided"); setStep(7); }}>查看总览并微调</Button></>
      : <>
        <h3 className="text-base font-semibold text-brass">{step + 1}. {steps[step]![0]} <span className="text-xs text-zinc-400">{steps[step]![1]}</span></h3>
        {step === 0 && <div className="grid gap-3"><p className="text-sm text-zinc-400">你的调查员靠什么生活？为什么愿意调查这些怪事？也可以先套用原型再修改。</p>
          <Field label="调查员姓名"><Input disabled={busy} maxLength={160} value={character.name} onChange={event => change({ ...character, name: event.target.value })} /></Field>
          <Field label="人物构想 / 公开描述"><Textarea disabled={busy} maxLength={4000} value={character.background.personalDescription} onChange={event => change({ ...character, background: { ...character.background, personalDescription: event.target.value } })} /></Field>
          <details><summary className="cursor-pointer text-sm text-brass">从模板开始</summary><div className="mt-3">{picker}</div></details></div>}
        {step === 1 && <div className="grid gap-3"><div className="flex flex-wrap gap-2">{([["dice", "投骰"], ["quick", "快速分配"], ["manual", "手动填写"]] as const).map(([value, label]) => <Button type="button" key={value} variant={attributesMode === value ? "primary" : "secondary"} disabled={busy} onClick={() => setAttributesMode(value)}>{label}</Button>)}</div>
          {attributesMode !== "quick" ? <ClassicDiceRollerPanel character={character} onChange={change} briefing={briefing} inRoom={inRoom} roomRollCharacteristic={roomRollCharacteristic} disabled={busy} manualOnly={attributesMode === "manual"} onBusyChange={setAttributesBusy} onPendingRollSetChange={setPendingRollSet} />
            : <div className="grid gap-3"><p className="text-sm text-zinc-400">把 80、70、60、60、50、50、50、40 分给八项属性。可拖动点数到属性，也可用下拉框选择；幸运另外投骰。</p>
              <div className="flex flex-wrap gap-2" aria-label="快速分配点数">{QUICK_FIRE_ARRAY.map((value, index) => <span key={index} draggable={!busy} onDragStart={event => event.dataTransfer.setData("text/x-coc-quick-score", String(value))} className="rounded border border-brass/50 px-3 py-1 text-brass">{value}</span>)}</div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{CORE_CHARACTERISTIC_KEYS.map(key => <label key={key} className="grid gap-1 text-sm text-zinc-300" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); const value = Number(event.dataTransfer.getData("text/x-coc-quick-score")); if (!busy && QUICK_FIRE_ARRAY.some(score => score === value)) setAssignment({ ...assignment, [key]: value }); }}>{characteristicLabels[key]}
                <select aria-label={`${characteristicLabels[key]}快速分配`} className={selectClass} disabled={busy} value={assignment[key] ?? ""} onChange={event => setAssignment({ ...assignment, [key]: event.target.value ? Number(event.target.value) : undefined })}><option value="">请选择</option>{[80, 70, 60, 50, 40].map(value => <option key={value} value={value}>{value}</option>)}</select></label>)}</div>
              <p className="text-xs text-zinc-400">剩余点数：{validateQuickFireAssignment(assignment).remaining.join("、") || "已分配完毕"}</p>
              {validateQuickFireAssignment(assignment).issues.map(issue => <p key={issue} className="text-xs text-amber-200">{issue}</p>)}
              <Button type="button" disabled={busy || !validateQuickFireAssignment(assignment).complete} onClick={() => void applyQuickFire()}>{readChargenExtension(character)?.characteristicRolls?.some(record => record.characteristic === "luck") ? "确认属性（保留已确认幸运）" : "确认属性并投幸运"}</Button></div>}
          <ApplicableRulesBanner character={character} onChange={change} disabled={busy} resourceMode="initialize" />
          <details><summary className="cursor-pointer text-sm text-zinc-400">这些数字代表什么？</summary><ul className="mt-2 grid gap-1 text-xs text-zinc-400">{CORE_CHARACTERISTIC_KEYS.map(key => <li key={key}>{characteristicLabels[key]} {character.characteristics[key]}：{describeCharacteristic(key, character.characteristics[key])}</li>)}</ul></details></div>}
        {step === 2 && <div className="grid gap-3"><p className="text-sm text-zinc-400">年龄会影响教育、体能与移动。每次都从未调整的原始值重算，已投过的年龄检定会保留。90 岁以上请与 KP 商定。</p>
          <Field label="年龄"><Input type="number" min={15} max={120} disabled={busy} value={character.age} onChange={event => change({ ...character, age: Math.max(15, Math.min(120, Math.trunc(Number(event.target.value) || 15))) })} /></Field>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => attempt(() => change(applyAgeRulesFromBase(character)))}>按当前年龄应用调整</Button>
          {readChargenExtension(character)?.ageAdjustment && (() => {
            const adjustment = readChargenExtension(character)!.ageAdjustment!;
            return <div aria-label="年龄调整记录" className="grid gap-1 rounded bg-zinc-950 p-3 text-xs text-zinc-400">
              <p>已按 {adjustment.appliedAge} 岁调整；修改年龄后可再次应用，不会叠加扣点。</p>
              {Object.entries(adjustment.deductions).map(([key, value]) => <p key={key}>{characteristicLabels[key.toLowerCase() as keyof typeof characteristicLabels]} 扣除 {value} 点</p>)}
              {adjustment.eduChecks.map((check, index) => <p key={index}>教育增强 {index + 1}：D100 = {check.d100}，{check.improved ? `教育 +${check.gain}` : "未增强"}</p>)}
              {adjustment.luckReroll && <p>青少年幸运：{adjustment.luckReroll.first} / {adjustment.luckReroll.second}，保留 {adjustment.luckReroll.chosen}</p>}
            </div>;
          })()}</div>}
        {step === 3 && <div className="grid gap-3"><p className="text-sm text-zinc-400">职业决定你受过哪些训练和可分配的职业点。更换职业会保留已有手调技能，请在下一步核对冲突。</p>
          {partyOccupations.length > 0 && <p className="text-sm text-zinc-400">本桌队友已选职业：{partyOccupations.join("、")}</p>}
          <Field label="职业年代"><select className={selectClass} value={occupationEra} disabled={busy} onChange={event => setOccupationEra(event.target.value as typeof occupationEra)}><option value="all">全部年代</option><option value="1920s">1920s</option><option value="modern">现代</option></select></Field>
          <div aria-label="选择职业" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{occupationCatalog.filter(profile => occupationEra === "all" || profile.era === "universal" || profile.era === occupationEra).map(profile => <button key={profile.id} type="button" disabled={busy} aria-pressed={readChargenExtension(character)?.occupationRef?.profileId === profile.id} className={`grid gap-1 rounded-lg border p-3 text-left ${readChargenExtension(character)?.occupationRef?.profileId === profile.id ? "border-brass" : "border-zinc-700"}`} onClick={() => attempt(() => change(applyOccupationProfile(character, profile.id)))}><strong className="text-sm text-brass">{profile.name}</strong><span className="text-xs text-zinc-400">{profile.summary}</span><span className="text-xs text-zinc-300">信用 {profile.creditRatingRange.join("–")} · {profile.allowedFormulas.map(formula => formulaLabels[formula]).join(" / ")}</span></button>)}</div>
          <Field label="职业名称（可自填）"><Input disabled={busy} maxLength={160} value={character.occupation} onChange={event => change({ ...character, occupation: event.target.value })} /></Field>
          <CharacterSkillBudgetEditor character={character} briefing={briefing} onChange={change} disabled={busy} /></div>}
        {step === 4 && <div className="grid gap-3"><p className="text-sm text-zinc-400">职业点用于受过训练的技能，兴趣点用于个人爱好。信用评级优先使用职业点支付。</p>
          <div className="grid gap-3 sm:grid-cols-2">{([{ label: "职业点", spent: allocation.occupationSpent, budget: allocation.occupation }, { label: "兴趣点", spent: allocation.interestSpent, budget: allocation.interest }]).map(item => <div key={item.label} className="grid gap-1 rounded border border-zinc-700 p-3"><span className="text-sm text-zinc-300">{item.label} {item.spent} / {item.budget ?? "待定"} · 剩余 {item.budget === undefined ? "待定" : item.budget - item.spent}</span><progress aria-label={`${item.label}使用进度`} className="h-2 w-full accent-amber-500" value={item.spent} max={Math.max(1, item.budget ?? item.spent)} /></div>)}</div>
          <Button type="button" variant="secondary" disabled={busy} onClick={recommendSkills}>一键推荐分配</Button>
          <CharacterSkillBudgetEditor character={character} briefing={briefing} onChange={change} disabled={busy} />
          {character.skills.map(skill => <article key={skill.id} className="grid gap-2 rounded border border-zinc-700 p-3"><label className="flex items-center gap-3 text-sm text-zinc-300">{skill.name}{skill.specialization ? `（${skill.specialization}）` : ""}<Input aria-label={`${skill.name}最终值`} className="max-w-24" type="number" min={0} max={100} value={skill.value} disabled={busy || !!character.creation} onChange={event => change({ ...character, skills: character.skills.map(item => item.id === skill.id ? { ...item, value: Math.max(0, Math.min(100, Math.trunc(Number(event.target.value) || 0))) } : item) })} /></label>
            <CharacterSkillAllocationFields character={character} skillId={skill.id} briefing={briefing} onChange={change} disabled={busy} /></article>)}</div>}
        {step === 5 && <div className="grid gap-3 lg:grid-cols-2"><WeaponCatalogPanel catalogs={catalogs} onCatalogsChange={setCatalogs} skills={character.skills} occupationProfileId={readChargenExtension(character)?.occupationRef?.profileId} disabled={busy}
          onAdd={weapon => change(writeChargenExtension(character, extension => ({ ...extension, weapons: [...(extension.weapons ?? []), weapon] })))} />
          <CarriedWeaponsList character={character} mode="edit" catalog={catalogs.weapons} disabled={busy} onChange={weapons => change(writeChargenExtension(character, extension => ({ ...extension, weapons })))} /></div>}
        {step === 6 && <div className="grid gap-4"><p className="text-sm text-zinc-400">心爱之物、信念和重要之人，能帮你在调查与失去理智时找到角色的支点。可以先看看 AI 的建议，再决定是否采用。</p>
          {backgroundFields.map(([key, label, inspiration]) => <section key={key} className={`grid gap-2 rounded border p-3 ${key === "treasuredPossessions" ? "border-brass/60" : "border-zinc-700"}`}><Field label={label}><Textarea disabled={busy} maxLength={4000} value={character.background[key]} onChange={event => change({ ...character, background: { ...character.background, [key]: event.target.value } })} /></Field>
            <Button type="button" variant="secondary" disabled={busy} onClick={() => offerInspiration(key, pickRandomInspiration(inspiration as InspirationField, candidates[key]?.text ?? character.background[key]))}>抽个{label}灵感</Button>
            <Button type="button" variant="ghost" disabled={busy || !!fieldPending || !aiRequests?.assist} onClick={() => void generateField(key)}>{fieldPending === key ? "正在补写…" : `AI 帮写${label}一句`}</Button>
            {candidates[key] && <aside className="grid gap-2 rounded bg-zinc-950 p-3"><p className="text-sm text-zinc-300">{candidates[key]?.text}</p><Button type="button" variant="ghost" disabled={busy} onClick={() => applyCandidate(key)}>用这段背景</Button></aside>}</section>)}
          {fieldPending && <Button type="button" variant="ghost" onClick={() => { assistController.current?.abort(); assistController.current = undefined; assistFlight.current = false; setFieldPending(undefined); }}>停止生成，保留草稿</Button>}
          <details><summary className="cursor-pointer text-sm text-brass">AI 帮写背景（选择要补写的背景）</summary><div className="mt-3">{aiPanel("step7-backstory")}</div></details></div>}
        {step === 7 && <div className="grid gap-4"><div className="rounded border border-zinc-700 p-4"><h4 className="font-semibold text-zinc-100">{character.name || "尚未取名"} · {character.occupation || "尚未选择职业"} · {character.age} 岁</h4>
          <TitleBadgesBar character={character} editable={false} /><p className="mt-2 text-sm text-zinc-400">{Object.entries(character.characteristics).map(([key, value]) => `${characteristicLabels[key as keyof typeof characteristicLabels]} ${value}`).join(" · ")}</p></div>
          {!readiness.ready && <div className="grid gap-2"><ul className="list-inside list-disc text-sm text-amber-200">{readiness.errors.map(issue => <li key={issue}>{issue}</li>)}</ul><Button type="button" variant="secondary" disabled={busy} onClick={fillRequired}>用推荐值补齐缺项（可能填入姓名、属性和职业）</Button></div>}
          {readiness.warnings.length > 0 && <details><summary className="cursor-pointer text-sm text-amber-200">还有 {readiness.warnings.length} 项可核对建议</summary><ul className="list-inside list-disc text-xs text-zinc-400">{readiness.warnings.map((issue, index) => <li key={index}>{issue}</li>)}</ul></details>}
          <ApplicableRulesBanner character={character} onChange={change} disabled={busy} resourceMode="initialize" />
          <details><summary className="cursor-pointer text-sm text-brass">从经典调查员模板挑一张套用</summary><div className="mt-3">{picker}</div></details>
          <Button type="button" disabled={busy || !readiness.ready || completedCurrent} onClick={() => void finish()}>{saving ? "正在保存成品卡…" : completedCurrent ? "已存入我的角色库" : "完成并存入我的角色库"}</Button>
          {completedCurrent && onAssign && <Button type="button" disabled={busy} onClick={() => void assign()}>{assigning ? "正在入座…" : "将这张卡带入本桌"}</Button>}
          {completedCurrent && <p className="text-xs text-zinc-400">继续修改后，请再次保存到我的角色库。</p>}</div>}
        <footer className="flex flex-wrap justify-between gap-2"><Button type="button" variant="secondary" disabled={busy || step === 0} onClick={() => setStep(step - 1)}>上一步</Button><Button type="button" variant="secondary" disabled={busy} onClick={recommendCurrent}>帮我选推荐</Button>
          {step < 7 && <div className="flex flex-wrap gap-2"><Button type="button" variant="ghost" disabled={busy} onClick={() => setStep(step + 1)}>跳过此步</Button><Button type="button" disabled={busy} onClick={() => setStep(step + 1)}>下一步</Button></div>}</footer>
      </>}
  </section>;
}
