import { useRef, useState } from "react";
import type { AssetDescriptorV1, Coc7Character, TableSeatV2 } from "@coc-room/protocol";
import { Camera, Image as ImageIcon } from "lucide-react";
import { resolveVintagePortraitForSeat } from "../../../assets/seat-portraits";
import { importManagedImageFile } from "../../../lib/asset-store";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { useResolvedArtifactAssetV2, type ResolveRoomAssetV2 } from "./ArtifactAttachmentViewerV2";

type ImageSlot = "avatar" | "cover";
type Picture = { asset: AssetDescriptorV1; alt: string };

/** Keep only the selected resolution visible if a seat changes occupant while a download is pending. */
function PictureLayer({ picture, resolveAsset, className }: {
  picture: Picture; resolveAsset?: ResolveRoomAssetV2; className: string;
}) {
  const result = useResolvedArtifactAssetV2(picture.asset, resolveAsset);
  const [failedUrl, setFailedUrl] = useState<string>();
  return result.state === "ready" && result.url && result.url !== failedUrl
    ? <img className={className} src={result.url} alt={picture.alt} draggable={false} onError={() => setFailedUrl(result.url)}/>
    : null;
}

const colors = ["#274354", "#36473e", "#594331", "#393e59", "#523a40", "#2e4847"];
export function SeatMediaTile({ seat, character, displayName, mine, resolveAsset, occupation, occupantKind }: {
  seat: TableSeatV2; character?: Coc7Character; displayName: string; mine?: boolean; resolveAsset?: ResolveRoomAssetV2;
  occupation?: string; occupantKind?: "human" | "ai" | "empty";
}) {
  const kind = occupantKind ?? seat.occupantKind ?? (seat.occupantSeatId ? "human" : "empty");
  const empty = kind === "empty";
  const vintage = !empty && resolveVintagePortraitForSeat({
    occupation: occupation ?? character?.occupation, role: seat.gameRole, occupantKind: kind, seed: seat.tableSeatId,
  });
  const color = Array.from(seat.tableSeatId).reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % colors.length;
  const background = seat.cover ? {asset:seat.cover, alt:displayName+"的封面"}
    : seat.portrait ? {asset:seat.portrait, alt:displayName+"的角色立绘"}
    : seat.avatar ? {asset:seat.avatar, alt:displayName+"的头像背景"} : undefined;
  const badge = seat.avatar ? {asset:seat.avatar, alt:displayName+"的头像"}
    : seat.cover && seat.portrait ? {asset:seat.portrait, alt:displayName+"的角色立绘"} : undefined;
  return <span className="absolute inset-0 isolate overflow-hidden" style={{
    background: empty ? "#1b2024" : `linear-gradient(125deg, ${colors[color]} 0%, #181b20 100%)`,
  }}>
    {vintage && <img className="absolute inset-0 h-full w-full object-cover object-[50%_37%]" src={vintage.dataUri}
      alt={background ? "" : `${displayName}的年代肖像 · ${vintage.label}`} draggable={false}/>}
    {background && <PictureLayer key={background.asset.assetId} picture={background} resolveAsset={resolveAsset} className="absolute inset-0 h-full w-full object-cover object-[50%_35%]"/>}
    <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/95 via-black/65 to-transparent"/>
    {!empty && <span className={`absolute bottom-2 left-2 z-10 grid size-8 place-items-center overflow-hidden rounded-full border text-white shadow-sm ${mine ? "border-brass" : "border-white/60"}`} style={{backgroundColor:colors[color]}}>
      {vintage && <img alt="" src={vintage.dataUri} className="h-full w-full object-cover" draggable={false}/>}
      {badge && <PictureLayer key={badge.asset.assetId} picture={badge} resolveAsset={resolveAsset} className="absolute inset-0 h-full w-full object-cover"/>}
    </span>}
  </span>;
}

export function SeatAppearanceEditor({ seat, session, disabled, resolveAsset }: {
  seat: TableSeatV2; session: RoomSessionV2; disabled?: boolean; resolveAsset?: ResolveRoomAssetV2;
}) {
  const [saving, setSaving] = useState<ImageSlot>();
  const busy = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function change(slot: ImageSlot, file?: File) {
    if (busy.current || disabled || !seat.occupantSeatId) return;
    busy.current = true;
    setSaving(slot);
    setError("");
    setNotice("");
    try {
      const asset = file ? (await importManagedImageFile(file)).asset : null;
      await session.submitConfirmed({
        type: "table.seat.image.updated",
        audience: { kind: "room" },
        payload: {
          tableSeatId: seat.tableSeatId,
          occupantSeatId: seat.occupantSeatId,
          aiAssignmentId: seat.aiAssignmentId,
          slot, asset,
        },
      });
      setNotice(file ? "已更新，桌上的成员可以看到。" : "已移除图片。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy.current = false;
      setSaving(undefined);
    }
  }
  return <details className="mt-4 rounded-lg border border-zinc-800">
    <summary className="cursor-pointer px-3 py-2 text-sm text-zinc-300">席位外观</summary>
    <div className="space-y-3 border-t border-zinc-800 p-3">
      <p className="text-xs text-zinc-400">封面铺满席位，头像显示在左下角。留空时使用角色立绘。</p>
      {(["avatar","cover"] as const).map(slot => {
        const asset = seat[slot];
        const title = slot === "avatar" ? "玩家头像" : "席位封面";
        const Icon = slot === "avatar" ? Camera : ImageIcon;
        return <div key={slot} className="flex items-center gap-3 text-sm">
          <span className={`relative grid h-10 shrink-0 place-items-center overflow-hidden border border-zinc-700 bg-zinc-900 text-zinc-500 ${slot==="avatar" ? "w-10 rounded-full" : "w-14 rounded"}`}>
            <Icon size={16}/>{asset && <PictureLayer key={asset.assetId} picture={{asset,alt:title+"预览"}} resolveAsset={resolveAsset} className="absolute inset-0 h-full w-full object-cover"/>}
          </span>
          <label className="min-w-0 flex-1 cursor-pointer rounded-md py-1 text-brass focus-within:outline focus-within:outline-1">
            {saving===slot ? "正在同步…" : (asset ? "更换" : "上传")+title}
            <input type="file" className="sr-only" aria-label={"上传"+title} accept="image/png,image/jpeg,image/webp" disabled={disabled || Boolean(saving)}
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void change(slot, file);
              }}/>
          </label>
          {asset && <button type="button" disabled={disabled || Boolean(saving)} aria-label={"移除"+title} onClick={() => void change(slot)} className="p-2 text-xs text-zinc-400">移除</button>}
        </div>;
      })}
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {notice && <p role="status" className="text-xs text-zinc-400">{notice}</p>}
    </div>
  </details>;
}
