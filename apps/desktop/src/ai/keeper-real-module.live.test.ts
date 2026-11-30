import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { deriveRoomWorldStateFromViewsV2, deriveRoomWorldStateV2, exportEventsV2ToHtml, exportEventsV2ToMarkdown, modulePackageSchema, projectRoomEventFromWorldV2, roomEventV2Schema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { soloKeeperTurnOutputSchema } from "./solo-keeper-contract";
import { TableAiEngine } from "./table-ai-engine";
import { buildTableInvestigatorContext, draftTableInvestigatorAction } from "./table-investigator-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

const root = resolve(import.meta.dirname, "../../../..");
const stamp = () => new Date().toISOString();
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe.skipIf(process.env.COC_KEEPER_CAMPAIGN !== "1")("真实模组共享房盲玩", () => {
  it("用公开现场驱动调查员，记录从开场到结局的真实事件及 KP 用量", async () => {
    const model = "gpt-6.2-sol";
    const pythonRoot = join(root, "services/module-parser");
    const providerSource = process.env.COC_QA_PROVIDER_SOURCE || join(pythonRoot, "src");
    const python = process.env.COC_QA_PYTHON || join(pythonRoot, ".venv-windows-f/Scripts/python.exe");
    const trial = process.env.COC_KEEPER_SCENE_TRIAL;
    if (trial && !["rebuild", "retrieval"].includes(trial)) throw new Error("未知实验分支");
    const fixtures = process.env.COC_KEEPER_FIXTURES || root;
    const file = join(fixtures, "local-modules/死去的房客-跑团辅助-待核对.cocmod");
    const bytes = await readFile(file);
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(bytes)["module.json"]!)));
    const sourceText = await readFile(join(fixtures, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const resumeId = process.env.COC_KEEPER_RESUME_RUN;
    const runId = resumeId || crypto.randomUUID();
    const correctedBranch = process.env.COC_KEEPER_CORRECTED_BRANCH === "1";
    const intentExample = process.env.COC_KEEPER_INTENT_EXAMPLE === "1";
    const activePlayer = process.env.COC_KEEPER_ACTIVE_PLAYER === "1";
    const oneShotPlayer = !!trial || process.env.COC_KEEPER_ONE_SHOT_PLAYER === "1";
    const pacedFollowup = !!trial && !!resumeId && process.env.COC_KEEPER_SCENE_FOLLOWUP === "1";
    const extendActiveScene = !!trial && !!resumeId && process.env.COC_KEEPER_SCENE_EXTEND === "1";
    const operatorWrap = !!trial && !!resumeId && process.env.COC_KEEPER_SCENE_OPERATOR_WRAP === "1";
    const actionLimit = operatorWrap ? 140 : pacedFollowup || extendActiveScene ? 120 : 70;
    const manualChannels = correctedBranch || oneShotPlayer;
    const playerGuidance = oneShotPlayer ? [
      "这是一次短团。我会依据已经公开的信息主动调查，并亲自处理或应对眼前的危险，不预知未发现的线索。",
      "我愿意独立作出靠近、取用、退避或求助等具体选择，不把自己的决定交给KP。",
      "如果我自己的行动目的已经达成，我会自然说明是否愿意在这里收束；若还有眼前要处理的事，就说明自己的下一步。",
    ] : activePlayer ? [
      "主动好奇，遇到未知会亲自观察和调查，而不只在原地反复询问。",
      "勇敢但会权衡风险；面对已知危险，独立决定靠近、尝试、求助或撤退，不等待KP替自己选。",
      "只依据本人实际可见的信息决定行动；若决定等待，明确等待到事情变化，不重复上一轮问题。",
    ] : [];
    if (pacedFollowup) playerGuidance.push(
      "我愿意把已经宣布的等待或例行交谈快进到下一个能察觉的变化。如果事情还在进行，我直接说愿意等到谁来、或等到什么事发生，推动这一桌继续。我只依据已经公开的现场，自主决定去留。",
      "暂停眼前这一幕和结束整次调查是两种选择。若我真愿在已经做到的事上结团，我会明确告诉主持人愿意进入这次冒险的尾声。",
    );
    const output = trial ? join(root, ".tmp/keeper-scene-trials", trial, runId)
      : join(root, "qa/keeper-real-module-20261128", correctedBranch ? "corrected-run" : intentExample ? "intent-checks" : "runs", runId);
    await mkdir(output, { recursive: true });
    const guidePaths = ["coc7-keeper-play/SKILL.md", "coc7-table-rules/SKILL.md", "coc7-table-rules/references/rules.md", "coc-room-keeper/SKILL.md"];
    const guideHashes = oneShotPlayer ? await Promise.all(guidePaths.map(async path => ({ path,
      sha256: hash(await readFile(join(providerSource, "coc_module_parser/skills", path))) }))) : undefined;
    if (oneShotPlayer) {
      if (!trial) expect(resumeId, "D必须从空房独立开局").toBeUndefined();
      expect(correctedBranch || intentExample || activePlayer, "D不能混用其他场次开关").toBe(false);
      if (!trial) expect(guideHashes!.at(-1)!.sha256).toBe("7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34");
    }
    const log = (name: string, entry: unknown) => appendFile(join(output, name + ".jsonl"), JSON.stringify(entry) + "\n");
    const previous = resumeId ? JSON.parse(await readFile(join(output, "run.json"), "utf8")) : undefined;
    if (operatorWrap && !(previous?.actions >= 120 && previous?.status === "interrupted")) {
      throw new Error("场外收桌补跑限于已有至少120次行动且保留了中断记录的现场");
    }
    const restoredEvents = resumeId ? roomEventV2Schema.array().parse((await readFile(join(output, "events.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line))) : [];
    if (previous) {
      if (trial) {
        expect(previous.trial).toBe(trial);
        expect(previous.guideHashes).toEqual(guideHashes);
        expect(previous.commit).toBe(process.env.COC_KEEPER_TRIAL_COMMIT);
      }
      expect(previous.moduleSha256).toBe(hash(bytes));
      expect(previous.sourceTextSha256).toBe(hash(sourceText));
      await writeFile(join(output, `before-resume-${Date.now()}.json`), JSON.stringify({ report: previous, eventsSha256: hash(await readFile(join(output, "events.jsonl"))), eventCount: restoredEvents.length }, null, 2));
    }
    const report = { runId, ...(trial ? { trial, commit: process.env.COC_KEEPER_TRIAL_COMMIT } : {}), scope: correctedBranch ? "selected checkpoint replay branch; not independent whole-module sample" : intentExample ? "generic player question" : oneShotPlayer ? "independent one-shot blind campaign from empty room" : "blind campaign", activePlayer, playerGuidance, providerSource,
      ...(oneShotPlayer ? { oneShotPlayer, guideHashes, preregisteredAt: previous?.preregisteredAt ?? stamp(), actionLimit,
        ...(extendActiveScene ? { extendedAfterActions: previous.extendedAfterActions ?? previous.actions } : {}),
        ...(pacedFollowup ? { followupFrom: previous.followupFrom ?? { sequence: previous.lastSequence, actions: previous.actions, previousError: previous.error,
          reason: "保留中断现场，仅给调查员增加通用的快进等待和区分暂停与结团偏好" } } : {}) } : {}), startedAt: previous?.startedAt ?? stamp(), model, module: module.metadata.title, moduleSha256: hash(bytes),
      sourceTextSha256: hash(sourceText), status: "running", actions: 0, lastSequence: 0, finishedAt: "", error: "" };
    if (previous) { report.actions = previous.actions; report.lastSequence = restoredEvents.at(-1)!.sequence; }
    const save = () => writeFile(join(output, "run.json"), JSON.stringify(report, null, 2));
    await save();
    console.info("Keeper campaign run:", runId, oneShotPlayer ? "one-shot-player" : activePlayer ? "active-player" : "default-player");
    const bridge: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const keeper = route === "keeper-turn";
      if (!keeper && route !== "npc-reply") throw new Error("Unexpected QA route");
      const env = { ...process.env, PYTHONPATH: providerSource, PYTHONUTF8: "1" };
      const childEnv: NodeJS.ProcessEnv = env;
      delete childEnv.COC_ROOM_KEEPER_METRICS_DIR;
      if (keeper) childEnv.COC_ROOM_KEEPER_METRICS_DIR = output;
      const request = keeper ? { ...payload, action: "generate_keeper_turn" } : {
        id: payload.id, action: "generate_npc_reply", model: payload.model, provider: payload.provider,
        npc_card: activePlayer || oneShotPlayer ? { ...(payload.npcCard as Record<string, unknown>), traits: playerGuidance.slice(0, 2), motivations: playerGuidance.slice(2) } : payload.npcCard,
        pins: payload.pins, messages: payload.messages,
      };
      const input = JSON.stringify(request);
      const began = Date.now();
      if (!keeper) {
        // Preserve exactly what the investigator was allowed to read, before it answers.
        expect(input).not.toContain("originalSourceText");
        expect(input).not.toContain("keeperNotes");
        await log("investigator-inputs", { id: payload.id, request });
      }
      // Persist only transport identity before spawn, so interrupted calls remain auditable.
      await log("provider-starts", { route, id: payload.id, at: stamp() });
      const raw = await new Promise<string>((ok, fail) => {
        const proc = spawn(python, ["-m", "coc_module_parser"], { cwd: pythonRoot, env: childEnv, signal, windowsHide: true });
        let stdout = "", stderr = "";
        proc.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
        proc.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
        proc.on("error", fail);
        proc.on("close", code => code === 0 ? ok(stdout) : fail(new Error("Sidecar " + code + " " + stderr.slice(-350))));
        proc.stdin.on("error", fail);
        proc.stdin.end(input + "\n", "utf8");
      });
      const messages = raw.trim().split(/\r?\n/).map(line => JSON.parse(line));
      const terminal = messages.at(-1);
      await log("provider", { route, id: payload.id, at: stamp(), elapsedMs: Date.now() - began,
        inputBytes: Buffer.byteLength(input), terminal: terminal?.type, error: terminal?.error, turn: keeper ? terminal?.result?.turn : undefined });
      return messages;
    };
    const repo = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: restoredEvents[0]?.roomId ?? crypto.randomUUID(), name: "死去的房客·实跑" };
    if (resumeId) {
      await repo.saveRoom(room);
      for (const event of restoredEvents) await repo.saveAuthorityEventV2(event);
    }
    const host = new RoomSessionV2({ room, repository: repo, displayName: "调查员", transport: {
      start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false,
    } });
    const events = () => repo.listAuthorityEventsV2(room.id);
    const journalKey = 'tableAi.v1.' + room.id + '.' + module.moduleId + '.' + module.revision;
    const checkpoint = async () => {
      const fresh = (await events()).filter(event => event.sequence > report.lastSequence);
      for (const event of fresh) await log("events", event);
      report.lastSequence = fresh.at(-1)?.sequence ?? report.lastSequence;
      if (trial) {
        const journal = await repo.getSetting(journalKey);
        if (journal) await writeFile(join(output, "keeper-journal.json"), journal);
      }
      await save();
    };
    let engine: TableAiEngine | undefined;
    try {
      await host.start();
      if (!resumeId) {
      await host.initializeSharedTable();
      await host.selectGameRole("keeper");
      await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" },
        payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
      const kpSeat = await host.createEmptyTableSeat("AI KP");
      await host.assignAiSeat(kpSeat, "keeper", "AI KP");
      await host.selectGameRole("investigator");
      const actor = host.localSeat;
      const tableSeat = [...host.authorityWorld.tableSeats.values()].find(s => s.occupantSeatId === actor.seatId)!;
      const character = { ...miniInvestigator, name: "林默", playerName: "调查员", ownerPeerId: actor.seatId,
        residence: "普罗维登斯", birthplace: "波士顿", skills: [...miniInvestigator.skills,
          ...([["聆听", 45], ["说服", 50], ["心理学", 45], ["急救", 35], ["闪避", 30], ["斗殴", 30],
            ["锁匠", 1], ["医学", 1], ["神秘学", 5], ["潜行", 20], ["射击（手枪）", 20]] as const)
            .map(([name, value], index) => ({ id: "reporter-" + index, name, baseValue: value, value, checked: false }))] };
      await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" },
        payload: { tableSeatId: tableSeat.tableSeatId, character } });
      }
      const actor = host.localSeat;
      const character = host.authorityWorld.latestCharacters.get("character-reporter")!;
      expect(character).toBeTruthy();
      if (resumeId) {
        expect(await events()).toEqual(restoredEvents);
        if (trial) {
          let journal = await readFile(join(output, "keeper-journal.json"), "utf8").catch(error => {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return undefined;
          });
          // Older trial checkpoints saved events but lacked the engine journal. Only
          // reconstruct an idle boundary if a player generation failed before acting.
          if (!journal) {
            const lastCall = JSON.parse((await readFile(join(output, "provider.jsonl"), "utf8")).trim().split(/\r?\n/).at(-1)!);
            expect([lastCall.route, lastCall.terminal, lastCall.error?.retryable]).toEqual(["npc-reply", "error", true]);
            expect(restoredEvents.at(-1)!.sender.gameRole).toBe("keeper");
            journal = JSON.stringify({ version: 1, paused: false, watermark: report.lastSequence, turns: [], completed: false });
          }
          await repo.setSetting(journalKey, journal);
        }
        await log("resumptions", { at: stamp(), roomId: room.id, restoredThroughSequence: report.lastSequence, restoredEvents: restoredEvents.length, prefixExact: true });
      }
      let replayUsed = correctedBranch && restoredEvents.at(-1)!.sequence > 130;
      if (correctedBranch && restoredEvents.at(-1)!.sequence === 130) {
        // Restore an empty journal just before the selected real player event.
        // Engine.start scans #130 and schedules its ordinary event-triggered turn.
        await repo.setSetting(`tableAi.v1.${room.id}.${module.moduleId}.${module.revision}`,
          JSON.stringify({ version: 1, paused: false, watermark: 129, turns: [], completed: false }));
      }
      engine = new TableAiEngine({ host, repository: repo, module, sourceText, provider: "codex", model,
        runKeeper: async (req, signal) => {
          if (correctedBranch && !replayUsed && process.env.COC_KEEPER_REPLAY_RESULT) {
            expect(req.context.world.lastSequence).toBe(130);
            const replayPath = process.env.COC_KEEPER_REPLAY_RESULT;
            const replay = JSON.parse(await readFile(replayPath, "utf8"));
            expect(replay.skillSha256).toBe("7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34");
            expect(req.context.trigger.id).toBe(replay.triggerId);
            const result = soloKeeperTurnOutputSchema.parse(replay.after);
            replayUsed = true;
            await log("reused-provider-turn", { at: stamp(), requestId: req.requestId, source: replayPath,
              originalModelRequestId: replay.newRequest, skillSha256: replay.skillSha256, triggerId: replay.triggerId,
              modelCallAlreadyCounted: true, runtimeCommitPending: true });
            return result;
          }
          if (trial) await log("keeper-context-sizes", { id: req.requestId, sequence: req.context.world.lastSequence,
            bytes: Object.fromEntries(Object.entries(req.context).map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value) ?? "")])) });
          return draftSoloKeeperTurn(req, signal, { native: false, runWeb: bridge });
        } });
      const settle = async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const deadline = Date.now() + 360_000;
          while (engine!.snapshot.pendingCount && !["error", "completed"].includes(engine!.snapshot.status) && Date.now() < deadline) await sleep(180);
          await checkpoint();
          if (["idle", "completed"].includes(engine!.snapshot.status) && !engine!.snapshot.pendingCount) return;
          await log("interruptions", { at: stamp(), ...engine!.snapshot });
          if (engine!.snapshot.status !== "error" || attempt === 2) throw new Error(engine!.snapshot.error || "KP wait expired");
          await engine!.continue();
        }
      };
      // On resume, start after any operator-provided response is committed, so
      // an obsolete player message cannot schedule an extra pending KP turn.
      const appliedManual = new Set<string>();
      let lastManualAnchor = 0;
      const keeperContinueRequest = /(?:点击|點擊|点|點|按)[^。！？\n]{0,12}(?:继续|繼續)/u;
      const publicKeeperText = (event: typeof restoredEvents[number] | undefined): string =>
        event?.type === "chat.message" ? event.payload.message
          : manualChannels && event?.type === "table.action" && event.payload.action.kind === "story.incident" ? event.payload.action.text
          : manualChannels && event?.type === "check.outcome.described" ? event.payload.text
          : manualChannels && event?.type === "check.closed" ? event.payload.note ?? ""
          : "";
      try { for (const line of (await readFile(join(output, "manual-actions.jsonl"), "utf8")).trim().split(/\r?\n/)) { if (line) { const entry = JSON.parse(line); appliedManual.add(entry.id); lastManualAnchor = Math.max(lastManualAnchor, restoredEvents.find(event => event.eventId === entry.requestEventId)?.sequence ?? 0); } } } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const performManual = async (): Promise<boolean> => {
        let commands: Record<string, unknown>[] = [];
        try { commands = (await readFile(join(output, "manual-commands.jsonl"), "utf8")).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        const command = commands.find(item => typeof item.id === "string" && !appliedManual.has(item.id));
        if (!command) return false;
        const history = await events();
        if ((correctedBranch || operatorWrap) && command.kind === "player-wrapup") {
          if (!/^[0-9a-f-]{36}$/iu.test(String(command.id))) throw new Error("收桌意愿需要独立UUID");
          if (actor.gameRole !== "investigator" || command.expectedSequence !== host.authorityWorld.lastSequence) throw new Error("收桌发言的调查员身份或现场阶段已变化");
          const message = String(command.message ?? "");
          if (!message.trim() || message.length > 2000) throw new Error("收桌意愿发言无效");
          if (operatorWrap && !/场外|場外/u.test(message)) throw new Error("补跑发言须从玩家视角标明场外介入");
          const basis = command.publicBasisEventIds;
          if (!Array.isArray(basis) || !basis.length || basis.some(id => !history.some(event => event.eventId === id && event.audience.kind === "room"))) throw new Error("收桌发言缺少已经公开的现场依据");
          const endingBefore = history.some(event => event.type === "table.action" && event.payload.action.kind === "story.ending");
          if (endingBefore) throw new Error("已经存在结局，不再补发收桌意愿");
          const before = host.authorityWorld.lastSequence;
          const id = String(command.id) as ReturnType<Crypto["randomUUID"]>;
          await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } }, id);
          appliedManual.add(id);
          await checkpoint();
          await log("manual-actions", { ...command, at: stamp(), actor: actor.seatId, actualGameRole: actor.gameRole,
            operatorIntervention: true, realPlayerWrapupIntent: true, endingBeforeIntent: false, directEndingWritten: false,
            naturalNewPlayerActionsBeforeIntent: report.actions, implementation: "RoomSessionV2.submitConfirmed chat.message",
            actualUiClicked: false, fromSequence: before, committedEvents: (await events()).filter(event => event.sequence > before) });
          return true;
        }
        const anchor = history.find(event => event.eventId === command.requestEventId);
        if (!anchor || anchor.audience.kind !== "room" || !publicKeeperText(anchor) || anchor.sender.gameRole !== "keeper") throw new Error("人工操作必须关联真实公开 KP 请求");
        const anchorText = publicKeeperText(anchor);
        if (!/^[0-9a-f-]{36}$/iu.test(String(command.id))) throw new Error("人工指令需要独立UUID");
        const id = String(command.id) as ReturnType<Crypto["randomUUID"]>;
        if (history.some(event => event.causedByCommandId === id)) {
          appliedManual.add(id); lastManualAnchor = anchor.sequence;
          await log("manual-actions", { ...command, status: "already-committed", at: stamp() }); return true;
        }
        if (command.expectedSequence !== host.authorityWorld.lastSequence) throw new Error("人工操作的现场阶段已变化，拒绝旧指令");
        const before = host.authorityWorld.lastSequence;
        if (command.kind === "roll") {
          const expression = String(command.expression);
          if (!anchorText.toLowerCase().replace(/\s/g, "").includes(expression.toLowerCase().replace(/\s/g, ""))) throw new Error("公开请求未要求这颗人工骰");
          await host.rollDiceConfirmed({ expression, reason: `人工响应公开KP请求 ${anchor.eventId}`, bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id);
        } else if (command.kind === "character") {
          const current = host.authorityWorld.latestCharacters.get(character.id)!;
          const field = String(command.field);
          if (!["sanity", "hitPoints"].includes(field) || !Number.isInteger(command.before) || !Number.isInteger(command.after)) throw new Error("人工改卡字段或数值无效");
          if (current.derived[field as "sanity" | "hitPoints"] !== command.before) throw new Error("角色值已变化，拒绝重复扣点");
          await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, derived: { ...current.derived, [field]: command.after }, updatedAt: stamp() } } }, id);
        } else if (command.kind === "skill") {
          const current = host.authorityWorld.latestCharacters.get(character.id)!;
          const skill = current.skills.find(entry => entry.name === command.skill);
          if (!skill || skill.value !== command.before || !Number.isInteger(command.after) || Number(command.after) < 0 || Number(command.after) > 100) throw new Error("技能当前值或人工改动无效");
          if (!anchorText.includes(skill.name)) throw new Error("公开请求没有要求修改此技能");
          await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, skills: current.skills.map(entry => entry.id === skill.id ? { ...entry, value: Number(command.after) } : entry), updatedAt: stamp() } } }, id);
        } else if (oneShotPlayer && command.kind === "status") {
          const current = host.authorityWorld.latestCharacters.get(character.id)!;
          const field = String(command.field) as keyof typeof current.status;
          if (!["temporaryInsanity", "indefiniteInsanity", "majorWound", "dying", "unconscious"].includes(field)
            || typeof command.before !== "boolean" || typeof command.after !== "boolean" || current.status[field] !== command.before) throw new Error("角色状态已变化或人工指令无效");
          await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...current, status: { ...current.status, [field]: command.after }, updatedAt: stamp() } } }, id);
        } else if (oneShotPlayer && command.kind === "continue") {
          if (!keeperContinueRequest.test(anchorText) || !host.authorityWorld.tableStory.facts.size) throw new Error("继续必须响应KP公开提示且已有真实事实");
          await engine!.continue();
        } else throw new Error("未知人工操作");
        appliedManual.add(id); lastManualAnchor = anchor.sequence;
        await checkpoint();
        await log("manual-actions", { ...command, at: stamp(), actor: actor.seatId, implementation: command.kind === "roll" ? "RoomSessionV2.rollDiceConfirmed" : command.kind === "continue" ? "TableAiEngine.continue (same handler as host Continue button)" : "RoomSessionV2.submitConfirmed character.updated", actualUiClicked: false, fromSequence: before, committedEvents: (await events()).filter(event => event.sequence > before) });
        return true;
      };
      if (resumeId) while (await performManual()) { /* Apply queued, stage-checked manual responses before resuming KP. */ }
      await engine.start();
      await settle();
      if (correctedBranch && restoredEvents.at(-1)!.sequence === 130 && replayUsed) {
        await log("reused-provider-commit", { at: stamp(), runtimeValidatedAndCommitted: true,
          modelCallRepeated: false, newEvents: (await events()).filter(event => event.sequence > 130) });
      }
      if (intentExample) {
        const message = "我想看看这里面，可以过个检定吗？";
        await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
        report.actions++;
        await checkpoint();
        const baseline = report.lastSequence;
        await engine.observe();
        await settle();
        expect((await events()).some(event => event.sequence > baseline && event.sender.gameRole === "keeper")).toBe(true);
        report.status = "answered";
        return;
      }
      for (; report.actions < actionLimit && engine.snapshot.status !== "completed";) {
        if (manualChannels) {
          let applied = false;
          while (await performManual()) applied = true;
          if (applied) { await engine.observe(); await settle(); }
        }
        const projected = host.projectForSeat(actor.seatId);
        const visible = projected.views.flatMap(view => view.view === "full" ? [view.event] : []);
        const auth = [...projected.world.checkAuthorizations.values()].find(a => !a.resolvedByEventId && a.requesterSeatId === actor.seatId);
        if (auth) {
          const reason = projected.world.checkRequests.get(auth.requestId)?.reason ?? "已批准检定";
          await host.rollDiceConfirmed({ expression: "1d100", reason: reason.slice(0, 500), checkRequestId: auth.requestId,
            target: auth.target, requiredDifficulty: auth.requiredDifficulty, bonusDice: auth.bonusDice, penaltyDice: auth.penaltyDice });
        } else {
          const manualRequest = correctedBranch || trial ? /(?:请|請|等待|还等|還等|待结算|待結算|人工|手动|手動|登記|登记)/u
            : /(?:请|等待|还等|待结算|人工|手动)/u;
          const manualEffect = correctedBranch || trial ? /(?:1?\s*[dD]\s*(?:[3468]|10|20)|人工[登記记]|手[动動].*(?:SAN|HP|心智|理智|生命|幸运|幸運)|(?:SAN|HP|心智|理智|生命).{0,50}(?:改[为為]|扣|调[整为]|調[整為]|降[到至]|恢复|恢復|→))/u
            : /(?:1\s*[dD]\s*(?:[3468]|10|20)|人工登记|手动.*(?:SAN|HP|心智|幸运))/u;
          const keeperSpeech = [...visible].reverse().find(event => event.sender.gameRole === "keeper"
            && (manualChannels ? event.sequence > lastManualAnchor && (manualRequest.test(publicKeeperText(event)) && manualEffect.test(publicKeeperText(event))
              || oneShotPlayer && keeperContinueRequest.test(publicKeeperText(event)) && host.authorityWorld.tableStory.facts.size > 0) : event.type === "chat.message"));
          const keeperRequestText = publicKeeperText(keeperSpeech);
          const needsManual = (activePlayer || manualChannels) && keeperSpeech && keeperSpeech.sequence > lastManualAnchor
            && (manualRequest.test(keeperRequestText) && manualEffect.test(keeperRequestText)
              || oneShotPlayer && keeperContinueRequest.test(keeperRequestText) && host.authorityWorld.tableStory.facts.size > 0);
          if (needsManual) {
            await writeFile(join(output, "manual-state.json"), JSON.stringify({ status: "waiting", expectedSequence: host.authorityWorld.lastSequence, requestEventId: keeperSpeech.eventId, requestSequence: keeperSpeech.sequence, publicRequest: keeperRequestText }, null, 2));
            while (!(await performManual())) await sleep(750);
            while (await performManual()) { /* A public request may require more than one explicit card entry. */ }
            await writeFile(join(output, "manual-state.json"), JSON.stringify({ status: "applied", at: stamp(), lastSequence: host.authorityWorld.lastSequence }, null, 2));
            await engine.observe(); await settle(); continue;
          }
          const currentCharacter = projected.world.latestCharacters.get(character.id)!;
          const context = buildTableInvestigatorContext(projected.world, visible, actor, currentCharacter);
          const askInvestigator = () => draftTableInvestigatorAction({ requestId: crypto.randomUUID(), provider: "codex", model, context },
            AbortSignal.timeout(300_000), { native: false, runWeb: bridge });
          const message = await askInvestigator().catch(async error => {
            if (!trial) throw error;
            const call = JSON.parse((await readFile(join(output, "provider.jsonl"), "utf8")).trim().split(/\r?\n/).at(-1)!);
            if (call.route !== "npc-reply" || call.error?.retryable !== true) throw error;
            await log("investigator-retries", { at: stamp(), previousRequestId: call.id, sequence: report.lastSequence, reason: call.error.code });
            return askInvestigator();
          });
          await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
        }
        report.actions++;
        await checkpoint();
        await engine.observe();
        await settle();
      }
      const ending = (await events()).find(event => event.type === "table.action" && event.payload.action.kind === "story.ending");
      expect(ending, "该路线到达行动上限时仍无真实结局事件").toBeTruthy();
      report.status = "ended";
    } catch (err) {
      report.status = "interrupted";
      report.error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      try {
        report.finishedAt = stamp();
        await checkpoint();
        if (trial && host.localSeat) {
          const seat = host.localSeat;
          const views = host.projectForSeat(seat.seatId).views;
          const options = { roomId: room.id, roomName: room.name, seatName: seat.displayName, seatId: seat.seatId,
            title: "《死去的房客》· " + (trial === "rebuild" ? "地点重建桌" : "原文检索桌"), generatedAt: report.finishedAt };
          await writeFile(join(output, "调查员回放.html"), exportEventsV2ToHtml(views, options));
          await writeFile(join(output, "调查员回放.md"), exportEventsV2ToMarkdown(views, options));
        }
      } finally {
        engine?.dispose();
        host.stop();
      }
    }
  }, 10_800_000);
});

