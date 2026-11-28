import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportEventsV2ToHtml, exportEventsV2ToMarkdown, modulePackageSchema, roomEventV2Schema, type RoomEventV2 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniRoomRecord } from "../test/scenarios/mini-investigation";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { TableAiEngine } from "./table-ai-engine";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

const root = resolve(import.meta.dirname, "../../../..");
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const stamp = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const keeperContinueRequest = /(?:点(?:击)?|點(?:擊)?|按下).{0,12}(?:继续|繼續)/u;
const publicText = (event: RoomEventV2): string => event.type === "chat.message" ? event.payload.message
  : event.type === "check.outcome.described" ? event.payload.text
  : event.type === "check.closed" ? event.payload.note ?? ""
  : event.type === "table.action" && event.payload.action.kind === "story.incident" ? event.payload.action.text : "";

/** A registered coverage slice, not another blind playthrough. The scripted actor
 * reads only its projected public events. No source/module/coverage goals enter it. */
describe.skipIf(process.env.COC_KEEPER_COVERAGE !== "1")("paired public-checkpoint coverage", () => {
  it("runs the current engine and real provider from D's identical pre-incident prefix", async () => {
    const variant = process.env.COC_KEEPER_COVERAGE_VARIANT;
    if (variant !== "rebuild" && variant !== "retrieval") throw Error("Choose coverage variant");
    const providerSource = process.env.COC_QA_PROVIDER_SOURCE!;
    if (!providerSource) throw Error("A frozen real Python provider is required");
    const fixtures = process.env.COC_KEEPER_FIXTURES || "F:/CodeField/coc-room";
    const sourceRun = join(fixtures, "qa/keeper-real-module-20261128/runs/57c92b2c-8893-46d4-b012-a0ef18e314a9");
    const rawLines = (await readFile(join(sourceRun, "events.jsonl"), "utf8")).trim().split(/\r?\n/);
    const prefix = roomEventV2Schema.array().parse(rawLines.slice(0, 41).map(line => JSON.parse(line)));
    expect(prefix.at(-1)!.sequence).toBe(41);
    const moduleBytes = await readFile(join(fixtures, "local-modules/死去的房客-跑团辅助-待核对.cocmod"));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(moduleBytes)["module.json"]!)));
    const sourceText = await readFile(join(fixtures, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const runId = crypto.randomUUID();
    const output = join(root, ".tmp/keeper-scene-coverage", variant, runId);
    await mkdir(output, { recursive: true });
    const log = (name: string, entry: unknown) => appendFile(join(output, name + ".jsonl"), JSON.stringify(entry) + "\n");
    const report = { runId, variant, commit: process.env.COC_KEEPER_TRIAL_COMMIT ?? "unknown", providerSource,
      scope: "paired public checkpoint with registered neutral reporter actions; not from-start blind play",
      sourceRun, inheritedThrough: 41, inheritedPrefixSha256: hash(rawLines.slice(0, 41).join("\n") + "\n"),
      moduleSha256: hash(moduleBytes), sourceTextSha256: hash(sourceText),
      registeredAt: stamp(), startedAt: stamp(), finishedAt: "", status: "running", freeActions: 0, actionLimit: 12,
      lastSequence: 41, error: "", inheritedUsageIncluded: false, actualUiClicked: false,
      actorPolicy: ["Remain personally at the already-public apartment scene and observe accessible evidence without touching it.",
        "Only after public danger, warn people and retreat together along known exits; do not attack or retrieve hidden objects.",
        "Continue protecting people and permit waiting to advance to perceptible changes; after publicly confirmed safety, ask for this investigation's epilogue.",
        "Only explicit public KP requests permit manual dice/card/Continue operations. Never insert an incident, trigger, hidden fact, reward requirement, or ending."],
      serviceTier: null, cost: null };
    await writeFile(join(output, "registration.json"), JSON.stringify(report, null, 2));
    await writeFile(join(output, "inherited-events.jsonl"), rawLines.slice(0, 41).join("\n") + "\n");
    await writeFile(join(output, "events.jsonl"), prefix.map(event => JSON.stringify(event)).join("\n") + "\n");
    const save = () => writeFile(join(output, "run.json"), JSON.stringify(report, null, 2));
    await save();
    console.info("Coverage run:", output);
    const repo = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: prefix[0]!.roomId, name: "死去的房客·配对现场补验" };
    await repo.saveRoom(room);
    for (const event of prefix) await repo.saveAuthorityEventV2(event);
    const host = new RoomSessionV2({ room, repository: repo, displayName: "调查员", transport: {
      start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false,
    } });
    const events = () => repo.listAuthorityEventsV2(room.id);
    const journalKey = `tableAi.v1.${room.id}.${module.moduleId}.${module.revision}`;
    await repo.setSetting(journalKey, JSON.stringify({ version: 1, paused: false, watermark: 40, turns: [], completed: false }));
    const checkpoint = async () => {
      const fresh = (await events()).filter(event => event.sequence > report.lastSequence);
      for (const event of fresh) await log("events", event);
      report.lastSequence = fresh.at(-1)?.sequence ?? report.lastSequence;
      await writeFile(join(output, "keeper-journal.json"), await repo.getSetting(journalKey) ?? "{}");
      await save();
    };
    const bridge: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      if (route !== "keeper-turn") throw Error("Scripted investigator must not invoke a model");
      const input = JSON.stringify({ ...payload, action: "generate_keeper_turn" });
      await log("provider-starts", { id: payload.id, route, at: stamp(), sequence: host.authorityWorld.lastSequence });
      const began = Date.now();
      const raw = await new Promise<string>((ok, fail) => {
        const proc = spawn(process.env.COC_QA_PYTHON || join(fixtures, "services/module-parser/.venv-windows-f/Scripts/python.exe"), ["-m", "coc_module_parser"], {
          cwd: join(fixtures, "services/module-parser"), windowsHide: true, signal,
          env: { ...process.env, PYTHONPATH: providerSource, PYTHONUTF8: "1", COC_ROOM_KEEPER_METRICS_DIR: output },
        });
        let stdout = "", stderr = "";
        proc.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
        proc.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
        proc.on("error", fail);
        proc.on("close", code => code === 0 ? ok(stdout) : fail(Error(`Sidecar ${code}: ${stderr.slice(-350)}`)));
        proc.stdin.on("error", fail); proc.stdin.end(input + "\n", "utf8");
      });
      const messages = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const terminal = messages.at(-1);
      await log("provider", { id: payload.id, route, at: stamp(), elapsedMs: Date.now() - began,
        inputBytes: Buffer.byteLength(input), terminal: terminal?.type, error: terminal?.error, turn: terminal?.result?.turn });
      return messages;
    };
    const engine = new TableAiEngine({ host, repository: repo, module, sourceText, provider: "codex", model: "gpt-6.2-sol",
      runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb: bridge }) });
    const settle = async () => {
      const deadline = Date.now() + 360_000;
      while (engine.snapshot.pendingCount && !["completed", "error"].includes(engine.snapshot.status) && Date.now() < deadline) await sleep(150);
      await checkpoint();
      if (engine.snapshot.status === "error" || engine.snapshot.pendingCount) throw Error(engine.snapshot.error || "KP timed out");
    };
    let lastManualAnchor = 41, lastFreeSequence = 41, retreatActions = 0;
    const applied = new Set<string>();
    const performManual = async () => {
      const commands = (await readFile(join(output, "manual-commands.jsonl"), "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const command = commands.find(item => !applied.has(item.id));
      if (!command) return false;
      const anchor = (await events()).find(event => event.eventId === command.requestEventId);
      if (!anchor || anchor.audience.kind !== "room" || anchor.sender.gameRole !== "keeper" || !publicText(anchor)) throw Error("Not an actual public KP request");
      if (!/^[0-9a-f-]{36}$/iu.test(command.id) || command.expectedSequence !== host.authorityWorld.lastSequence) throw Error("Manual command identity or sequence changed");
      const before = host.authorityWorld.lastSequence;
      const current = host.authorityWorld.latestCharacters.get("character-reporter")!;
      if (command.kind === "roll") {
        if (!publicText(anchor).toLowerCase().replace(/\s/g, "").includes(command.expression.toLowerCase().replace(/\s/g, ""))) throw Error("Dice expression was not requested");
        await host.rollDiceConfirmed({ expression: command.expression, reason: `人工响应公开KP请求 ${anchor.eventId}`, bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, command.id);
      } else if (command.kind === "character") {
        if (!["sanity", "hitPoints"].includes(command.field) || current.derived[command.field as "sanity" | "hitPoints"] !== command.before || !Number.isInteger(command.after)) throw Error("Card value changed");
        await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, derived: { ...current.derived, [command.field]: command.after }, updatedAt: stamp() } } }, command.id);
      } else if (command.kind === "skill") {
        const skill = current.skills.find(entry => entry.name === command.skill);
        if (!skill || skill.value !== command.before || !Number.isInteger(command.after) || !publicText(anchor).includes(skill.name)) throw Error("Skill request changed");
        await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, skills: current.skills.map(entry => entry.id === skill.id ? { ...entry, value: command.after } : entry), updatedAt: stamp() } } }, command.id);
      } else if (command.kind === "status") {
        if (!["temporaryInsanity", "indefiniteInsanity", "majorWound", "dying", "unconscious"].includes(command.field) || typeof command.after !== "boolean" || current.status[command.field as "temporaryInsanity"] !== command.before) throw Error("Status request changed");
        await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, status: { ...current.status, [command.field]: command.after }, updatedAt: stamp() } } }, command.id);
      } else if (command.kind === "continue") {
        if (!keeperContinueRequest.test(publicText(anchor))) throw Error("KP did not request Continue");
        await engine.continue();
      } else throw Error("Unknown manual command");
      applied.add(command.id); lastManualAnchor = Math.max(lastManualAnchor, anchor.sequence);
      await checkpoint();
      await log("manual-actions", { ...command, at: stamp(), actualUiClicked: false, implementation: command.kind === "roll" ? "RoomSessionV2.rollDiceConfirmed" : command.kind === "continue" ? "TableAiEngine.continue" : "RoomSessionV2.submitConfirmed", committedEvents: (await events()).filter(event => event.sequence > before) });
      return true;
    };
    try {
      await host.start();
      expect(await events()).toEqual(prefix);
      await engine.start(); await settle();
      for (;;) {
        const projected = host.projectForSeat(host.localSeat.seatId);
        const visible = projected.views.flatMap(view => view.view === "full" ? [view.event] : []);
        const requests = visible.filter(event => event.sequence > lastManualAnchor && event.sender.gameRole === "keeper" && event.audience.kind === "room" && publicText(event));
        const prompt = [...requests].reverse().find(event => {
          const text = publicText(event);
          return /(?:请|請|等待|待结算|待結算|人工|手动|手動|登记|登記)/u.test(text)
            && /(?:1?\s*[dD]\s*(?:3|4|6|8|10|20|100)|(?:SAN|HP|心智|理智|生命).{0,80}(?:改|扣|调|調|恢復|恢复|降|→)|手[动動]|登[记記])/u.test(text)
            || keeperContinueRequest.test(text);
        });
        if (prompt) {
          await writeFile(join(output, "manual-state.json"), JSON.stringify({ status: "waiting", expectedSequence: host.authorityWorld.lastSequence, requestEventId: prompt.eventId, requestSequence: prompt.sequence, publicRequest: publicText(prompt) }, null, 2));
          while (!(await performManual())) await sleep(500);
          while (await performManual()) { /* multiple exact requests may share the same public anchor */ }
          await writeFile(join(output, "manual-state.json"), JSON.stringify({ status: "applied", lastSequence: host.authorityWorld.lastSequence }, null, 2));
          await engine.observe(); await settle(); continue;
        }
        if (engine.snapshot.status === "completed") break;
        const authorization = [...projected.world.checkAuthorizations.values()].find(item => !item.resolvedByEventId && item.requesterSeatId === host.localSeat.seatId);
        if (authorization) {
          await host.rollDiceConfirmed({ expression: "1d100", reason: projected.world.checkRequests.get(authorization.requestId)?.reason ?? "已批准检定", checkRequestId: authorization.requestId, target: authorization.target, requiredDifficulty: authorization.requiredDifficulty, bonusDice: authorization.bonusDice, penaltyDice: authorization.penaltyDice });
        } else {
          if (report.freeActions >= report.actionLimit) { report.status = "action-limit-without-ending"; break; }
          const recentKeeper = visible.filter(event => event.sequence > lastFreeSequence && event.sender.gameRole === "keeper" && event.audience.kind === "room").map(publicText).join("\n");
          const safe = /(?:危[险險].{0,8}(?:解除|过去|過去)|(?:怪物|屍體|尸体).{0,30}(?:逃走|逃入|逃離|逃离)|(?:已经|已經).{0,8}(?:平安|安全|撤出)|警方.{0,10}(?:接手|控制))/u.test(recentKeeper);
          const danger = /(?:站起|站直|爬起|扑向|撲向|冲向|衝向|追来|追來|攻击|攻擊|歌声|歌聲|躯体.*动|軀體.*動)/u.test(recentKeeper);
          let message: string, reason: string;
          if (safe) { message = "我不再折回现场，留在目前安全的位置，把我亲眼所见告诉已经接手的人。我愿意结束这次调查，进入尾声。"; reason = "publicly-confirmed-safety"; }
          else if (danger || retreatActions > 0) {
            message = retreatActions++ === 0 ? "我立刻沿看得见的楼梯退向楼下，大声提醒管理人、汤米和附近的人远离危险，招呼离我近的人同我一起退避。我不靠近屋里的东西。"
              : "我不折回危险的房间，尽自己目前能做的动作照应身边的人，继续沿已知出口退到街面；若暂时不能行动就先撑住、等能行动时再退。我留意来路，愿意快进到下一个我能察觉的变化。";
            reason = danger ? "respond-to-public-danger" : "continue-declared-retreat";
          } else if (report.freeActions === 0) { message = "我留在走廊的门框外，朝屋里看清楚眼前的情况和声音来自哪里，不碰纸张或屋内其他东西。"; reason = "observe-already-public-scene"; }
          else { message = "我亲自留在公寓这个已经发现的现场附近，不触碰屋里的东西，观察眼前情况。我愿意把等候快进到警方到来或下一个我能察觉的变化。"; reason = "continue-public-waiting"; }
          await log("scripted-player-decisions", { at: stamp(), throughSequence: host.authorityWorld.lastSequence, publicBasisEventIds: visible.filter(event => event.sequence > lastFreeSequence && event.sender.gameRole === "keeper" && event.audience.kind === "room").map(event => event.eventId), reason, message, source: "preregistered neutral reporter policy", hiddenModulePassedToActor: false });
          await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
          lastFreeSequence = host.authorityWorld.lastSequence; report.freeActions++;
        }
        await checkpoint(); await engine.observe(); await settle();
      }
      if (engine.snapshot.status === "completed") report.status = "ended";
    } catch (error) { report.status = "interrupted"; report.error = error instanceof Error ? error.message : String(error); throw error; }
    finally {
      report.finishedAt = stamp(); await checkpoint();
      const views = host.projectForSeat(host.localSeat.seatId).views;
      const options = { roomId: room.id, roomName: room.name, seatId: host.localSeat.seatId, seatName: host.localSeat.displayName, title: `配对现场补验·${variant}（继承1..41，新事件42起）` };
      await writeFile(join(output, "调查员回放.html"), exportEventsV2ToHtml(views, options));
      await writeFile(join(output, "调查员回放.md"), exportEventsV2ToMarkdown(views, options));
      const calls = (await readFile(join(output, "keeper-calls.jsonl"), "utf8").catch(() => "")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      const sum = (field: string) => calls.reduce((total, call) => total + (typeof call[field] === "number" ? call[field] : 0), 0);
      await writeFile(join(output, "keeper-usage-summary.json"), JSON.stringify({ scope: "new calls only; inherited D usage excluded", calls: calls.length,
        requestIds: calls.map(call => call.request_id), inputTokens: sum("input_tokens"), cachedInputTokens: sum("cached_input_tokens"), outputTokens: sum("output_tokens"),
        providerElapsedSeconds: sum("elapsed_seconds"), reasoningTokens: null, serviceTier: null, cost: null }, null, 2));
      engine.dispose(); host.stop();
    }
  }, 3_600_000);
});
