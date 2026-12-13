import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

export interface OriginalPdfSource {
  readonly data?: Uint8Array | ArrayBuffer;
  readonly url?: string;
  readonly fileName?: string;
  readonly loadBytes?: () => Promise<Uint8Array | undefined>;
}

export interface PdfSourceViewerProps {
  readonly originalPdf: OriginalPdfSource;
  readonly targetPage?: number;
  readonly quote?: string;
}

const maxPdfBytes = 200 * 1024 * 1024;
const button = "rounded border border-brass/40 px-2 py-1 hover:bg-brass/20 disabled:opacity-40";
const pageOnly = "已定位到这一页，未找到可唯一高亮的引文。";

async function readPdf({ data, loadBytes, url }: OriginalPdfSource, signal: AbortSignal) {
  const bytes = data ?? await loadBytes?.();
  if (signal.aborted) return;
  if (bytes) {
    if (!bytes.byteLength || bytes.byteLength > maxPdfBytes) throw new Error("PDF 大小无效");
    // PDF.js 会把缓冲区移交给 worker，不能分离书架或备份仍持有的原件。
    return bytes instanceof ArrayBuffer ? new Uint8Array(bytes.slice(0)) : new Uint8Array(bytes);
  }
  if (!url) throw new Error("缺少原件");
  const local = new URL(url, document.baseURI);
  if (local.origin !== location.origin || !["blob:", "http:", "https:", "tauri:"].includes(local.protocol)) {
    throw new Error("只支持本地原件");
  }
  const response = await fetch(local, { signal, mode: "same-origin", redirect: "error" });
  if (!response.ok || Number(response.headers.get("content-length")) > maxPdfBytes) throw new Error("无法读取原件");
  const buffer = await response.arrayBuffer();
  if (!buffer.byteLength || buffer.byteLength > maxPdfBytes) throw new Error("PDF 大小无效");
  return new Uint8Array(buffer);
}

function normalize(text: string) {
  return text.normalize("NFKC").replace(/[\s\p{P}\u00ad\u200b]+/gu, "");
}

// 只在当前页的 PDF 文字层中查找唯一命中。重复词、页码和扫描页不猜位置。
function markQuote(layer: TextLayer, quote: string): HTMLElement | undefined {
  const needle = normalize(quote);
  if (needle.length < 2 || !/\p{L}/u.test(needle)) return;
  const runs = layer.textContentItemsStr.map(normalize);
  const haystack = runs.join("");
  const start = haystack.indexOf(needle);
  if (start < 0 || haystack.indexOf(needle, start + 1) >= 0) return;
  const end = start + needle.length;
  let offset = 0;
  let first: HTMLElement | undefined;
  for (const [index, run] of runs.entries()) {
    if (offset >= end) break;
    const span = layer.textDivs[index];
    if (span && run && offset + run.length > start) {
      // 同一文字块可能覆盖整行，仅给命中的字加底色，保留原字距和标点。
      const raw = span.textContent ?? "";
      let cursor = offset, left = 0, right = raw.length, pos = 0;
      for (const char of raw) {
        const next = cursor + normalize(char).length;
        if (next <= start) left = pos + char.length;
        pos += char.length;
        if (next >= end) { right = pos; break; }
        cursor = next;
      }
      const mark = document.createElement("mark");
      mark.dataset.highlighted = "true";
      mark.style.cssText = "color:transparent;background:rgba(255,193,7,.4);border-radius:2px";
      mark.textContent = raw.slice(left, right);
      span.replaceChildren(raw.slice(0, left), mark, raw.slice(right));
      first ??= mark;
    }
    offset += run.length;
  }
  return first;
}

type LoadedPdf = { pdf: PDFDocumentProxy; TextLayer: typeof TextLayer };

export function PdfSourceViewer({ originalPdf, targetPage = 1, quote }: PdfSourceViewerProps) {
  const { data, url, loadBytes } = originalPdf;
  const [loaded, setLoaded] = useState<LoadedPdf>();
  const [error, setError] = useState("");
  useEffect(() => {
    setLoaded(undefined);
    setError("");
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    let pdf: PDFDocumentProxy | undefined;
    async function open() {
      if (typeof Worker === "undefined" || !document.createElement("canvas").getContext("2d")) {
        setError("当前环境无法显示原版 PDF，可切换到纯文本核对。");
        return;
      }
      const pdfjs = await import("pdfjs-dist");
      if (signal.aborted) return;
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const bytes = await readPdf({ data, url, loadBytes }, signal);
      if (signal.aborted || !bytes) return;
      const base = new URL(import.meta.env.BASE_URL + "pdfjs/", document.baseURI);
      task = pdfjs.getDocument({
        data: bytes, isEvalSupported: false,
        cMapUrl: new URL("cmaps/", base).href, cMapPacked: true,
        standardFontDataUrl: new URL("standard_fonts/", base).href,
      });
      pdf = await task.promise;
      if (!signal.aborted) setLoaded({ pdf, TextLayer: pdfjs.TextLayer });
    }
    void open().catch(() => {
      if (!signal.aborted) setError("无法打开原版 PDF，请核对原件或切换到纯文本。");
    });
    return () => {
      controller.abort();
      const closing = pdf ? pdf.destroy() : task?.destroy();
      void closing?.catch(() => {});
    };
  }, [data, url, loadBytes]);

  if (!loaded) return <p role="status" className="p-4 text-sm">{error || "正在打开原版 PDF…"}</p>;
  return <PdfPage loaded={loaded} targetPage={targetPage} quote={quote} />;
}

