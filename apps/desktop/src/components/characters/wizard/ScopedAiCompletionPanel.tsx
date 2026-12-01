import { useContext, useEffect, useRef, useState } from "react";
import type { CharacterBriefingV1, Coc7Character } from "@coc-room/protocol";
import {
  applyScopedAiPreview, isScopedAiCompletionCurrent, scopedAiCompletionRequestSchema,
  type PublicScenarioContext, type ScopedAiCompletionBinding, type ScopedAiCompletionMask,
  type ScopedAiCompletionRequest, type ScopedAiMergeResult,
} from "../../../ai/scoped-character-completion";
import { CharacterAiRequestsContext } from "../HostCharacterRequests";
import { Button } from "../../ui/Button";
import { Textarea } from "../../ui/Field";
import { ApplicableRulesBanner } from "./ApplicableRulesBanner";

export interface ScopedAiCompletionPanelProps {
  character: Coc7Character;
  onChange(character: Coc7Character): void;
  draftId?: string;
  baselineRevision?: number;
  briefing?: CharacterBriefingV1;
  publicScenarioContext?: PublicScenarioContext;
  requestCompletion?(request: ScopedAiCompletionRequest, baseline: Coc7Character,
    currentBinding: () => ScopedAiCompletionBinding | undefined): Promise<ScopedAiMergeResult>;
  initialScopes?: Partial<ScopedAiCompletionMask>;
  onBusyChange?(busy: boolean): void;
  disabled?: boolean;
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

export function ScopedAiCompletionPanel({ character, onChange, draftId, baselineRevision, briefing, publicScenarioContext, requestCompletion, initialScopes, onBusyChange, disabled }: ScopedAiCompletionPanelProps) {
  const requests = useContext(CharacterAiRequestsContext);
  const execute = requestCompletion ?? requests?.complete;
  const [mask, setMask] = useState<ScopedAiCompletionMask>({ identity: true, characteristics: false, occupationAndSkills: true, weaponsAndGear: true, backstory: true, ...initialScopes });
  const [prompt, setPrompt] = useState("");
  const [eraHint, setEraHint] = useState<ScopedAiCompletionRequest["eraHint"]>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ScopedAiMergeResult>();
  const [error, setError] = useState("");
  const [ruleChanges, setRuleChanges] = useState<Array<{ label: string; before: unknown; after: unknown }>>([]);
  const inFlight = useRef(false);
  const maskRevision = useRef(0);
  const applied = useRef(false);
  const previewFingerprint = useRef("");
  const previewContext = useRef("");
  const mounted = useRef(true);
  const busyCallback = useRef(onBusyChange);
  busyCallback.current = onBusyChange;
  const version = useRef({ fingerprint: "", revision: 0 });
  const fingerprint = JSON.stringify(character);
  const contextKey = JSON.stringify([publicScenarioContext, briefing]);
  if (version.current.fingerprint !== fingerprint) version.current = { fingerprint, revision: version.current.revision + 1 };
  const binding: ScopedAiCompletionBinding = { draftId: draftId ?? character.id, baselineRevision: baselineRevision ?? version.current.revision, mask };
  const latest = useRef({ binding, fingerprint, contextKey });
  latest.current = { binding, fingerprint, contextKey };
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (inFlight.current) busyCallback.current?.(false); }; }, []);
  const bindingKey = JSON.stringify(binding);
  useEffect(() => { setPreview(undefined); }, [bindingKey, fingerprint, contextKey]);

  const generate = async () => {
    if (disabled || !execute || inFlight.current || !Object.values(mask).some(Boolean)) return;
    inFlight.current = true; setBusy(true); busyCallback.current?.(true); setError(""); setPreview(undefined); setRuleChanges([]);
    const baseline = structuredClone(character);
    const initialFingerprint = fingerprint;
    const initialLocalRevision = version.current.revision;
    const initialMaskRevision = maskRevision.current;
    try {
      const context = publicScenarioContext && { ...publicScenarioContext,
        ...(briefing && briefing.moduleId === publicScenarioContext.moduleId && String(briefing.moduleRevision) === publicScenarioContext.moduleRevision ? { briefingText: briefing.text } : {}) };
      const request = scopedAiCompletionRequestSchema.parse({ ...binding, mask: { ...mask }, prompt,
        randomMode: !prompt.trim(), ...(context ? { roomScenarioPublicContext: context } : { eraHint }) });
      const currentBinding = () => mounted.current && version.current.revision === initialLocalRevision
        && maskRevision.current === initialMaskRevision && latest.current.contextKey === contextKey
        && latest.current.fingerprint === initialFingerprint ? latest.current.binding : undefined;
      const result = await execute(request, baseline, currentBinding);
      if (!mounted.current) return;
      const current = currentBinding();
      if (!current || !isScopedAiCompletionCurrent(request, current)) throw new Error("角色草稿或补全范围已经变化，请重新生成。");
      // Recheck even adapters which already performed their own response check.
      applyScopedAiPreview(result, current);
      previewFingerprint.current = initialFingerprint;
      previewContext.current = contextKey;
      applied.current = false;
      setPreview(result);
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; if (mounted.current) { setBusy(false); busyCallback.current?.(false); } }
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

  return <section aria-label="AI 自动与补全车卡" className="grid gap-3">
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
    <Textarea aria-label="AI 车卡提示词" value={prompt} disabled={disabled || busy} onChange={event => { setPrompt(event.target.value); setPreview(undefined); }} placeholder="例如：根据已投属性，补全一位 16 岁女性调查员。留空则随机构想。" />
    <Button type="button" disabled={disabled || busy || !execute || !Object.values(mask).some(Boolean)} onClick={() => void generate()}>{busy ? "正在生成候选…" : "生成补全候选"}</Button>
    {!execute && <p className="text-xs text-zinc-400">配置 AI 后即可生成候选；也可继续手动车卡。</p>}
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
