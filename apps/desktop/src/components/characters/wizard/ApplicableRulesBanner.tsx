import { useMemo, useRef, useState } from "react";
import type { Coc7Character } from "@coc-room/protocol";
import {
  applySelectedRuleAdjustments, detectApplicableRuleAdjustments, dismissRuleAdjustments,
  type RuleAdjustmentOptions,
} from "../../../lib/rules/chargen-rules-engine";
import { Button } from "../../ui/Button";

export interface ApplicableRulesBannerProps extends RuleAdjustmentOptions {
  character: Coc7Character;
  onChange(character: Coc7Character): void;
  disabled?: boolean;
}

const displayValue = (value: unknown) => value === undefined || value === null ? "未设置" : typeof value === "string" || typeof value === "number" ? String(value) : "暂时无法显示数值";

/** Discovery is pure. Only the two explicit decision buttons can change the card. */
export function ApplicableRulesBanner({ character, onChange, disabled, resourceMode }: ApplicableRulesBannerProps) {
  const fingerprint = JSON.stringify(character);
  const suggestions = useMemo(() => detectApplicableRuleAdjustments(character, { resourceMode }), [fingerprint, resourceMode]);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState("");
  const decided = useRef<string>();
  const basis = suggestions.map(item => `${item.ruleId}:${item.basisHash}`).join("|");
  const selected = suggestions.filter(item => !unchecked.has(`${item.ruleId}:${item.basisHash}`));
  if (!suggestions.length) return null;

  const decide = (apply: boolean) => {
    const token = `${fingerprint}:${basis}`;
    if (disabled || decided.current === token || (apply && !selected.length)) return;
    decided.current = token;
    setError("");
    try {
      onChange(apply
        ? applySelectedRuleAdjustments(character, suggestions, selected.map(item => item.ruleId), { allowRolls: true })
        : dismissRuleAdjustments(character, suggestions));
    } catch (cause) {
      decided.current = undefined;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return <section aria-label="可应用的规则调整" className="grid gap-3 rounded-lg border border-brass/50 bg-brass/5 p-3">
    <h3 className="text-sm font-semibold text-brass">有几项数值可以按规则调整</h3>
    <p className="text-xs text-zinc-400">请先核对，确认后才会修改角色卡。这也可能调整你已锁定的数值。</p>
    {suggestions.map(item => {
      const key = `${item.ruleId}:${item.basisHash}`;
      return <div key={key} className="grid gap-1 text-sm">
        <label className="flex items-start gap-2"><input type="checkbox" checked={!unchecked.has(key)} disabled={disabled} onChange={event => {
          const checked = event.target.checked;
          setUnchecked(current => { const next = new Set(current); if (checked) next.delete(key); else next.add(key); return next; });
        }} /><span>{item.title}{item.requiresRolls ? "（应用时投掷尚缺的检定骰）" : ""}</span></label>
        <p className="pl-6 text-xs text-zinc-400">{item.description}</p>
        <ul className="grid gap-1 pl-6 text-xs text-zinc-300">{item.changes.map(change => <li key={change.path}>{change.label}：{displayValue(change.before)} → {displayValue(change.after)}</li>)}</ul>
      </div>;
    })}
    <div className="flex flex-wrap gap-2">
      <Button type="button" disabled={disabled || !selected.length} onClick={() => decide(true)}>应用所选规则</Button>
      <Button type="button" variant="ghost" disabled={disabled} onClick={() => decide(false)}>保持原值，忽略</Button>
    </div>
    {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
  </section>;
}
