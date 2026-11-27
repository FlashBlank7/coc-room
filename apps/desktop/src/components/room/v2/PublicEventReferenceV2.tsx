import { useState } from "react";
import { BookOpen, Dices, UserRound } from "lucide-react";
import type { ChatEventReferenceV2, RoomEventViewV2 } from "@coc-room/protocol";
import { referenceKindLabels, resolvePublicEventReference, type PublicEventPresentationV2 } from "../../../lib/public-event-reference-v2";

/** Intentionally independent of RoomSession: opening a citation never submits
 * a command, approves a check, or opens the keeper's private workbench. */
export function PublicEventReferenceV2({ reference, views }: { reference: ChatEventReferenceV2; views: readonly RoomEventViewV2[] }) {
  const [open, setOpen] = useState(false);
  const presentation = resolvePublicEventReference(reference, views);
  if (!presentation) return <span className="text-xs text-zinc-500">引用内容尚未载入或不可公开查看</span>;
  return <EventDetailsDisclosureV2 presentation={presentation} kind={reference.kind} open={open} onToggle={()=>setOpen(value=>!value)}/>;
}
export function EventDetailsDisclosureV2({ presentation, kind, open, onToggle, detailLabel = "公开引用" }: { presentation: PublicEventPresentationV2; kind: ChatEventReferenceV2["kind"]; open: boolean; onToggle(): void; detailLabel?: string }) {
  const Icon = kind === "character" ? UserRound : kind === "dice" || kind === "check" ? Dices : BookOpen;
  const preview = presentation.kind === "character"
    ? `${presentation.character.occupation || "调查员"} · HP ${presentation.character.derived.hitPoints}/${presentation.character.derived.maxHitPoints} · SAN ${presentation.character.derived.sanity} · ${presentation.character.skills.length} 项技能`
    : kind === "dice" || kind === "check"
      ? presentation.fields.slice(0, kind === "dice" ? 5 : 3).map(field=>`${field.label} ${field.value}`).join(" · ") || presentation.paragraphs[0]?.slice(0,120)
      : undefined;
  return <div className={`my-1 rounded-lg border bg-zinc-950/60 p-2 ${kind === "character" ? "border-sky-800/70" : kind === "dice" || kind === "check" ? "border-amber-800/60" : "border-zinc-700"}`}>
    <button type="button" className="flex items-center gap-1.5 text-left text-xs text-brass hover:underline" aria-expanded={open} onClick={onToggle}><Icon aria-hidden="true" className={`h-4 w-4 shrink-0 ${kind === "character" ? "text-sky-300" : "text-brass"}`}/>{referenceKindLabels[kind]} · {presentation.title} · {open ? "收起" : "查看"}</button>
    {preview && !open && <p className="mt-1 break-words text-[11px] leading-5 text-zinc-400">{preview}</p>}
    {open && <section aria-label={`${detailLabel}：${presentation.title}`} className="mt-2 border-t border-zinc-800 pt-2"><PublicEventDetailsV2 presentation={presentation}/></section>}
  </div>;
}

export function PublicEventDetailsV2({ presentation }: { presentation: PublicEventPresentationV2 }) {
  return <div className="grid gap-2 text-xs leading-5 text-zinc-300">
    {presentation.paragraphs.map((text,index)=><p key={index} className="whitespace-pre-wrap break-words">{text}</p>)}
    {!!presentation.fields.length && <dl className="grid gap-1">{presentation.fields.map((field,index)=><div key={index} className="flex flex-wrap gap-x-2"><dt className="text-zinc-500">{field.label}</dt><dd className="break-words">{field.value}</dd></div>)}</dl>}
    {presentation.kind === "character" && <>
      <p>{presentation.character.playerName} · {presentation.character.occupation || "职业未填写"} · {presentation.character.age} 岁</p>
      <dl className="grid grid-cols-3 gap-2">{Object.entries(presentation.character.characteristics).map(([key,value])=><div key={key}><dt className="text-zinc-500">{characteristicLabels[key]}</dt><dd>{value}</dd></div>)}</dl>
      <p>HP {presentation.character.derived.hitPoints}/{presentation.character.derived.maxHitPoints} · MP {presentation.character.derived.magicPoints}/{presentation.character.derived.maxMagicPoints} · SAN {presentation.character.derived.sanity}/{presentation.character.derived.maxSanity}</p>
      <p>移动 {presentation.character.derived.movementRate} · 体格 {presentation.character.derived.build} · 伤害加值 {presentation.character.derived.damageBonus}</p>
      <div className="grid grid-cols-2 gap-1" aria-label="公开角色技能">{presentation.character.skills.map((skill,index)=><span key={index}>{skill.name}{skill.specialization ? `（${skill.specialization}）` : ""} {skill.value}</span>)}</div>
      <p className="text-zinc-500">公开卡面只展示身份、属性和技能。</p>
    </>}
  </div>;
}
const characteristicLabels: Record<string,string> = { str:"力量", con:"体质", siz:"体型", dex:"敏捷", app:"外貌", int:"智力", pow:"意志", edu:"教育", luck:"幸运" };
