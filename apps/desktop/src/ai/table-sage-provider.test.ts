import { describe, expect, it, vi } from "vitest";
import { draftTableSageReplies } from "./table-sage-provider";

vi.mock("../data/repository", () => ({ getRepository: vi.fn() }));

const input = { draft: "我想看看房间", actor: { name: "林", persona: "谨慎" }, visibleMessages: [{ id: "x", text: "不能发送的秘密", speaker: "KP", knownToCharacter: false }] };

describe("table sage personal API", () => {
  it("uses the saved personal API through Responses with only an allowlisted context", async () => {
    const expected = [{ label: "观察", text: "我先看看。" }, { label: "合作", text: "你能帮我吗？" }, { label: "性格", text: "我犹豫了一会儿。" }];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ output_text: JSON.stringify({ drafts: expected }) }), { status: 200 }));
    expect(await draftTableSageReplies(input, new AbortController().signal, { native: false, readSavedKey: async () => "test-credential", fetchImpl })).toEqual(expected);
    const [url, options] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepseek.com/responses");
    const body = JSON.parse(options.body as string);
    expect(body.tools).toEqual([]);
    expect(body.tool_choice).toBe("none");
    expect(JSON.parse(body.input).messages).toEqual([]);
    expect(body.input).not.toContain("test-credential");
    expect(body.input).not.toContain("不能发送的秘密");
  });

  it("uses the host-injected DeepSeek credential route when the browser has no key", async () => {
    const runWeb = vi.fn(async () => [{ type: "result", result: { reply: { spokenText: "我试着向同伴招手。" } } }]);
    const drafts = await draftTableSageReplies(input, new AbortController().signal, { native: false, readSavedKey: async () => undefined, runWeb });
    expect(drafts).toHaveLength(3);
    expect(runWeb).toHaveBeenCalledTimes(3);
    for (const [route, request] of runWeb.mock.calls as unknown as [string, Record<string, unknown>][]) {
      expect(route).toBe("npc-reply");
      expect(request.provider).toBe("deepseek");
      expect(Object.keys(request).sort()).toEqual(["id", "provider", "model", "npcCard", "pins", "messages"].sort());
      expect(JSON.stringify(request)).not.toContain("不能发送的秘密");
    }
  });

  it("sanitizes failures and leaves local assistance usable when credentials are missing", async () => {
    const runWeb = vi.fn(async () => { throw new Error("RAW_SECRET_PROVIDER_BODY"); });
    await expect(draftTableSageReplies(input, new AbortController().signal, { native: false, readSavedKey: async () => undefined, runWeb })).rejects.toThrow("仍可使用本地点子");
    await expect(draftTableSageReplies(input, new AbortController().signal, { native: false, readSavedKey: async () => undefined, runWeb })).rejects.not.toThrow("RAW_SECRET");
  });

  it("does not start a provider task once cancelled", async () => {
    const abort = new AbortController(); abort.abort();
    const readSavedKey = vi.fn(async () => "key");
    await expect(draftTableSageReplies(input, abort.signal, { readSavedKey })).rejects.toThrow("已取消");
    expect(readSavedKey).not.toHaveBeenCalled();
  });
});
