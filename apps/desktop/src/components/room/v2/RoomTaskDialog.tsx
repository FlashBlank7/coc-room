import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export function RoomTaskDialog({ title, children, onClose, wide }: {
  title: string; children: ReactNode; onClose(): void; wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = ref.current!;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      if (typeof dialog.close === "function" && dialog.open) dialog.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  return createPortal(<dialog ref={ref} aria-labelledby={heading} aria-modal="true"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}
    className={`m-auto max-h-[85dvh] overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-950 p-0 text-ink shadow-2xl backdrop:bg-black/55 ${wide ? "w-[min(64rem,calc(100vw-2rem))]" : "w-[min(30rem,calc(100vw-2rem))]"}`}>
    <header className="flex items-center justify-between gap-4 border-b border-zinc-800 px-5 py-3">
      <h2 id={heading} className="font-serif text-xl">{title}</h2>
      <button type="button" aria-label="关闭弹窗" onClick={onClose}
        className="grid h-9 w-9 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-ink"><X size={18}/></button>
    </header>
    <div className="space-y-3 p-5">{children}</div>
  </dialog>, document.body);
}
