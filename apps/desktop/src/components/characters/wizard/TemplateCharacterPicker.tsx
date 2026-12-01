import { useEffect, useRef, useState } from "react";
import type { CharacterTitleV1, Coc7Character } from "@coc-room/protocol";
import { classicInvestigatorTemplates } from "../../../lib/rules/template-characters";
import { TitleBadge } from "../badges/TitleBadge";
import { Button } from "../../ui/Button";

/** Only public catalog metadata belongs here; secret hooks stay in the claim owner. */
export interface PublicCharacterTemplate {
  id: string; name: string; occupation: string; publicBackstory: string;
  sourceTitle?: string; originTier?: CharacterTitleV1["sourceTier"]; title?: CharacterTitleV1; unavailableReason?: string;
}
export interface ClaimedCharacterTemplate { character: Coc7Character; privateNotes?: string }

export interface TemplateCharacterPickerProps {
  character: Coc7Character;
  onChange(character: Coc7Character): void;
  publicTemplates?: readonly PublicCharacterTemplate[];
  onClaimTemplate?(templateId: string): Promise<Coc7Character | ClaimedCharacterTemplate>;
  onTemplatePrivateNotes?(value: string): void;
  onBusyChange?(busy: boolean): void;
  disabled?: boolean;
}

function templateBadge(template: PublicCharacterTemplate): CharacterTitleV1 | undefined {
  return template.title ?? (template.sourceTitle && template.originTier ? {
    id: template.id, label: template.occupation, sourceTitle: template.sourceTitle,
    sourceTier: template.originTier, grantKind: "template", equipped: true,
  } : undefined);
}

export function TemplateCharacterPicker({ character, onChange, publicTemplates = [], onClaimTemplate, onTemplatePrivateNotes, onBusyChange, disabled }: TemplateCharacterPickerProps) {
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<string>();
  const flight = useRef(false);
  const mounted = useRef(true);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const live = useRef(character); live.current = character;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (flight.current) busyCallback.current?.(false); }; }, []);
  const run = async (id: string, create: () => Coc7Character | ClaimedCharacterTemplate | Promise<Coc7Character | ClaimedCharacterTemplate>) => {
    if (disabled || flight.current) return;
    flight.current = true; setPending(id); busyCallback.current?.(true); setError(undefined);
    try {
      const result = await create();
      if (!mounted.current) return;
      if (live.current !== character) throw new Error("草稿已修改，请重新选择模板，避免覆盖新内容。");
      const next = "character" in result ? result.character : result;
      // Selecting a template replaces the draft deliberately; identity remains this draft's.
      onChange({ ...next, id: character.id, ownerPeerId: character.ownerPeerId, playerName: character.playerName });
      onTemplatePrivateNotes?.("character" in result ? result.privateNotes ?? "" : "");
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { flight.current = false; if (mounted.current) setPending(undefined); busyCallback.current?.(false); }
  };
  return <section aria-label="调查员模板库" className="grid gap-4">
    <p className="text-sm text-zinc-400">套用模板会替换当前草稿内容；套用后仍可修改姓名、属性、技能与背景。</p>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    {publicTemplates.length > 0 && <section aria-label="本桌模组预设" className="grid gap-2"><h3 className="font-semibold text-brass">本桌模组预设</h3>
      {publicTemplates.map(template => {
        const badge = templateBadge(template);
        return <article key={template.id} className="grid gap-2 rounded-lg border border-brass/40 p-3">
          <h4 className="font-semibold text-zinc-100">{template.name} · {template.occupation}</h4>
          {badge ? <TitleBadge title={badge} /> : template.sourceTitle && <p className="text-xs text-zinc-400">来源：《{template.sourceTitle}》</p>}
          <p className="whitespace-pre-wrap text-sm text-zinc-300">{template.publicBackstory}</p>
          {template.unavailableReason && <p className="text-xs text-amber-200">{template.unavailableReason}</p>}
          <Button type="button" variant="secondary" disabled={disabled || !!pending || !!template.unavailableReason || !onClaimTemplate}
            onClick={() => { if (onClaimTemplate) void run(template.id, () => onClaimTemplate(template.id)); }}>{pending === template.id ? "正在认领…" : `认领${template.name}`}</Button>
        </article>;
      })}</section>}
    <section aria-label="经典调查员原型" className="grid gap-2"><h3 className="font-semibold text-brass">经典调查员原型</h3>
      <div className="grid gap-3 sm:grid-cols-2">{classicInvestigatorTemplates.map(template => <article key={template.id} className="grid gap-3 rounded-lg border border-zinc-700 p-3">
        <TitleBadge title={template.title} /><p className="text-xs text-zinc-400">项目原创通用调查员，可修改后用于其他模组。</p>
        <Button type="button" variant="secondary" disabled={disabled || !!pending} onClick={() => void run(template.id, () => template.createCharacter({ ownerPeerId: character.ownerPeerId, playerName: character.playerName }))}>套用{template.label}</Button>
      </article>)}</div></section>
  </section>;
}
