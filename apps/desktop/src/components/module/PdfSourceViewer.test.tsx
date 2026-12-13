// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModuleSourceReaderPane } from "./ModuleSourceReaderPane";
import { PdfSourceViewer } from "./PdfSourceViewer";

const mock = vi.hoisted(() => ({
  getDocument: vi.fn(), getPage: vi.fn(), destroy: vi.fn(), cancel: vi.fn(), cleanup: vi.fn(),
  text: vi.fn(), render: vi.fn(), worker: { workerSrc: "" },
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: mock.worker,
  getDocument: mock.getDocument,
  TextLayer: class {
    textDivs: HTMLElement[];
    textContentItemsStr: string[];
    constructor({ container, textContentSource }: { container: HTMLElement; textContentSource: { items: { str: string }[] } }) {
      this.textContentItemsStr = textContentSource.items.map(item => item.str);
      this.textDivs = this.textContentItemsStr.map(str => {
        const span = document.createElement("span");
        span.textContent = str;
        container.append(span);
        return span;
      });
    }
    async render() {}
    cancel() {}
  },
}));

const data = new Uint8Array([37, 80, 68, 70]);
const originalPdf = { fileName: "旅馆.pdf", data };
const sourceText = "<!-- coc-room-pdf-page:9 -->\n😀開幕\n<!-- coc-room-pdf-page:21 -->\n公寓，管理人";
const target = { sourceId: "book", start: sourceText.indexOf("公寓"), end: sourceText.length };

