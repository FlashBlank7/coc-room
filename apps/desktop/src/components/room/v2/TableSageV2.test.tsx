// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TableSageV2 } from "./TableSageV2";
import { draftTableSageReplies, hasTableSageProvider } from "../../../ai/table-sage-provider";

vi.mock("../../../ai/table-sage-provider", () => ({ draftTableSageReplies: vi.fn(), hasTableSageProvider: vi.fn() }));
afterEach(cleanup);
beforeEach(() => {vi.clearAllMocks();vi.mocked(hasTableSageProvider).mockResolvedValue(false);});

describe("TableSageV2", () => {
  it("keeps suggestions tucked away while typing and only calls AI after an explicit click", async () => {
    const select = vi.fn(); const insert = vi.fn(); const send = vi.fn();
    vi.mocked(draftTableSageReplies).mockResolvedValue([{ label: "谨慎", text: "我先听听。" }, { label: "合作", text: "一起看看？" }, { label: "性格", text: "我犹豫了一下。" }]);
    render(<TableSageV2 draft="我悄悄地靠近" actor={{ name: "张", skills: { 潜行: 60 } }} onSelectSkill={select} onInsertDraft={insert} onSendDraft={send} />);
    expect(draftTableSageReplies).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /潜行 · 60%/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:"贤者之书"}));
    fireEvent.click(screen.getByRole("button", { name: /潜行 · 60%/ }));
    expect(select).toHaveBeenCalledWith("潜行");
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name:"贤者之书"}));
    fireEvent.click(screen.getByRole("button", { name: "用个人 AI 构思" }));
    await waitFor(() => expect(screen.getByText("我先听听。")).toBeInTheDocument());
    expect(insert).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /谨慎 我先听听/ }));
    fireEvent.click(screen.getByRole("button", { name: "插入输入框" }));
    expect(insert).toHaveBeenCalledWith("我先听听。");
    expect(send).not.toHaveBeenCalled();
  });

  it("calls a configured provider when the reader presses the book itself", async () => {
    vi.mocked(hasTableSageProvider).mockResolvedValue(true);
    vi.mocked(draftTableSageReplies).mockResolvedValue([{label: "试探", text: "我先看看扉页。"}]);
    const send = vi.fn();
    render(<TableSageV2 draft="想看看这本书" actor={{name: "林"}} onSelectSkill={vi.fn()} onInsertDraft={vi.fn()} onSendDraft={send}/>);
    expect(hasTableSageProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "贤者之书"}));
    await screen.findByText("我先看看扉页。");
    expect(draftTableSageReplies).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the book local if the reader has no configured provider", async () => {
    vi.mocked(hasTableSageProvider).mockResolvedValue(false);
    render(<TableSageV2 draft="我悄悄地靠近" actor={{name: "林"}} onSelectSkill={vi.fn()} onInsertDraft={vi.fn()}/>);
    const book = screen.getByRole("button", {name: "贤者之书"});
    fireEvent.click(book);
    await waitFor(() => expect(book).toHaveAttribute("aria-expanded", "true"));
    fireEvent.click(book);
    await waitFor(() => expect(book).toHaveAttribute("aria-expanded", "false"));
    expect(draftTableSageReplies).not.toHaveBeenCalled();
  });

  it("retains local choices after personal API failure", async () => {
    vi.mocked(draftTableSageReplies).mockRejectedValue(new Error("个人 AI 暂时不可用，仍可使用本地点子。"));
    render(<TableSageV2 draft="看看周围" actor={{ name: "李" }} onSelectSkill={vi.fn()} onInsertDraft={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", {name:"贤者之书"}));
    fireEvent.click(screen.getByRole("button", { name: "用个人 AI 构思" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("仍可使用本地点子"));
    expect(screen.getByText("本地回复草稿")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /顺着行动/ })).toBeEnabled();
  });

  it("closes on Escape and stays closed as the draft changes", () => {
    const props={actor:{name:"林"},onSelectSkill:vi.fn(),onInsertDraft:vi.fn()};
    const ui=render(<TableSageV2 {...props} draft="看看周围"/>);
    const book=screen.getByRole("button",{name:"贤者之书"});
    fireEvent.click(book);
    fireEvent.keyDown(document,{key:"Escape"});
    expect(book).toHaveAttribute("aria-expanded","false");
    expect(book).toHaveFocus();
    ui.rerender(<TableSageV2 {...props} draft="看看窗外"/>);
    expect(book).toHaveAttribute("aria-expanded","false");
    expect(draftTableSageReplies).not.toHaveBeenCalled();
  });

  it("does not reopen or start AI after the reader closes a pending book click", async () => {
    let resolveProvider!: (configured:boolean)=>void;
    vi.mocked(hasTableSageProvider).mockReturnValue(new Promise(resolve=>{resolveProvider=resolve;}));
    render(<TableSageV2 draft="看看周围" actor={{name:"林"}} onSelectSkill={vi.fn()} onInsertDraft={vi.fn()}/>);
    const book=screen.getByRole("button",{name:"贤者之书"});
    fireEvent.click(book);
    fireEvent.keyDown(document,{key:"Escape"});
    await act(async()=>resolveProvider(true));
    expect(book).toHaveAttribute("aria-expanded","false");
    expect(draftTableSageReplies).not.toHaveBeenCalled();
  });
});
