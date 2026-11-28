import { useEffect, useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";

/** Message actions remain discoverable by keyboard and on devices without hover. */
export function MessageContextActions({ onAdjudicate }: { onAdjudicate(): void }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const element = menu.current;
      if (element && event.target instanceof Node && !element.contains(event.target)) element.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  return <details ref={menu} className="absolute right-1 top-1 z-10 opacity-100 [@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 open:opacity-100"
    onToggle={event => setOpen(event.currentTarget.open)}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      if (menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus({ preventScroll: true }); }
    }}>
    <summary aria-label="消息操作" title="消息操作" className="grid h-10 w-10 cursor-pointer list-none place-items-center rounded-lg border border-zinc-700 bg-zinc-950/95 text-zinc-300 shadow hover:text-brass focus-visible:outline-brass [&::-webkit-details-marker]:hidden"><MoreHorizontal size={18}/></summary>
    <div className="absolute right-0 mt-1 min-w-32 rounded-lg border border-zinc-700 bg-zinc-950 p-1 shadow-xl">
      <button type="button" className="w-full rounded px-3 py-2 text-left text-xs text-zinc-300 hover:bg-zinc-800 focus-visible:outline-brass" onClick={() => {
        if (menu.current) { menu.current.open = false; menu.current.querySelector("summary")?.focus({ preventScroll: true }); }
        onAdjudicate();
      }}>裁定后果</button>
    </div>
  </details>;
}
