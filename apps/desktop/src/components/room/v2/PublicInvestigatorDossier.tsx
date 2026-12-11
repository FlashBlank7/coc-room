import type { ReactNode } from "react";
import type { Coc7Character, TableSeatV2 } from "@coc-room/protocol";
import { CHARGEN_STAT_LABELS } from "../../characters/wizard/LiveChargenSpectatorModal";
import type { ResolveRoomAssetV2 } from "./ArtifactAttachmentViewerV2";
import { RoomTaskDialog } from "./RoomTaskDialog";
import { SeatMediaTile } from "./SeatMediaV2";

export function PublicInvestigatorDossier({ character, seat, displayName, visibleGear = [], resolveAsset, onClose, headerActions, children }: {
  character: Coc7Character;
  seat: TableSeatV2;
  displayName: string;
  visibleGear?: readonly string[];
  resolveAsset?: ResolveRoomAssetV2;
  onClose(): void;
  headerActions?: ReactNode;
  children?: ReactNode;
}) {
  // Positive selection: notes, extensions and undisclosed background fields never enter the dossier.
  const description = character.background.personalDescription;
  const gear = [...new Set([...visibleGear, ...character.inventory.filter(item => item.equipped && item.quantity > 0).map(item => item.name)])];
  return <RoomTaskDialog zoom title="调查员公开档案卡" onClose={onClose} headerActions={headerActions}>
    <div className="relative isolate overflow-hidden rounded-lg border border-brass/25">
      <SeatMediaTile seat={seat} character={character} displayName={character.name} resolveAsset={resolveAsset} />
      <div className="relative flex min-h-40 flex-col justify-end px-12 pb-3 pt-16">
        <h3 className="font-serif text-2xl text-white">{character.name}</h3>
        <p className="text-sm text-zinc-200">{character.occupation || "调查员"} · {displayName}{seat.occupantKind === "ai" ? "（AI）" : ""}</p>
      </div>
    </div>
    <dl aria-label="九维属性" className="grid grid-cols-3 gap-2">
      {CHARGEN_STAT_LABELS.map(([key, label]) => <div key={key} className="rounded-lg border border-brass/15 bg-zinc-900/70 p-2">
        <dt className="text-xs text-zinc-400">{label}</dt><dd className="text-lg tabular-nums text-brass">{character.characteristics[key]}</dd>
      </div>)}
    </dl>
    {description && <section><h3 className="text-xs font-semibold text-brass">外貌与公开背景</h3><p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-zinc-200">{description}</p></section>}
    {gear.length > 0 && <section><h3 className="text-xs font-semibold text-brass">显眼随身物</h3><ul className="mt-1 flex flex-wrap gap-2">{gear.map(name => <li key={name} className="rounded-full border border-zinc-700 px-2 py-1 text-xs text-zinc-300">{name}</li>)}</ul></section>}
    {children}
  </RoomTaskDialog>;
}
