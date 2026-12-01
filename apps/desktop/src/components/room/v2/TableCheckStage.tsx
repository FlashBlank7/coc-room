import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock3, Dices, X } from "lucide-react";
import { readChargenExtension, type AssetDescriptorV1, type CharacterCheckEffect, type RoomWorldStateV2, type SkillSuccessDegree, type TableCheck, type TableCheckParticipant, type TableCheckRoll } from "@coc-room/protocol";
import { useResolvedArtifactAssetV2, type ResolveRoomAssetV2 } from "./ArtifactAttachmentViewerV2";
import { Button } from "../../ui/Button";

const degreeLabels: Record<SkillSuccessDegree, string> = {
  regular: "常规成功", hard: "困难成功", extreme: "极难成功", critical: "大成功",
};

export function checkWeaponSnapshot(world: RoomWorldStateV2, characterId?: string, weaponInstanceId?: string) {
  const character = characterId && weaponInstanceId ? world.latestCharacters.get(characterId) : undefined;
  return character && readChargenExtension(character)?.weapons?.find(weapon => weapon.instanceId === weaponInstanceId)?.snapshot;
}

export function checkRollMalfunctioned(world: RoomWorldStateV2, roll: TableCheckRoll, participant?: TableCheckParticipant): boolean {
  if (roll.skipped) return false;
  const receipt = roll.characterEffect?.weaponAttack;
  if (receipt) return receipt.malfunctioned;
  const threshold = checkWeaponSnapshot(world, participant?.characterId, participant?.weaponInstanceId)?.malfunction;
  return threshold != null && roll.total >= threshold;
}

export function checkResultLabels(effect?: CharacterCheckEffect, malfunctioned = effect?.weaponAttack?.malfunctioned ?? false) {
  return {
    malfunction: malfunctioned ? "⚠️ 卡壳 / 故障" : undefined,
    growth: effect?.highestDegree ? `✨ 本局最高战绩：${degreeLabels[effect.highestDegree]}（结团可申请成长）` : undefined,
  };
}

export function CheckResultBadges({ effect, malfunctioned }: { effect?: CharacterCheckEffect; malfunctioned?: boolean }) {
  const { malfunction, growth } = checkResultLabels(effect, malfunctioned);
  if (!malfunction && !growth) return null;
  return <span className="inline-flex flex-wrap items-baseline gap-1.5 text-xs">
    {malfunction && <span className="rounded border border-red-400/70 bg-red-950 px-2 py-0.5 font-semibold text-red-200">{malfunction}</span>}
    {growth && <span className="rounded border border-emerald-800/70 bg-emerald-950/60 px-2 py-0.5 text-emerald-200">{growth}</span>}
  </span>;
}

interface Props {
  check: TableCheck;
  world: RoomWorldStateV2;
  resolveAsset?: ResolveRoomAssetV2;
  localSeatId: string;
  remainingSeconds?: number;
  disabled?: boolean;
  onReady(): void;
  onChoose(position: number): void;
  onClose(): void;
}