describe.skipIf(!process.env.COC_KEEPER_AUDIT_RUN)("盲玩席位回放", () => {
  it("逐次核对调查员发言前的模型输入与该席当时可见的房间记录", async () => {
    const directory = resolve(process.env.COC_KEEPER_AUDIT_RUN!);
    const lines = async (file: string) => (await readFile(join(directory, file), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
    const events = roomEventV2Schema.array().parse(await lines("events.jsonl"));
    const allInputs = await lines("investigator-inputs.jsonl");
    const terminals = await lines("provider.jsonl");
    const answered = new Set(terminals.filter(call => call.route === "npc-reply" && call.terminal === "result").map(call => call.id));
    const inputs = allInputs.filter(input => answered.has(input.id));
    const provenance = await readFile(join(directory, "branch-provenance.json"), "utf8").then(raw => JSON.parse(raw)).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    const inheritedThrough = provenance?.restoredEventRange?.[1] ?? 0;
    const manual = await lines("manual-actions.jsonl").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const operatorChat = manual.filter(action => action.operatorIntervention === true).map(action => {
      const message = events.find(event => event.causedByCommandId === action.id && event.type === "chat.message");
      expect(message?.type).toBe("chat.message");
      if (message?.type !== "chat.message") throw new Error("场外发言缺少对应房间事件");
      expect(message.sender.gameRole).toBe("investigator");
      expect(message.payload.message).toMatch(/场外|場外/);
      return { sequence: message.sequence, commandId: action.id, text: message.payload.message };
    });
    const manuallySpoken = new Set(operatorChat.map(row => row.sequence));
    const replies = events.filter(event => event.sequence > inheritedThrough && event.type === "chat.message"
      && event.sender.gameRole === "investigator" && !manuallySpoken.has(event.sequence));
    expect(inputs.length).toBeGreaterThan(0);
    expect(replies).toHaveLength(inputs.length);
    const checkInput = (request: typeof inputs[number]["request"], through: number, actor: typeof events[number]["sender"]) => {
      const before = events.filter(event => event.sequence <= through);
      const authority = deriveRoomWorldStateV2(before);
      const views = before.map(event => projectRoomEventFromWorldV2(authority, event, actor));
      const world = deriveRoomWorldStateFromViewsV2(views);
      const visible = views.flatMap(view => view.view === "full" ? [view.event] : []);
      const tableSeat = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === actor.seatId)!;
      const expected = buildTableInvestigatorContext(world, visible, actor, world.latestCharacters.get(tableSeat.characterId!)!);
      expect(request.pins).toHaveLength(1);
      expect(JSON.parse(request.pins[0].content)).toEqual(JSON.parse(JSON.stringify(expected)));
      expect(request.messages).toHaveLength(1);
      expect(Object.keys(request).sort()).toEqual(["action", "id", "messages", "model", "npc_card", "pins", "provider"]);
    };
    const matched = replies.map((speech, i) => {
      checkInput(inputs[i].request, speech.sequence - 1, speech.sender);
      return { playerEvent: speech.sequence, previousEvent: speech.sequence - 1, investigatorRequest: inputs[i].id };
    });
    const unpublished = [];
    for (const input of allInputs.filter(entry => !answered.has(entry.id))) {
      const begin = (await lines("provider-starts.jsonl")).find(call => call.route === "npc-reply" && call.id === input.id);
      expect(begin, "缺少未发表请求的起始记录").toBeTruthy();
      const previous = events.filter(event => Date.parse(event.occurredAt) <= Date.parse(begin.at)).at(-1)!;
      const investigator = replies[0]!.sender;
      checkInput(input.request, previous.sequence, investigator);
      unpublished.push({ investigatorRequest: input.id, previousEvent: previous.sequence });
    }
    await writeFile(join(directory, "visibility-audit.json"), JSON.stringify({ inheritedThrough, matched, unpublished, operatorChat,
      playerInputs: allInputs.length, publishedPlayerInputs: inputs.length }, null, 2));
  });
});
