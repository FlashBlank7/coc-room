import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { resolveModuleSourceLabel, validateUtf16SpanInText, type ModulePackageV1 } from "@coc-room/protocol";
import {
  cleanSourceExcerpt, coalesceSourceReferences, resolvePdfPage, resolveVerifiedSourceTextMap, tokenizeSourceForReader,
  type ModuleSourceJumpTarget, type ReaderReference,
} from "../../lib/module-source-slicer";
import { PdfSourceViewer, type OriginalPdfSource } from "./PdfSourceViewer";

export interface ModuleSourceReaderPaneProps {
  readonly open: boolean;
  readonly mode?: "split" | "drawer";
  readonly sourceName?: string;
  readonly originalPdf?: OriginalPdfSource;
  readonly targetPage?: number;
  readonly sourceText?: string;
  readonly target?: ModuleSourceJumpTarget | null;
  readonly onClose: () => void;
}

function sourceLabel(name: string | undefined, sourceId?: string) {
  const label = resolveModuleSourceLabel(name ?? "");
  return label === sourceId ? "模组原文" : label;
}

function isMissingOriginal(error: unknown): boolean {
  const reason = error && typeof error === "object" && "code" in error ? error.code
    : error instanceof Error ? error.message : error;
  return typeof reason === "string" && /^(not_found|unavailable)$/i.test(reason);
}