/** View-only stage; closing it never submits a room action or restarts a phase. */
export function TableCheckStage({ check, world, resolveAsset, localSeatId, remainingSeconds, disabled, onReady, onChoose, onClose }: Props) {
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
  const preparing = check.phase === "ready";
  const showingResults = ["rolling", "complete", "cancelled"].includes(check.phase);
  const phaseLabel = { queued: "等待前一项检定", ready: "等待全员就绪", choosing: "选择掷骰席位",
    rolling: "依次掷骰", complete: "检定结果", cancelled: "检定停止" }[check.phase];
  const eligible = check.participants.filter((participant) => check.readySeatIds.includes(participant.seatId));
  const positions = choosing ? eligible : check.participants;
  const chosen = check.choices[localSeatId];
  const expired = remainingSeconds !== undefined && remainingSeconds <= 0;
  return createPortal(<div className="fixed inset-0 z-40 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm" onMouseDown={(event) => { if (event.currentTarget === event.target) onClose(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={`多人检定台：${check.skill}`} className="max-h-[calc(100dvh-2rem)] w-full max-w-3xl overflow-y-auto rounded-2xl border border-brass/50 bg-[#171b20] p-5 shadow-2xl sm:p-7">
      <div className="flex items-start justify-between gap-4"><div><p className="flex items-center gap-2 text-xs tracking-widest text-brass"><Dices className="h-4 w-4" />多人检定台</p><h2 className="mt-2 font-serif text-xl text-ink">{check.skill} · {phaseLabel}</h2></div><button ref={close} type="button" aria-label="关闭检定台，回到聊天" className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-ink" onClick={onClose}><X className="h-5 w-5" /></button></div>
      {check.reason && <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-zinc-300">{check.reason}</p>}
      {showingResults ? <ul aria-label="本次检定结果" className="mt-4 grid gap-2">{check.rolls.map(roll => {
        const participant = check.participants.find(entry => entry.seatId === roll.seatId);
        const malfunctioned = checkRollMalfunctioned(world, roll, participant);
        return <li key={roll.eventId} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-950/50 p-2 text-xs text-zinc-300">
          {participant?.characterName} · {roll.skipped ? roll.outcome : `${roll.total} · ${roll.success ? "成功" : "失败"}`}
          {!roll.skipped && <CheckResultBadges effect={roll.characterEffect} malfunctioned={malfunctioned} />}
        </li>;
      })}</ul> : <>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-700 bg-zinc-950/50 px-4 py-3"><span className="text-xs text-zinc-400">{choosing ? `${eligible.filter((participant) => check.choices[participant.seatId] !== undefined).length} / ${eligible.length} 位已选` : preparing ? `${check.readySeatIds.length} / ${check.participants.length} 位已就绪` : `${check.participants.length} 位参与者 · 排队中`}</span>{remainingSeconds !== undefined && <span role="timer" className={`flex items-center gap-2 text-lg tabular-nums ${remainingSeconds <= 5 ? "text-amber-300" : "text-brass"}`}><Clock3 className="h-4 w-4" />{remainingSeconds} 秒</span>}</div>
      <div className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-6 py-2" aria-label="检定席位">
        {positions.map((participant, index) => {
          const position = index + 1;
          const occupants = choosing ? eligible.filter((entry) => check.choices[entry.seatId] === position) : preparing ? [participant] : [];
          const collision = choosing && occupants.length > 1;
          const selectable = choosing && me && ready && chosen === undefined && !disabled && !expired;
          return <div key={participant.seatId} className="w-28 text-center" data-testid={`check-stage-position-${position}`}>
            <button type="button" aria-label={`选择检定席位 ${position}`} disabled={!selectable} aria-pressed={choosing && chosen === position} onClick={() => onChoose(position)} className={`relative mx-auto flex h-24 w-24 items-center justify-center rounded-2xl border-2 bg-zinc-950 transition disabled:cursor-default ${collision ? "border-amber-500/80" : chosen === position ? "border-brass bg-brass/10" : "border-zinc-600 enabled:hover:border-brass"}`}>
              <span className="font-serif text-3xl text-zinc-500">{position}</span>
              <span className="absolute -bottom-2 -right-2 flex max-w-32 justify-end -space-x-3">{occupants.map((entry, occupantIndex) => <span key={entry.seatId} className="relative" style={{ zIndex: occupantIndex + 1 }}><CheckStageAvatar participant={entry} world={world} resolveAsset={resolveAsset} compact={collision} /></span>)}</span>
              {preparing && <span className={`absolute -left-2 -top-2 rounded-full border px-1.5 py-0.5 text-[10px] ${check.readySeatIds.includes(participant.seatId) ? "border-emerald-700 bg-emerald-950 text-emerald-300" : "border-zinc-600 bg-zinc-900 text-zinc-400"}`}>{check.readySeatIds.includes(participant.seatId) ? "已就绪" : "未就绪"}</span>}
            </button>
            <p className="mt-4 min-h-8 text-xs leading-4 text-zinc-300">{occupants.length ? occupants.map((entry) => entry.characterName).join("、") : "待选择"}</p>
            {collision && <p className="mt-1 text-[10px] text-amber-300">撞位 · {occupants.length} 人，到时等概率抽签</p>}
          </div>;
        })}
      </div>
      <div className="mt-4 border-t border-zinc-700 pt-4"><p className="text-xs leading-5 text-zinc-400">{choosing ? "点击希望的掷骰顺位。倒计时结束时撞位者等概率抽签；未选或落选者随机分配剩余位置，不会因未选位而取消检定。" : check.phase === "queued" ? check.legacyReady ? "这项历史检定排队中，轮到后开始准备计时。" : "这项检定排队中，轮到后直接开始选位计时，无需先点击就绪。" : "每位调查员须在 15 秒内点击就绪；任一人未就绪，本次检定停止。"}</p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-zinc-500">{me ? `${me.characterName} · ${choosing ? !ready ? "不在本轮选位名单中" : chosen === undefined ? "尚未选位" : `已选第 ${chosen} 席` : preparing ? ready ? "已就绪" : "等待你准备" : "等待轮到本次检定"}` : "你正在观看这次检定"}</span>{me && preparing && <Button disabled={disabled || expired || ready} onClick={onReady}>{ready ? "已就绪" : "我已就绪"}</Button>}</div>
        <p className="mt-3 text-[10px] text-zinc-500">关闭或按 Esc 回到聊天，准备和选位进度保留。开始掷骰时检定台自动让出画面。</p>
      </div>
      </>}
    </div>
  </div>, document.body);
}

function CheckStageAvatar({ participant, world, resolveAsset, compact }: { participant: TableCheckParticipant; world: RoomWorldStateV2; resolveAsset?: ResolveRoomAssetV2; compact: boolean }) {
  const seat = [...world.tableSeats.values()].find((entry) => (entry.occupantSeatId ?? entry.keeperSeatId) === participant.seatId && entry.characterId === participant.characterId);
  return <span title={participant.characterName} aria-label={`${participant.characterName}的头像`} className={`relative flex items-center justify-center overflow-hidden rounded-full border-2 border-[#171b20] bg-brass font-medium text-zinc-950 shadow-md ${compact ? "h-7 w-7 text-xs" : "h-10 w-10 text-base"}`}>{Array.from(participant.characterName.trim())[0] || "·"}{seat?.avatar && <CheckStageAvatarImage key={seat.avatar.assetId} asset={seat.avatar} name={participant.characterName} resolveAsset={resolveAsset} />}</span>;
}

function CheckStageAvatarImage({ asset, name, resolveAsset }: { asset: AssetDescriptorV1; name: string; resolveAsset?: ResolveRoomAssetV2 }) {
  const result = useResolvedArtifactAssetV2(asset, resolveAsset);
  const [failedUrl, setFailedUrl] = useState<string>();
  return result.state === "ready" && result.url && result.url !== failedUrl
    ? <img src={result.url} alt={name} draggable={false} className="absolute inset-0 h-full w-full object-cover" onError={() => setFailedUrl(result.url)} />
    : null;
}
