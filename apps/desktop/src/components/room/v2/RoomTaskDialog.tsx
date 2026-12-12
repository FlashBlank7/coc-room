import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export function RoomTaskDialog({ title, children, onClose, wide, zoom, headerActions }: {
  title: string; children: ReactNode; onClose(): void; wide?: boolean; zoom?: boolean; headerActions?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = ref.current!;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else {
      dialog.setAttribute("open", "");
      dialog.querySelector<HTMLButtonElement>("[data-room-dialog-close]")?.focus({ preventScroll: true });
    }
    return () => {
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(<dialog ref={ref} aria-labelledby={heading} aria-modal="true"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => {
      if (zoom && event.key === "Escape" && !event.defaultPrevented) {
        event.stopPropagation(); event.preventDefault(); onClose();
      }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}
    className={`m-auto max-h-[85dvh] overflow-y-auto rounded-xl border p-0 text-ink shadow-2xl backdrop:bg-black/55 ${zoom ? "w-[min(44rem,calc(100vw-2rem))] border-brass/45 bg-zinc-950/95 backdrop:backdrop-blur-sm motion-safe:animate-[seat-zoom_180ms_ease-out]" : wide ? "w-[min(64rem,calc(100vw-2rem))] border-zinc-700 bg-zinc-950" : "w-[min(30rem,calc(100vw-2rem))] border-zinc-700 bg-zinc-950"}`}>
    {zoom && <style>{`@keyframes seat-zoom { from { opacity: 0; transform: scale(.96); } to { opacity: 1; transform: scale(1); } }`}</style>}
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-5 py-3">
      <h2 id={heading} className="mr-auto font-serif text-xl">{title}</h2>
      {headerActions}
      <button type="button" data-room-dialog-close aria-label={zoom ? "关闭并缩小回桌面（Zoom Out）" : "关闭弹窗"} onClick={onClose}
        className="flex h-9 min-w-9 items-center justify-center gap-1 rounded-lg px-2 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-ink">{zoom && "缩小"}<X size={18}/></button>
    </header>
    <div className="space-y-3 p-5">{children}</div>
  </dialog>, document.body);
}
