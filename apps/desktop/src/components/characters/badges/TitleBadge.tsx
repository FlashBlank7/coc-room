import { useEffect, useId, useRef, useState } from "react";
import type { CharacterTitleV1 } from "@coc-room/protocol";
import { findOfficialModule } from "../../../lib/rules/official-modules";

const tiers: Record<CharacterTitleV1["sourceTier"], string> = {
  official: "border-amber-400/70 bg-[#362710] text-amber-200 hover:border-amber-300 hover:shadow-[0_0_12px_rgba(251,191,36,.32)]",
  module: "border-zinc-400/60 bg-zinc-800 text-amber-100",
  custom: "border-teal-700/80 bg-slate-800 text-teal-200",
};
const grants: Record<CharacterTitleV1["grantKind"], string> = {
  template: "预设原型", settlement: "结团勋章", custom: "自拟称号",
};

export function TitleBadge({ title }: { title: CharacterTitleV1 }) {
  const tooltipId = useId();
  const wrapper = useRef<HTMLSpanElement>(null);
  const [hovering, setHovering] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = !dismissed && (hovering || focused || pinned);
  const tone = tiers[title.sourceTier];
  const source = title.sourceTitle || (title.sourceTier === "official" && title.moduleId ? findOfficialModule(title.moduleId)?.title : undefined);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) {
        setPinned(false);
        setDismissed(true);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return <span ref={wrapper} className="relative inline-flex min-w-0 max-w-full align-middle"
    onMouseEnter={() => { setHovering(true); setDismissed(false); }} onMouseLeave={() => setHovering(false)}>
    <button type="button" data-source-tier={title.sourceTier} data-grant-kind={title.grantKind}
      className={`inline-flex min-w-0 items-center gap-1 rounded-full border px-2.5 py-1 text-left text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brass ${tone}`}
      aria-describedby={open ? tooltipId : undefined} aria-expanded={open}
      onFocus={() => { setFocused(true); setDismissed(false); }}
      onBlur={() => { setFocused(false); setPinned(false); }}
      onClick={() => { setDismissed(pinned); setPinned(!pinned); }}
      onKeyDown={event => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setPinned(false);
        setDismissed(true);
      }}>
      {title.sourceTier === "official" && <span aria-hidden="true" className="text-amber-300">★</span>}
      <span className="truncate">{title.label}</span>
    </button>
    {open && <span className="absolute left-0 top-full z-30 w-max max-w-[min(18rem,80vw)] pt-1">
      <span id={tooltipId} role="tooltip" className={`grid gap-1 rounded-lg border px-3 py-2 text-xs shadow-xl ${tone}`}>
        <strong className="break-words">{source ? `来源：《${source}》` : title.sourceTier === "custom" ? "来源：个人称号" : "来源：未填写"}</strong>
        <span>{title.sourceTier === "official" && "★ 官方经典模组 · "}{grants[title.grantKind]}</span>
        {title.earnedAt && <time dateTime={title.earnedAt}>{title.earnedAt.slice(0, 10)} 获得</time>}
      </span>
    </span>}
  </span>;
}
