import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BookOpen, ChevronRight, Feather, Sparkles, X } from "lucide-react";
import { suggestTableSage, type TableSageInput, type TableSageReplyDraft } from "../../../ai/table-sage";
import { draftTableSageReplies, hasTableSageProvider } from "../../../ai/table-sage-provider";

export interface TableSageV2Props extends TableSageInput {
  contextKey?: string;
  disabled?: boolean;
  onSelectSkill(skill: string): void;
  onInsertDraft(text: string): void;
  onSendDraft?(text: string): void;
}

/** This assistant never sends or rolls on its own. Every action is a user click. */
export function TableSageV2({ draft, actor, visibleMessages, contextKey, disabled, onSelectSkill, onInsertDraft, onSendDraft }: TableSageV2Props) {
  const [open, setOpen] = useState(false);
  const [aiDrafts, setAiDrafts] = useState<TableSageReplyDraft[]>([]);
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const request = useRef<AbortController>();
  const bookClick = useRef(0);
  const anchor = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const book = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState({ left: 16, bottom: 72, width: 352, maxHeight: 544 });
  const local = useMemo(() => suggestTableSage({ draft, ...(actor ? { actor } : {}) }), [draft, actor]);
  const active = draft.trim().length > 0;
  const replies = aiDrafts.length ? aiDrafts : local.replies;
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target) && !panel.current?.contains(event.target)) {bookClick.current += 1;setOpen(false);}
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      bookClick.current += 1;
      setOpen(false);
      book.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", escape); };
  }, [open]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const box = anchor.current?.getBoundingClientRect();
      if (!box) return;
      const width = Math.min(352, window.innerWidth - 32);
      const left = Math.max(16, Math.min(box.right - width, window.innerWidth - width - 16));
      const bottom = Math.max(16, window.innerHeight - box.top + 12);
      setPosition({ left, bottom, width, maxHeight: Math.max(100, Math.min(544, window.innerHeight - bottom - 16)) });
    };
    place(); window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [active, open]);

  // A different seat, actor, intent or known context invalidates all previous drafts.
  const contextFingerprint = JSON.stringify({ contextKey, draft, actor, visibleMessages });
  useEffect(() => {
    request.current?.abort(); request.current = undefined;
    setBusy(false); setAiDrafts([]); setSelected(undefined); setNotice(undefined);
    return () => { bookClick.current += 1; request.current?.abort(); };
  }, [contextFingerprint]);

  const generate = async () => {
    if (!active || disabled || request.current) return;
    const abort = new AbortController();
    request.current = abort; setBusy(true); setNotice(undefined); setSelected(undefined);
    const timeout = setTimeout(() => abort.abort(), 90_000);
    try {
      const result = await draftTableSageReplies({ draft, ...(actor ? { actor } : {}), ...(visibleMessages ? { visibleMessages } : {}) }, abort.signal);
      if (!abort.signal.aborted && request.current === abort) setAiDrafts(result);
    } catch (error) {
      if (request.current === abort) setNotice(error instanceof Error ? error.message : "个人 AI 暂时不可用，仍可使用本地点子。");
    } finally {
      clearTimeout(timeout);
      if (request.current === abort) { request.current = undefined; setBusy(false); }
    }
  };

  const pressBook = async () => {
    if (disabled) return;
    if (open) { bookClick.current += 1;setOpen(false); return; }
    setOpen(true);
    if (!active || !actor || busy) return;
    const click = ++bookClick.current;
    const configured = await hasTableSageProvider().catch(() => false);
    if (click !== bookClick.current) return;
    if (configured) {
      setOpen(true);
      await generate();
    }
  };

  return <div ref={anchor} className="relative inline-flex shrink-0 items-end" data-testid="table-sage">
    <button ref={book} type="button" disabled={disabled} aria-label="贤者之书" title="贤者之书" aria-expanded={open} aria-controls="table-sage-panel"
      onClick={() => void pressBook()} className="group relative flex h-11 w-9 items-center justify-center rounded-xl border border-brass/40 bg-zinc-950 text-brass shadow-lg transition hover:border-brass hover:bg-zinc-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brass disabled:opacity-40 sm:w-11">
      <span aria-hidden="true" className={`absolute -inset-1 rounded-full p-[2px] ${active || busy ? "animate-spin motion-reduce:animate-none" : "opacity-30"}`}
        style={{ background: "conic-gradient(from 0deg, #b78d52, #6cb8a1, #779acf, #c486b3, #b78d52)", animationDuration: "3.2s", maskImage: "radial-gradient(circle, transparent 64%, black 67%)" }} />
      <BookOpen className="h-5 w-5 transition group-hover:-rotate-6" aria-hidden="true" />
      <span className="sr-only">贤者之书 · 本地行动灵感</span>
    </button>
    {open && <aside ref={panel} id="table-sage-panel" aria-label="贤者之书" className="fixed z-50 origin-bottom-left rounded-xl border border-brass/30 bg-[#17191c] p-4 shadow-2xl" style={{ ...position, overflowY: "auto" }}>
      <div className="flex items-start justify-between gap-3"><div><h3 className="flex items-center gap-2 font-serif text-base text-brass"><BookOpen className="h-4 w-4" />贤者之书</h3><p className="mt-1 text-[11px] leading-5 text-zinc-500">{active ? "顺着你的行动，翻出一点灵感。" : "先在输入框写下想做的事，再翻书寻找灵感。"}</p></div><button type="button" aria-label="收起贤者之书" onClick={() => {bookClick.current += 1;setOpen(false);book.current?.focus({ preventScroll: true });}} className="rounded p-1 text-zinc-500 hover:text-zinc-200"><X className="h-4 w-4" /></button></div>
      <div className="mt-3 border-t border-zinc-700/70 pt-3"><h4 className="text-xs font-medium text-zinc-300">可以向 KP 提议的检定</h4>
        {local.skills.length ? <div className="mt-2 space-y-2">{local.skills.map((item) => <button key={item.skill} type="button" disabled={disabled} onClick={() => {onSelectSkill(item.skill);setOpen(false);}} className="flex w-full items-start gap-2 rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-left hover:border-brass/60 disabled:opacity-40"><ChevronRight className="mt-0.5 h-3 w-3 shrink-0 text-brass" /><span><strong className="text-xs font-medium text-brass">{item.skill}{item.value === undefined ? "" : ` · ${item.value}%`}</strong><span className="mt-1 block text-[11px] leading-4 text-zinc-400">{item.reason}</span></span></button>)}</div>
          : <p className="mt-2 text-xs leading-5 text-zinc-500">先把动作说具体一些；也许只需要交流，不必检定。</p>}
        <p className="mt-2 text-[10px] text-zinc-500">点选只附上技能，是否检定由 KP 裁定。</p>
      </div>
      <div className="mt-3 border-t border-zinc-700/70 pt-3"><h4 className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"><Feather className="h-3 w-3 text-brass" />来点演绎</h4><ul className="mt-2 space-y-2 text-xs leading-5 text-zinc-400">{local.ideas.map((idea) => <li key={idea}>{idea}</li>)}</ul></div>
      <div className="mt-3 border-t border-zinc-700/70 pt-3"><div className="flex items-center justify-between gap-2"><h4 className="text-xs font-medium text-zinc-300">{aiDrafts.length ? "个人 AI 回复草稿" : "本地回复草稿"}</h4><button type="button" disabled={disabled || busy || !actor || !active} onClick={() => void generate()} className="flex items-center gap-1 rounded border border-brass/30 px-2 py-1 text-[11px] text-brass hover:border-brass disabled:opacity-40"><Sparkles className="h-3 w-3" />{busy ? "正在构思…" : "用个人 AI 构思"}</button></div>
        <p className="mt-2 text-[10px] leading-4 text-zinc-500">{actor ? "点击才调用个人 DeepSeek API：仅发送本席角色人设、已知内容和当前输入。" : "先以调查员身份发言，即可用个人 AI 构思。"}本地点子无需联网。</p>
        <div className="mt-2 space-y-2">{replies.map((reply, index) => <button type="button" key={`${index}-${reply.label}`} onClick={() => setSelected(index)} disabled={disabled || busy} aria-pressed={selected === index} className={`w-full rounded-lg border p-2 text-left transition ${selected === index ? "border-brass/70 bg-brass/10" : "border-zinc-700 bg-zinc-900/60 hover:border-zinc-500"}`}><span className="text-[10px] text-brass">{reply.label}</span><span className="mt-1 block whitespace-pre-wrap text-xs leading-5 text-zinc-300">{reply.text}</span></button>)}</div>
        {selected !== undefined && replies[selected] && <div className="mt-2 flex flex-wrap gap-2"><button type="button" disabled={disabled || busy} className="rounded bg-brass px-3 py-1.5 text-xs text-zinc-950 disabled:opacity-40" onClick={() => { onInsertDraft(replies[selected]!.text); setSelected(undefined); setOpen(false); }}>插入输入框</button>{onSendDraft && <button type="button" disabled={disabled || busy} className="rounded border border-brass/50 px-3 py-1.5 text-xs text-brass disabled:opacity-40" onClick={() => { const text = replies[selected]!.text; setSelected(undefined); onSendDraft(text); }}>发送选中草稿</button>}</div>}
        {busy && <button type="button" onClick={() => request.current?.abort()} className="mt-2 text-xs text-zinc-400 underline">停止构思</button>}
        {notice && <p role="status" className="mt-2 text-xs leading-5 text-amber-300">{notice}</p>}
      </div>
    </aside>}
  </div>;
}
