import type { CharacterWizardSession } from "../../../data/character-draft-storage";
import { useContext, useEffect, useRef, useState } from "react";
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
}

const scopes: Array<[keyof ScopedAiCompletionMask, string]> = [
  ["identity", "基础身份（姓名、年龄、性别）"], ["characteristics", "九项属性"],
  ["occupationAndSkills", "职业与技能分配"], ["weaponsAndGear", "随身武器与物品"], ["backstory", "背景与心爱之物"],
];
const show = (value: unknown) => value === undefined ? "未设置" : typeof value === "string" || typeof value === "number" ? String(value) : JSON.stringify(value, null, 2);
function DiffValue({ value }: { value: unknown }) {
  const formatted = show(value);
  return formatted.length > 200 ? <details>
    <summary className="cursor-pointer text-brass">查看详情</summary>
    <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{formatted}</pre>
  </details> : <span className="whitespace-pre-wrap break-words">{formatted}</span>;
}

export function ScopedAiCompletionPanel({ character, onChange, draftId, baselineRevision, briefing, publicScenarioContext, requestCompletion, entry = "full-ai", initialScopes, onBusyChange, disabled, draftState, onDraftStateChange, lateApprovedCompletion, onConsumeLateApprovedCompletion, candidateOnly }: ScopedAiCompletionPanelProps) {
  const requests = useContext(CharacterAiRequestsContext);
  const execute = requestCompletion ?? requests?.complete;
  const [selectedMask, setMask] = useState<ScopedAiCompletionMask>(() => ({
    ...defaultWizardAiScope(entry), ...initialScopes, ...draftState?.scopeMask,
  }));
  const mask = candidateOnly && draftState ? draftState.scopeMask : selectedMask;
  const [prompt, setPrompt] = useState(draftState?.prompt ?? "");
  const [gender, setGender] = useState(draftState?.gender ?? "");
  const [randomMode, setRandomMode] = useState(draftState?.randomMode ?? true);
  const [selectedEraHint, setEraHint] = useState<ScopedAiCompletionRequest["eraHint"]>(draftState?.eraHint === "1920s" || draftState?.eraHint === "modern" ? draftState.eraHint : undefined);
  const eraHint = candidateOnly && draftState
    ? draftState.eraHint === "1920s" || draftState.eraHint === "modern" ? draftState.eraHint : undefined
    : selectedEraHint;
  const [busy, setBusy] = useState(false);
  const unrestorablePreview = useRef<Coc7Character | null>(null);
  const [preview, setPreview] = useState<ScopedAiMergeResult | undefined>(() => {
    if (!draftState?.candidatePreview) return;
    try { return { ...mergeScopedAiCandidate(character, draftState.candidatePreview, draftState.scopeMask), binding: { draftId: draftId ?? character.id, baselineRevision: baselineRevision ?? 1, mask: draftState.scopeMask } }; }
    catch { unrestorablePreview.current = draftState.candidatePreview; return; }
  });
  const [phase, setPhase] = useState<"awaiting_approval" | "queued" | "running">("awaiting_approval");
  const controllerRef = useRef<AbortController>();
  const [error, setError] = useState(unrestorablePreview.current ? "旧候选无法按当前规则预览，原内容仍保留。可重新生成候选。" : "");
  const [ruleChanges, setRuleChanges] = useState<Array<{ label: string; before: unknown; after: unknown }>>([]);
  const inFlight = useRef(false);
  const maskRevision = useRef(0);
  const applied = useRef(false);
  const previewFingerprint = useRef(JSON.stringify(character));
  const previewContext = useRef(JSON.stringify([publicScenarioContext, briefing, eraHint]));
  const mounted = useRef(true);
  const busyCallback = useRef(onBusyChange);
  busyCallback.current = onBusyChange;
  const version = useRef({ fingerprint: "", revision: 0 });
  const fingerprint = JSON.stringify(character);
  const contextKey = JSON.stringify([publicScenarioContext, briefing, eraHint]);
  if (version.current.fingerprint !== fingerprint) version.current = { fingerprint, revision: version.current.revision + 1 };
  const binding: ScopedAiCompletionBinding = { draftId: draftId ?? character.id, baselineRevision: baselineRevision ?? version.current.revision, mask };
  const latest = useRef({ binding, fingerprint, contextKey });
  latest.current = { binding, fingerprint, contextKey };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; controllerRef.current?.abort(); if (inFlight.current) busyCallback.current?.(false); }; }, []);
  const bindingKey = JSON.stringify(binding);
  const previousBinding = useRef(bindingKey + fingerprint + contextKey);
  useEffect(() => { const key = bindingKey + fingerprint + contextKey; if (previousBinding.current !== key) setPreview(undefined); previousBinding.current = key; }, [bindingKey, fingerprint, contextKey]);
  const stateCallback = useRef(onDraftStateChange); stateCallback.current = onDraftStateChange;
  useEffect(() => { stateCallback.current?.({ prompt, eraHint: eraHint ?? "", gender, randomMode, scopeMask: mask, candidatePreview: preview?.preview ?? unrestorablePreview.current ?? null }); }, [prompt, eraHint, gender, randomMode, mask, preview]);
  const stop = () => { controllerRef.current?.abort(); controllerRef.current = undefined; inFlight.current = false; setBusy(false); busyCallback.current?.(false); };

  const previewApprovedCompletion = () => {
    if (!lateApprovedCompletion || disabled || preview) return;
    try {
      const current = latest.current.binding;
      const request = lateApprovedCompletion.request;
      if (!isScopedAiCompletionCurrent(lateApprovedCompletion, current))
        throw new Error("角色草稿或补全范围已经变化，请重新生成。");
      const context = publicScenarioContext && { ...publicScenarioContext,
        ...(briefing && briefing.moduleId === publicScenarioContext.moduleId && String(briefing.moduleRevision) === publicScenarioContext.moduleRevision ? { briefingText: briefing.text } : {}) };
      if (JSON.stringify(request.roomScenarioPublicContext) !== JSON.stringify(context)
        || (!context && request.eraHint !== eraHint)) throw new Error("本桌公开车卡背景或人物年代已经变化，请重新生成。");
      const result = mergeScopedAiCandidate(character, lateApprovedCompletion.character, current.mask, { request, currentBinding: current, briefing });
      applyScopedAiPreview(result, current);
      unrestorablePreview.current = null;
      previewFingerprint.current = latest.current.fingerprint;
      previewContext.current = latest.current.contextKey;
      applied.current = false;
      setPreview(result); setRuleChanges([]); setError("");
      onConsumeLateApprovedCompletion?.();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  const generate = async () => {
    if (disabled || !execute || inFlight.current || !Object.values(mask).some(Boolean)) return;
    unrestorablePreview.current = null;
    const controller = new AbortController(); controllerRef.current = controller;
    inFlight.current = true; setPhase("awaiting_approval"); setBusy(true); busyCallback.current?.(true); setError(""); setPreview(undefined); setRuleChanges([]);
    const baseline = structuredClone(character);
    const initialFingerprint = fingerprint;
    const initialLocalRevision = version.current.revision;
    const initialMaskRevision = maskRevision.current;
    try {
      const context = publicScenarioContext && { ...publicScenarioContext,
        ...(briefing && briefing.moduleId === publicScenarioContext.moduleId && String(briefing.moduleRevision) === publicScenarioContext.moduleRevision ? { briefingText: briefing.text } : {}) };
      const request = scopedAiCompletionRequestSchema.parse({ ...binding, mask: { ...mask }, prompt: gender ? `${prompt}\n性别：${gender}` : prompt,
        randomMode, ...(context ? { roomScenarioPublicContext: context } : { eraHint }) });
      const currentBinding = () => !controller.signal.aborted && mounted.current && version.current.revision === initialLocalRevision
        && maskRevision.current === initialMaskRevision && latest.current.contextKey === contextKey
        && latest.current.fingerprint === initialFingerprint ? latest.current.binding : undefined;
      const result = await execute(request, baseline, currentBinding, { signal: controller.signal, onPhase: next => { if (!controller.signal.aborted) setPhase(next); }, draftId: binding.draftId, baselineRevision: binding.baselineRevision });
      if (!mounted.current || controller.signal.aborted) return;
      const current = currentBinding();
      if (!current || !isScopedAiCompletionCurrent(request, current)) throw new Error("角色草稿或补全范围已经变化，请重新生成。");
      // Recheck even adapters which already performed their own response check.
      applyScopedAiPreview(result, current);
      previewFingerprint.current = initialFingerprint;
      previewContext.current = contextKey;
      applied.current = false;
      setPreview(result);
    } catch (cause) { if (mounted.current && !controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (controllerRef.current === controller) { controllerRef.current = undefined; inFlight.current = false; if (mounted.current) { setBusy(false); busyCallback.current?.(false); } } }
  };
  const apply = () => {
    if (!preview || disabled || applied.current) return;
    try {
      if (previewFingerprint.current !== latest.current.fingerprint) throw new Error("角色草稿已经变化，请重新生成。");
      if (previewContext.current !== latest.current.contextKey) throw new Error("本桌公开车卡背景已经变化，请重新生成。");
      const next = applyScopedAiPreview(preview, latest.current.binding);
      applied.current = true; onChange(next); setPreview(undefined); setError("");
    }
    catch (cause) { setPreview(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  if (candidateOnly && !lateApprovedCompletion && !preview && !error) return null;
  return <section aria-label="AI 自动与补全车卡" className="grid gap-3">
    {lateApprovedCompletion && <aside aria-label="刚审批完成的局部 AI 补全" className="grid gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/15 p-3">
      <p className="text-sm text-emerald-200">收到房主刚审批完成的局部 AI 补全候选</p>
      <p className="text-xs text-zinc-400">{lateApprovedCompletion.character.name}</p>
      <div className="flex flex-wrap gap-2"><Button type="button" variant="secondary" disabled={disabled || Boolean(preview)} onClick={previewApprovedCompletion}>采用这份补全候选</Button>
        <Button type="button" variant="ghost" onClick={() => { setError(""); onConsumeLateApprovedCompletion?.(); }}>忽略</Button></div>
    </aside>}
    {!candidateOnly && <>
    <p className="text-sm text-zinc-300">勾选需要 AI 补全的部分。已投好的属性可以锁定，生成时会参考这些数值。</p>
    {publicScenarioContext && <p className="text-xs text-brass">已结合本桌公开背景{publicScenarioContext.moduleTitle ? `：《${publicScenarioContext.moduleTitle}》` : ""}</p>}
    <fieldset className="grid gap-2" disabled={disabled}><legend className="mb-2 text-sm">允许生成覆盖的范围</legend>{scopes.map(([key, label]) => <label key={key} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={mask[key]} onChange={event => {
      const next = { ...mask, [key]: event.target.checked };
      maskRevision.current += 1;
      latest.current = { ...latest.current, binding: { ...latest.current.binding, mask: next } };
      setMask(next); setPreview(undefined); setError("");
    }} />{!mask[key] ? "🔒 " : ""}{label}</label>)}</fieldset>
    {!publicScenarioContext && <label className="flex items-center gap-2 text-sm">人物年代
      <select className="rounded border border-zinc-700 bg-zinc-950 p-2" value={eraHint ?? ""} disabled={disabled || busy}
        onChange={event => { setEraHint(event.target.value === "" ? undefined : event.target.value as typeof eraHint); setPreview(undefined); }}>
        <option value="">不限</option><option value="1920s">1920s</option><option value="modern">现代</option>
      </select>
    </label>}
    <Textarea aria-label="AI 车卡提示词" value={prompt} disabled={disabled || busy} onChange={event => { setPrompt(event.target.value); setRandomMode(!event.target.value.trim()); setPreview(undefined); }} placeholder="例如：根据已投属性，补全一位 16 岁女性调查员。留空则随机构想。" />
    <label className="grid gap-1 text-sm">性别（可选）<input aria-label="AI 车卡性别" className="rounded border border-zinc-700 bg-zinc-950 p-2" value={gender} disabled={disabled || busy} onChange={event => { setGender(event.target.value); setPreview(undefined); }} /></label>
    <label className="flex gap-2 text-sm"><input type="checkbox" checked={randomMode} disabled={disabled || busy} onChange={event => setRandomMode(event.target.checked)} />随机构想</label>
    <Button type="button" disabled={disabled || busy || !execute || !Object.values(mask).some(Boolean)} onClick={() => void generate()}>{busy ? phase === "running" ? "正在生成候选…" : phase === "queued" ? "排队等待生成…" : "等待同意…" : "生成补全候选"}</Button>
    {busy && <Button type="button" variant="ghost" onClick={stop}>停止生成，保留草稿</Button>}
    {!execute && <p className="text-xs text-zinc-400">配置 AI 后即可生成候选；也可继续手动车卡。</p>}
    </>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    {preview && <section aria-label="AI 补全前后对比" className="grid gap-3 rounded-lg border border-zinc-700 p-3">
      <h3 className="text-sm font-semibold">前后对比预览</h3>
      <ApplicableRulesBanner character={preview.preview} disabled={disabled} onChange={next => {
        const changes = ([ ["characteristics", "规则调整后的九项属性"], ["skills", "规则调整后的技能"], ["derived", "规则调整后的派生属性"] ] as const)
          .flatMap(([key, label]) => JSON.stringify(preview.preview[key]) === JSON.stringify(next[key]) ? [] : [{ label, before: preview.preview[key], after: next[key] }]);
        setRuleChanges(current => [...current, ...changes]);
        setPreview(current => current ? { ...current, character: next, preview: next } : undefined);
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
      <div className="flex flex-wrap gap-2"><Button type="button" disabled={disabled} onClick={apply}>应用所选变更</Button><Button type="button" variant="ghost" onClick={() => setPreview(undefined)}>放弃候选</Button></div>
    </section>}
  </section>;
}