beforeEach(() => {
  vi.stubGlobal("Worker", class {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
  mock.destroy.mockResolvedValue(undefined);
  mock.getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 32, getPage: mock.getPage, destroy: mock.destroy }) });
  mock.text.mockResolvedValue({ items: [{ str: "身份：公 寓" }, { str: "管理人。" }] });
  mock.render.mockReturnValue({ promise: Promise.resolve(), cancel: mock.cancel });
  mock.getPage.mockResolvedValue({
    getViewport: ({ scale }: { scale: number }) => ({ width: 400 * scale, height: 600 * scale, rotation: 0 }),
    render: mock.render, getTextContent: mock.text, cleanup: mock.cleanup,
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("original PDF reader", () => {
  it.each(["missing", "not_found", "unavailable"])("opens synced text in the co-KP drawer when the local PDF is %s", async reason => {
    const loadBytes = async () => {
      if (reason === "missing") return undefined;
      throw new Error(reason);
    };
    const view = render(<ModuleSourceReaderPane open mode="drawer" originalPdf={{ fileName: "旅馆.pdf", loadBytes }}
      sourceText={sourceText} target={target} onClose={vi.fn()} />);
    expect(await screen.findByText("原版 PDF 仅保存在导入该模组的设备本机，已为你自动切换至同步原文伴读。")).toBeVisible();
    expect(screen.getByRole("button", { name: "纯文本原文" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "原版 PDF" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("模组原文正文").querySelector("mark")).toHaveTextContent("公寓，管理人");
    expect(screen.queryByText(/无法打开原版 PDF/)).toBeNull();
    expect(mock.getDocument).not.toHaveBeenCalled();

    // 同名的另一份修订有本机原件，不能沿用上一次缺件的状态。
    view.rerender(<ModuleSourceReaderPane open mode="drawer" originalPdf={{ fileName: "旅馆.pdf", loadBytes: async () => data }}
      sourceText={sourceText} target={target} onClose={vi.fn()} />);
    await screen.findByLabelText("原版 PDF 第 21 页");
    expect(screen.queryByText(/同步原文伴读/)).toBeNull();
  });

  it("does not claim to have synced source text when neither source is available", async () => {
    render(<ModuleSourceReaderPane open originalPdf={{ loadBytes: async () => undefined }} onClose={vi.fn()} />);
    expect(await screen.findByText("此处没有可核对的完整原文。")).toBeVisible();
    expect(screen.queryByText(/同步原文伴读|无法打开原版 PDF/)).toBeNull();
  });

  it("opens at the physical page, highlights only the matching text runs and preserves the text reader", async () => {
    const view = render(<ModuleSourceReaderPane open originalPdf={originalPdf} sourceText={sourceText} target={target} onClose={vi.fn()} />);
    expect(screen.getByRole("button", { name: "原版 PDF" })).toHaveAttribute("aria-pressed", "true");
    await screen.findByLabelText("原版 PDF 第 21 页");
    await waitFor(() => expect(view.container.querySelectorAll("mark")).toHaveLength(2));
    expect(Array.from(view.container.querySelectorAll("mark"), node => node.textContent)).toEqual(["公 寓", "管理人"]);
    expect(mock.worker.workerSrc).toContain("pdf.worker.min.mjs");
    expect(mock.getDocument.mock.calls[0]![0].data.buffer).not.toBe(data.buffer);
    fireEvent.click(screen.getByRole("button", { name: "纯文本" }));
    expect(screen.getByLabelText("模组原文正文").querySelector("mark")?.textContent).toBe("公寓，管理人");
    expect(mock.destroy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "原版 PDF" }));
    await screen.findByLabelText("原版 PDF 第 21 页");
    view.rerender(<ModuleSourceReaderPane open originalPdf={originalPdf} targetPage={23} target={target} onClose={vi.fn()} />);
    await screen.findByLabelText("原版 PDF 第 23 页");
    view.unmount();
    expect(mock.destroy).toHaveBeenCalledTimes(2);
  });

  it("cancels pending renders, zooms, and jumps without reloading the document", async () => {
    mock.render.mockReturnValueOnce({ promise: new Promise(() => {}), cancel: mock.cancel });
    const view = render(<PdfSourceViewer originalPdf={originalPdf} targetPage={21} />);
    const old = await screen.findByLabelText("原版 PDF 第 21 页");
    fireEvent.click(screen.getByText("下一页"));
    await screen.findByLabelText("原版 PDF 第 22 页");
    expect(mock.cancel).toHaveBeenCalled();
    expect(mock.cleanup).toHaveBeenCalled();
    expect(old).toHaveAttribute("width", "0");
    fireEvent.click(screen.getByText("上一页"));
    await screen.findByLabelText("原版 PDF 第 21 页");
    fireEvent.change(screen.getByLabelText("PDF 缩放"), { target: { value: "125" } });
    await waitFor(() => expect(screen.getByLabelText("原版 PDF 第 21 页").parentElement?.style.width).toBe("500px"));
    const input = screen.getByLabelText("跳到 PDF 页码");
    fireEvent.change(input, { target: { value: "32" } });
    fireEvent.blur(input);
    await screen.findByLabelText("原版 PDF 第 32 页");
    expect(screen.getByText("下一页")).toBeDisabled();
    expect(mock.getDocument).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(mock.destroy).toHaveBeenCalledOnce();
  });

  it.each(["", "另一种译文", "公寓管理人 公寓管理人"])("keeps page focus for a missing or ambiguous match (%s)", async str => {
    mock.text.mockResolvedValue({ items: str ? [{ str }] : [] });
    const view = render(<PdfSourceViewer originalPdf={originalPdf} targetPage={21} quote="公寓管理人" />);
    await screen.findByText(/未找到可唯一高亮/);
    expect(screen.getByLabelText("原版 PDF 第 21 页")).toBeInTheDocument();
    expect(view.container.querySelector("mark")).toBeNull();
  });

  it("leaves the text tab usable without workers or canvas and avoids reading the file", async () => {
    vi.stubGlobal("Worker", undefined);
    const loadBytes = vi.fn();
    render(<ModuleSourceReaderPane open originalPdf={{ loadBytes }} sourceText={sourceText} onClose={vi.fn()} />);
    await screen.findByText(/当前环境无法显示/);
    expect(loadBytes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("纯文本"));
    expect(screen.getByLabelText("模组原文正文")).toBeInTheDocument();
  });

  it("destroys an unfinished loading task and ignores late results", async () => {
    const destroy = vi.fn().mockResolvedValue(undefined);
    mock.getDocument.mockReturnValueOnce({ promise: new Promise(() => {}), destroy });
    const view = render(<PdfSourceViewer originalPdf={{ loadBytes: async () => data }} />);
    await waitFor(() => expect(mock.getDocument).toHaveBeenCalled());
    view.unmount();
    expect(destroy).toHaveBeenCalledOnce();
    expect(mock.getPage).not.toHaveBeenCalled();
  });
});
