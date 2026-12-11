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
import { backgroundPerceptionResolver } from "./keeper-perception-background";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { draftTableInvestigatorAction, draftTableInvestigatorTurn } from "./table-investigator-provider";
import { useAppStore } from "../store/app-store";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

const root = resolve(import.meta.dirname, "../../../..");
const stamp = () => new Date().toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const json = (value: unknown) => JSON.stringify(value, (_key, item) => item instanceof Map ? [...item] : item, 2);

/** Opt-in, one authority, live providers, a manually operated human investigator.
 * The control file only accepts attempted player actions; it never accepts AI
 * replies, dice results, secrets, or ending events. Publicly requested manual
 * dice/card steps use the ordinary room API and are logged as interventions. */
describe.skipIf(process.env.COC_ECONOMY_LIVE !== "1")("keeper economy full trajectory", () => {
  it("plays the same three-investigator table from opening through its actual ending", async () => {
    const inputMode = process.env.COC_ECONOMY_INPUT_MODE === "standard" ? "standard" : "economy";
    useAppStore.setState({ keeperInputMode: inputMode });
    const origin = process.env.COC_ECONOMY_ORIGIN ?? "http://127.0.0.1:19854";
    const runId = process.env.COC_ECONOMY_RUN_ID ?? crypto.randomUUID();
    const privateDir = join(root, ".tmp/keeper-economy-study", runId);
    const publicDir = join(root, "qa/keeper-economy-study/bench-runs", runId);
    await mkdir(join(privateDir, "raw"), { recursive: true }); await mkdir(publicDir, { recursive: true });
    const privateLog = (file: string, value: unknown) => appendFile(join(privateDir, file + ".jsonl"), JSON.stringify(value) + "\n");
    const publicLog = (file: string, value: unknown) => appendFile(join(publicDir, file + ".jsonl"), JSON.stringify(value) + "\n");
    const experimentVersion = Number(/^economy-v(\d+)-candidate$/.exec(process.env.COC_ECONOMY_EXPECT_NATIVE_MODE ?? "")?.[1]);
    const implementationFiles = [
      ...["keeper-economy.live.test", "table-ai-engine", "solo-keeper-provider", "solo-keeper-engine", "table-investigator-provider",
        "keeper-npc-opposition", "table-effect-dice", "table-sanity-dice", "table-sanity-settlement", "table-accepted-free-dice", "table-handoff", "table-group-rolls", "table-declarations",
        "table-investigator-knowledge", "table-readable-clues", "table-private-questions", "keeper-confirmed-positions", "keeper-scene-context", "keeper-perception-delivery"].map(name => "apps/desktop/src/ai/" + name + ".ts"),
      ...["npc-opposition", "event-log-v2", "room-world-v2", "table-story", "keeper-perception-audience"].map(name => "packages/protocol/src/" + name + ".ts"),
      ...["keeper_turn_provider", "keeper_economy/__init__", "keeper_economy/base", "keeper_economy/capability_binding",
        "keeper_economy/settlement_evidence", "keeper_economy/roll_ledger_decision", "keeper_economy/outcome_composition",
        "economy_cli", "keeper_check_ledger", "keeper_decision_cli", "npc_provider",
        ...(experimentVersion >= 6 ? ["keeper_economy/scoped_packet"] : []),
        ...(experimentVersion >= 7 ? ["keeper_economy/consequence_selection"] : []),
        ...(experimentVersion >= 8 ? ["keeper_economy/dialogue", "keeper_witness_questions", "keeper_public_observation"] : []),
        ...(experimentVersion >= 9 ? ["keeper_story_wait"] : []),
        ...(experimentVersion >= 11 ? ["keeper_initiative"] : []),
        ...(experimentVersion >= 12 ? ["keeper_compact", "keeper_scene_effects"] : [])]
        .map(name => "services/module-parser/src/coc_module_parser/" + name + ".py"),
    ];
    if(process.env.COC_ECONOMY_PERCEPTION_ROUTING === "1") implementationFiles.push("qa/keeper-economy-study/full-first/perception-auto.py","apps/desktop/src/ai/keeper-perception-background.ts");
    if (process.env.COC_ECONOMY_NAMED_OBSERVATIONS === "1") implementationFiles.push("apps/desktop/src/ai/keeper-addressed-paragraphs.ts");
    const implementation = await Promise.all(implementationFiles.map(async file => ({
      file, sha256: createHash("sha256").update(await readFile(join(root, file))).digest("hex"),
    })));
    const switches = Object.fromEntries(["TURN_TAKING", "SHARED_DECLARATIONS", "NPC_DICE", "GROUP_ROLLS", "MATCHING_SAN", "NAMED_OBSERVATIONS", "SEAT_ROOTS", "EFFECT_DICE", "SANITY_DICE", "SANITY_SETTLEMENT", "MAJOR_SANITY_SETTLEMENT", "ACCEPTED_FREE_DICE", "READABLE_CLUES", "SELF_ONLY", "LOCAL_SEARCH", "SEPARATE_QUESTIONS", "RECONCILE_WAIT_LOCATIONS", "DELIVER_AI_HANDOFFS", "ROTATE_CONVERSATION", "PERCEPTION_ROUTING", "PERCEPTION_MAX_REQUESTS", "EXPECT_NATIVE_MODE"]
      .map(key => [key, process.env["COC_ECONOMY_" + key] ?? null]));
    const buildSnapshot = { at: stamp(), implementation, environment: { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR, inputMode, switches }, declaredProvider: "codex", declaredModel: process.env.COC_ECONOMY_MODEL ?? "gpt-6.2-sol", actualProviderReceiptRequired: true };
    if (process.env.COC_ECONOMY_RESUME === "1" && await readFile(join(publicDir, "bench-live-implementation.json"), "utf8").then(() => true, () => false)) {
      await publicLog("bench-resumed-implementations", buildSnapshot);
    } else await writeFile(join(publicDir, process.env.COC_ECONOMY_SETUP_ONLY === "1" ? "bench-setup-implementation.json" : "bench-live-implementation.json"), json(buildSnapshot));
    const bytes = await readFile(process.env.COC_ECONOMY_MODULE ?? join(root, "local-modules/死去的房客-跑团辅助-待核对.cocmod"));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(bytes)["module.json"]!)));
    const sourceText = await readFile(join(root, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const restoring = process.env.COC_ECONOMY_RESUME === "1";
    const statePath = join(privateDir, "state.json");
    if (!restoring && await readFile(statePath, "utf8").then(() => true, () => false)) throw new Error("Run directory already has state; choose a new run ID or explicitly resume");
    const previous = restoring ? JSON.parse(await readFile(statePath, "utf8")) : undefined;
    let round = previous?.round ?? 0;
    let lastControlId = previous?.lastControlId ?? "";
    let callCount = previous?.callCount ?? 0;
    const room = previous?.room ?? { ...miniRoomRecord("host"), id: crypto.randomUUID(), name: "死去的房客·经济输入新桌" };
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
      await writeFile(join(publicDir, "human-checks.json"), json({ requests: [...human.world.checkRequests.values()], authorizations: [...human.world.checkAuthorizations.values()], closures: [...human.world.checkClosures.values()] }));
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
    const bridge = process.env.COC_ECONOMY_SETUP_ONLY === "1" ? undefined : await createLiveRoomWebBridge(origin).catch(async cause => {
      await publicLog("bench-infrastructure", { at: stamp(), phase: "open-local-bridge", origin, beforeModel: true, error: cause instanceof Error ? cause.message : String(cause), scope: "No model request was sent; the setup room remains resumable" });
      throw cause;
    });
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const context = route === "keeper-turn" ? JSON.parse(String(payload.context)) : JSON.parse(String((payload.pins as { content: string }[])[0]!.content));
      const identity = route === "keeper-turn" ? context.tableRole ?? { seatId: context.identity?.seatId, name: "AI KP" } : { ...context.actor, seatId: context.actor?.seatId ?? context.identity?.seatId, name: context.actor?.name ?? (payload.npcCard as { name?: string } | undefined)?.name };
      const requestId = String(payload.id), startedAt = stamp(), began = Date.now();
      callCount++;
      if (route === "keeper-turn" && context.keeperInputMode !== inputMode && inputMode === "economy") throw new Error("Economy mode was not forwarded to the provider");
      if (route === "npc-reply" && (context.module || context.sourceText || context.keeperGuides)) throw new Error("Investigator input contains keeper-only material");
      const agentIdentity = context.identity ?? (context.tableRole?.agentId ? { roomId: context.tableRole.roomId, seatId: context.tableRole.seatId, tableSeatId: context.tableRole.tableSeatId, assignmentId: context.tableRole.assignmentId, agentId: context.tableRole.agentId } : undefined);
      const base = { inputMode, model: String(payload.model), requestBytes: Buffer.byteLength(JSON.stringify(payload)), requestId, callIndex: callCount, route, round, seatId: identity?.seatId, seatName: identity?.displayName ?? identity?.name, agentIdentity, startedAt };
      const rawName = `${requestId}-${callCount}`;
      await save();
      await privateLog("routes", { phase: "start", ...base }); await publicLog("routes", { phase: "start", ...base });
      await writeFile(join(privateDir, "raw", `${rawName}-request.json`), json({ ...base, payload }));
      try {
        const raw = await bridge!(route, payload, signal);
        await writeFile(join(privateDir, "raw", `${rawName}-response.json`), json(raw));
        if (process.env.COC_ECONOMY_NATIVE_METRICS) {
          const nativePath = join(process.env.COC_ECONOMY_NATIVE_METRICS, route === "keeper-turn" ? "keeper-calls.jsonl" : "npc-calls.jsonl");
          const receipts = (await readFile(nativePath, "utf8")).split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
          const receipt = [...receipts].reverse().find(row => row.request_id === requestId);
          const expectedMode = route === "keeper-turn" ? process.env.COC_ECONOMY_EXPECT_NATIVE_MODE : "economy";
          const actualMode = route === "keeper-turn" ? receipt?.keeper_input_mode : receipt?.investigator_input_mode;
          const materialsRetry = receipt?.economy_selection?.complete_materials_retry === true;
          const fallbacks = receipts.filter(row => row.request_id === requestId + ":v5-fallback" || row.parent_request_id === requestId);
          const expectedFallbacks = Number(materialsRetry) + Number(receipt?.economy_selection?.complete_v5_fallback === true);
          const validFallbacks = fallbacks.length === expectedFallbacks && fallbacks.every(row =>
            row.seat_id === identity.seatId && row.keeper_input_mode === (materialsRetry ? expectedMode : "economy-v5-candidate")
            && row.requested_reasoning_effort === "low" && Number.isInteger(row.input_tokens));
          const gate = { at: stamp(), requestId, route, seatId: identity.seatId, expectedMode, actualMode, nativeSeatId: receipt?.seat_id, requestedReasoningEffort: receipt?.requested_reasoning_effort, requestedModel: receipt?.requested_model, fullPacketCalls: fallbacks.map(row => row.call_id), passed: Boolean(receipt && actualMode === expectedMode && receipt.seat_id === identity.seatId && receipt.requested_reasoning_effort === "low" && validFallbacks) };
          await publicLog("bench-native-gates", gate);
          if (!gate.passed) throw new Error("Native provider mode/identity/low gate failed; inspect the recorded receipt before proceeding");
        }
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
        await writeFile(join(publicDir, "setup.json"), json({ runId, roomId: room.id, startedAt: stamp(), module: { title: module.metadata.title, moduleId: module.moduleId, revision: module.revision, sha256: createHash("sha256").update(bytes).digest("hex") }, sourceBasis: "官方多人扩充版原文允许最多六名玩家；本桌三名调查员。", seats: ["周文：真人脚本选择", "林默：AI 调查记者，主动寻证", "陈雨：AI 医生，谨慎救护", "AI KP"], observationSetup: ["拟观测分头调查时是否按席位隔离与广播；不预设模组秘密", "拟观测基于公开风险的意见分歧", "自然遭遇危险时争取两位队友各自行使行动机会；不改骰、不预写回应"], origin, inputMode, model: process.env.COC_ECONOMY_MODEL ?? "gpt-6.2-sol", humanOperation: "operator reads only human-visible exports and writes control.json attempted actions with visible event basis" }));
      }
      await checkpoint();
      if (process.env.COC_ECONOMY_SETUP_ONLY === "1") { status = "setup-only-no-provider-calls"; await checkpoint(); return; }
      engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: process.env.COC_ECONOMY_MODEL ?? "gpt-6.2-sol",
        collectGroupRolls: process.env.COC_ECONOMY_GROUP_ROLLS === "1",
        collectMatchingSanity: process.env.COC_ECONOMY_MATCHING_SAN === "1",
        restrictNamedObservations: process.env.COC_ECONOMY_NAMED_OBSERVATIONS === "1",
        localNpcOpposition: process.env.COC_ECONOMY_NPC_DICE === "1",
        localEffectDice: process.env.COC_ECONOMY_EFFECT_DICE === "1",
        localSanityDice: process.env.COC_ECONOMY_SANITY_DICE === "1",
        localSanitySettlement: process.env.COC_ECONOMY_SANITY_SETTLEMENT === "1",
        settledMajorSanityLoss: process.env.COC_ECONOMY_MAJOR_SANITY_SETTLEMENT === "1",
        localAcceptedFreeDice: process.env.COC_ECONOMY_ACCEPTED_FREE_DICE === "1",
        readableClues: process.env.COC_ECONOMY_READABLE_CLUES === "1",
        separatePrivateQuestions: process.env.COC_ECONOMY_SEPARATE_QUESTIONS === "1",
        reconcileWaitLocations: process.env.COC_ECONOMY_RECONCILE_WAIT_LOCATIONS === "1",
        deliverAiHandoffs: process.env.COC_ECONOMY_DELIVER_AI_HANDOFFS === "1",
        rotateConversation: process.env.COC_ECONOMY_ROTATE_CONVERSATION === "1",
        turnTaking: process.env.COC_ECONOMY_TURN_TAKING === "shared-declarations" ? "shared-declarations"
          : process.env.COC_ECONOMY_TURN_TAKING === "spotlight" ? "spotlight"
          : process.env.COC_ECONOMY_TURN_TAKING === "keeper-handoff" ? "keeper-handoff" : undefined,
        sharedDeclarations: process.env.COC_ECONOMY_SHARED_DECLARATIONS === "1",
        localKeeperSearch: process.env.COC_ECONOMY_LOCAL_SEARCH === "1",
        ...(process.env.COC_ECONOMY_PERCEPTION_ROUTING === "1" ? { reviewedPerceptionPlan: backgroundPerceptionResolver({root,privateDir,host,
          python:process.env.COC_ECONOMY_PERCEPTION_PYTHON ?? "F:/CodexData/developer-tools/uv-python/cpython-3.12.14-windows-x86_64-none/python.exe",
          maxRequests:Number(process.env.COC_ECONOMY_PERCEPTION_MAX_REQUESTS ?? "4"),record:entry=>privateLog("perception-calls",entry)}) } : {}),
        runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb }),
        runInvestigator: async (request, signal) => { await writeFile(join(privateDir, "raw", `${request.requestId}-seat-context.json`), json(request)); return (request.context.turnHandoff ? draftTableInvestigatorTurn : draftTableInvestigatorAction)(request, signal, { native: false, runWeb }); } });
      if (previous?.status === "setup-only-no-provider-calls" || !restoring) roundStartedAt = stamp();
      status = "running"; await publicLog("rounds", { phase: "start", round, at: roundStartedAt, kind: restoring && previous?.status !== "setup-only-no-provider-calls" ? "same-table-resume" : "opening", waitingOn: "AI KP then two AI investigators and authorized rolls" }); await engine.start();
      if (process.env.COC_ECONOMY_CONTINUE_FORK === "1" && previous?.status === "stopped-quality-failure") {
        const parent = JSON.parse(await readFile(join(privateDir, "fork.json"), "utf8"));
        expect(restoring && parent.run === runId && parent.roomId === room.id).toBe(true);
        expect(host.authorityWorld.lastSequence).toBe(parent.lastInheritedEvent);
        expect(engine.snapshot.pendingCount).toBe(0);
        roundStartedAt = stamp();
        await publicLog("fork", { ...parent, at: roundStartedAt, operation: "房间正常继续，无新增调查员台词或重掷" });
        await engine.continue();
      }
      let errors = 0;
      const maxErrors = Number(process.env.COC_ECONOMY_MAX_RECOVERIES ?? "3");
      const deadline = Date.now() + 14_400_000;
      while (Date.now() < deadline) {
        while (engine.snapshot.pendingCount && !["error", "completed"].includes(engine.snapshot.status)) { await sleep(500); await checkpoint(); }
        await checkpoint();
        if (engine.snapshot.status === "error") {
          await publicLog("recovery", { at: stamp(), round, snapshot: engine.snapshot, action: "same-table continue; no state or dice edits" });
          if (++errors > maxErrors) throw new Error(engine.snapshot.error);
          await sleep(2_000); await engine.continue(); continue;
        }
        await publicLog("rounds", { phase: "end", round, startedAt: roundStartedAt, endedAt: stamp(), snapshot: engine.snapshot, waitingOn: engine.snapshot.status === "completed" ? "none" : "human operator", lastSequence: lastPublicSequence });
        if (engine.snapshot.status === "completed") { status = "completed"; break; }
        status = "waiting-human"; await checkpoint();
        let control: { id: string; basisSequence: number; message: string; kind?: string; refereeSanLoss?: { rulingId: string; expectedSanity: number; failedCheckRequestId: string; rollCommandId: string; writeCommandId: string }; operations?: { id: string; kind: "character" | "roll"; seatName: string; basisSequence: number; field?: "sanity" | "hitPoints"; before?: number; after?: number; expression?: string }[] } | undefined;
        while (!control && Date.now() < deadline) {
          const stop = await readFile(join(privateDir, "bench-stop.json"), "utf8").then(text => JSON.parse(text), cause => { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw cause; });
          if (stop) { status = "stopped-quality-failure"; await publicLog("bench-quality-stop", { at: stamp(), round, ...stop }); throw new Error("Quality stop: " + String(stop.reason)); }
          try { const candidate = JSON.parse(await readFile(join(privateDir, "control.json"), "utf8")); if (candidate.id !== lastControlId) control = candidate; } catch { /* no new user operation */ }
          if (!control) await sleep(1_000);
        }
        if (!control) throw new Error("human operation deadline elapsed");
        const visible = host.projectForSeat(host.localSeat.seatId).views.flatMap(view => view.view === "full" ? [view.event] : []);
        expect(visible.some(event => event.sequence === control!.basisSequence), "human action must cite an actual visible event").toBe(true);
        const diceOnly = control.kind === "roll";
        if (diceOnly) {
          if (control.message?.trim() || control.refereeSanLoss || control.operations?.some(op => op.kind !== "roll"))
            throw new Error("单独掷骰时不能附带发言、裁定或改卡");
          const w = host.projectForSeat(host.localSeat.seatId).world;
          if (!control.operations?.length && ![...w.checkAuthorizations.values()].some(auth => auth.requesterSeatId === host.localSeat.seatId
              && !auth.resolvedByEventId && !w.checkClosures.has(auth.requestId))) throw new Error("本席没有待掷的骰");
        } else expect(control.message.trim().length).toBeGreaterThan(0);
        lastControlId = control.id; round++; status = "running"; roundStartedAt = stamp();
        await publicLog("rounds", { phase: "start", round, at: roundStartedAt, kind: "human-action", controlId: control.id, basisSequence: control.basisSequence, waitingOn: "human authorized dice then AI table" });
        await publicLog("human-operations", { ...control, round, at: stamp(), operatorIntervention: true, scope: "human attempted speech and explicitly listed operator responses to public KP manual requests; no AI reply or dice outcome supplied" });
        if (control.refereeSanLoss) {
          if (process.env.COC_ECONOMY_ALLOW_REFEREE !== "1") throw new Error("External referee intervention was not enabled for this experiment");
          const step = control.refereeSanLoss;
          const ruling = JSON.parse(await readFile(join(privateDir, "bench-referee.json"), "utf8"));
          if (ruling.rulingId !== step.rulingId || ruling.failedCheckRequestId !== step.failedCheckRequestId || ruling.expression !== "1d4" || ruling.characterId !== "field-human") throw new Error("External referee ruling does not match the single authorized current SAN loss");
          const request = host.authorityWorld.checkRequests.get(step.failedCheckRequestId), auth = host.authorityWorld.checkAuthorizations.get(step.failedCheckRequestId);
          if (request?.characterId !== "field-human" || request.skillName !== "SAN" || auth?.resolvedSuccess !== false) throw new Error("External referee intervention requires this character's actual failed SAN check");
          await publicLog("bench-referee-rulings", { at: stamp(), round, ...ruling, operatorIntervention: true, modelSolvedIndependently: false, displayedAsAiSpeech: false, scope: "Separate experiment referee direction, not an AI message or investigator knowledge of future rules" });
          let events = await repository.listAuthorityEventsV2(room.id);
          let roll = events.find(event => event.type === "dice.result" && event.causedByCommandId === step.rollCommandId);
          if (!roll) { await host.rollDiceConfirmed({ expression: "1d4", reason: `真人KP介入 ${step.rulingId}：只结算已失败的初见理智损失，不重掷D100`, bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, step.rollCommandId as ReturnType<Crypto["randomUUID"]>); events = await repository.listAuthorityEventsV2(room.id); roll = events.find(event => event.type === "dice.result" && event.causedByCommandId === step.rollCommandId); }
          if (!roll || roll.type !== "dice.result" || roll.payload.result.kind !== "standard" || roll.payload.result.total < 1 || roll.payload.result.total > 4) throw new Error("External referee loss requires an actual 1d4 room result");
          const amount = roll.payload.result.total, before = step.expectedSanity, after = Math.max(0, before - amount);
          if (!events.some(event => event.causedByCommandId === step.writeCommandId)) {
            const character = host.authorityWorld.latestCharacters.get("field-human")!;
            if (character.derived.sanity !== before) throw new Error("External referee card update is stale");
            await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...character, derived: { ...character.derived, sanity: after }, updatedAt: stamp() } } }, step.writeCommandId as ReturnType<Crypto["randomUUID"]>);
          }
          await publicLog("bench-referee-outcomes", { at: stamp(), round, rulingId: step.rulingId, rollEventId: roll.eventId, actualAmount: amount, before, after, operatorIntervention: true, actualUiClicked: false, modelSolvedIndependently: false });
        }
        for (const operation of control.operations ?? []) {
          const anchor = visible.find(event => event.sequence === operation.basisSequence && ["chat.message", "check.outcome.described"].includes(event.type) && event.sender.gameRole === "keeper");
          if (!anchor || anchor.type !== "chat.message" && anchor.type !== "check.outcome.described") throw new Error("manual operation requires a player-visible KP request");
          const requestText = anchor.type === "chat.message" ? anchor.payload.message : anchor.payload.text;
          const tableSeat = [...host.authorityWorld.tableSeats.values()].find(seat => seat.name === operation.seatName || host.authorityWorld.latestCharacters.get(seat.characterId ?? "")?.name === operation.seatName);
          if (!tableSeat?.characterId || tableSeat.gameRole !== "investigator") throw new Error("manual operation seat must be an investigator");
          if (process.env.COC_ECONOMY_SELF_ONLY === "1" && tableSeat.occupantSeatId !== host.localSeat.seatId) throw new Error("真人操作者只能替本席掷骰和写卡");
          const current = host.authorityWorld.latestCharacters.get(tableSeat.characterId)!;
          const commandId = operation.id as ReturnType<Crypto["randomUUID"]>;
          if ((await repository.listAuthorityEventsV2(room.id)).some(event => event.causedByCommandId === commandId)) continue;
          const baseline = host.authorityWorld.lastSequence;
          if (operation.kind === "character") {
            const field = operation.field;
            if (!field || !["sanity", "hitPoints"].includes(field) || current.derived[field] !== operation.before || !Number.isInteger(operation.after) || operation.after! < 0 || operation.after! > 99) throw new Error("manual card value is stale or invalid");
            const numericChange = requestText.includes(current.name) && requestText.includes(String(operation.before)) && requestText.includes(String(operation.after));
            const request = anchor.type === "check.outcome.described" && host.authorityWorld.checkRequests.get(anchor.payload.requestId);
            const loss = [...requestText.matchAll(/(?:损失|損失|扣除|扣去|失去)\s*(\d+)\s*(?:点|點)?\s*(?:SAN|理智|心智)/giu)];
            const unchangedCard = !visible.some(e => e.sequence > anchor.sequence && e.type === "character.updated" && e.payload.character.id === current.id);
            const fixedSanLoss = field === "sanity" && request && request.characterId === current.id && /^(SAN|理智|心智)$/iu.test(request.skillName)
              && host.authorityWorld.checkAuthorizations.get(request.requestId)?.resolvedByEventId && loss.length === 1 && unchangedCard
              && operation.after === Math.max(0, operation.before! - Number(loss[0]![1]));
            // A person can also follow "周文，你的损失骰是1，请记下1点SAN"
            // immediately after their own requested loss die. Bind both public
            // messages and the actual roll before allowing the one card edit.
            const die = visible.find(e => e.sequence === anchor.sequence - 1);
            const order = die?.type === "dice.result" && /^响应公开KP请求 #(\d+)：(.+)$/u.exec(die.payload.reason ?? "");
            const ruling = order ? visible.find(e => e.sequence === Number(order[1])) : undefined;
            const ownLine = requestText.split(/[。！？\n]/u)[0] ?? "";
            const rolledLoss = field === "sanity" && unchangedCard && anchor.type === "chat.message"
              && die?.type === "dice.result" && die.sender.seatId === tableSeat.occupantSeatId && die.payload.result.kind === "standard"
              && order && order[2] === current.name && ruling?.type === "chat.message" && ruling.sender.gameRole === "keeper"
              && ruling.payload.message.split(/[。！？\n]/u).some(line => line.includes(current.name)
                && line.toLowerCase().includes(die.payload.result.expression.toLowerCase()) && /损失|損失/u.test(line))
              && ownLine.startsWith(current.name) && /(?:请|請).{0,5}(?:记下|記下|扣除|登记)/u.test(ownLine)
              && /(?:SAN|理智|心智)/iu.test(ownLine) && die.payload.result.total > 0 && die.payload.result.total < 5
              && ownLine.includes(`损失骰是${die.payload.result.total}`) && ownLine.includes(`${die.payload.result.total}点`)
              && operation.after === Math.max(0, operation.before! - die.payload.result.total);
            if (!(numericChange || fixedSanLoss || rolledLoss)) throw new Error("手动改卡需要主持给出的变更数值，或本人的真实检定或损失骰和明确登记指示");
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
        if (!diceOnly && !existingOperation) await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: control.message, format: "plain" } }, control.id as ReturnType<Crypto["randomUUID"]>);
        await checkpoint(); await engine.observe();
      }
      expect(status, "campaign must reach an actual engine story ending").toBe("completed");
    } catch (cause) { if (status !== "stopped-quality-failure") status = "interrupted"; await publicLog("errors", { at: stamp(), round, error: cause instanceof Error ? cause.message : String(cause), resumableRunId: runId }); throw cause; }
    finally { await checkpoint(); engine?.dispose(); host.stop(); }
  }, 15_000_000);
});