function PdfPage({ loaded, targetPage, quote }: { loaded: LoadedPdf; targetPage: number; quote?: string }) {
  const { pdf } = loaded;
  const total = pdf.numPages;
  const validTarget = Number.isSafeInteger(targetPage) && targetPage > 0 && targetPage <= total;
  const initial = validTarget ? targetPage : 1;
  const [page, setPage] = useState(initial);
  const [zoom, setZoom] = useState("fit");
  const [width, setWidth] = useState(0);
  const [status, setStatus] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  useEffect(() => setPage(initial), [initial, quote]);
  useEffect(() => {
    const root = scroll.current!;
    const measure = () => setWidth(root.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const fitWidth = zoom === "fit" ? width : 0;
  const snippet = validTarget && page === targetPage ? quote : undefined;

  useEffect(() => {
    const root = scroll.current!;
    const sheet = paper.current!;
    let cancelled = false;
    let task: RenderTask | undefined;
    let active: PDFPageProxy | undefined;
    let layer: TextLayer | undefined;
    const canvas = document.createElement("canvas");
    const overlay = document.createElement("div");
    async function render() {
      setStatus("正在绘制页面…");
      const current = await loaded.pdf.getPage(page);
      if (cancelled) return;
      active = current;
      const natural = current.getViewport({ scale: 1 });
      const scale = fitWidth ? fitWidth / natural.width : zoom === "fit" ? 1 : Number(zoom) / 100;
      const viewport = current.getViewport({ scale });
      const { width: w, height: h, rotation } = viewport;
      // 限制高 DPI 和异常大页面的画布内存，CSS 布局仍按实际缩放比例显示。
      const ratio = Math.min(Math.max(2, window.devicePixelRatio || 1), Math.sqrt(12_000_000 / (w * h)), 8192 / Math.max(w, h));
      canvas.width = Math.max(1, Math.floor(w * ratio));
      canvas.height = Math.max(1, Math.floor(h * ratio));
      canvas.style.cssText = "display:block;width:100%;height:100%";
      canvas.setAttribute("aria-label", "原版 PDF 第 " + page + " 页");
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法绘制页面");
      sheet.style.width = w + "px";
      sheet.style.height = h + "px";
      sheet.replaceChildren(canvas);
      root.scrollTop = root.scrollLeft = 0;
      task = current.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      await task.promise;
      if (cancelled) return;
      setStatus("");
      if (!snippet) return;
      try {
        const content = await current.getTextContent();
        if (cancelled) return;
        overlay.style.cssText = "position:absolute;left:0;top:0;line-height:1;color:transparent;transform-origin:0 0;pointer-events:none";
        overlay.style.setProperty("--scale-factor", String(scale));
        overlay.style.transform = rotation === 90 ? "rotate(90deg) translateY(-100%)"
          : rotation === 180 ? "rotate(180deg) translate(-100%,-100%)"
          : rotation === 270 ? "rotate(270deg) translateX(-100%)" : "";
        overlay.setAttribute("aria-hidden", "true");
        layer = new loaded.TextLayer({ textContentSource: content, container: overlay, viewport });
        await layer.render();
        if (cancelled) return;
        const hit = markQuote(layer, snippet);
        if (!hit) { setStatus(pageOnly); return; }
        for (const span of layer.textDivs) {
          Object.assign(span.style, { position: "absolute", whiteSpace: "pre", transformOrigin: "0 0" });
        }
        sheet.append(overlay);
        const rect = hit.getBoundingClientRect(), box = root.getBoundingClientRect();
        root.scrollTo?.({ top: rect.top - box.top - root.clientHeight / 4,
          left: rect.left - box.left - root.clientWidth / 4, behavior: "smooth" });
      } catch {
        if (!cancelled) setStatus(pageOnly);
      }
    }
    void render().catch(() => {
      if (!cancelled) setStatus("这一页未能显示，请翻页或切换到纯文本。");
    });
    return () => {
      cancelled = true;
      task?.cancel();
      layer?.cancel();
      active?.cleanup();
      sheet.replaceChildren();
      canvas.width = canvas.height = 0;
    };
  }, [loaded, page, fitWidth, zoom, snippet]);

  return <>
    <nav aria-label="原版 PDF 翻页与缩放" className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-b border-brass/30 px-2 py-2 text-xs">
      <button type="button" className={button} disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</button>
      <label className="flex items-center gap-1">第
        <input key={page} type="number" aria-label="跳到 PDF 页码" min={1} max={total} defaultValue={page}
          className="w-16 rounded border border-brass/40 bg-stone-950 px-1 py-1 text-center text-amber-100"
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } }}
          onBlur={event => {
            const value = event.currentTarget.valueAsNumber;
            if (Number.isInteger(value) && value >= 1 && value <= total) setPage(value);
            else event.currentTarget.value = String(page);
          }} /> / {total} 页
      </label>
      <button type="button" className={button} disabled={page >= total} onClick={() => setPage(page + 1)}>下一页</button>
      <select aria-label="PDF 缩放" value={zoom} onChange={event => setZoom(event.target.value)}
        className="rounded border border-brass/40 bg-stone-950 px-2 py-1 text-amber-100">
        <option value="fit">适应宽度</option>
        {[75, 100, 125, 150].map(percent => <option key={percent} value={percent}>{percent}%</option>)}
      </select>
    </nav>
    {(!validTarget || status) && <p role="status" className="px-3 py-1 text-xs text-amber-200">
      {validTarget ? status : "引文页码超出原件范围，请手动翻页核对。"}
    </p>}
    <div ref={scroll} className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain bg-stone-950 [scrollbar-gutter:stable]">
      <div ref={paper} className="relative mx-auto overflow-hidden bg-white" />
    </div>
  </>;
}
