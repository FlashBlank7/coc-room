import type { CharacterWizardSession } from "../../../data/character-draft-storage";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import { readChargenExtension, type AgeAdjustmentV1, type CharacterBriefingV1, type Coc7Character } from "@coc-room/protocol";
import {
  applyScopedAiPreview, mergeScopedAiCandidate, isScopedAiCompletionCurrent, scopedAiCompletionRequestSchema,
  type PublicScenarioContext, type ScopedAiCompletionBinding, type ScopedAiCompletionMask,
  type ScopedAiCompletionRequest, type ScopedAiMergeResult,
} from "../../../ai/scoped-character-completion";
import { CharacterAiRequestsContext, type CharacterAiRequestOptions } from "../HostCharacterRequests";
import { Button } from "../../ui/Button";
import { Textarea } from "../../ui/Field";
import { ApplicableRulesBanner } from "./ApplicableRulesBanner";
import { defaultWizardAiScope, type WizardAiEntry } from "./wizard-session";
import type { LateApprovedScopedDraft } from "../../../store/app-store";
import { occupationFormulas } from "../../../lib/character-skill-allocation";
import { findOccupationProfile } from "../../../lib/rules/occupation-catalog";
import { CHARACTERISTIC_DIFF_LABELS, DERIVED_DIFF_LABELS } from "../../../lib/rules/chargen-rules-engine";
import { WEAPON_CATEGORIES } from "../../../lib/rules/weapon-catalog";

export interface ScopedAiCompletionPanelProps {
  character: Coc7Character;
  onChange(character: Coc7Character): void;
  draftId?: string;
  baselineRevision?: number;
  briefing?: CharacterBriefingV1;
  publicScenarioContext?: PublicScenarioContext;
  requestCompletion?(request: ScopedAiCompletionRequest, baseline: Coc7Character,
    currentBinding: () => ScopedAiCompletionBinding | undefined, options?: CharacterAiRequestOptions): Promise<ScopedAiMergeResult>;
  draftState?: CharacterWizardSession["aiDraftState"];
  onDraftStateChange?(state: CharacterWizardSession["aiDraftState"]): void;
  entry?: WizardAiEntry;
  initialScopes?: Partial<ScopedAiCompletionMask>;
  onBusyChange?(busy: boolean): void;
  disabled?: boolean;
  lateApprovedCompletion?: LateApprovedScopedDraft;
  onConsumeLateApprovedCompletion?(): void;
  candidateOnly?: boolean;
  showBackgroundJob?: boolean;
  visibleJobEntry?: WizardAiEntry;
}

const scopes: Array<[keyof ScopedAiCompletionMask, string]> = [
  ["identity", "基础身份（姓名、年龄、性别）"], ["characteristics", "八项属性与幸运"],
  ["occupationAndSkills", "职业与技能分配"], ["weaponsAndGear", "随身武器与物品"], ["backstory", "背景与心爱之物"],
];

type Phase = "awaiting_approval" | "queued" | "running";
type AiDraftState = CharacterWizardSession["aiDraftState"];
type CardValue = string | number | boolean | null | undefined;
type RuleChange = { label: string; before: CardValue; after: CardValue };
type CompletionJob = {
  controller: AbortController;
  entry: WizardAiEntry;
  request: ScopedAiCompletionRequest;
  fingerprint: string;
  contextKey: string;
  useRoomContext: boolean;
  inputs: Omit<AiDraftState, "candidatePreview">;
  phase: Phase;
  startedAt: number;
  phaseStartedAt: number;
  status: "running" | "done" | "cancelled" | "error";
  result?: ScopedAiMergeResult;
  ruleChanges?: RuleChange[];
  error?: string;
  invalidated?: boolean;
};
type JobSlot = { job?: CompletionJob; listeners: Set<() => void> };
const jobs = new Map<string, JobSlot>();

function jobSlot(draftId: string) {
  let slot = jobs.get(draftId);
  if (!slot) jobs.set(draftId, slot = { listeners: new Set() });
  return slot;
}

