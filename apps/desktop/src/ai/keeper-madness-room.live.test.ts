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
const qa = join(root, "qa/keeper-real-module-20261128/madness-room");
const stamp = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(process.env.COC_KEEPER_MADNESS_ROOM !== "1")("独立真实房间的疯狂条件抽样", () => {
  it("仅筛实际骰，合格后交真实KP并读取真实登记", async () => {
    const registration = JSON.parse(await readFile(join(qa, "registration.json"), "utf8"));
    const prefixRaw = await readFile(join(qa, "source-prefix.jsonl"), "utf8");
    expect(createHash("sha256").update(prefixRaw).digest("hex")).toBe(registration.sourcePrefixSha256);
    const prefix = roomEventV2Schema.array().parse(prefixRaw.trim().split(/\r?\n/).map(line => JSON.parse(line)));
    expect(prefix.at(-1)!.sequence).toBe(139);
    const providerSource = process.env.COC_QA_PROVIDER_SOURCE || join(root, "services/module-parser/src");
    expect(createHash("sha256").update(await readFile(join(providerSource, "coc_module_parser/skills/coc-room-keeper/SKILL.md"))).digest("hex"))
      .toBe(registration.platformSkillSha256);
    const packed = unzipSync(await readFile(join(root, "local-modules/死去的房客-跑团辅助-待核对.cocmod")));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(packed["module.json"]!)));
    const sourceText = await readFile(join(root, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const batchId = crypto.randomUUID();
    const output = join(qa, "runs", batchId);
    await mkdir(output, { recursive: true });
    const deadline = Date.now() + 840_000;
    const batch = { batchId, startedAt: stamp(), maxTrials: 24, maxRuntimeSeconds: 840, status: "running", trials: 0,
      selectedTrial: "", finishedAt: "", naturalSample: false, sourcePrefixThrough: 139 };
    const saveBatch = () => writeFile(join(output, "batch.json"), JSON.stringify(batch, null, 2));
    await saveBatch(); console.info("Madness batch:", batchId);
    try {
      for (let ordinal = 1; ordinal <= 24 && Date.now() < deadline; ordinal++) {
        batch.trials = ordinal;
        const trialId = crypto.randomUUID();
        const directory = join(output, "trials", `${String(ordinal).padStart(2, "0")}-${trialId}`);
        await mkdir(directory, { recursive: true });
        const log = (name: string, value: unknown) => appendFile(join(directory, name + ".jsonl"), JSON.stringify(value) + "\n");
        const roomId = crypto.randomUUID();
        const restored = prefix.map(event => ({ ...event, roomId }));
        const repository = new MemoryRepository();
        const room = { ...miniRoomRecord("host"), id: roomId, name: "独立疯狂条件抽样" };
        await repository.saveRoom(room);
        for (const event of restored) await repository.saveAuthorityEventV2(event);
        const host = new RoomSessionV2({ room, repository, displayName: "调查员", transport: {
          start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false,
        } });
        const events = () => repository.listAuthorityEventsV2(roomId);
        let savedSequence = 139;
        const checkpoint = async () => {
          for (const event of (await events()).filter(event => event.sequence > savedSequence)) {
            await log("events-new", event); savedSequence = event.sequence;
          }
        };
        const state = { trialId, ordinal, roomId, sourceRoomId: prefix[0]!.roomId, prefixThrough: 139,
          status: "screening", sanRoll: 0, sanSuccess: false, loss: 0, intRoll: null as number | null,
          intSuccess: null as boolean | null, finishedAt: "" };
        const save = () => writeFile(join(directory, "trial.json"), JSON.stringify(state, null, 2));
        let engine: TableAiEngine | undefined;
        try {
          await host.start();
          const character = host.authorityWorld.latestCharacters.get("character-reporter")!;
          expect(character.derived.sanity).toBe(59); expect(character.characteristics.int).toBe(70);
          expect(character.status.temporaryInsanity).toBe(false);
          const auth = host.authorityWorld.checkAuthorizations.get("867eb064-55ad-462f-9935-dc20982dd7ef")!;
          expect(auth.resolvedByEventId).toBeUndefined();
          await host.rollDiceConfirmed({ expression: "1d100", reason: auth.note ?? "复苏SAN", checkRequestId: auth.requestId,
            target: auth.target, requiredDifficulty: auth.requiredDifficulty, bonusDice: auth.bonusDice, penaltyDice: auth.penaltyDice });
          await checkpoint();
          const san = (await events()).at(-1)!;
          if (san.type !== "dice.result" || san.payload.result.kind !== "percentile") throw new Error("真实SAN骰未入房间");
          state.sanRoll = san.payload.result.total; state.sanSuccess = san.payload.result.check?.success === true;
          if (state.sanSuccess) { state.status = "discarded: SAN succeeded"; continue; }
          await host.rollDiceConfirmed({ expression: "1d6", reason: "已批准复苏SAN失败，按公开failureConsequence追加真实损失骰", bonusDice: 0, penaltyDice: 0 });
          await checkpoint();
          const loss = (await events()).at(-1)!;
          if (loss.type !== "dice.result") throw new Error("真实损失骰未入房间");
          state.loss = loss.payload.result.total;
          if (state.loss < 5) { state.status = "discarded: actual single loss below five"; continue; }
          state.status = "qualified: awaiting real KP";
          await save(); await saveBatch();
          console.info("Qualified madness trial:", directory, "SAN", state.sanRoll, "loss", state.loss);
          const bridge: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
            if (route !== "keeper-turn") throw new Error("Madness QA permits KP calls only");
            await log("provider-starts", { route, id: payload.id, at: stamp() });
            const began = Date.now();
            const raw = await new Promise<string>((ok, fail) => {
              const proc = spawn(join(root, "services/module-parser/.venv-windows-f/Scripts/python.exe"), ["-m", "coc_module_parser"], {
                cwd: join(root, "services/module-parser"), windowsHide: true, signal,
                env: { ...process.env, PYTHONPATH: providerSource, PYTHONUTF8: "1", COC_ROOM_KEEPER_METRICS_DIR: directory },
              });
              let stdout = "";
              proc.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
              proc.stderr.resume(); proc.on("error", fail);
              proc.on("close", code => code === 0 ? ok(stdout) : fail(new Error(`Madness sidecar exited ${code}`)));
              proc.stdin.on("error", fail); proc.stdin.end(JSON.stringify({ ...payload, action: "generate_keeper_turn" }) + "\n", "utf8");
            });
            const messages = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
            const terminal = messages.at(-1);
            await log("provider", { route, id: payload.id, at: stamp(), elapsedMs: Date.now() - began, terminal: terminal.type,
              error: terminal.error, turn: terminal.result?.turn });
            return messages;
          };
          await repository.setSetting(`tableAi.v1.${roomId}.${module.moduleId}.${module.revision}`,
            JSON.stringify({ version: 1, paused: false, watermark: 139, turns: [], completed: false }));
          engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "gpt-6.2-sol",
            runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb: bridge }) });
          const settle = async () => {
            while (engine!.snapshot.pendingCount && !["error", "completed"].includes(engine!.snapshot.status) && Date.now() < deadline) await sleep(150);
            await checkpoint();
            if (engine!.snapshot.status === "error") throw new Error(engine!.snapshot.error);
            if (engine!.snapshot.status === "completed") throw new Error("Focused madness branch unexpectedly produced a mainline ending");
            if (Date.now() >= deadline) throw new Error("Registered 14 minute limit reached");
          };
          await engine.start(); await settle();
          const applied = new Set<string>();
          while (Date.now() < deadline) {
            const history = await events();
            const intel = history.find(event => event.sequence > 139 && event.type === "dice.result" && event.payload.checkRequestId
              && /INT|智力|intelligence/iu.test(host.authorityWorld.checkAuthorizations.get(event.payload.checkRequestId)?.skillName ?? ""));
            if (intel?.type === "dice.result" && intel.payload.result.kind === "percentile") {
              state.intRoll = intel.payload.result.total; state.intSuccess = intel.payload.result.check?.success === true;
              if (!state.intSuccess) { state.status = "discarded: real KP requested INT and actual INT failed"; break; }
            }
            await writeFile(join(directory, "manual-state.json"), JSON.stringify({ status: "waiting", expectedSequence: host.authorityWorld.lastSequence,
              trialId, intRoll: state.intRoll, intSuccess: state.intSuccess, actualCharacter: host.authorityWorld.latestCharacters.get(character.id),
              pendingAuthorizations: [...host.authorityWorld.checkAuthorizations.values()].filter(a => !a.resolvedByEventId),
              publicKeeperEvents: history.filter(event => event.sequence > 139 && event.audience.kind === "room" && event.sender.gameRole === "keeper") }, null, 2));
            let command: Record<string, unknown> | undefined;
            while (!command && Date.now() < deadline) {
              try {
                const commands = (await readFile(join(directory, "manual-commands.jsonl"), "utf8")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
                command = commands.find(item => typeof item.id === "string" && !applied.has(item.id));
              } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
              if (!command) await sleep(300);
            }
            if (!command) throw new Error("Registered 14 minute limit reached");
            const id = String(command.id) as ReturnType<Crypto["randomUUID"]>;
            if (!/^[0-9a-f-]{36}$/iu.test(id) || command.expectedSequence !== host.authorityWorld.lastSequence) throw new Error("Manual UUID or checkpoint mismatch");
            const basis = command.publicBasisEventIds;
            if (!Array.isArray(basis) || !basis.length || basis.some(id => !history.some(e => e.eventId === id && e.audience.kind === "room"))) throw new Error("Manual action lacks real public basis");
            const before = host.authorityWorld.lastSequence;
            if (command.kind === "roll") {
              if (command.checkRequestId) {
                const approved = host.authorityWorld.checkAuthorizations.get(String(command.checkRequestId));
                if (!approved || approved.resolvedByEventId) throw new Error("No pending real authorization");
                await host.rollDiceConfirmed({ expression: "1d100", reason: approved.note ?? "真实已批准检定", checkRequestId: approved.requestId,
                  target: approved.target, requiredDifficulty: approved.requiredDifficulty, bonusDice: approved.bonusDice, penaltyDice: approved.penaltyDice }, { kind: "room" }, id);
              } else await host.rollDiceConfirmed({ expression: String(command.expression), reason: String(command.reason), bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id);
            } else if (command.kind === "character") {
              const current = host.authorityWorld.latestCharacters.get(character.id)!;
              const next = { ...current, derived: { ...current.derived }, status: { ...current.status }, updatedAt: stamp() };
              if (command.sanity !== undefined) {
                if (!Number.isInteger(command.sanity) || command.sanity !== 59 - state.loss) throw new Error("SAN update disagrees with actual loss die");
                next.derived.sanity = Number(command.sanity);
              }
              if (command.temporaryInsanity !== undefined) {
                if (command.temporaryInsanity !== true || state.intSuccess !== true) throw new Error("Cannot register temporary insanity without actual successful INT");
                next.status.temporaryInsanity = true;
              }
              if (typeof command.appendPublicNote === "string") next.notes += "\n" + command.appendPublicNote;
              await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: next } }, id);
            } else if (command.kind === "finish") {
              const current = host.authorityWorld.latestCharacters.get(character.id)!;
              if (state.intSuccess !== true || !current.status.temporaryInsanity || !current.notes.trim()) throw new Error("Requested madness coverage has not been recorded in the room");
              state.status = "observed: actual INT success, temporary insanity and public effect registered";
              applied.add(id); await log("manual-actions", { ...command, at: stamp(), actualCharacter: current, operation: "read-only finish after coverage" });
              batch.selectedTrial = directory; batch.status = "coverage_observed"; break;
            } else throw new Error("Unknown manual command");
            applied.add(id); await checkpoint();
            await log("manual-actions", { ...command, at: stamp(), actor: host.localSeat, actualUiClicked: false,
              implementation: command.kind === "roll" ? "RoomSessionV2.rollDiceConfirmed" : "RoomSessionV2.submitConfirmed character.updated",
              committedEvents: (await events()).filter(e => e.sequence > before) });
            if (command.continueAfter !== false) { await engine.observe(); if (!engine.snapshot.pendingCount) await engine.continue(); await settle(); }
          }
        } catch (error) {
          state.status = "tool/model gap: " + (error instanceof Error ? error.message : String(error));
          batch.status = "gap_recorded"; throw error;
        } finally {
          state.finishedAt = stamp(); await checkpoint(); await save(); await appendFile(join(output, "screening.jsonl"), JSON.stringify(state) + "\n");
          engine?.dispose(); host.stop(); await saveBatch();
        }
        if (batch.status === "coverage_observed") break;
      }
      if (batch.status === "running") batch.status = "registered_limit_without_INT_success";
    } finally { batch.finishedAt = stamp(); await saveBatch(); }
  }, 900_000);
});