export function ModuleSourceReaderPane({
  open, mode = "split", sourceName, sourceText, target, targetPage, originalPdf, onClose,
}: ModuleSourceReaderPaneProps): JSX.Element | null {
  const [plainText, setPlainText] = useState(false);
  const [missingPdf, setMissingPdf] = useState<OriginalPdfSource>();
  // 联合 KP 只收到原件元数据。沿用查看器的懒读取，按原件对象区分同名修订。
  const viewerPdf = useMemo(() => {
    const load = originalPdf?.loadBytes;
    if (!load || originalPdf.data || originalPdf.url) return originalPdf;
    return {
      ...originalPdf,
      async loadBytes() {
        try {
          const bytes = await load();
          if (bytes) return bytes;
        } catch (error) {
          // 摘要校验等异常仍由 PDF 查看器报告，不能误报为本机缺件。
          if (!isMissingOriginal(error)) throw error;
        }
        setMissingPdf(originalPdf);
        return undefined;
      },
    };
  }, [originalPdf]);
  const fallback = !!originalPdf && (missingPdf === originalPdf || !(originalPdf.data || originalPdf.url || originalPdf.loadBytes));
  // 新的核对请求直接打开原件，切换文字时才切分和挂载完整正文。
  useEffect(() => setPlainText(false), [open, target?.sourceId, target?.start, target?.end, target?.pageNumber, targetPage, originalPdf?.fileName]);
  const showPdf = open && !!originalPdf && !plainText && !fallback;
  const pageNumber = useMemo(() => showPdf ? targetPage ?? resolvePdfPage(sourceText, target) : undefined,
    [showPdf, targetPage, sourceText, target]);
  const body = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const [currentPage, setCurrentPage] = useState<number>();
  const tokens = useMemo(() => open && !showPdf && sourceText ? tokenizeSourceForReader(sourceText) : [], [open, showPdf, sourceText]);
  const pages = useMemo(() => tokens.filter(token => token.kind === "page"), [tokens]);
  const valid = target && sourceText && validateUtf16SpanInText(sourceText, target.start, target.end).ok;
  const quote = showPdf && target
    ? cleanSourceExcerpt(target.excerpt || (valid && sourceText ? sourceText.slice(target.start, target.end) : ""))
    : undefined;
  const scrollTo = (selector: string) => {
    const root = body.current;
    const item = root?.querySelector<HTMLElement>(selector);
    if (!root || !item) return;
    // 仅移动原文滚动容器，避免左侧正在编辑的卡片跟随跳动。
    root.scrollTo?.({ top: root.scrollTop + item.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight * 0.25, behavior: "smooth" });
  };
  useEffect(() => {
    if (!open) return;
    if (valid) scrollTo('[data-highlighted="true"]');
    else if (body.current) body.current.scrollTop = 0;
    const start = valid && target ? target.start : 0;
    setCurrentPage(pages.filter(page => page.start <= start).at(-1)?.start ?? pages[0]?.start);
  }, [open, valid, target, sourceText, mode, pages]);
  useEffect(() => {
    const bar = nav.current;
    const pill = bar?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!bar || !pill) return;
    const left = bar.scrollLeft + pill.getBoundingClientRect().left - bar.getBoundingClientRect().left;
    bar.scrollTo?.({ left: left - (bar.clientWidth - pill.offsetWidth) / 2, behavior: "smooth" });
  }, [currentPage, mode, open]);
  if (!open) return null;
  const pane = <aside aria-label="原文对照阅读栏" onKeyDown={event => {
    if (event.key === "Escape") { event.stopPropagation(); onClose(); }
  }} className={"flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden rounded-xl border border-brass/50 bg-[#171610] text-[#e7d8b6] shadow-2xl " +
    (mode === "drawer" ? "fixed inset-y-2 right-2 z-[100] w-[min(36rem,calc(100vw-1rem))]" : "h-full w-full lg:sticky lg:top-3 lg:h-[calc(100dvh-3rem)] lg:self-start")}>
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-brass/30 bg-[#242017] px-4 py-3">
      <div className="min-w-0 flex-1 basis-32"><h2 className="font-serif text-lg text-amber-200">原文对照阅读栏</h2>
        <p className="truncate text-xs text-brass">{sourceLabel(sourceName ?? originalPdf?.fileName, target?.sourceId)}</p></div>
      {originalPdf && <div role="group" aria-label="原文视图" className="flex rounded-lg border border-brass/50 bg-stone-950 p-0.5 text-xs">
        {["原版 PDF", fallback ? "纯文本原文" : "纯文本"].map((label, index) => <button type="button" key={label}
          aria-pressed={showPdf === (index === 0)} onClick={() => { setPlainText(index === 1); if (index === 0) setMissingPdf(undefined); }}
          className="rounded-md px-3 py-1.5 font-medium text-amber-100 hover:bg-brass/20 aria-pressed:bg-[#d6b16b] aria-pressed:text-stone-950">{label}</button>)}
      </div>}
      <button type="button" className="shrink-0 rounded border border-brass/40 px-3 py-1 text-sm hover:bg-brass/20" onClick={onClose}>关闭原文</button>
    </header>
    {fallback && <p role="status" className="shrink-0 px-4 py-2 text-xs text-stone-400">
      {sourceText ? "原版 PDF 仅保存在导入该模组的设备本机，已为你自动切换至同步原文伴读。" : "原版 PDF 仅保存在导入该模组的设备本机。"}
    </p>}
    {showPdf && viewerPdf ? <PdfSourceViewer originalPdf={viewerPdf} targetPage={pageNumber} quote={quote} /> : <>
    {pages.length > 0 && <nav ref={nav} aria-label="按页跳转" className="flex shrink-0 gap-2 overflow-x-auto border-b border-brass/20 p-3">
      {pages.map(page => <button type="button" key={page.start} aria-current={currentPage === page.start ? "page" : undefined}
        className="shrink-0 rounded-full aria-[current=page]:bg-brass aria-[current=page]:text-stone-950 border border-brass/40 px-3 py-1 text-xs hover:bg-brass/20"
        onClick={() => { setCurrentPage(page.start); scrollTo('[data-page-start="' + page.start + '"]'); }}>第 {page.page} 页</button>)}
    </nav>}
    <div ref={body} tabIndex={0} aria-label="模组原文正文" className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain whitespace-pre-wrap [overflow-wrap:anywhere] bg-gradient-to-b from-amber-100/5 to-transparent px-5 py-4 font-serif text-base leading-8">
      {!sourceText ? "此处没有可核对的完整原文。" : tokens.map(token => {
        if (token.kind === "hidden") return null;
        if (token.kind === "page") return <div key={token.start} data-page-start={token.start} className="mt-3 text-center text-sm tracking-widest text-brass">{token.text}</div>;
        if (!valid || !target || token.kind !== "text") return token.text;
        // 按原文半开区间逐段求交，隐藏换行、页眉和代理对都不改变后续高亮位置。
        const start = Math.max(token.start, target.start);
        const end = Math.min(token.end, target.end);
        if (start >= end) return token.text;
        return <span key={token.start}>{sourceText.slice(token.start, start)}<mark data-highlighted="true" className="rounded-sm bg-amber-300/90 text-stone-950">{sourceText.slice(start, end)}</mark>{sourceText.slice(end, token.end)}</span>;
      })}
    </div>
    </>}
  </aside>;
  return mode === "drawer" ? createPortal(pane, document.body) : pane;
}

