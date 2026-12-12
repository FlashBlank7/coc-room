import type { CharacterWizardSession } from "../../../data/character-draft-storage";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Loader2 } from "lucide-react";
import type { CharacterBriefingV1, Coc7Character } from "@coc-room/protocol";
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
  ["identity", "基础身份（姓名、年龄、性别）"], ["characteristics", "九项属性"],
  ["occupationAndSkills", "职业与技能分配"], ["weaponsAndGear", "随身武器与物品"], ["backstory", "背景与心爱之物"],
];

type Phase = "awaiting_approval" | "queued" | "running";
type AiDraftState = CharacterWizardSession["aiDraftState"];
type RuleChange = { label: string; before: unknown; after: unknown };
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
  awaiting_approval: "等待房主审批中...",
  queued: "房主已同意，正在排队...",
  running: "AI 正在生成调查员候选...",
};
const cancelledNotice = "已停止生成并向后台发送取消请求，当前草稿已完整保留。";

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
    <p className="text-xs text-zinc-400">可以暂回现场，回来后继续查看进度或候选。</p>
    <Button type="button" variant="secondary" className="justify-self-start" onClick={onStop}>停止生成，保留草稿</Button>
  </div>;
}
const show = (value: unknown) => value === undefined ? "未设置" : typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value, null, 2);
function DiffValue({ value }: { value: unknown }) {
  const formatted = show(value);
  return formatted.length > 200 ? <details>
    <summary className="cursor-pointer text-brass">查看详情</summary>
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{formatted}</pre>
  </details> : <span className="whitespace-pre-wrap break-words">{formatted}</span>;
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
  const [error, setError] = useState(unrestorablePreview.current ? "旧候选无法按当前规则预览，原内容仍保留。可重新生成候选。" : "");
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
  return <section ref={panelRef} aria-label="AI 自动与补全车卡" className="grid gap-3">
    {lateApprovedCompletion && <aside aria-label="刚审批完成的局部 AI 补全" className="grid gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/15 p-3">
      <p className="text-sm text-emerald-200">收到房主刚审批完成的局部 AI 补全候选</p>
      <p className="text-xs text-zinc-400">{lateApprovedCompletion.character.name}</p>
      <div className="flex flex-wrap gap-2"><Button type="button" variant="secondary" disabled={disabled || Boolean(preview) || busy} onClick={previewApprovedCompletion}>采用这份补全候选</Button>
        <Button type="button" variant="ghost" onClick={() => { setError(""); onConsumeLateApprovedCompletion?.(); }}>忽略</Button></div>
    </aside>}
    {!candidateOnly && <>
    <p className="text-sm text-zinc-300">勾选需要 AI 补全的部分。已投好的属性可以锁定，生成时会参考这些数值。</p>
    {publicScenarioContext && <div className="grid gap-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useRoomContext} disabled={disabled || busy}
        onChange={event => { setUseRoomContext(event.target.checked); clearPreview(); }} />结合当前房间模组与本团公开背景</label>
      {context && <p className="w-fit rounded-full border border-brass/30 bg-zinc-900 px-3 py-1 text-xs text-brass">
        已结合本桌公开背景{context.moduleTitle ? ` · 《${context.moduleTitle}》` : ""}
        {contextSummary ? ` · ${contextSummary.slice(0, 120)}${contextSummary.length > 120 ? "…" : ""}` : ""}
      </p>}
      {!useRoomContext && <p className="text-xs text-zinc-400">此表单不会附加公开背景。房间的 AI 执行端仍可能按本团设置提供公开背景。</p>}
    </div>}
    <fieldset className="grid gap-2" disabled={disabled}><legend className="mb-2 text-sm">允许生成覆盖的范围</legend>{scopes.map(([key, label]) => <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={mask[key]} onChange={event => {
      const next = { ...mask, [key]: event.target.checked };
      setMask(next); clearPreview();
    }} />{!mask[key] ? "🔒 " : ""}{label}</label>)}</fieldset>
    {!context && <label className="flex items-center gap-2 text-sm">人物年代
      <select className="rounded border border-zinc-700 bg-zinc-950 p-2" value={eraHint ?? ""} disabled={disabled || busy}
        onChange={event => { setEraHint(event.target.value === "" ? undefined : event.target.value as typeof eraHint); clearPreview(); }}>
        <option value="">不限</option><option value="1920s">1920s</option><option value="modern">现代</option>
      </select>
    </label>}
    <Textarea aria-label="AI 车卡提示词" value={prompt} disabled={disabled || busy} onChange={event => { setPrompt(event.target.value); setRandomMode(!event.target.value.trim()); clearPreview(); }} placeholder="例如：根据已投属性，补全一位 16 岁女性调查员。留空则随机构想。" />
    <label className="grid gap-1 text-sm">性别（可选）<input aria-label="AI 车卡性别" className="rounded border border-zinc-700 bg-zinc-950 p-2" value={gender} disabled={disabled || busy} onChange={event => { setGender(event.target.value); clearPreview(); }} /></label>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={randomMode} disabled={disabled || busy} onChange={event => { setRandomMode(event.target.checked); clearPreview(); }} />随机构想</label>
    {!busy && <Button type="button" disabled={disabled || !execute || !Object.values(mask).some(Boolean)} onClick={() => void generate()}>生成补全候选</Button>}
    {!execute && <p className="text-xs text-zinc-400">配置 AI 后即可生成候选；也可继续手动车卡。</p>}
    </>}
    {busy && ownJob && <CompletionProgress job={ownJob} onStop={stop} />}
    {ownJob?.status === "cancelled" && <p role="status" className="rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-sm text-zinc-200">{cancelledNotice}</p>}
    {(error || jobError) && <p role="alert" className="text-sm text-red-300">{error || jobError}</p>}
    {preview && <section aria-label="AI 补全前后对比" className="grid gap-3 rounded-lg border border-zinc-700 p-3">
      <h3 className="text-sm font-semibold">前后对比预览</h3>
      <ApplicableRulesBanner character={preview.preview} disabled={disabled} onChange={next => {
        const changes = ([ ["characteristics", "规则调整后的九项属性"], ["skills", "规则调整后的技能"], ["derived", "规则调整后的派生属性"] ] as const)
          .flatMap(([key, label]) => JSON.stringify(preview.preview[key]) === JSON.stringify(next[key]) ? [] : [{ label, before: preview.preview[key], after: next[key] }]);
        const updated = { ...preview, character: next, preview: next };
        if (jobPreview && ownJob) publishJob(jobId, { ...ownJob, result: updated, ruleChanges: [...ruleChanges, ...changes] });
        else { setRuleChanges(current => [...current, ...changes]); setLocalPreview(updated); }
      }} />
      {!preview.diff.length && <p className="text-xs text-zinc-400">所选范围没有变化。</p>}
      {(preview.diff.length > 0 || ruleChanges.length > 0) && <div className="overflow-x-auto">
        <table aria-label="补全变更一览" className="w-full table-fixed text-left text-xs">
          <thead><tr className="border-b border-zinc-700"><th scope="col" className="w-1/4 p-2">变更项目</th><th scope="col" className="p-2">原值</th><th scope="col" className="p-2">候选</th></tr></thead>
          <tbody>{[...preview.diff, ...ruleChanges.map(entry => ({ ...entry, label: `${entry.label}（已确认）` }))].map((entry, index) =>
            <tr key={`${entry.label}:${index}`} className="border-b border-zinc-800 align-top">
              <th scope="row" className="p-2 font-medium">{entry.label}</th>
              <td className="p-2 text-zinc-400"><DiffValue value={entry.before} /></td>
              <td className="p-2"><DiffValue value={entry.after} /></td>
            </tr>)}</tbody>
        </table>
      </div>}
      {preview.suggestions.map((suggestion, index) => <p className="text-xs text-amber-200" key={index}>{suggestion}</p>)}
      {preview.unknownWeaponIds.length > 0 && <p className="text-xs text-amber-200">未识别的武器未加入：{preview.unknownWeaponIds.join("、")}</p>}
      <div className="flex flex-wrap gap-2"><Button type="button" disabled={disabled || busy} onClick={apply}>应用所选变更</Button><Button type="button" variant="ghost" onClick={clearPreview}>放弃候选</Button></div>
    </section>}
  </section>;
}