function publishJob(draftId: string, job?: CompletionJob) {
  const slot = jobSlot(draftId);
  slot.job = job;
  slot.listeners.forEach(notify => notify());
  if (!slot.job && !slot.listeners.size) jobs.delete(draftId);
}

function useCompletionJob(draftId: string) {
  const subscribe = useCallback((notify: () => void) => {
    const slot = jobSlot(draftId);
    slot.listeners.add(notify);
    return () => {
      slot.listeners.delete(notify);
      if (!slot.job && !slot.listeners.size) jobs.delete(draftId);
    };
  }, [draftId]);
  const snapshot = useCallback(() => jobs.get(draftId)?.job, [draftId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function hasScopedAiCompletion(draftId: string) {
  const job = jobs.get(draftId)?.job;
  return job !== undefined && job.status !== "cancelled";
}

export function discardScopedAiCompletion(draftId: string) {
  const job = jobs.get(draftId)?.job;
  if (!job) return;
  publishJob(draftId);
  if (job.status === "running") job.controller.abort();
}

const staleDraft = "角色草稿或补全范围已经变化，请重新生成。";
const staleContext = "本桌公开车卡背景或人物年代已经变化，请重新生成。";
const phaseLabel: Record<Phase, string> = {
  awaiting_approval: "等待房主同意…",
  queued: "房主已同意，等待生成…",
  running: "AI 正在生成调查员草稿…",
};
const cancelledNotice = "已停止生成，原草稿仍保留。";

// A checkpoint passes through the character schema, which can reorder fields.
function characterFingerprint(character: Coc7Character) {
  return JSON.stringify(character, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

function CompletionProgress({ job, onStop }: { job: CompletionJob; onStop(): void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [job.controller]);
  const secondsSince = (time: number) => Math.max(0, Math.floor((now - time) / 1000));
  const running = job.phase === "running";
  return <div className="grid gap-2 rounded-lg border border-brass/50 bg-amber-950/25 p-3">
    <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-amber-100">
      <Loader2 aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin text-brass" />
      <span>{phaseLabel[job.phase]}</span>
      <span className="text-xs tabular-nums text-zinc-300" aria-live="off">
        {running ? `已运行 ${secondsSince(job.phaseStartedAt)} 秒` : `已等待 ${secondsSince(job.startedAt)} 秒`}
        {running && job.phaseStartedAt !== job.startedAt && ` · 累计 ${secondsSince(job.startedAt)} 秒`}
      </span>
    </div>
    <p className="text-xs text-zinc-400">可以暂回现场，回来后继续查看进度或草稿。</p>
    <Button type="button" variant="secondary" className="justify-self-start" onClick={onStop}>停止生成，保留草稿</Button>
  </div>;
}
const show = (value: CardValue) => value === undefined || value === null || value === "" ? "未设置" : typeof value === "boolean" ? value ? "是" : "否" : String(value);
function DiffValue({ value }: { value: CardValue }) {
  const formatted = show(value);
  return formatted.length > 200 ? <details>
    <summary className="cursor-pointer text-brass">查看详情</summary>
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{formatted}</pre>
  </details> : <span className="whitespace-pre-wrap break-words">{formatted}</span>;
}

const backgroundLabels: Record<keyof Coc7Character["background"], string> = {
  personalDescription: "外貌描述", ideologyAndBeliefs: "思想信念", significantPeople: "重要之人", meaningfulLocations: "重要地点",
  treasuredPossessions: "心爱之物", traits: "特质", injuriesAndScars: "伤疤", phobiasAndManias: "恐惧与躁狂",
  arcaneTomesSpellsAndArtifacts: "典籍、法术与物品", encountersWithStrangeEntities: "异常遭遇",
};
const methodLabels = { guided: "引导车卡", classic_dice: "经典投骰", quick_fire: "快速分配", manual: "手动填写", ai: "AI 补全", template: "调查员模板" } as const;
const eraLabels = { "1920s": "1920 年代", modern: "现代", universal: "通用" } as const;
const skillName = (skill: Coc7Character["skills"][number]) => skill.specialization ? `${skill.name}（${skill.specialization}）` : skill.name;
function ageSummary(adjustment?: AgeAdjustmentV1) {
  if (!adjustment) return undefined;
  return [`从 ${adjustment.baseAge} 岁的记录按 ${adjustment.appliedAge} 岁调整`,
    ...Object.entries(adjustment.deductions).map(([key, value]) => `${CHARACTERISTIC_DIFF_LABELS[key.toLowerCase() as keyof typeof CHARACTERISTIC_DIFF_LABELS]}减少 ${value}`),
    ...adjustment.eduChecks.map((check, index) => `教育增强第 ${index + 1} 次：骰点 ${check.d100}，${check.improved ? `增加 ${check.gain}` : "未增加"}`),
    ...(adjustment.luckReroll ? [`幸运重投：${adjustment.luckReroll.first} 与 ${adjustment.luckReroll.second} 取 ${adjustment.luckReroll.chosen}`] : []),
  ].join("；");
}

/** 只从已校验的角色卡提取可读项目。内部编号仅用于匹配，不能进入预览文字。 */
export function readableCharacterChanges(before: Coc7Character, after: Coc7Character, mask: ScopedAiCompletionMask): RuleChange[] {
  const changes: RuleChange[] = [];
  const add = (label: string, previous: CardValue, next: CardValue) => { if (previous !== next) changes.push({ label, before: previous, after: next }); };
  const oldExtension = readChargenExtension(before), newExtension = readChargenExtension(after);
  if (mask.identity) {
    for (const [key, label] of [["name", "姓名"], ["age", "年龄"], ["residence", "居住地"], ["birthplace", "出生地"]] as const) add(label, before[key], after[key]);
    add("性别", oldExtension?.identity?.gender, newExtension?.identity?.gender);
    add("人物构想", oldExtension?.identity?.concept, newExtension?.identity?.concept);
  }
  if (mask.characteristics) {
    for (const key of Object.keys(CHARACTERISTIC_DIFF_LABELS) as Array<keyof typeof CHARACTERISTIC_DIFF_LABELS>) {
      add(CHARACTERISTIC_DIFF_LABELS[key], before.characteristics[key], after.characteristics[key]);
      add(`年龄调整前的${CHARACTERISTIC_DIFF_LABELS[key]}`, oldExtension?.baseCharacteristics?.[key], newExtension?.baseCharacteristics?.[key]);
    }
    add("属性来源", oldExtension?.characteristicMethod && methodLabels[oldExtension.characteristicMethod], newExtension?.characteristicMethod && methodLabels[newExtension.characteristicMethod]);
    add("年龄调整记录", ageSummary(oldExtension?.ageAdjustment), ageSummary(newExtension?.ageAdjustment));
  }
  if (mask.occupationAndSkills) {
    add("职业", before.occupation, after.occupation);
    const oldPlan = before.creation, newPlan = after.creation;
    add("点数分配方式", oldPlan ? "职业点与兴趣点" : "直接填写技能值", newPlan ? "职业点与兴趣点" : "直接填写技能值");
    add("技能点分配来源", oldPlan?.origin === "ai" ? "AI 草稿" : undefined, newPlan?.origin === "ai" ? "AI 草稿" : undefined);
    add("职业点公式", occupationFormulas.find(([key]) => key === oldPlan?.occupationFormula)?.[1], occupationFormulas.find(([key]) => key === newPlan?.occupationFormula)?.[1]);
    for (const [key, label] of [["occupationBudget", "自定职业点数"], ["interestBudget", "兴趣点数"], ["creditMin", "信用下限"], ["creditMax", "信用上限"], ["occupationProfile", "职业参考"]] as const) add(label, oldPlan?.[key], newPlan?.[key]);
    const describeRef = (card: Coc7Character) => {
      const ref = readChargenExtension(card)?.occupationRef;
      return ref ? `${findOccupationProfile(ref.profileId)?.name ?? (card.occupation || "自定义职业")}${ref.era ? ` · ${eraLabels[ref.era]}` : ""}` : undefined;
    };
    add("职业来源", describeRef(before), describeRef(after));
    for (const id of new Set([...before.skills, ...after.skills].map(skill => skill.id))) {
      const previous = before.skills.find(skill => skill.id === id), next = after.skills.find(skill => skill.id === id);
      const name = skillName(next ?? previous!);
      add(name, previous && `${previous.value}%`, next && `${next.value}%`);
      if (previous && next) add(`${name}名称`, skillName(previous), skillName(next));
      add(`${name}基础值`, previous && `${previous.baseValue}%`, next && `${next.baseValue}%`);
      const baseSource = (skill: typeof previous) => skill?.baseSource === "edu" ? "随教育变化" : skill?.baseSource === "half-dex" ? "敏捷的一半" : "固定基础值";
      if (previous && next) add(`${name}基础值计算`, baseSource(previous), baseSource(next));
      add(`${name}成长标记`, previous?.checked, next?.checked);
      add(`${name}是职业技能`, previous ? oldPlan?.occupationSkillIds.includes(id) ?? false : undefined, next ? newPlan?.occupationSkillIds.includes(id) ?? false : undefined);
      add(`${name}职业投入`, oldPlan?.allocations[id]?.occupation, newPlan?.allocations[id]?.occupation);
      add(`${name}兴趣投入`, oldPlan?.allocations[id]?.interest, newPlan?.allocations[id]?.interest);
    }
  }
  if (mask.weaponsAndGear) {
    for (const id of new Set([...before.inventory, ...after.inventory].map(item => item.id))) {
      const previous = before.inventory.find(item => item.id === id), next = after.inventory.find(item => item.id === id);
      const describe = (item: typeof previous) => item && `${item.name} × ${item.quantity}${item.equipped ? "（已装备）" : ""}${item.description ? `；${item.description}` : ""}`;
      add(`物品：${next?.name ?? previous!.name}`, describe(previous), describe(next));
    }
    const oldWeapons = oldExtension?.weapons ?? [], newWeapons = newExtension?.weapons ?? [];
    for (const id of new Set([...oldWeapons, ...newWeapons].map(weapon => weapon.instanceId))) {
      const previous = oldWeapons.find(weapon => weapon.instanceId === id), next = newWeapons.find(weapon => weapon.instanceId === id);
      const describe = (weapon: typeof previous, card: Coc7Character) => {
        if (!weapon) return undefined;
        const stats = weapon.snapshot, skill = card.skills.find(item => item.id === stats.skillId);
        const category = WEAPON_CATEGORIES.find(item => item.id === stats.category)?.name ?? "自定义武器";
        return `${stats.name}（${category}）；${skill ? skillName(skill) : "尚未选择对应技能"}；伤害 ${stats.damage.replace(/halfDB/giu, "一半伤害加值").replace(/DB/giu, "伤害加值")}${stats.halfDb ? "（使用一半伤害加值）" : ""}；射程 ${stats.range || "未设置"}；每轮攻击 ${stats.attacksPerRound}；弹药 ${stats.ammo ?? "不适用"} / ${stats.capacity ?? "不适用"}；故障值 ${stats.malfunction ?? "不适用"}；${eraLabels[stats.era]}${stats.notes ? `；${stats.notes}` : ""}`;
      };
      add(`武器：${next?.snapshot.name ?? previous!.snapshot.name}`, describe(previous, before), describe(next, after));
    }
  }
  if (mask.backstory) for (const key of Object.keys(backgroundLabels) as Array<keyof typeof backgroundLabels>) add(backgroundLabels[key], before.background[key], after.background[key]);
  for (const key of Object.keys(DERIVED_DIFF_LABELS) as Array<keyof typeof DERIVED_DIFF_LABELS>) add(DERIVED_DIFF_LABELS[key], before.derived[key], after.derived[key]);
  return changes;
}

export function ScopedAiCompletionPanel({ character, onChange, draftId, baselineRevision, briefing, publicScenarioContext, requestCompletion, entry = "full-ai", initialScopes, onBusyChange, disabled, draftState, onDraftStateChange, lateApprovedCompletion, onConsumeLateApprovedCompletion, candidateOnly, showBackgroundJob, visibleJobEntry }: ScopedAiCompletionPanelProps) {
  const requests = useContext(CharacterAiRequestsContext);
  const execute = requestCompletion ?? requests?.complete;
  const jobId = draftId ?? character.id;
  const job = useCompletionJob(jobId);
  const ownJob = (candidateOnly ? showBackgroundJob && job?.entry !== visibleJobEntry : job?.entry === entry) ? job : undefined;
  const initialInputs = ownJob?.inputs ?? draftState;
  const busy = job?.status === "running";
  const [selectedMask, setMask] = useState<ScopedAiCompletionMask>(() => ({
    ...defaultWizardAiScope(entry), ...initialScopes, ...initialInputs?.scopeMask,
  }));
  const mask = candidateOnly ? ownJob?.inputs.scopeMask ?? draftState?.scopeMask ?? selectedMask : selectedMask;
  const [prompt, setPrompt] = useState(initialInputs?.prompt ?? "");
  const [gender, setGender] = useState(initialInputs?.gender ?? "");
  const [randomMode, setRandomMode] = useState(initialInputs?.randomMode ?? true);
  const [useRoomContext, setUseRoomContext] = useState(ownJob?.useRoomContext ?? true);
  const [selectedEraHint, setEraHint] = useState<ScopedAiCompletionRequest["eraHint"]>(initialInputs?.eraHint === "1920s" || initialInputs?.eraHint === "modern" ? initialInputs.eraHint : undefined);
  const savedEra = candidateOnly ? initialInputs?.eraHint : selectedEraHint;
  const eraHint = savedEra === "1920s" || savedEra === "modern" ? savedEra : undefined;
  const context = (candidateOnly && ownJob ? ownJob.useRoomContext : useRoomContext) && publicScenarioContext
    ? { ...publicScenarioContext,
      ...(briefing && !("published" in briefing && briefing.published === false)
        && briefing.moduleId === publicScenarioContext.moduleId
        && String(briefing.moduleRevision) === publicScenarioContext.moduleRevision ? { briefingText: briefing.text } : {}) }
    : undefined;
  const contextKey = JSON.stringify([context, briefing, context ? undefined : eraHint]);
  const fingerprint = characterFingerprint(character);
  const version = useRef({ fingerprint, revision: ownJob?.request.baselineRevision ?? 1 });
  if (version.current.fingerprint !== fingerprint) version.current = { fingerprint, revision: version.current.revision + 1 };
  const binding: ScopedAiCompletionBinding = { draftId: jobId, baselineRevision: baselineRevision ?? version.current.revision, mask };
  const currentError = ownJob && (ownJob.invalidated ? ownJob.error ?? staleDraft
    : ownJob.fingerprint !== fingerprint || !isScopedAiCompletionCurrent(ownJob.request, binding)
    ? staleDraft : ownJob.contextKey !== contextKey ? staleContext : undefined);
  const unrestorablePreview = useRef<Coc7Character | null>(null);
  const [localPreview, setLocalPreview] = useState<ScopedAiMergeResult | undefined>(() => {
    if (ownJob || !draftState?.candidatePreview) return;
    try { return { ...mergeScopedAiCandidate(character, draftState.candidatePreview, draftState.scopeMask), binding }; }
    catch { unrestorablePreview.current = draftState.candidatePreview; return; }
  });
  const jobPreview = ownJob?.status === "done" && !currentError ? ownJob.result : undefined;
  const preview = jobPreview ?? localPreview;
  const [error, setError] = useState(unrestorablePreview.current ? "之前的补全草稿暂时无法预览。原内容仍保留，可以重新生成。" : "");
  const [localRuleChanges, setRuleChanges] = useState<RuleChange[]>([]);
  const ruleChanges = jobPreview ? ownJob?.ruleChanges ?? [] : localRuleChanges;
  const applied = useRef<ScopedAiMergeResult>();
  const previewFingerprint = useRef(fingerprint);
  const previewContext = useRef(contextKey);
  const panelRef = useRef<HTMLElement>(null);
  const busyCallback = useRef(onBusyChange);
  busyCallback.current = onBusyChange;
  useEffect(() => {
    if (!busy) return;
    busyCallback.current?.(true);
    return () => busyCallback.current?.(false);
  }, [busy, jobId]);
  useLayoutEffect(() => {
    if (ownJob?.status === "running" && currentError && !ownJob.invalidated)
      publishJob(jobId, { ...ownJob, invalidated: true, error: currentError });
  }, [ownJob, currentError, jobId]);
  const hasOwnJob = Boolean(ownJob);
  useEffect(() => {
    const details = entry === "step7-backstory" && hasOwnJob && panelRef.current?.closest("details");
    if (details) details.open = true;
  }, [entry, hasOwnJob]);
  const bindingKey = JSON.stringify(binding);
  const previousBinding = useRef(JSON.stringify([bindingKey, fingerprint, contextKey]));
  useEffect(() => {
    const key = JSON.stringify([bindingKey, fingerprint, contextKey]);
    if (previousBinding.current !== key) setLocalPreview(undefined);
    previousBinding.current = key;
  }, [bindingKey, fingerprint, contextKey]);
  const stateCallback = useRef(onDraftStateChange); stateCallback.current = onDraftStateChange;
  const candidatePreview = preview?.preview ?? unrestorablePreview.current ?? null;
  useEffect(() => { stateCallback.current?.({ prompt, eraHint: eraHint ?? "", gender, randomMode, scopeMask: mask, candidatePreview }); }, [prompt, eraHint, gender, randomMode, mask, candidatePreview]);
  const clearPreview = () => {
    if (ownJob && ownJob.status !== "running") discardScopedAiCompletion(jobId);
    setLocalPreview(undefined);
    setRuleChanges([]);
    setError("");
  };
  const stop = () => {
    const active = jobs.get(jobId)?.job;
    if (active?.status !== "running" || !window.confirm("确定停止这次 AI 生成？当前角色草稿会保留。")) return;
    publishJob(jobId, { ...active, status: "cancelled", error: undefined });
    active.controller.abort();
  };

  const previewApprovedCompletion = () => {
    if (!lateApprovedCompletion || disabled || preview || busy) return;
    try {
      const current = binding;
      const request = lateApprovedCompletion.request;
      if (!isScopedAiCompletionCurrent(lateApprovedCompletion, current))
        throw new Error("角色草稿或补全范围已经变化，请重新生成。");
      if (JSON.stringify(request.roomScenarioPublicContext) !== JSON.stringify(context)
        || (!context && request.eraHint !== eraHint)) throw new Error(staleContext);
      const result = mergeScopedAiCandidate(character, lateApprovedCompletion.character, current.mask, { request, currentBinding: current, briefing });
      applyScopedAiPreview(result, current);
      unrestorablePreview.current = null;
      previewFingerprint.current = fingerprint;
      previewContext.current = contextKey;
      setLocalPreview(result); setRuleChanges([]); setError("");
      onConsumeLateApprovedCompletion?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const generate = async () => {
    if (disabled || !execute || jobs.get(jobId)?.job?.status === "running" || !Object.values(mask).some(Boolean)) return;
    unrestorablePreview.current = null;
    clearPreview();
    const controller = new AbortController();
    const getActive = () => {
      const active = jobs.get(jobId)?.job;
      return active?.controller === controller && active.status === "running" && !controller.signal.aborted ? active : undefined;
    };
    try {
      const baseline = structuredClone(character);
      const request = scopedAiCompletionRequestSchema.parse({ ...binding, mask: { ...mask }, prompt: gender ? `${prompt}\n性别：${gender}` : prompt,
        randomMode, ...(context ? { roomScenarioPublicContext: context } : { eraHint }) });
      const startedAt = Date.now();
      publishJob(jobId, { controller, entry, request, fingerprint, contextKey, useRoomContext, startedAt,
        phase: "awaiting_approval", phaseStartedAt: startedAt, status: "running",
        inputs: { prompt, gender, eraHint: eraHint ?? "", randomMode, scopeMask: request.mask } });
      const currentBinding = () => {
        const active = getActive();
        return active && !active.invalidated ? request : undefined;
      };
      const result = await execute(request, baseline, currentBinding, {
        signal: controller.signal, draftId: binding.draftId, baselineRevision: binding.baselineRevision,
        onPhase: phase => {
          const active = getActive();
          if (active && active.phase !== phase) publishJob(jobId, { ...active, phase, phaseStartedAt: Date.now() });
        },
      });
      const active = getActive();
      if (!active) return;
      // Recheck even adapters which already performed their own response check.
      applyScopedAiPreview(result, currentBinding());
      publishJob(jobId, { ...active, status: "done", result });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const active = getActive();
      if (active) publishJob(jobId, { ...active, status: "error", error: active.error ?? message });
      else if (!controller.signal.aborted && !jobs.get(jobId)?.job) setError(message);
    }
  };
  const apply = () => {
    if (!preview || disabled || busy || applied.current === preview) return;
    try {
      if (!jobPreview && previewFingerprint.current !== fingerprint) throw new Error("角色草稿已经变化，请重新生成。");
      if (!jobPreview && previewContext.current !== contextKey) throw new Error(staleContext);
      const next = applyScopedAiPreview(preview, binding);
      applied.current = preview; onChange(next); clearPreview();
    }
    catch (cause) { clearPreview(); setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  if (candidateOnly && !lateApprovedCompletion && !preview && !error && !ownJob) return null;
  const jobError = ownJob && ownJob.status !== "running" && ownJob.status !== "cancelled" ? currentError ?? ownJob.error : undefined;
  const contextSummary = (context?.briefingText || context?.publicIntro)?.trim().replace(/\s+/g, " ");
  // 已确认的规则也可能修改 AI 范围外的数值；预览必须展示最终角色卡的全部实际变化。
  const readableDiff = preview ? readableCharacterChanges(character, preview.preview, {
    identity: true, characteristics: true, occupationAndSkills: true, weaponsAndGear: true, backstory: true,
  }) : [];
  return <section ref={panelRef} aria-label="AI 自动与补全车卡" className="grid gap-3">
    {lateApprovedCompletion && <aside aria-label="AI 已补写的内容" className="grid gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/15 p-3">
      <p className="text-sm text-emerald-200">AI 已补写你选择的内容。</p>
      <p className="text-xs text-zinc-400">{lateApprovedCompletion.character.name}</p>
      <div className="flex flex-wrap gap-2"><Button type="button" variant="secondary" disabled={disabled || Boolean(preview) || busy} onClick={previewApprovedCompletion}>查看并采用</Button>
        <Button type="button" variant="ghost" onClick={() => { setError(""); onConsumeLateApprovedCompletion?.(); }}>忽略</Button></div>
    </aside>}
    {!candidateOnly && <>
    <p className="text-sm text-zinc-300">勾选需要 AI 补全的部分。已投好的属性可以锁定，生成时会参考这些数值。</p>
    {publicScenarioContext && <div className="grid gap-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useRoomContext} disabled={disabled || busy}
        onChange={event => { setUseRoomContext(event.target.checked); clearPreview(); }} />使用本团公开背景</label>
      {context && <p className="w-fit rounded-full border border-brass/30 bg-zinc-900 px-3 py-1 text-xs text-brass">
        已结合本桌公开背景{context.moduleTitle ? ` · 《${context.moduleTitle}》` : ""}
        {contextSummary ? ` · ${contextSummary.slice(0, 120)}${contextSummary.length > 120 ? "…" : ""}` : ""}
      </p>}
      {!useRoomContext && <p className="text-xs text-zinc-400">关闭后，本次表单不主动附带背景，但房主服务仍可能按本团设置提供公开资料。</p>}
    </div>}
    <fieldset className="grid gap-2" disabled={disabled}><legend className="mb-2 text-sm">希望 AI 帮你补哪些内容？</legend>{scopes.map(([key, label]) => <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={mask[key]} onChange={event => {
      const next = { ...mask, [key]: event.target.checked };
      setMask(next); clearPreview();
    }} />{!mask[key] ? "🔒 " : ""}{label}</label>)}</fieldset>
    {!context && <label className="flex items-center gap-2 text-sm">人物年代
      <select className="rounded border border-zinc-700 bg-zinc-950 p-2" value={eraHint ?? ""} disabled={disabled || busy}
        onChange={event => { setEraHint(event.target.value === "" ? undefined : event.target.value as typeof eraHint); clearPreview(); }}>
        <option value="">不限</option><option value="1920s">1920s</option><option value="modern">现代</option>
      </select>
    </label>}
    <Textarea aria-label="人物构想" value={prompt} disabled={disabled || busy} onChange={event => { setPrompt(event.target.value); setRandomMode(!event.target.value.trim()); clearPreview(); }} placeholder="例如：根据已投属性，补全一位 16 岁女性调查员。留空则随机构想。" />
    <label className="grid gap-1 text-sm">性别（可选）<input aria-label="AI 车卡性别" className="rounded border border-zinc-700 bg-zinc-950 p-2" value={gender} disabled={disabled || busy} onChange={event => { setGender(event.target.value); clearPreview(); }} /></label>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={randomMode} disabled={disabled || busy} onChange={event => { setRandomMode(event.target.checked); clearPreview(); }} />随机构想</label>
    {!busy && <Button type="button" disabled={disabled || !execute || !Object.values(mask).some(Boolean)} onClick={() => void generate()}>生成补全草稿</Button>}
    {!execute && <p className="text-xs text-zinc-400">暂时无法使用 AI，可以继续手动车卡。</p>}
    </>}
    {busy && ownJob && <CompletionProgress job={ownJob} onStop={stop} />}
    {ownJob?.status === "cancelled" && <p role="status" className="rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-sm text-zinc-200">{cancelledNotice}</p>}
    {(error || jobError) && <p role="alert" className="text-sm text-red-300">{error || jobError}</p>}
    {preview && <section aria-label="AI 补全前后对比" className="grid gap-3 rounded-lg border border-zinc-700 p-3">
      <h3 className="text-sm font-semibold">前后对比预览</h3>
      <ApplicableRulesBanner character={preview.preview} disabled={disabled} onChange={next => {
        const changes = readableCharacterChanges(preview.preview, next, { identity: false, characteristics: true, occupationAndSkills: true, weaponsAndGear: false, backstory: false });
        const updated = { ...preview, character: next, preview: next };
        if (jobPreview && ownJob) publishJob(jobId, { ...ownJob, result: updated, ruleChanges: [...ruleChanges, ...changes] });
        else { setRuleChanges(current => [...current, ...changes]); setLocalPreview(updated); }
      }} />
      {!readableDiff.length && <p className="text-xs text-zinc-400">所选范围没有变化。</p>}
      {readableDiff.length > 0 && <div className="overflow-x-auto">
        <table aria-label="补全变更一览" className="w-full table-fixed text-left text-xs">
          <thead><tr className="border-b border-zinc-700"><th scope="col" className="w-1/4 p-2">变更项目</th><th scope="col" className="p-2">原值</th><th scope="col" className="p-2">建议值</th></tr></thead>
          <tbody>{readableDiff.map((entry, index) =>
            <tr key={`${entry.label}:${index}`} className="border-b border-zinc-800 align-top">
              <th scope="row" className="p-2 font-medium">{entry.label}{ruleChanges.some(change => change.label === entry.label) ? "（规则调整已确认）" : ""}</th>
              <td className="p-2 text-zinc-400"><DiffValue value={entry.before} /></td>
              <td className="p-2"><DiffValue value={entry.after} /></td>
            </tr>)}</tbody>
        </table>
      </div>}
      {preview.suggestions.map((suggestion, index) => <p className="text-xs text-amber-200" key={index}>{suggestion}</p>)}
      {preview.unknownWeaponIds.length > 0 && <p className="text-xs text-amber-200">有 {preview.unknownWeaponIds.length} 件武器无法识别，未加入角色卡。可以在随身武器中手动选择。</p>}
      <div className="flex flex-wrap gap-2"><Button type="button" disabled={disabled || busy} onClick={apply}>采用这份补全结果</Button><Button type="button" variant="ghost" onClick={clearPreview}>放弃补全草稿</Button></div>
    </section>}
  </section>;
}
