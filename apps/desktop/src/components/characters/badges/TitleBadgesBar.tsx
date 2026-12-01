import { readChargenExtension, type CharacterTitleV1, type Coc7Character } from "@coc-room/protocol";
import { TitleBadge } from "./TitleBadge";

export interface TitleBadgesBarProps {
  character?: Pick<Coc7Character, "extensions">;
  titles?: readonly CharacterTitleV1[];
  equippedOnly?: boolean;
  editable?: boolean;
  onEquipTitle?(titleId: string): void;
}

export function TitleBadgesBar({ character, titles, equippedOnly, editable = true, onEquipTitle }: TitleBadgesBarProps) {
  const all = titles ?? (character ? readChargenExtension(character)?.titles : undefined) ?? [];
  const visible = equippedOnly ? all.filter(title => title.equipped) : all;
  if (!visible.length) return null;
  return <ul aria-label="角色称号" className="flex min-w-0 flex-wrap gap-2">
    {visible.map(title => <li key={title.id} className="flex min-w-0 items-center gap-1">
      <TitleBadge title={title} />
      {!equippedOnly && title.equipped && <span className="shrink-0 text-xs text-zinc-400">佩戴中</span>}
      {editable && !title.equipped && onEquipTitle && <button type="button" aria-label={`佩戴${title.label}`}
        className="shrink-0 rounded px-1 py-0.5 text-xs text-brass underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-brass"
        onClick={() => onEquipTitle(title.id)}>佩戴</button>}
    </li>)}
  </ul>;
}