export interface SourceReaderOptions {
  readonly originalPdf?: OriginalPdfSource;
  readonly sourceText?: string;
  /** 已按当前模组修订核对身份的原始 UTF-16 缓冲区；此处不清洗或重新生成原文。 */
  readonly sourceTextBySourceId?: ReadonlyMap<string, string>;
  readonly onJumpToSource?: (target: ModuleSourceJumpTarget) => void;
}

// 父级可以接管分栏定位，独立入口则在本地打开抽屉。原文映射仅属于当前模组修订。
export interface SourceReader {
  readonly texts: ReadonlyMap<string, string>;
  readonly names: ReadonlyMap<string, string>;
  readonly jump: (target: ModuleSourceJumpTarget) => void;
  readonly drawer?: JSX.Element;
}

export function useSourceReader(modulePackage: ModulePackageV1 | undefined, { sourceText, sourceTextBySourceId, onJumpToSource, originalPdf }: SourceReaderOptions): SourceReader {
  const texts = useMemo(() => sourceTextBySourceId ?? resolveVerifiedSourceTextMap(modulePackage, sourceText), [modulePackage, sourceText, sourceTextBySourceId]);
  const names = useMemo(() => new Map(modulePackage?.sourceDocuments.map(doc => [doc.id, doc.name])), [modulePackage?.sourceDocuments]);
  const [selection, setSelection] = useState<{ texts: typeof texts; target: ModuleSourceJumpTarget }>();
  const target = selection?.texts === texts && !onJumpToSource ? selection.target : undefined;
  return {
    texts, names,
    jump: onJumpToSource ?? ((next: ModuleSourceJumpTarget) => setSelection({ texts, target: next })),
    drawer: target && <ModuleSourceReaderPane open mode="drawer" target={target} sourceName={names.get(target.sourceId)}
      sourceText={texts.get(target.sourceId)} originalPdf={originalPdf} onClose={() => setSelection(undefined)} />,
  };
}

function contextExcerpt(text: string, ref: ReaderReference) {
  let start = Math.max(0, ref.start - 350);
  let end = Math.min(text.length, ref.end + 350);
  if (!validateUtf16SpanInText(text, start, ref.end).ok) start--;
  if (!validateUtf16SpanInText(text, ref.start, end).ok) end++;
  return cleanSourceExcerpt(text.slice(start, end));
}

export function SourceReferences({ reader, references, variant = "entity" }: {
  reader: SourceReader;
  references: Parameters<typeof coalesceSourceReferences>[0];
  variant?: "entity" | "association" | "guide" | "inline";
}) {
  const items = coalesceSourceReferences(references, reader.texts);
  if (!items.length) return null;
  const content = <div className="mt-2 grid gap-3 text-xs text-zinc-400">
    {variant === "guide" && <p>{items.every(item => item.canLocate) ? "可对照本机原文核对引文；AI 对它的解释仍可能需要修正。"
      : reader.texts.size ? "部分引文无法在本机原文中唯一定位，请核对。" : "以下引文随模组包提供，当前未附完整原文，尚未在此处复核。"}</p>}
    {items.map((item, index) => {
      const name = sourceLabel(reader.names.get(item.sourceId), item.sourceId);
      const label = item.pageLabel ? name + " · " + item.pageLabel : name;
      const text = item.canLocate && reader.texts.get(item.sourceId);
      return <div key={index} className="min-w-0 border-l-2 border-brass/40 pl-3">
        <p className="mb-1 break-words text-brass">{label}</p>
        <blockquote className="whitespace-pre-wrap break-words leading-6 text-zinc-300">{item.excerpt || "原文摘录未提供"}</blockquote>
        {text && <button type="button" className="mt-1 rounded border border-brass/40 px-2 py-1 text-amber-200 hover:bg-brass/10"
          onClick={() => reader.jump({ sourceId: item.sourceId, start: item.start, end: item.end, pageNumber: item.pageNumber, label, excerpt: item.excerpt })}>📖 在原文中定位</button>}
        {text && variant === "guide" && <details className="mt-2"><summary className="cursor-pointer">查看前后文</summary>
          <p className="mt-2 whitespace-pre-wrap leading-6">{contextExcerpt(text, item)}</p></details>}
      </div>;
    })}
  </div>;
  if (variant === "inline") return content;
  return <details className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2">
    <summary className="cursor-pointer text-xs font-medium text-brass">{variant === "guide" ? "展开原文依据（" + items.length + " 处）"
      : variant === "association" ? "查看原文依据" : "核对原文 · " + items.length + " 处"}</summary>
    {content}
  </details>;
}
