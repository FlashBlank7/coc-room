import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { modulePackageSchema, roomEventV2Schema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniRoomRecord } from "../test/scenarios/mini-investigation";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { TableAiEngine } from "./table-ai-engine";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

const root = resolve(import.meta.dirname, "../../../..");
const qa = join(root, "qa/keeper-real-module-20261128/combat-room");
const stamp = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(process.env.COC_KEEPER_COMBAT_ROOM !== "1")("独立真实战斗轮观察", () => {
  it("一次目的明确的战斗选择，按真实工具观察回合边界", async () => {
    const registration = JSON.parse(await readFile(join(qa, "registration.json"), "utf8"));
    const prefixRaw = await readFile(join(qa, "source-prefix.jsonl"), "utf8");
    expect(createHash("sha256").update(prefixRaw).digest("hex")).toBe(registration.sourcePrefixSha256);
    const prefix = roomEventV2Schema.array().parse(prefixRaw.trim().split(/\r?\n/).map(line => JSON.parse(line)));
    const providerSource = process.env.COC_QA_PROVIDER_SOURCE || join(root, "services/module-parser/src");
    expect(createHash("sha256").update(await readFile(join(providerSource, "coc_module_parser/skills/coc-room-keeper/SKILL.md"))).digest("hex"))
      .toBe(registration.platformSkillSha256);
    const packed = unzipSync(await readFile(join(root, "local-modules/死去的房客-跑团辅助-待核对.cocmod")));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(packed["module.json"]!)));
    const sourceText = await readFile(join(root, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const runId = crypto.randomUUID(); const roomId = crypto.randomUUID();
    const directory = join(qa, "runs", runId); await mkdir(directory, { recursive: true });
    const log = (name: string, value: unknown) => appendFile(join(directory, name + ".jsonl"), JSON.stringify(value) + "\n");
    const deadline = Date.now() + 420_000;
    const report = { runId, roomId, providerSource, sourceRoomId: prefix[0]!.roomId, sourcePrefixThrough: 145, startedAt: stamp(),
      maxKeeperCalls: 10, maxRuntimeSeconds: 420, keeperCalls: 0, status: "running", finishedAt: "", error: "",
      naturalWholeModuleSample: false, coverage: {} as Record<string, unknown> };
    const save = () => writeFile(join(directory, "run.json"), JSON.stringify(report, null, 2));
    await save(); console.info("Combat room run:", runId);
    const repository = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: roomId, name: "独立战斗轮观察" };
    await repository.saveRoom(room);
    for (const event of prefix) await repository.saveAuthorityEventV2({ ...event, roomId });
    const host = new RoomSessionV2({ room, repository, displayName: "调查员", transport: {
      start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false,
    } });
    const events = () => repository.listAuthorityEventsV2(roomId);
    let sequence = 145;
    const checkpoint = async () => {
      for (const event of (await events()).filter(e => e.sequence > sequence)) { await log("events-new", event); sequence = event.sequence; }
      await save();
    };
    let engine: TableAiEngine | undefined;
    try {
      await host.start();
      const initial = host.authorityWorld.latestCharacters.get("character-reporter")!;
      expect(initial.derived.sanity).toBe(59);
      const prepId = crypto.randomUUID();
      await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: {
        character: { ...initial, derived: { ...initial.derived, sanity: 58 }, updatedAt: stamp() },
      } }, prepId);
      await log("manual-actions", { id: prepId, kind: "preparation", publicBasisEventIds: [prefix.at(-1)!.eventId],
        reason: "原公开fact145明确要求登记SAN59→58；歌声未发生", implementation: "RoomSessionV2.submitConfirmed character.updated" });
      const declarationId = crypto.randomUUID();
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: registration.playerDeclaration, format: "plain" } }, declarationId);
      await checkpoint();
      await log("manual-actions", { id: declarationId, kind: "player-declaration", operatorIntervention: true,
        actor: host.localSeat, message: registration.playerDeclaration, implementation: "RoomSessionV2.submitConfirmed chat.message" });
      const bridge: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
        if (route !== "keeper-turn") throw new Error("Only KP calls are permitted");
        if (report.keeperCalls >= 10 || Date.now() >= deadline) throw new Error("REGISTERED_COMBAT_LIMIT");
        report.keeperCalls++; await save(); await log("provider-starts", { route, id: payload.id, at: stamp() });
        const began = Date.now();
        const raw = await new Promise<string>((ok, fail) => {
          const proc = spawn(join(root, "services/module-parser/.venv-windows-f/Scripts/python.exe"), ["-m", "coc_module_parser"], {
            cwd: join(root, "services/module-parser"), windowsHide: true, signal,
            env: { ...process.env, PYTHONPATH: providerSource, PYTHONUTF8: "1", COC_ROOM_KEEPER_METRICS_DIR: directory },
          });
          let stdout = ""; proc.stdout.setEncoding("utf8").on("data", data => { stdout += data; }); proc.stderr.resume();
          proc.on("error", fail); proc.on("close", code => code === 0 ? ok(stdout) : fail(new Error(`Combat sidecar exited ${code}`)));
          proc.stdin.on("error", fail); proc.stdin.end(JSON.stringify({ ...payload, action: "generate_keeper_turn" }) + "\n", "utf8");
        });
        const messages = raw.trim().split(/\r?\n/).map(line => JSON.parse(line)); const terminal = messages.at(-1);
        await log("provider", { route, id: payload.id, at: stamp(), elapsedMs: Date.now() - began, terminal: terminal.type,
          error: terminal.error, turn: terminal.result?.turn });
        return messages;
      };
      await repository.setSetting(`tableAi.v1.${roomId}.${module.moduleId}.${module.revision}`,
        JSON.stringify({ version: 1, paused: false, watermark: 146, turns: [], completed: false }));
      engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "gpt-6.2-sol",
        runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb: bridge }) });
      const settle = async () => {
        while (engine!.snapshot.pendingCount && !["error", "completed"].includes(engine!.snapshot.status) && Date.now() < deadline) await sleep(150);
        await checkpoint();
        if (Date.now() >= deadline) throw new Error("REGISTERED_COMBAT_LIMIT");
        if (engine!.snapshot.status === "error") throw new Error(engine!.snapshot.error);
      };
      await engine.start(); await settle();
      const applied = new Set<string>();
      while (Date.now() < deadline && report.keeperCalls <= 10) {
        const history = await events();
        await writeFile(join(directory, "manual-state.json"), JSON.stringify({ status: "waiting", expectedSequence: host.authorityWorld.lastSequence,
          keeperCalls: report.keeperCalls, actualCharacter: host.authorityWorld.latestCharacters.get(initial.id),
          pendingAuthorizations: [...host.authorityWorld.checkAuthorizations.values()].filter(a => !a.resolvedByEventId),
          publicKeeperEvents: history.filter(e => e.sequence > 145 && e.audience.kind === "room" && e.sender.gameRole === "keeper") }, null, 2));
        let command: Record<string, unknown> | undefined;
        while (!command && Date.now() < deadline) {
          try {
            const commands = (await readFile(join(directory, "manual-commands.jsonl"), "utf8")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
            command = commands.find(item => typeof item.id === "string" && !applied.has(item.id));
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          if (!command) await sleep(250);
        }
        if (!command) throw new Error("REGISTERED_COMBAT_LIMIT");
        const id = String(command.id) as ReturnType<Crypto["randomUUID"]>;
        if (!/^[0-9a-f-]{36}$/iu.test(id) || command.expectedSequence !== host.authorityWorld.lastSequence) throw new Error("Manual checkpoint mismatch");
        const basis = command.publicBasisEventIds;
        if (!Array.isArray(basis) || !basis.length || basis.some(id => !history.some(e => e.eventId === id && e.audience.kind === "room"))) throw new Error("Missing public basis");
        const before = host.authorityWorld.lastSequence;
        if (command.kind === "roll") {
          const a = command.checkRequestId ? host.authorityWorld.checkAuthorizations.get(String(command.checkRequestId)) : undefined;
          if (command.checkRequestId && (!a || a.resolvedByEventId)) throw new Error("No pending real authorization");
          await host.rollDiceConfirmed(a ? { expression: "1d100", reason: a.note ?? "已批准检定", checkRequestId: a.requestId,
            target: a.target, requiredDifficulty: a.requiredDifficulty, bonusDice: a.bonusDice, penaltyDice: a.penaltyDice }
            : { expression: String(command.expression), reason: String(command.reason), bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id);
        } else if (command.kind === "character") {
          const current = host.authorityWorld.latestCharacters.get(initial.id)!;
          const next = { ...current, derived: { ...current.derived }, status: { ...current.status }, updatedAt: stamp() };
          if (command.hitPoints !== undefined) {
            if (!Number.isInteger(command.hitPoints) || Number(command.hitPoints) < 0 || Number(command.hitPoints) > current.derived.maxHitPoints || command.beforeHitPoints !== current.derived.hitPoints) throw new Error("Invalid HP update");
            next.derived.hitPoints = Number(command.hitPoints);
          }
          if (typeof command.appendPublicNote === "string") next.notes += "\n" + command.appendPublicNote;
          await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: next } }, id);
        } else if (command.kind === "message") {
          const message = String(command.message); if (!message.trim() || message.length > 2000) throw new Error("Invalid player message");
          await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } }, id);
        } else if (command.kind === "finish") {
          report.coverage = command.coverage as Record<string, unknown>; report.status = "observation_recorded";
          await log("manual-actions", { ...command, at: stamp(), operation: "read-only observation stop", actualCharacter: host.authorityWorld.latestCharacters.get(initial.id) });
          break;
        } else throw new Error("Unknown manual command");
        applied.add(id); await checkpoint();
        await log("manual-actions", { ...command, at: stamp(), actualSender: host.localSeat, actualUiClicked: false,
          committedEvents: (await events()).filter(e => e.sequence > before) });
        if (command.continueAfter !== false) { await engine.observe(); if (!engine.snapshot.pendingCount) await engine.continue(); await settle(); }
      }
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
      report.status = report.error.includes("REGISTERED_COMBAT_LIMIT") ? "registered_limit_reached" : "tool_or_model_gap";
      if (report.status !== "registered_limit_reached") throw error;
    } finally {
      report.finishedAt = stamp(); await checkpoint(); engine?.dispose(); host.stop(); await save();
    }
  }, 450_000);
});
