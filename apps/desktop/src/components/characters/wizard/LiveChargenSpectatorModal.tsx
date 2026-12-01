import { useEffect, useRef } from "react";
import { createPublicChargenPreviewDto, type PublicChargenPreviewDto } from "@coc-room/protocol";
import { Button } from "../../ui/Button";

export interface LiveChargenSpectatorModalProps {
  preview?: PublicChargenPreviewDto;
  onClose(): void;
  seatLabel?: string;
}

/** This view accepts public preview data only, never a character card or module package. */
export function LiveChargenSpectatorModal({ preview, onClose, seatLabel }: LiveChargenSpectatorModalProps) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close.current(); }
      if (event.key === "Tab") { event.preventDefault(); closeButton.current?.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  // Positive selection is repeated at the display boundary; unknown/private fields are never traversed.
  let current: PublicChargenPreviewDto | undefined;
  try { current = preview && createPublicChargenPreviewDto(preview); } catch { current = undefined; }
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <section role="dialog" aria-modal="true" aria-label="现场车卡围观" className="grid max-h-[85vh] w-full max-w-2xl gap-4 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-950 p-5">
      <div className="flex items-center justify-between gap-3"><h2 className="text-lg text-brass">{seatLabel ? `${seatLabel} · ` : ""}现场车卡围观</h2><Button ref={closeButton} type="button" variant="ghost" onClick={onClose}>关闭围观</Button></div>
      {!current ? <p role="status" className="text-sm text-zinc-400">现场车卡已结束或连接已断开。</p> : <div aria-live="polite" className="grid gap-4 text-sm">
        <p className="text-brass">{current.mode === "ai" ? "✨ 正在 AI 车卡" : "🎲 正在车卡"} · {current.stepLabel || `第 ${current.stepIndex + 1} 步`}</p>
        <p>{current.name || "尚未取名"}{current.age ? ` · ${current.age} 岁` : ""}{current.occupation ? ` · ${current.occupation}` : ""}</p>
        {current.characteristics && <dl className="grid grid-cols-3 gap-2">{Object.entries(current.characteristics).map(([key, value]) => <div key={key} className="rounded bg-zinc-900 p-2"><dt className="text-xs text-zinc-400">{key.toUpperCase()}</dt><dd>{value}</dd></div>)}</dl>}
        {current.recentRoll && <p className="rounded border border-zinc-800 p-3">刚投出 {current.recentRoll.characteristic.toUpperCase()}：{current.recentRoll.formula} · 骰点 {current.recentRoll.dice.join("、") || "手动"} → {current.recentRoll.total}（{current.recentRoll.source === "table_witnessed" ? "本桌现场见证" : current.recentRoll.source === "manual" ? "手动修改" : "场外本机投骰"}）</p>}
        {Boolean(current.weapons?.length) && <div><h3 className="mb-2 text-zinc-400">随身武器</h3><ul className="grid gap-1">{current.weapons!.map(weapon => <li key={weapon.instanceId}>{weapon.snapshot.name} · {weapon.snapshot.damage}</li>)}</ul></div>}
        {current.publicBackstory && <div><h3 className="mb-2 text-zinc-400">公开背景</h3><p className="whitespace-pre-wrap">{current.publicBackstory}</p></div>}
        <p className="text-xs text-zinc-500">仅展示公开车卡进度。</p>
      </div>}
    </section>
  </div>;
}
