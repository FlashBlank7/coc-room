import { mkdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { draftTableInvestigatorAction, type TableInvestigatorContext } from "./table-investigator-provider";

describe.skipIf(process.env.COC_TEAMMATES_ACTION_LIVE !== "1")("real action-only investigator", () => {
  it("preserves the doctor's silent attempted action through the Python provider and web bridge", async () => {
    const output = process.env.COC_QA_OUTPUT ?? "F:/CodeField/coc-room-keeper-table/qa/ai-teammates-20261128";
    const previous = JSON.parse(await readFile(`${output}/real-provider.json`, "utf8")) as { contexts: { actor: string; context: TableInvestigatorContext }[] };
    const context = previous.contexts.filter(item => item.actor === "陈雨").at(-1)!.context;
    const human = context.table.find(seat => seat.controller === "human")!;
    context.messages.push({ speaker: human.name, seatId: human.seatId!, role: "investigator", isSelf: false, visibility: "public",
      text: "陈雨，先不要出声，也别进屋。我想先听听屋里的声音；你在门外用一个手势表示你准备好了就行。" });
    const bridge = await createLiveRoomWebBridge(process.env.COC_TABLE_AI_ORIGIN ?? "http://127.0.0.1:19842");
    let envelopes: unknown;
    const started = Date.now();
    const result = await draftTableInvestigatorAction({ requestId: crypto.randomUUID(), provider: "codex", model: "gpt-6.2-sol", context }, new AbortController().signal,
      { native: false, runWeb: async (...args) => { const value = await bridge(...args); envelopes = value; return value; } });
    await mkdir(output, { recursive: true });
    await writeFile(`${output}/action-only-provider.json`, JSON.stringify({ checkedAt: new Date().toISOString(), scope: "one real physician reply over Python provider + loopback web bridge; replayed seat-visible context, no new room round", model: "gpt-6.2-sol", durationMs: Date.now() - started,
      context, envelopes, renderedAction: result, tokens: null, cost: null, serverServiceTier: null }, null, 2));
    const terminal = (envelopes as { type: string; result?: { reply?: { spokenText: string; stageDirection?: string } } }[]).find(message => message.type === "result")!;
    expect(terminal.result!.reply!.spokenText.trim()).toBe("");
    expect(terminal.result!.reply!.stageDirection?.trim()).toBeTruthy();
    expect(result).toBe(terminal.result!.reply!.stageDirection!.trim());
    expect(result).not.toContain("CANARY");
  }, 180_000);
});
