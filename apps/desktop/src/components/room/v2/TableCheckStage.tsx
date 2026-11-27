import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock3, Dices, X } from "lucide-react";
import type { RoomWorldStateV2, TableCheck, TableCheckParticipant } from "@coc-room/protocol";
import { hasManagedAssetStore, resolveManagedAssetUrl } from "../../../lib/asset-store";
import { Button } from "../../ui/Button";

interface Props {
  check: TableCheck;
  world: RoomWorldStateV2;
  localSeatId: string;
  remainingSeconds?: number;
  disabled?: boolean;
  onReady(): void;
  onChoose(position: number): void;
  onClose(): void;
}

/** View-only stage; closing it never submits a room action or restarts a phase. */
export function TableCheckStage({ check, world, localSeatId, remainingSeconds, disabled, onReady, onChoose, onClose }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const latestClose = useRef(onClose); latestClose.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); latestClose.current(); return; }
      if (event.key !== "Tab") return;
      const elements = [...(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled),[tabindex="0"]') ?? [])];
      const first = elements[0]; const last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);
  const me = check.participants.find((participant) => participant.seatId === localSeatId);
  const ready = check.readySeatIds.includes(localSeatId);
  const choosing = check.phase === "choosing";
  const chosen = check.choices[localSeatId];
  const expired = remainingSeconds !== undefined && remainingSeconds <= 0;
  return createPortal(<div className="fixed inset-0 z-40 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.currentTarget === event.target) onClose(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={`多人检定台：${check.skill}`} className="max-h-[calc(100dvh-2rem)] w-full max-w-3xl overflow-y-auto rounded-2xl border border-brass/50 bg-[#171b20] p-5 shadow-2xl sm:p-7">
      <div className="flex items-start justify-between gap-4"><div><p className="flex items-center gap-2 text-xs tracking-widest text-brass"><Dices className="h-4 w-4" />多人检定台</p><h2 className="mt-2 font-serif text-xl text-ink">{check.skill} · {choosing ? "选择掷骰席位" : check.phase === "queued" ? "等待前一项检定" : "等待全员就绪"}</h2></div><button ref={close} type="button" aria-label="关闭检定台，回到聊天" className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-ink" onClick={onClose}><X className="h-5 w-5" /></button></div>
      {check.reason && <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-zinc-300">{check.reason}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-700 bg-zinc-950/50 px-4 py-3"><span className="text-xs text-zinc-400">{choosing ? `${Object.keys(check.choices).length} / ${check.participants.length} 位已选` : `${check.readySeatIds.length} / ${check.participants.length} 位已就绪`}</span>{remainingSeconds !== undefined && <span role="timer" className={`flex items-center gap-2 text-lg tabular-nums ${remainingSeconds <= 5 ? "text-amber-300" : "text-brass"}`}><Clock3 className="h-4 w-4" />{remainingSeconds} 秒</span>}</div>
      <div className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-6 py-2" aria-label="检定席位">
        {check.participants.map((participant, index) => {
          const position = index + 1;
          const occupants = choosing ? check.participants.filter((entry) => check.choices[entry.seatId] === position) : [participant];
          const collision = choosing && occupants.length > 1;
          const selectable = choosing && me && ready && chosen === undefined && !disabled && !expired;
          return <div key={participant.seatId} className="w-28 text-center" data-testid={`check-stage-position-${position}`}>
            <button type="button" aria-label={`选择检定席位 ${position}`} disabled={!selectable} aria-pressed={choosing && chosen === position} onClick={() => onChoose(position)} className={`relative mx-auto flex h-24 w-24 items-center justify-center rounded-2xl border-2 bg-zinc-950 transition disabled:cursor-default ${collision ? "border-amber-500/80" : chosen === position ? "border-brass bg-brass/10" : "border-zinc-600 enabled:hover:border-brass"}`}>
              <span className="font-serif text-3xl text-zinc-500">{position}</span>
              <span className="absolute -bottom-2 -right-2 flex max-w-32 justify-end -space-x-3">{occupants.map((entry, occupantIndex) => <span key={entry.seatId} className="relative" style={{ zIndex: occupantIndex + 1 }}><CheckStageAvatar participant={entry} world={world} /></span>)}</span>
              {!choosing && <span className={`absolute -left-2 -top-2 rounded-full border px-1.5 py-0.5 text-[10px] ${check.readySeatIds.includes(participant.seatId) ? "border-emerald-700 bg-emerald-950 text-emerald-300" : "border-zinc-600 bg-zinc-900 text-zinc-400"}`}>{check.readySeatIds.includes(participant.seatId) ? "已就绪" : "未就绪"}</span>}
            </button>
            <p className="mt-4 min-h-8 text-xs leading-4 text-zinc-300">{occupants.length ? occupants.map((entry) => entry.characterName).join("、") : "待选择"}</p>
            {collision && <p className="mt-1 text-[10px] text-amber-300">撞位 · {occupants.length} 人，等待公平抽签</p>}
          </div>;
        })}
      </div>
      <div className="mt-4 border-t border-zinc-700 pt-4"><p className="text-xs leading-5 text-zinc-400">{choosing ? "点击希望的席位。撞位等概率抽签；未选或落选者会获分配剩余位置。" : check.phase === "queued" ? "这项检定排队中，轮到后才开始准备计时。" : "每位调查员须在 15 秒内点击就绪；任一人未就绪，本次检定停止。"}</p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-zinc-500">{me ? `${me.characterName} · ${choosing ? chosen === undefined ? "尚未选位" : `已选第 ${chosen} 席` : ready ? "已就绪" : "等待你准备"}` : "你正在观看这次检定"}</span>{me && check.phase === "ready" && <Button disabled={disabled || expired || ready} onClick={onReady}>{ready ? "已就绪" : "我已就绪"}</Button>}</div>
        <p className="mt-3 text-[10px] text-zinc-500">关闭或按 Esc 回到聊天，准备和选位进度保留。开始掷骰时检定台自动让出画面。</p>
      </div>
    </div>
  </div>, document.body);
}

function CheckStageAvatar({ participant, world }: { participant: TableCheckParticipant; world: RoomWorldStateV2 }) {
  const [url, setUrl] = useState<string>();
  const artifact = [...world.artifacts.values()].find((item) => !item.archived && item.audience.kind === "room" && item.sourceEntityId === participant.characterId && item.asset?.mediaType.startsWith("image/"));
  const assetId = artifact?.asset?.assetId;
  useEffect(() => {
    let cancelled = false; setUrl(undefined);
    if (assetId && hasManagedAssetStore()) void resolveManagedAssetUrl(assetId).then((value) => { if (!cancelled) setUrl(value); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [assetId]);
  return <span title={participant.characterName} aria-label={`${participant.characterName}的头像`} className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-full border-2 border-[#171b20] bg-brass text-base font-medium text-zinc-950 shadow-md">{url ? <img src={url} alt={participant.characterName} className="h-full w-full object-cover" onError={() => setUrl(undefined)} /> : [...participant.characterName][0]}</span>;
}
