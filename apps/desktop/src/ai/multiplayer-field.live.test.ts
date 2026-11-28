import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportEventsV2ToHtml, exportEventsV2ToMarkdown, modulePackageSchema, roomEventV2Schema, type RoomEventV2 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { TableAiEngine } from "./table-ai-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { draftTableInvestigatorAction } from "./table-investigator-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

const root = resolve(import.meta.dirname, "../../../..");
const stamp = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const json = (value: unknown) => JSON.stringify(value, (_key, item) => item instanceof Map ? [...item] : item, 2);

/** Opt-in, one authority, live providers, a manually operated human investigator.
 * The control file only accepts attempted player actions; it never accepts AI
 * replies, dice results, secrets, or ending events. Publicly requested manual
 * dice/card steps use the ordinary room API and are logged as interventions. */
describe.skipIf(process.env.COC_MULTIPLAYER_FIELD_LIVE !== "1")("multiplayer field campaign", () => {
  it("plays the same three-investigator table from opening through its actual ending", async () => {
    const origin = process.env.COC_FIELD_ORIGIN ?? "http://127.0.0.1:19854";
    const runId = process.env.COC_FIELD_RUN_ID ?? crypto.randomUUID();
    const privateDir = join(root, ".tmp/coop-field", runId);
    const publicDir = join(root, "qa/multiplayer-field-20261128/run", runId);
    await mkdir(join(privateDir, "raw"), { recursive: true }); await mkdir(publicDir, { recursive: true });
    const privateLog = (file: string, value: unknown) => appendFile(join(privateDir, file + ".jsonl"), JSON.stringify(value) + "\n");
    const publicLog = (file: string, value: unknown) => appendFile(join(publicDir, file + ".jsonl"), JSON.stringify(value) + "\n");
    const bytes = await readFile(process.env.COC_FIELD_MODULE ?? join(root, "local-modules/死去的房客-跑团辅助-待核对.cocmod"));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(bytes)["module.json"]!)));
    const sourceText = await readFile(join(root, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const restoring = process.env.COC_FIELD_RESUME === "1";
    const statePath = join(privateDir, "state.json");
    const previous = restoring ? JSON.parse(await readFile(statePath, "utf8")) : undefined;
    let round = previous?.round ?? 0;
    let lastControlId = previous?.lastControlId ?? "";
    let callCount = previous?.callCount ?? 0;
    const room = previous?.room ?? { ...miniRoomRecord("host"), id: crypto.randomUUID(), name: "死去的房客·三调查员现场试跑" };
    const settingPath = join(privateDir, "settings.json");
    const settings: Record<string, string> = restoring ? JSON.parse(await readFile(settingPath, "utf8").catch(cause => { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "{}"; throw cause; })) : {};
    if (!restoring) await writeFile(settingPath, json(settings));
    class DurableRepository extends MemoryRepository {
      async saveAuthorityEventV2(event: RoomEventV2): Promise<boolean> {
        const inserted = await super.saveAuthorityEventV2(event);
        if (inserted && !loading) await privateLog("authority-events", event);
        return inserted;
      }
      async setSetting(key: string, value: string): Promise<void> {
        await super.setSetting(key, value); settings[key] = value;
        if (!loading) await writeFile(settingPath, json(settings));
      }
    }
    let loading = true;
    const repository = new DurableRepository();
    await repository.saveRoom(room);
    if (restoring) {
      for (const event of roomEventV2Schema.array().parse((await readFile(join(privateDir, "authority-events.jsonl"), "utf8")).trim().split(/\r?\n/u).map(line => JSON.parse(line)))) await repository.saveAuthorityEventV2(event);
      for (const [key, value] of Object.entries(settings)) await repository.setSetting(key, value);
    }
    loading = false;
    const host = new RoomSessionV2({ room, repository, displayName: "周文（真人脚本席）", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
    let engine: TableAiEngine | undefined;
    let status = "preparing";
    let roundStartedAt = previous?.roundStartedAt ?? stamp();
    let lastPublicSequence = previous?.lastPublicSequence ?? 0;
    let lastExportSequence = -1;
    const save = async () => {
      await writeFile(statePath, json({ runId, room, round, roundStartedAt, lastControlId, callCount, lastPublicSequence, status, snapshot: engine?.snapshot, at: stamp() }));
      await writeFile(join(publicDir, "status.json"), json({ runId, roomId: room.id, round, callCount, status, snapshot: engine?.snapshot, at: stamp(), scope: "in-process authority and actual localhost provider routes; not browser UI, network or human usability acceptance" }));
    };
    const checkpoint = async () => {
      const events = await repository.listAuthorityEventsV2(room.id);
      if ((events.at(-1)?.sequence ?? 0) === lastExportSequence) { await save(); return; }
      lastExportSequence = events.at(-1)?.sequence ?? 0;
      const human = host.projectForSeat(host.localSeat.seatId);
      const visible = human.views.flatMap(view => view.view === "full" ? [view.event] : []);
      for (const event of visible.filter(event => event.sequence > lastPublicSequence)) await publicLog("human-visible-events", event);
      lastPublicSequence = events.at(-1)?.sequence ?? lastPublicSequence;
      await writeFile(join(publicDir, "human-visible-events.json"), json(visible));
      await writeFile(join(publicDir, "回放.html"), exportEventsV2ToHtml(human.views, { roomName: room.name, seatName: "周文（真人脚本席）", seatId: host.localSeat.seatId }));
      await writeFile(join(publicDir, "回放.md"), exportEventsV2ToMarkdown(human.views, { roomName: room.name, seatName: "周文（真人脚本席）", seatId: host.localSeat.seatId }));
      const publicMessages = visible.filter(event => event.type === "chat.message").map(event => ({ sequence: event.sequence, speaker: event.sender.displayName, text: event.type === "chat.message" ? event.payload.message : "" }));
      await writeFile(join(publicDir, "human-messages.json"), json(publicMessages));
      // Per-seat views and raw contexts remain in the private working directory.
      for (const seat of host.authorityWorld.tableSeats.values()) if (seat.occupantSeatId) {
        const projected = host.projectForSeat(seat.occupantSeatId);
        await writeFile(join(privateDir, `seat-${seat.tableSeatId}.json`), json({ seat, views: projected.views, world: projected.world }));
        const html = exportEventsV2ToHtml(projected.views, { roomName: room.name, seatName: seat.name, seatId: seat.occupantSeatId });
        await writeFile(join(privateDir, `seat-${seat.tableSeatId}.html`), html);
        if (seat.gameRole === "investigator" && seat.occupantKind === "ai") {
          await writeFile(join(publicDir, `${seat.name}-席位回放.html`), html);
          await writeFile(join(publicDir, `${seat.name}-席位事件.json`), json(projected.views));
        }
      }
      await save();
    };
    const bridge = process.env.COC_FIELD_SETUP_ONLY === "1" ? undefined : await createLiveRoomWebBridge(origin);
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const context = route === "keeper-turn" ? JSON.parse(String(payload.context)) : JSON.parse(String((payload.pins as { content: string }[])[0]!.content));
      const identity = route === "keeper-turn" ? context.tableRole : context.actor;
      const requestId = String(payload.id), startedAt = stamp(), began = Date.now();
      callCount++;
      const agentIdentity = context.identity ?? (context.tableRole?.agentId ? { roomId: context.tableRole.roomId, seatId: context.tableRole.seatId, tableSeatId: context.tableRole.tableSeatId, assignmentId: context.tableRole.assignmentId, agentId: context.tableRole.agentId } : undefined);
      const base = { requestId, callIndex: callCount, route, round, seatId: identity?.seatId, seatName: identity?.displayName ?? identity?.name, agentIdentity, startedAt };
      const rawName = `${requestId}-${callCount}`;
      await save();
      await privateLog("routes", { phase: "start", ...base }); await publicLog("routes", { phase: "start", ...base });
      await writeFile(join(privateDir, "raw", `${rawName}-request.json`), json({ ...base, payload }));
      try {
        const raw = await bridge!(route, payload, signal);
        await writeFile(join(privateDir, "raw", `${rawName}-response.json`), json(raw));
        const result = { phase: "end", ...base, endedAt: stamp(), durationMs: Date.now() - began, terminalType: (raw as { type: string }[]).at(-1)?.type };
        await privateLog("routes", result); await publicLog("routes", result);
        return raw;
      } catch (cause) {
        const result = { phase: "end", ...base, endedAt: stamp(), durationMs: Date.now() - began, error: cause instanceof Error ? cause.message : String(cause) };
        await privateLog("routes", result); await publicLog("routes", result); throw cause;
      }
    };
    try {
      await host.start();
      if (!restoring) {
        await host.initializeSharedTable(); await host.selectGameRole("keeper");
        await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
        const keeper = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeper, "keeper", "AI KP");
        for (const [index, name, occupation, trait, skills] of [
          [0, "林默", "调查记者", "主动好奇，愿意独自查证可见线索；对风险较乐观，喜欢先找证据再判断。", [["侦查", 65], ["话术", 65], ["心理学", 55], ["图书馆使用", 60], ["聆听", 50], ["斗殴", 40], ["闪避", 35]]],
          [1, "陈雨", "医生", "谨慎，优先救护和保护同伴；遇见危险会提出退路和不同意见，但由本人决定行动。", [["医学", 70], ["急救", 75], ["侦查", 45], ["心理学", 55], ["聆听", 50], ["斗殴", 45], ["闪避", 40]]],
        ] as const) {
          const tableSeatId = await host.createEmptyTableSeat(name); await host.assignAiSeat(tableSeatId, "investigator", name);
          const actor = host.getAiSeat(tableSeatId)!;
          const character = { ...miniInvestigator, id: `field-ai-${index}`, name, playerName: name, occupation, ownerPeerId: actor.seatId, residence: "普罗维登斯", birthplace: "波士顿", background: { ...miniInvestigator.background, traits: trait }, skills: skills.map(([name, value], i) => ({ id: `field-${index}-${i}`, name, baseValue: value, value, checked: false })) };
          await host.submitAsAiSeat(tableSeatId, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character } });
          await host.submitConfirmed({ type: "chat.message", audience: { kind: "seats", seatIds: [actor.seatId] }, payload: { message: `本人角色设定：${name}，${occupation}。${trait} 这只是本席的性格和行动偏好，不是场景事实。`, format: "plain" } });
        }
        await host.selectGameRole("investigator");
        const humanSeat = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === host.localSeat.seatId)!;
        const skills = [["侦查", 60], ["聆听", 50], ["说服", 60], ["心理学", 50], ["急救", 40], ["斗殴", 55], ["闪避", 40], ["射击（手枪）", 30]] as const;
        await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: humanSeat.tableSeatId, character: { ...miniInvestigator, id: "field-human", name: "周文", occupation: "私家侦探", ownerPeerId: host.localSeat.seatId, residence: "普罗维登斯", birthplace: "波士顿", skills: skills.map(([name, value], i) => ({ id: `human-${i}`, name, baseValue: value, value, checked: false })) } } });
        await writeFile(join(publicDir, "setup.json"), json({ runId, roomId: room.id, startedAt: stamp(), module: { title: module.metadata.title, moduleId: module.moduleId, revision: module.revision, sha256: createHash("sha256").update(bytes).digest("hex") }, sourceBasis: "官方多人扩充版原文允许最多六名玩家；本桌三名调查员。", seats: ["周文：真人脚本选择", "林默：AI 调查记者，主动寻证", "陈雨：AI 医生，谨慎救护", "AI KP"], observationSetup: ["拟观测分头调查时是否按席位隔离与广播；不预设模组秘密", "拟观测基于公开风险的意见分歧", "自然遭遇危险时争取两位队友各自行使行动机会；不改骰、不预写回应"], origin, model: process.env.COC_FIELD_MODEL ?? "gpt-6.2-sol", humanOperation: "operator reads only human-visible exports and writes control.json attempted actions with visible event basis" }));
      }
      await checkpoint();
      if (process.env.COC_FIELD_SETUP_ONLY === "1") { status = "setup-only-no-provider-calls"; await checkpoint(); return; }
      engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: process.env.COC_FIELD_MODEL ?? "gpt-6.2-sol",
        runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb }),
        runInvestigator: async (request, signal) => { await writeFile(join(privateDir, "raw", `${request.requestId}-seat-context.json`), json(request)); return draftTableInvestigatorAction(request, signal, { native: false, runWeb }); } });
      if (previous?.status === "setup-only-no-provider-calls" || !restoring) roundStartedAt = stamp();
      status = "running"; await publicLog("rounds", { phase: "start", round, at: roundStartedAt, kind: restoring && previous?.status !== "setup-only-no-provider-calls" ? "same-table-resume" : "opening", waitingOn: "AI KP then two AI investigators and authorized rolls" }); await engine.start();
      let errors = 0;
      const deadline = Date.now() + 14_400_000;
      while (Date.now() < deadline) {
        while (engine.snapshot.pendingCount && !["error", "completed"].includes(engine.snapshot.status)) { await sleep(500); await checkpoint(); }
        await checkpoint();
        if (engine.snapshot.status === "error") {
          await publicLog("recovery", { at: stamp(), round, snapshot: engine.snapshot, action: "same-table continue; no state or dice edits" });
          if (++errors > 8) throw new Error(engine.snapshot.error);
          await sleep(2_000); await engine.continue(); continue;
        }
        await publicLog("rounds", { phase: "end", round, startedAt: roundStartedAt, endedAt: stamp(), snapshot: engine.snapshot, waitingOn: engine.snapshot.status === "completed" ? "none" : "human operator", lastSequence: lastPublicSequence });
        if (engine.snapshot.status === "completed") { status = "completed"; break; }
        status = "waiting-human"; await checkpoint();
        let control: { id: string; basisSequence: number; message: string; kind?: string; operations?: { id: string; kind: "character" | "roll"; seatName: string; basisSequence: number; field?: "sanity" | "hitPoints"; before?: number; after?: number; expression?: string }[] } | undefined;
        while (!control && Date.now() < deadline) {
          try { const candidate = JSON.parse(await readFile(join(privateDir, "control.json"), "utf8")); if (candidate.id !== lastControlId) control = candidate; } catch { /* no new user operation */ }
          if (!control) await sleep(1_000);
        }
        if (!control) throw new Error("human operation deadline elapsed");
        const visible = host.projectForSeat(host.localSeat.seatId).views.flatMap(view => view.view === "full" ? [view.event] : []);
        expect(visible.some(event => event.sequence === control!.basisSequence), "human action must cite an actual visible event").toBe(true);
        expect(control.message.trim().length).toBeGreaterThan(0);
        lastControlId = control.id; round++; status = "running"; roundStartedAt = stamp();
        await publicLog("rounds", { phase: "start", round, at: roundStartedAt, kind: "human-action", controlId: control.id, basisSequence: control.basisSequence, waitingOn: "human authorized dice then AI table" });
        await publicLog("human-operations", { ...control, round, at: stamp(), operatorIntervention: true, scope: "human attempted speech and explicitly listed operator responses to public KP manual requests; no AI reply or dice outcome supplied" });
        for (const operation of control.operations ?? []) {
          const anchor = visible.find(event => event.sequence === operation.basisSequence && ["chat.message", "check.outcome.described"].includes(event.type) && event.sender.gameRole === "keeper");
          if (!anchor || anchor.type !== "chat.message" && anchor.type !== "check.outcome.described") throw new Error("manual operation requires a player-visible KP request");
          const requestText = anchor.type === "chat.message" ? anchor.payload.message : anchor.payload.text;
          const tableSeat = [...host.authorityWorld.tableSeats.values()].find(seat => seat.name === operation.seatName || host.authorityWorld.latestCharacters.get(seat.characterId ?? "")?.name === operation.seatName);
          if (!tableSeat?.characterId || tableSeat.gameRole !== "investigator") throw new Error("manual operation seat must be an investigator");
          const current = host.authorityWorld.latestCharacters.get(tableSeat.characterId)!;
          const commandId = operation.id as ReturnType<Crypto["randomUUID"]>;
          if ((await repository.listAuthorityEventsV2(room.id)).some(event => event.causedByCommandId === commandId)) continue;
          const baseline = host.authorityWorld.lastSequence;
          if (operation.kind === "character") {
            const field = operation.field;
            if (!field || !["sanity", "hitPoints"].includes(field) || current.derived[field] !== operation.before || !Number.isInteger(operation.after) || operation.after! < 0 || operation.after! > 99) throw new Error("manual card value is stale or invalid");
            if (!requestText.includes(current.name) || !requestText.includes(String(operation.before)) || !requestText.includes(String(operation.after))) throw new Error("KP request does not explicitly name this character and requested values");
            const proposal = { type: "character.updated" as const, audience: { kind: "room" as const }, payload: { character: { ...current, derived: { ...current.derived, [field]: operation.after! }, updatedAt: stamp() } } };
            if (tableSeat.occupantKind === "ai") await host.submitAsAiSeat(tableSeat.tableSeatId, proposal, commandId);
            else await host.submitConfirmed(proposal, commandId);
          } else {
            const expression = String(operation.expression);
            if (!requestText.toLowerCase().replace(/\s/g, "").includes(expression.toLowerCase().replace(/\s/g, ""))) throw new Error("KP request did not request this manual dice expression");
            const payload = { expression, reason: `响应公开KP请求 #${anchor.sequence}：${current.name}`, bonusDice: 0, penaltyDice: 0 };
            if (tableSeat.occupantKind === "ai") await host.rollAsAiSeat(tableSeat.tableSeatId, payload, commandId);
            else await host.rollDiceConfirmed(payload, { kind: "room" }, commandId);
          }
          await publicLog("manual-room-operations", { ...operation, at: stamp(), round, operatorIntervention: true, actorSeatId: tableSeat.occupantSeatId, operatorActingForAiSeat: tableSeat.occupantKind === "ai", label: tableSeat.occupantKind === "ai" ? "操作者代该席点击或登记；不算AI自己结算" : "操作者响应真人席公开请求", actualUiClicked: false, implementation: operation.kind === "character" ? "RoomSessionV2 character.updated" : "RoomSessionV2 real dice", publicRequest: requestText, committedSequences: (await repository.listAuthorityEventsV2(room.id)).filter(event => event.sequence > baseline).map(event => event.sequence) });
        }
        const world = host.projectForSeat(host.localSeat.seatId).world;
        const human = world.latestCharacters.get("field-human")!;
        const approved = [...world.checkRequests.values()].filter(request => request.characterId === human.id && !world.checkClosures.has(request.requestId)).filter(request => { const auth = world.checkAuthorizations.get(request.requestId); return auth && !auth.resolvedByEventId && auth.requesterSeatId === host.localSeat.seatId; });
        for (const request of approved) {
          const auth = world.checkAuthorizations.get(request.requestId)!;
          await host.rollDiceConfirmed({ expression: "1d100", reason: request.reason.slice(0, 500), checkRequestId: request.requestId, target: auth.target, requiredDifficulty: auth.requiredDifficulty, bonusDice: auth.bonusDice, penaltyDice: auth.penaltyDice });
        }
        const existingOperation = (await repository.listAuthorityEventsV2(room.id)).some(event => event.causedByCommandId === control!.id);
        if (!existingOperation) await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: control.message, format: "plain" } }, control.id as ReturnType<Crypto["randomUUID"]>);
        await checkpoint(); await engine.observe();
      }
      expect(status, "campaign must reach an actual engine story ending").toBe("completed");
    } catch (cause) { status = "interrupted"; await publicLog("errors", { at: stamp(), round, error: cause instanceof Error ? cause.message : String(cause), resumableRunId: runId }); throw cause; }
    finally { await checkpoint(); engine?.dispose(); host.stop(); }
  }, 15_000_000);
});
