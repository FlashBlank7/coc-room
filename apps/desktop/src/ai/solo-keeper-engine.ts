import {
  DEFAULT_TABLE_LOCATION,
  entityIdSchema,
  extractModuleV2Blueprint,
  isKeeperV2,
  parseDiceExpression,
  readChargenExtension,
  resolveWeaponDamageExpression,
  validateCharacterCheckBinding,
  isHumanKeeperWorkbenchArtifactV2,
  reduceRoomWorldStateV2,
  type Coc7Character,
  type ModulePackageV1,
  type RoomEntityV2,
  type RoomEventProposalV2,
  type RoomEventV2,
  type RoomWorldStateV2,
} from "@coc-room/protocol";
import { z } from "zod";
import type { LocalRepository } from "../data/repository";
import { calculateBuild } from "../lib/character-derivation";
import { newModuleClueArtifactId } from "../lib/module-clue-id";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import {
  soloKeeperTurnOutputSchema,
  type AllAiKeeperBeat,
  type KeeperArrival,
  type SoloKeeperTrigger,
  type SoloKeeperOperation,
  type SoloKeeperTurnOutput,
  type SoloKeeperTurnRequest,
} from "./solo-keeper-contract";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { buildKeeperSceneContext, investigatorSceneEvents } from "./keeper-scene-context";
import { queryHybridModuleGraphRag } from "./module-retrieval/hybrid-graph-rag";
import { hauntingLocationTerms, usesHauntingLocationTerms } from "./module-retrieval/module-aliases";
import { selectNpcRollAuthorizations } from "./keeper-npc-opposition";
import { tableLocation } from "./table-handoff";
import { keeperRewardRules, keeperRewardReceipts, keeperManualRewardNotices, manualRewardNoticeProposal, rewardCardProposal, rewardRollReason, validateRewardEvidence, validateRewardOutcome, validateRewardConditionQuote, type KeeperDicePayload, type KeeperRewardWrite } from "./keeper-settlement";

type Repository = Pick<LocalRepository, "getSetting" | "setSetting" | "listAuthorityEventsV2">;
interface PlannedAction { commandId: ReturnType<Crypto["randomUUID"]>; proposal: RoomEventProposalV2; roll?: KeeperDicePayload; rewardWrite?: KeeperRewardWrite; weaponDamageWrite?: KeeperWeaponDamageWrite }
interface TurnRecord {
  trigger: SoloKeeperTrigger;
  requestId: string;
  phase: "pending" | "applying" | "done" | "cancelled" | "error";
  baseline?: number;
  actions?: PlannedAction[];
  error?: string;
  correction?: string;
  pendingArrivals?: KeeperArrival[];
}
interface Journal { version: 1; moduleId: string; revision: number; paused: boolean; finished?: boolean; watermark: number; turns: TurnRecord[] }
export interface SoloKeeperSnapshot {
  status: "idle" | "thinking" | "applying" | "paused" | "error" | "completed";
  pendingCount: number;
  completedCount: number;
  error?: string;
}
export interface SoloKeeperEngineOptions {
  host: RoomSessionV2;
  repository: Repository;
  module: ModulePackageV1;
  /** Optional text already saved with this exact package revision; never a path or reparsing prerequisite. */
  sourceText?: string;
  provider: "codex" | "deepseek";
  model: string;
  runTurn?: (request: SoloKeeperTurnRequest, signal: AbortSignal) => Promise<SoloKeeperTurnOutput>;
}

/** The journal is private to the host. Only validated V2 proposals cross into play. */
export class SoloKeeperEngine {
  private journal?: Journal;
  private abort?: AbortController;
  private disposed = false;
  private busy = false;
  private status: SoloKeeperSnapshot["status"] = "idle";
  private error?: string;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly settingKey: string;
  private readonly runTurn: NonNullable<SoloKeeperEngineOptions["runTurn"]>;
  constructor(private readonly options: SoloKeeperEngineOptions) {
    if (!options.host.isHost) throw new Error("单人 KP 引擎必须运行在主持席位");
    this.settingKey = `soloKeeper.v1.${options.host.room.id}`;
    this.runTurn = options.runTurn ?? draftSoloKeeperTurn;
  }
  get snapshot(): SoloKeeperSnapshot {
    const turns = this.journal?.turns ?? [];
    return {
      status: this.journal?.finished ? "completed" : this.journal?.paused ? "paused" : this.status,
      pendingCount: turns.filter(turn => turn.phase === "pending" || turn.phase === "applying" || turn.phase === "error").length,
      completedCount: turns.filter(turn => turn.phase === "done").length,
      ...(this.error ? { error: this.error } : {}),
    };
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private notify(): void { for (const listener of this.listeners) listener(); }
  private currentWorld(): RoomWorldStateV2 {
    const world = this.options.host.world;
    return world.roomId ? world : { ...world, roomId: this.options.host.room.id };
  }
  private save(): Promise<void> { return this.options.repository.setSetting(this.settingKey, JSON.stringify(this.journal)); }
  private serialize(action: () => Promise<void>): Promise<void> {
    const next = this.queue.then(action);
    this.queue = next.catch(() => undefined);
    return next;
  }
  async start(): Promise<void> {
    await this.serialize(async () => {
      if (this.journal || this.disposed) return;
      const stored = await this.options.repository.getSetting(this.settingKey);
      if (stored) {
        const value = JSON.parse(stored) as Journal;
        if (value.version !== 1 || !Array.isArray(value.turns)
          || value.moduleId !== this.options.module.moduleId || value.revision !== this.options.module.revision) {
          throw new Error("单人进度与当前模组版本不匹配，不能自动继续");
        }
        this.journal = value;
      } else {
        const world = this.currentWorld();
        const finished = world.tableStory.endings.size > 0 && keeperSessionEnded(world,
          await this.options.repository.listAuthorityEventsV2(this.options.host.room.id));
        this.journal = {
          version: 1, moduleId: this.options.module.moduleId, revision: this.options.module.revision,
          paused: false, finished, watermark: this.options.host.world.lastSequence,
          turns: finished ? [] : [{ trigger: { id: "start", kind: this.options.host.world.activeSceneEntityId ? "continue" : "start" },
            requestId: crypto.randomUUID(), phase: "pending" }],
        };
      }
      this.error = this.journal.turns.find(turn => turn.phase === "error")?.error;
      if (this.error) this.status = "error";
      await this.scan();
      await this.save();
      this.notify();
    });
    this.kick();
  }
  /** Observe only real investigator activity. Host/model output can never trigger itself. */
  async observe(): Promise<void> {
    await this.serialize(async () => { if (this.journal && !this.disposed) { await this.scan(); await this.save(); this.notify(); } });
    this.kick();
  }
  private async scan(): Promise<void> {
    const journal = this.journal!;
    const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
    for (const event of events) {
      if (event.sequence <= journal.watermark) continue;
      journal.watermark = Math.max(journal.watermark, event.sequence);
      if (journal.finished || event.sender.role !== "player" || event.audience.kind !== "room"
        || event.type === "chat.message" && event.payload.pregenClaim
        || !["chat.message", "check.requested", "dice.result"].includes(event.type)) continue;
      if (journal.turns.some(turn => turn.trigger.id === event.eventId)) continue;
      journal.turns.push({ trigger: { id: event.eventId, kind: "event", eventId: event.eventId }, requestId: crypto.randomUUID(), phase: "pending" });
    }
  }
  async continue(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      const failed = this.journal.turns.find(turn => turn.phase === "error");
      if (failed) {
        failed.phase = failed.actions ? "applying" : "pending";
        failed.correction = failed.error?.slice(0, 2_000);
        if (!failed.actions) failed.requestId = crypto.randomUUID();
        delete failed.error;
      } else if (!this.journal.turns.some(turn => turn.phase === "pending" || turn.phase === "applying")) {
        this.journal.turns.push({ trigger: { id: crypto.randomUUID(), kind: "continue" }, requestId: crypto.randomUUID(), phase: "pending" });
      }
      this.error = undefined;
      this.status = "idle";
      this.journal.paused = false;
      this.journal.finished = false;
      await this.save(); this.notify();
    });
    this.kick();
  }
  async pause(): Promise<void> {
    // Abort immediately; the next provider or commit boundary observes this before publishing.
    if (this.journal) this.journal.paused = true;
    this.abort?.abort(new Error("单人 KP 已暂停"));
    await this.serialize(async () => { if (this.journal) await this.save(); this.notify(); });
  }
  async resume(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      this.journal.paused = false;
      await this.scan(); await this.save(); this.notify();
    });
    this.kick();
  }
  async cancel(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort(new Error("本次 KP 回合已取消"));
    await this.serialize(async () => {
      if (!this.journal) return;
      for (const turn of this.journal.turns) {
        if (["pending", "applying", "error"].includes(turn.phase)) turn.phase = "cancelled";
      }
      this.error = undefined; this.status = "idle";
      await this.save(); this.notify();
    });
  }
  dispose(): void { this.disposed = true; this.abort?.abort(); this.listeners.clear(); }
  private kick(): void {
    if (this.busy || this.disposed || !this.journal || this.journal.paused || this.journal.finished || this.status === "error") return;
    const turn = this.journal.turns.find(item => item.phase === "pending" || item.phase === "applying");
    if (!turn) { this.status = "idle"; this.notify(); return; }
    this.busy = true;
    void this.execute(turn).catch(cause => {
      // Persistence can itself fail while recording a provider/commit error.
      // Surface that failure instead of leaving an unhandled async rejection.
      this.status = "error";
      this.error = cause instanceof Error ? cause.message : String(cause);
      this.notify();
    }).finally(() => { this.busy = false; this.kick(); });
  }
  private async execute(turn: TurnRecord): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    try {
      if (!turn.actions) {
        this.status = "thinking"; this.notify();
        const world = this.currentWorld();
        turn.baseline = world.lastSequence;
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        const request = buildSoloKeeperTurnRequest(this.options, turn.requestId, turn.trigger, world, events, turn.pendingArrivals);
        if (turn.correction) request.context.correction = { reason: turn.correction };
        // Persist the trigger and request identity before starting provider work.
        await this.serialize(() => this.save());
        // One focused repair gives the model the actual rejected field/reference,
        // not a generic request to try again. No room action commits before success.
        for (let attempt = 0; attempt < (turn.pendingArrivals ? 1 : 2); attempt++) {
          let output: SoloKeeperTurnOutput | undefined;
          let providerReturned = false;
          try {
            const raw = await this.runTurn(request, abort.signal);
            providerReturned = true;
            output = soloKeeperTurnOutputSchema.parse(raw);
            if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
            if (this.options.host.world.lastSequence !== turn.baseline) throw new Error("调查状态已经变化；请继续以当前现场重新裁定");
            validateSoloKeeperResponse(output, this.options.module, turn.trigger, request.context.world);
            const actions = await planSoloKeeperActions(output, this.options.module, world, this.options.host.localSeat, { sourceText: this.options.sourceText, events });
            if (turn.pendingArrivals) validateKeeperArrivals(actions, world, turn.pendingArrivals);
            else validateKeeperViewpointProgress(actions);
            turn.actions = actions;
            break;
          } catch (cause) {
            if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
            if (turn.pendingArrivals || attempt > 0 || this.options.host.world.lastSequence !== turn.baseline) throw cause;
            // The default provider masks its upstream errors. Injected providers
            // can explicitly identify transient failures without exposing details.
            const retryable = typeof cause === "object" && cause !== null && "retryable" in cause
              ? cause.retryable === true : this.options.runTurn === undefined;
            if (!providerReturned && (!retryable || cause instanceof Error && cause.name === "AbortError")) throw cause;
            const reason = providerReturned ? (cause instanceof Error ? cause.message : String(cause)).slice(0, 2_000)
              : "上次调用未返回可用的结构化回合。请按当前现场重新生成完整回合，只使用已授权操作，未使用的可选字段填 null 或省略。";
            turn.correction = reason;
            turn.requestId = crypto.randomUUID();
            request.requestId = turn.requestId;
            request.context.correction = { reason, ...(output ? { previousOutput: output } : {}) };
            await this.serialize(() => this.save());
          }
        }
        if (!turn.actions) throw new Error("KP 没有返回可执行裁定");
        turn.phase = "applying";
        await this.serialize(() => this.save());
      }
      this.status = "applying"; this.notify();
      for (const action of turn.actions) {
        if (abort.signal.aborted || this.disposed || this.journal!.paused || turn.phase === "cancelled") return;
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        if (events.some(event => event.causedByCommandId === action.commandId)) continue;
        const plannedIds = new Set<string>(turn.actions.map(item => item.commandId));
        if (events.some(event => event.sequence > turn.baseline! && !plannedIds.has(event.causedByCommandId ?? ""))) {
          throw new Error("现场已出现新行动，未执行的旧裁定已停止；请取消后继续");
        }
        if (action.roll) await this.options.host.rollDiceConfirmed(action.roll, { kind: "room" }, action.commandId);
        else {
          const proposal = action.weaponDamageWrite ? weaponDamageCardProposal(action.weaponDamageWrite, this.currentWorld(), events, this.options.module)
            : action.rewardWrite ? rewardCardProposal(action.rewardWrite, this.currentWorld(), events) : action.proposal;
          validateProposal(this.currentWorld(), proposal, this.options.host.localSeat, action.commandId);
          await this.options.host.submitConfirmed(proposal, action.commandId);
        }
        // A crash between commit and journal write is recovered by causedByCommandId above.
        await this.serialize(() => this.save());
      }
      turn.phase = "done";
      const pendingArrivals = !turn.pendingArrivals && keeperPendingArrivals(turn.actions, this.currentWorld());
      if (pendingArrivals) {
        this.journal!.turns.splice(this.journal!.turns.indexOf(turn) + 1, 0, {
          trigger: { ...turn.trigger, kind: "continue" }, requestId: crypto.randomUUID(), phase: "pending", pendingArrivals,
        });
      }
      if (turn.actions.some(action => action.proposal.type === "table.action" && action.proposal.payload.action.kind === "story.ending")) {
        this.journal!.finished = true;
        for (const queued of this.journal!.turns) if (queued !== turn && queued.phase === "pending") queued.phase = "cancelled";
      }
      this.status = "idle"; this.error = undefined;
      await this.serialize(async () => { await this.scan(); await this.save(); });
    } catch (cause) {
      if (!abort.signal.aborted && !this.disposed && turn.phase !== "cancelled") {
        turn.phase = "error";
        turn.error = cause instanceof Error ? cause.message : String(cause);
        // A stale provider result has no actions, so explicit Continue can generate from current state.
        this.error = turn.error; this.status = "error";
        await this.serialize(() => this.save());
      }
    } finally {
      if (this.abort === abort) this.abort = undefined;
      if (abort.signal.aborted && this.status !== "error") this.status = "idle";
      this.notify();
    }
  }
}

export function buildSoloKeeperTurnRequest(
  options: Pick<SoloKeeperEngineOptions, "module" | "provider" | "model" | "sourceText">,
  requestId: string,
  trigger: SoloKeeperTrigger,
  world: RoomWorldStateV2,
  events: readonly RoomEventV2[],
  pendingArrivals?: KeeperArrival[],
): SoloKeeperTurnRequest {
  assertSoloKeeperModuleIdentity(options.module, world);
  const selected = keeperSceneContext(options.module, options.sourceText, world, events, trigger);
  const openingSceneCandidates = trigger.kind === "start" && !world.activeSceneEntityId
    ? openingCandidates(selected.module, options.module) : undefined;
  return {
    requestId, provider: options.provider, model: options.model,
    context: {
      // Extension namespaces can contain attachment storage records, inline images,
      // and local import metadata. None of those are scenario evidence.
      module: selected.module,
      sourceCoverage: selected.retrieval.evidence.length ? "original-excerpt" : "structured-only",
      retrieval: selected.retrieval,
      world: {
        ...(pendingArrivals?.length ? { pendingArrivals } : {}),
        ...(world.tableStory.hearingAuthorizations.size ? { hearingAuthorizations: [...world.tableStory.hearingAuthorizations.values()].map(({ eventId, quote, speakerSeatId, tableSeatIds }) => ({ eventId, quote, speakerSeatId, tableSeatIds })) } : {}),
        viewpoint: { location: world.tableStory.viewpoint.location,
          locationsBySeat: Object.fromEntries(world.tableStory.viewpoint.locationsBySeat) },
        settlement: { rules: keeperRewardRules(options.module, options.sourceText), receipts: [...world.latestCharacters.values()].flatMap(keeperRewardReceipts).filter(receipt => receipt.roomId === world.roomId), ...(keeperManualRewardNotices(world).length ? { manualNotices: keeperManualRewardNotices(world) } : {}) },
        lastSequence: world.lastSequence,
        weaponDamageReceipts: keeperWeaponDamageReceipts(world, events, options.module),
        ...(world.activeModule ? { activeModule: world.activeModule } : {}),
        ...(world.activeSceneEntityId ? { activeSceneEntityId: world.activeSceneEntityId } : {}),
        ...(openingSceneCandidates?.length ? { openingSceneCandidates } : {}),
        entities: [...world.entities.values()].map(entity => ({
          entityId: entity.entityId, revision: entity.revision, kind: entity.kind, name: entity.name,
          description: entity.description, audience: entity.audience, artifactIds: entity.artifactIds,
          data: { sourceRef: entity.data.sourceRef, soloModuleSceneId: entity.data.soloModuleSceneId, soloModuleNpcId: entity.data.soloModuleNpcId },
        })),
        // 逐席发行的纸条不放进可能生成全桌叙述的通用资料。另行公开的版本有独立编号。
        artifacts: [...world.artifacts.values()].filter(artifact => !artifact.targetSeatIds && !isHumanKeeperWorkbenchArtifactV2(artifact)).map(artifact => {
          const ref = artifact.extensions.sourceRef as { moduleId?: string; revision?: number; kind?: string; id?: string } | undefined;
          return {
            artifactId: artifact.artifactId, revision: artifact.revision, kind: artifact.kind, title: artifact.title,
            description: artifact.description, body: artifact.body, audience: artifact.audience,
            archived: artifact.archived, locked: artifact.locked,
            ...(artifact.kind === "clue" && artifact.audience.kind === "room" && ref?.kind === "clue"
              && ref.moduleId === options.module.moduleId && ref.revision === options.module.revision
              && typeof ref.id === "string" && options.module.clues.some(clue => clue.id === ref.id) ? { sourceClueId: ref.id } : {}),
          };
        }),
        ...(Object.keys(world.tableInventory.items).length ? { inventoryItems: Object.values(world.tableInventory.items) } : {}),
        // Portable characters may contain a previous campaign's hooks, places,
        // private notes and full scene history in arbitrary prose. Mechanics and
        // identity travel with the sheet; backstory enters this scene via chat.
        investigators: [...world.latestCharacters.values()].map(character => ({
          id: character.id, name: character.name, ownerPeerId: character.ownerPeerId,
          occupation: character.occupation, characteristics: { ...character.characteristics },
          derived: { ...character.derived }, status: { ...character.status },
          skills: character.skills.map(skill => ({ id: skill.id, name: skill.name, value: skill.value })),
          allowedChecks: soloKeeperAllowedChecks(character),
          carriedWeapons: carriedWeapons(character),
        })), tableSeats: [...world.tableSeats.values()],
        checkRequests: [...world.checkRequests.values()], checkAuthorizations: [...world.checkAuthorizations.values()],
        checkClosures: [...world.checkClosures.values()], checkOutcomes: [...world.checkOutcomes.values()],
        facts: [...world.tableStory.facts].map(([eventId, text]) => ({ eventId, text })),
        endings: [...world.tableStory.endings].map(([causeEventId, title]) => ({ causeEventId, title })),
        tableActivities: { ...world.tableActivities, strokes: {} },
      },
      trigger, recentPublicEvents: selected.recentPublicEvents,
    },
  };
}

function keeperSceneContext(
  module: ModulePackageV1, sourceText: string | undefined, world: RoomWorldStateV2,
  events: readonly RoomEventV2[], trigger: SoloKeeperTrigger,
) {
  const selected = buildKeeperSceneContext(module, sourceText, world, events, trigger);
  const hybrid = selected.retrieval.hybridContext;
  const blueprint = hybrid && extractModuleV2Blueprint(module);
  if (!hybrid || !blueprint || trigger.kind === "start") return selected;
  const places = [...new Set(investigatorLocations(world).values())].filter(place => place !== DEFAULT_TABLE_LOCATION);
  const sessionStart = events.find(event => event.eventId === world.sessionId && event.type === "module.switched")?.sequence ?? 0;
  const declarations = new Map<string, string>();
  const investigators = new Map([...world.tableSeats.values()].flatMap(seat => seat.gameRole === "investigator" && seat.occupantSeatId
    ? [[seat.occupantSeatId, seat.aiAssignmentId] as const] : []));
  for (const event of events) {
    if (event.sequence > sessionStart && event.sequence <= world.lastSequence
      && event.type === "chat.message" && event.audience.kind === "room" && !event.heardBy?.length
      && !event.payload.persona && !event.payload.pregenClaim && (investigators.has(event.sender.seatId)
        ? investigators.get(event.sender.seatId) === event.sender.extensions.tableAiAssignmentId
        : !world.sharedTable && event.sender.role === "player")) declarations.set(event.sender.seatId, event.payload.message);
  }
  const fold = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const locationTerms = usesHauntingLocationTerms(module, blueprint) ? hauntingLocationTerms : [];
  const targets = new Set([...blueprint.scenes.map(scene => scene.name),
    ...blueprint.locations.flatMap(location => [location.trueName, location.safePublicName, ...location.aliases])]);
  const translated = (text: string) => new Set(locationTerms.flatMap(([pattern, names]) => pattern.test(text) ? names.filter(name => targets.has(name)) : []));
  const recentTerms = translated([...declarations.values()].join("\n"));
  const candidates = places.map(place => {
    const names = translated(place);
    const scenes = blueprint.scenes.filter(scene => fold(scene.name) === fold(place) || names.has(scene.name));
    const locations = blueprint.locations.filter(location => [location.id, location.safePublicName, location.trueName, ...location.aliases]
      .some(name => fold(name) === fold(place) || names.has(name)));
    return { place, scenes, locationIds: locations.length === 1 ? [locations[0]!.id] : [] };
  });
  const latestFocus = events.filter(event => event.sequence > sessionStart && event.type === "scene.focused").at(-1);
  const latestMove = events.filter(event => event.sequence > sessionStart && event.type === "table.action"
    && event.payload.action.kind === "story.viewpoint" && event.payload.action.tableSeatIds.length).at(-1);
  const destinations = candidates.flatMap(candidate => candidate.scenes);
  const preferred = candidates.find(candidate => candidate.place === world.tableStory.viewpoint.location)?.scenes[0] ?? destinations[0];
  const focusChanged = latestMove && (!latestFocus || latestMove.sequence > latestFocus.sequence) && candidates.some(
    candidate => candidate.scenes.length || candidate.locationIds.length);
  const terms = [...places, ...declarations.values(), ...destinations.map(scene => scene.name),
    ...recentTerms];
  if (!terms.length) return selected;
  const { query } = hybrid;
  const activeLocationRefs = [...new Set([...(focusChanged ? [] : query.activeLocationRefs ?? []),
    ...candidates.flatMap(candidate => [...candidate.locationIds, ...candidate.scenes.flatMap(scene => scene.locationIds)])])];
  const activeSceneId = focusChanged ? preferred?.id : query.activeSceneId;
  const focusedQuery = { ...query, activeSceneId, activeLocationRefs,
    queryText: [...new Set([...terms, query.queryText])].join("\n").slice(0, 120_000) };
  const rag = queryHybridModuleGraphRag({ ...focusedQuery, blueprint, sourceTextsById: sourceText ?? "", maxEvidenceChars: 16_000 });
  const selectedSceneIds = new Set(rag.selectedSceneIds);
  const locations = new Set(rag.selectedLocationIds);
  return {
    ...selected,
    // A fresh slice keeps local evidence expansion on this same updated query.
    module: { ...selected.module,
      scenes: [...selected.module.scenes.filter(scene => selectedSceneIds.has(scene.id)),
        ...module.scenes.filter(scene => selectedSceneIds.has(scene.id) && !selected.module.scenes.some(old => old.id === scene.id))],
      locations: [...selected.module.locations.filter(location => locations.has(location.id)),
        ...module.locations.filter(location => locations.has(location.id) && !selected.module.locations.some(old => old.id === location.id))] },
    retrieval: { ...selected.retrieval, selectedSceneIds: rag.selectedSceneIds,
      hybridContext: { ...hybrid, query: focusedQuery }, warnings: rag.warnings,
      evidence: rag.evidence.map(({ reason, rrfScore: _score, ...chunk }) =>
        ({ ...chunk, reason: reason === "global-sentinel" ? "global-condition" as const
          : reason === "graph-neighborhood" || reason === "backpack-carrier" ? "source-reference" as const : "scene-and-query" as const })) },
  };
}

/** Module switches start a new room session while retaining prior story facts. */
export function keeperSessionEnded(world: RoomWorldStateV2, events: readonly RoomEventV2[]): boolean {
  const sessionStart = events.find(event => event.type === "module.switched" && event.eventId === world.sessionId)?.sequence ?? 0;
  return events.some(event => event.sequence > sessionStart && event.type === "table.action" && event.payload.action.kind === "story.ending");
}

type HostSeat = RoomSessionV2["localSeat"];
function assertSoloKeeperModuleIdentity(module: ModulePackageV1, world: RoomWorldStateV2): void {
  if (world.activeModule && (world.activeModule.moduleId !== module.moduleId || world.activeModule.revision !== module.revision)) {
    throw new Error("当前房间模组已变化，主持上下文必须使用该房间的准确模组版本");
  }
}
function openingCandidates(selected: ModulePackageV1, module: ModulePackageV1) {
  const preferred = [...selected.scenes, ...selected.locations];
  return (preferred.length ? preferred : [...module.scenes, ...module.locations])
    .slice(0, 12).map(({ id, name }) => ({ id, name }));
}

function moduleSceneReference(module: ModulePackageV1, reference: string) {
  const sources = [...module.scenes, ...module.locations];
  const exactId = sources.find(source => source.id === reference);
  if (exactId) return exactId;
  const matches = sources.filter(source => source.name === reference);
  if (matches.length > 1) throw new Error(`showScene.sceneId 对应多个模组场景或地点。请用准确 ID：${matches.map(source => `[${source.id}] ${source.name}`).join("、")}`);
  return matches[0];
}

export function validateSoloKeeperOpening(output: SoloKeeperTurnOutput, module: ModulePackageV1, trigger: SoloKeeperTrigger,
  requestWorld?: Pick<SoloKeeperTurnRequest["context"]["world"], "activeSceneEntityId" | "openingSceneCandidates">): void {
  if (trigger.kind !== "start" || requestWorld?.activeSceneEntityId || module.scenes.length === 0 && module.locations.length === 0) return;
  if (!output.operations.some(operation => operation.kind === "showScene" && moduleSceneReference(module, operation.sceneId))) {
    const candidates = requestWorld?.openingSceneCandidates ?? openingCandidates(module, module);
    throw new Error(`开场必须提交 showScene，通过 sceneId 引用当前模组场景或地点的真实 ID；viewpoint 只切镜头。请从开场候选选择：${candidates.map(({ id, name }) => `[${id}] ${name}`).join("、")}`);
  }
}

/** A camera cut alone is not a Keeper response. Actual moves are preflighted below. */
export function validateSoloKeeperResponse(output: SoloKeeperTurnOutput, module: ModulePackageV1, trigger: SoloKeeperTrigger,
  requestWorld: SoloKeeperTurnRequest["context"]["world"]): void {
  validateSoloKeeperOpening(output, module, trigger, requestWorld);
  const beat = requestWorld.allAiBeat;
  const active = beat ? beat.kind !== "opening" : trigger.kind !== "start";
  if (active && !output.narration.trim() && output.operations.every(op => op.kind === "viewpoint" && !op.tableSeatIds.length)) {
    throw new Error("本拍没有可提交的新回应。请回答本拍调查员各自的问题、裁定行动或解释真实骰点。分处不同地点时用当地的 observe 或 npc 回答；切镜头无法完成本拍。");
  }
}

export function isKeeperAcknowledgementOnly(text: string): boolean {
  return /^(?:(?:本拍|本轮|上述|这些|各项|所有|[一二两三四五六七八九十0-9]+项)?(?:行动|提问|问题)(?:均|都)?(?:已经|已)(?:分别|逐一|全部)?(?:裁定|处理|回答|结算)(?:完毕)?|(?:all|(?:the )?(?:\d+|two|three|four)) (?:actions|questions) (?:have been|were|are) (?:adjudicated|handled|answered))[。.!！]?$/iu.test(text.trim());
}

/** The planner omits unchanged seats. A packet containing only these
 * viewpoint commits still owes the investigators a local response. */
export function keeperMoveOnlyArrivals(actions: readonly Pick<PlannedAction, "proposal" | "roll">[]): KeeperArrival[] | undefined {
  const byLocation = new Map<string, string[]>();
  for (const { proposal, roll } of actions) {
    if (roll || proposal.type !== "table.action" || proposal.payload.action.kind !== "story.viewpoint") return;
    const { location, tableSeatIds } = proposal.payload.action;
    if (tableSeatIds.length) byLocation.set(location, [...byLocation.get(location) ?? [], ...tableSeatIds]);
  }
  if (byLocation.size) return [...byLocation].map(([location, tableSeatIds]) => ({ location, tableSeatIds }));
}

/** Legacy moves can share a packet with local answers or unrelated mechanics.
 * Only the moved seats still missing their own arrival response need a follow-up. */
type KeeperArrivalAction = Pick<PlannedAction, "proposal" | "roll" | "rewardWrite" | "weaponDamageWrite">;

export function keeperPendingArrivals(
  actions: readonly KeeperArrivalAction[], world: RoomWorldStateV2,
): KeeperArrival[] | undefined {
  const pending = new Map<string, string>();
  const split = new Set(investigatorLocations(world).values()).size > 1;
  for (const action of actions) {
    const { proposal, roll } = action;
    if (!roll && proposal.type === "table.action" && proposal.payload.action.kind === "story.viewpoint") {
      for (const id of proposal.payload.action.tableSeatIds) pending.set(id, proposal.payload.action.location);
    } else {
      // Content can only cover moves already encountered in execution order.
      for (const [id, location] of pending) if (keeperArrivalCovered(action, world, location, id, split)) pending.delete(id);
    }
  }
  const byLocation = new Map<string, string[]>();
  for (const [id, location] of pending) byLocation.set(location, [...byLocation.get(location) ?? [], id]);
  return byLocation.size ? [...byLocation].map(([location, tableSeatIds]) => ({ location, tableSeatIds })) : undefined;
}

function keeperArrivalCovered(
  action: KeeperArrivalAction, world: RoomWorldStateV2, location: string, tableSeatId: string, split: boolean,
): boolean {
  const { proposal, roll, rewardWrite, weaponDamageWrite } = action;
  // Deferred writes replace their proposal at commit time. Their chat-shaped
  // placeholders are never published and cannot serve as an arrival response.
  if (roll || rewardWrite || weaponDamageWrite) return false;
  const seat = world.tableSeats.get(tableSeatId);
  if (!seat?.occupantSeatId) return false;
  if (proposal.audience.kind === "host" || proposal.heardBy && !proposal.heardBy.includes(tableSeatId)) return false;
  if (proposal.audience.kind === "seats" && !proposal.audience.seatIds.includes(seat.occupantSeatId)) return false;
  if (proposal.perceivedAt ? proposal.perceivedAt !== location : split && proposal.audience.kind === "room") return false;
  if (proposal.type === "check.requested") return proposal.payload.characterId === seat.characterId;
  if (proposal.type === "check.authorized" || proposal.type === "check.outcome.described" || proposal.type === "check.closed") {
    return world.checkRequests.get(proposal.payload.requestId)?.characterId === seat.characterId;
  }
  if (proposal.type === "chat.message") return !isKeeperAcknowledgementOnly(proposal.payload.message);
  return proposal.type === "scene.focused";
}

export function validateKeeperViewpointProgress(actions: readonly Pick<PlannedAction, "proposal" | "roll">[]): void {
  if (!keeperMoveOnlyArrivals(actions) && actions.every(({ proposal, roll }) =>
    !roll && proposal.type === "table.action" && proposal.payload.action.kind === "story.viewpoint")) {
    throw new Error("本拍没有可提交的新回应，请描述当前现场或裁定调查员行动；切镜头无法完成本拍");
  }
}

export function validateKeeperArrivals(
  actions: readonly KeeperArrivalAction[], world: RoomWorldStateV2, arrivals: readonly KeeperArrival[],
): void {
  if (actions.some(({ proposal }) => proposal.type === "table.action" && proposal.payload.action.kind === "story.viewpoint"
    && proposal.payload.action.tableSeatIds.length)) throw new Error("到达补叙只处理已提交的移动，请先交代这些席位抵达后的现场");
  const occupied = investigatorLocations(world);
  const split = new Set(occupied.values()).size > 1;
  const places = new Set(occupied.values());
  if (split && actions.some(({ proposal, roll }) => !roll && proposal.audience.kind === "room"
    && ["chat.message", "scene.focused", "entity.upserted", "artifact.upserted", "check.requested", "check.authorized",
      "check.closed", "check.outcome.described"].includes(proposal.type)
    && (!proposal.perceivedAt || !places.has(proposal.perceivedAt)))) {
    throw new Error("分头后的到达回应需要标明实际地点，请用 observe.location 或操作的 perceivedAt");
  }
  for (const { location, tableSeatIds } of arrivals) {
    for (const id of tableSeatIds) {
      const seat = world.tableSeats.get(id);
      if (!seat?.occupantSeatId || occupied.get(id) !== location) throw new Error("待补叙的调查员或地点已变化，请核对本桌现场");
      const covered = actions.some(action => keeperArrivalCovered(action, world, location, id, split));
      if (!covered) throw new Error(`请用当地 observe、showScene 或实际 check 补叙「${location}」的到达回应（${seat.name}）`);
    }
  }
}

function investigatorLocations(world: RoomWorldStateV2): Map<string, string> {
  return new Map([...world.tableSeats.values()].flatMap(seat => seat.gameRole === "investigator" && seat.occupantSeatId
    ? [[seat.tableSeatId, tableLocation(world, seat.occupantSeatId)] as const] : []));
}

export function validateAllAiKeeperProgress(
  actions: readonly Pick<PlannedAction, "proposal" | "roll">[], world: RoomWorldStateV2, keeper: HostSeat,
  events: readonly RoomEventV2[], beat: AllAiKeeperBeat,
): void {
  const locations = investigatorLocations(world);
  const basis = new Set(beat.eventIds);
  let advancedPosition = false;
  for (const { proposal, roll } of actions) {
    if (proposal.type === "table.action" && proposal.payload.action.kind === "story.viewpoint") {
      const { tableSeatIds, location, basisEventIds } = proposal.payload.action;
      // On a recovery beat, executing a cited departure gives its speaker a
      // new local turn. An action batch still needs its actual adjudications.
      if (beat.kind === "advance" && proposal.audience.kind === "room" && basisEventIds?.some(id => basis.has(id))
        && tableSeatIds.some(id => locations.has(id) && locations.get(id) !== location)) advancedPosition = true;
      for (const id of tableSeatIds) if (locations.has(id)) locations.set(id, location);
    }
    const publicContent = proposal.audience.kind === "room" && (["chat.message", "scene.focused", "artifact.upserted", "check.outcome.described"].includes(proposal.type)
      || proposal.type === "table.action" && proposal.payload.action.kind === "story.incident");
    const occupied = new Set(locations.values());
    if (!roll && publicContent && occupied.size > 1 && (!proposal.perceivedAt || !occupied.has(proposal.perceivedAt))) {
      throw new Error("提交这段回应时调查员分处不同地点；请用 observe.location 或其他操作的 perceivedAt 指明能听到回应的实际地点，即使它是当前镜头地点。");
    }
  }
  const visibleProgress = actions.some(({ proposal, roll }) => {
    if (proposal.audience.kind !== "room") return false;
    if (roll) return true;
    if (proposal.type === "table.action" && proposal.payload.action.kind === "story.viewpoint") return false;
    if (proposal.type === "table.action" && proposal.payload.action.kind === "story.incident"
      && isKeeperAcknowledgementOnly(proposal.payload.action.text)) return false;
    if (proposal.type === "chat.message") {
      return !isKeeperAcknowledgementOnly(proposal.payload.message)
        && !events.some(event => event.type === "chat.message" && event.sender.seatId === keeper.seatId
        && event.audience.kind === "room" && event.perceivedAt === proposal.perceivedAt
        && JSON.stringify(event.heardBy) === JSON.stringify(proposal.heardBy)
        && event.payload.persona?.entityId === proposal.payload.persona?.entityId
        && event.payload.message.trim() === proposal.payload.message.trim());
    }
    return proposal.type !== "entity.upserted";
  });
  if (keeperMoveOnlyArrivals(actions)) return; // The arrival beat also owes any original dice readback.
  if (!visibleProgress && !advancedPosition) throw new Error("本拍没有可提交的新回应。请逐一给出已引用行动的具体答复、当地可见后果、实际检定或必要的澄清；仅说已经裁定、切镜头或重复已说的话无法处理本拍。");
  const described = new Set(actions.flatMap(({ proposal }) => proposal.type === "check.outcome.described" ? [proposal.payload.requestId] : []));
  if (actions.some(({ proposal }) => proposal.type === "table.action" && proposal.payload.action.kind === "story.ending")) {
    const start = events.find(event => event.eventId === world.sessionId && event.type === "module.switched")?.sequence ?? 0;
    const closed = new Set(actions.flatMap(({ proposal }) => proposal.type === "check.closed" ? [proposal.payload.requestId] : []));
    const outstanding = events.find(event => event.sequence > start && event.type === "check.requested"
      && !world.checkClosures.has(event.payload.requestId) && !closed.has(event.payload.requestId)
      && !world.checkOutcomes.has(event.payload.requestId) && !described.has(event.payload.requestId));
    if (outstanding?.type === "check.requested") throw new Error(`本次调查的检定 ${outstanding.payload.requestId} 尚待裁定、掷骰或读回。请先处理该检定，再发布结局。`);
  }
  if (beat.kind !== "resolution") return;
  const requests = new Set(events.flatMap(event => {
    if (!basis.has(event.eventId) || event.type !== "dice.result") return [];
    if (event.payload.checkRequestId) return [event.payload.checkRequestId];
    if (!event.payload.npcAuthorizationId) return [];
    return world.tableStory.npcRollAuthorizations.get(event.payload.npcAuthorizationId)?.requestIds ?? [];
  }));
  for (const id of requests) {
    // An opposed check may legitimately await a new NPC roll before it has an outcome.
    const awaitingOpposition = actions.some(({ proposal }) => proposal.type === "table.action"
      && proposal.payload.action.kind === "story.npcRoll.authorize" && proposal.payload.action.requestIds.includes(id));
    if (!awaitingOpposition && !world.checkOutcomes.has(id) && !world.checkClosures.has(id) && !described.has(id)) {
      throw new Error(`真实检定 ${id} 的骰点已提交，请用 checkOutcome 记录本次结果及有依据的后果，调查员才能继续行动。`);
    }
  }
}
function validateProposal(world: RoomWorldStateV2, proposal: RoomEventProposalV2, sender: HostSeat, commandId: string): RoomWorldStateV2 {
  return reduceRoomWorldStateV2(world, {
    ...proposal, protocolVersion: 2, roomId: world.roomId!, eventId: commandId,
    causedByCommandId: commandId, sender, sequence: world.lastSequence + 1, occurredAt: new Date().toISOString(),
  } as RoomEventV2);
}
function normalizeCheckSkill(skill: string): string {
  const traditional: Record<string, string> = { 偵: "侦", 體: "体", 質: "质", 靈: "灵", 知: "知", 識: "识", 運: "运", 圖: "图", 書: "书", 館: "馆", 聽: "听", 學: "学", 醫: "医", 說: "说", 話: "话", 術: "术", 駕: "驾", 駛: "驶", 潛: "潜", 行: "行", 鬥: "斗", 閃: "闪", 避: "避", 檢: "检", 損: "损", 傷: "伤", 電: "电", 腦: "脑", 機: "机", 維: "维", 修: "修", 騙: "骗", 語: "语", 懼: "惧", 動: "动", 植: "植", 會: "会", 計: "计", 經: "经", 濟: "济", 慫: "怂", 嚇: "吓", 蹤: "踪", 縱: "纵", 貓: "猫", 裝: "装", 毆: "殴", 槍: "枪", 彈: "弹", 蘇: "苏", 魯: "鲁", 歷: "历", 鎖: "锁", 讀: "读", 騎: "骑", 導: "导", 喬: "乔", 悅: "悦", 評: "评", 級: "级", 爆: "爆", 破: "破" };
  return [...skill.trim().toLowerCase()].map(char => traditional[char] ?? char).join("").replace(/\s+/gu, "").replace(/检定$/u, "");
}
const characteristicNames: Record<string, keyof Coc7Character["characteristics"]> = { 力量: "str", 体质: "con", 体型: "siz", 敏捷: "dex", 外貌: "app", 智力: "int", 灵感: "int", 意志: "pow", 教育: "edu", 知识: "edu", 幸运: "luck" };
export function soloKeeperSkillTarget(character: Coc7Character, skill: string): number | undefined {
  const normalized = normalizeCheckSkill(skill);
  const matching = character.skills.filter(entry => normalizeCheckSkill(entry.name) === normalized || entry.id === skill);
  const values = new Set(matching.map(entry => entry.value));
  if (values.size > 1) return undefined;
  const target = ["san", "sanity", "理智", "心智"].includes(normalized)
    ? character.derived.sanity
    : matching[0]?.value ?? character.characteristics[(characteristicNames[normalized] ?? normalized) as keyof Coc7Character["characteristics"]];
  return typeof target === "number" && Number.isInteger(target) && target >= 1 && target <= 100 ? target : undefined;
}
export function soloKeeperAllowedChecks(character: Coc7Character): { skill: string; target: number }[] {
  const tokens = [...character.skills.map(skill => skill.name), ...Object.keys(characteristicNames), "SAN"];
  return [...new Set(tokens)].flatMap(skill => {
    const target = soloKeeperSkillTarget(character, skill);
    return target === undefined ? [] : [{ skill, target }];
  });
}

/** A positive mechanical projection: never copy weapon notes or source prose. */
export function carriedWeapons(character: Coc7Character) {
  const { damageBonus } = calculateBuild(character.characteristics.str + character.characteristics.siz);
  return (readChargenExtension(character)?.weapons ?? []).map(({ instanceId, snapshot }) => {
    const matches = character.skills.filter(skill => skill.id === (snapshot.skillId ?? snapshot.skillKey));
    const skill = matches.length === 1 ? matches[0] : undefined;
    let damage: string | null = null;
    try {
      const template = snapshot.halfDb ? snapshot.damage.replace(/\+\s*DB\b/gi, "+halfDB") : snapshot.damage;
      const resolved = resolveWeaponDamageExpression(template, damageBonus);
      if (resolved.length <= 64) damage = resolved;
    } catch { /* An invalid imported formula is unavailable, never guessed. */ }
    return { instanceId, name: snapshot.name, skillKey: snapshot.skillKey, skillId: skill?.id ?? null,
      skillTarget: skill && Number.isInteger(skill.value) && skill.value >= 1 && skill.value <= 100 ? skill.value : null,
      damage, ammo: snapshot.ammo, capacity: snapshot.capacity, malfunction: snapshot.malfunction };
  });
}

/** Older Keeper outputs had no binding fields. Recognize a directly declared
 * attack with a named item. A question about using a weapon or inspecting one
 * with the same skill must never consume a round. */
function namedAttackWeapon(character: Coc7Character, skill: string, reason: string): string | undefined {
  const clauses = reason.normalize("NFKC").toLowerCase().split(/[。！？!?；;，,\n]/u);
  const matchingSkills = character.skills.filter(entry => entry.id === skill || normalizeCheckSkill(entry.name) === normalizeCheckSkill(skill));
  const skillWeapons = carriedWeapons(character).filter(weapon => matchingSkills.some(entry => entry.id === weapon.skillId));
  // A bare shot declaration with one matching loaded-or-empty firearm is
  // unambiguous. Keep empty instances in the set so the reducer rejects them.
  const bareShot = /^(?:我?\s*(?:开枪|開槍|开火|開火|射击|射擊)|(?:i )?(?:shoot|open fire))[。.!！]?$/iu.test(reason.trim());
  const named = skillWeapons.filter(weapon => {
    if (bareShot) return weapon.skillKey.startsWith("firearms-");
    const name = weapon.name.normalize("NFKC").toLowerCase();
    return clauses.some(clause => {
      const index = clause.indexOf(name);
      if (index < 0 || /不|没|沒|未|禁止|避免|如果|假如|是否|能否|检查|檢查|维修|維修|装弹|裝彈|\b(?:not|never|without|if|inspect|repair|reload)\b/u.test(clause)) return false;
      const before = clause.slice(0, index).trimEnd();
      const after = clause.slice(index + name.length).trimStart();
      return /(?:用|以|持|举起|舉起|挥动|揮動|拿起)$/u.test(before) && /攻击|攻擊|开枪|開槍|射击|射擊|开火|開火|挥击|揮擊|刺向|砍向/u.test(after)
        || /\b(?:shoots?|shooting|attacks?|strikes?|fires?|firing)\b.*\b(?:with|using|the|his|her|my)$/u.test(before);
    });
  });
  if (named.length > 1) throw new Error("本次攻击匹配多件武器，请指定实际使用的 weaponInstanceId 与 skillId");
  return named[0]?.instanceId;
}

const damageReasonPrefix = "武器伤害 ";
const damageBindingSchema = z.object({ requestId: z.string().min(1).max(120), targetCharacterId: z.string().min(1).max(120).nullable() }).strict();
export const keeperWeaponDamageWriteSchema = z.object({ requestId: z.string().min(1).max(120), attackRollEventId: z.string().uuid(),
  targetCharacterId: z.string().min(1).max(120), rollCommandId: z.string().uuid(), expression: z.string().min(1).max(64),
  targetModule: z.object({ moduleId: entityIdSchema, revision: z.number().int().positive(),
    targetCharacterId: z.string().min(1).max(120), attackRollEventId: z.string().uuid() }).strict().optional(),
}).strict().refine(write => !write.targetModule || write.targetModule.targetCharacterId === write.targetCharacterId
  && write.targetModule.attackRollEventId === write.attackRollEventId, "module target confirmation mismatch");
export type KeeperWeaponDamageWrite = z.infer<typeof keeperWeaponDamageWriteSchema>;
const damageReceiptSchema = z.object({ roomId: z.string().min(1), requestId: z.string().min(1), attackRollEventId: z.string().uuid(),
  damageRollEventId: z.string().uuid(), expression: z.string().min(1), amount: z.number().int().nonnegative(),
  targetCharacterId: z.string().min(1), before: z.number().int().nonnegative(), after: z.number().int().nonnegative(), status: z.literal("applied") }).strict()
  .refine(row => row.after === Math.max(0, row.before - row.amount), "damage receipt HP mismatch");
const damageLedgerKey = "cocRoom.keeperWeaponDamage.v1";
function recordedDamage(character: Coc7Character, strict = true) {
  if (character.extensions[damageLedgerKey] === undefined) return [];
  const parsed = z.array(damageReceiptSchema).safeParse(character.extensions[damageLedgerKey]);
  if (!parsed.success) {
    if (!strict) return [];
    throw new Error("角色卡武器伤害回执损坏，不能忽略后继续扣除 HP");
  }
  return parsed.data;
}
function damageBinding(event: RoomEventV2) {
  if (event.type !== "dice.result" || event.audience.kind !== "room" || !isKeeperV2(event.sender)
    || event.payload.checkRequestId || event.payload.npcAuthorizationId || event.payload.tableCheckId
    || !event.payload.reason.startsWith(damageReasonPrefix)) return;
  try {
    const parsed = damageBindingSchema.safeParse(JSON.parse(event.payload.reason.slice(damageReasonPrefix.length)));
    return parsed.success ? parsed.data : undefined;
  } catch { return; }
}
function damageRollReason(requestId: string, targetCharacterId?: string): string {
  return damageReasonPrefix + JSON.stringify({ requestId, targetCharacterId: targetCharacterId ?? null });
}
function successfulWeaponAttack(world: RoomWorldStateV2, requestId: string, events: readonly RoomEventV2[]) {
  const request = world.checkRequests.get(requestId);
  const authorization = world.checkAuthorizations.get(requestId);
  const effect = authorization?.characterEffect;
  const attack = events.find(event => event.eventId === authorization?.resolvedByEventId);
  if (!request || request.audience.kind !== "room" || !authorization?.weaponInstanceId || !authorization.skillId
    || !authorization.resolvedSuccess || !effect?.weaponAttack || effect.weaponAttack.malfunctioned
    || effect.characterId !== request.characterId || effect.skillId !== authorization.skillId
    || effect.weaponAttack.instanceId !== authorization.weaponInstanceId
    || attack?.type !== "dice.result" || attack.audience.kind !== "room" || attack.payload.checkRequestId !== requestId
    || attack.payload.result.kind !== "percentile" || !attack.payload.result.check?.success) {
    throw new Error("武器伤害必须等待本桌公开、真实成功且未故障的武器绑定攻击骰");
  }
  return { request, authorization, attack };
}
function attackWeaponSnapshot(hit: ReturnType<typeof successfulWeaponAttack>, events: readonly RoomEventV2[]) {
  const entry = [...events].reverse().find(event => event.sequence < hit.attack.sequence
    && (event.type === "character.updated" || event.type === "table.seat.character.assigned")
    && event.payload.character?.id === hit.request.characterId);
  const character = entry && (entry.type === "character.updated" || entry.type === "table.seat.character.assigned") ? entry.payload.character : undefined;
  const weapon = character && carriedWeapons(character).find(item => item.instanceId === hit.authorization.weaponInstanceId);
  if (!weapon?.damage || weapon.skillId !== hit.authorization.skillId || weapon.skillTarget !== hit.authorization.target) {
    throw new Error("缺少攻击当时的准确武器与角色卡快照，伤害须由 KP 人工核实");
  }
  return weapon;
}

/** Only the original attack request can identify a victim. A later damage
 * operation, authorization note or incidental name cannot select another card.
 * Pending writes also require that name to still identify the same live card. */
function originalWeaponDamageTarget(hit: ReturnType<typeof successfulWeaponAttack>, events: readonly RoomEventV2[],
  world: RoomWorldStateV2, module?: ModulePackageV1, settlementRoster?: ReadonlyMap<string, Coc7Character>): string | null {
  if (hit.request.targetItemId || hit.request.targetItemName) return null;
  const reason = hit.request.reason.normalize("NFKC").trim();
  if (/[?？]|不|没|沒|未|如果|假如|是否|能否|\b(?:not|never|if|unless)\b/iu.test(reason)) return null;
  const characters = new Map<string, Coc7Character>();
  const npcNamesAtRequest = new Map<string, string>();
  for (const event of events) {
    if (event.sequence >= (hit.request.requestedSequence ?? hit.attack.sequence)) continue;
    if ((event.type === "character.updated" || event.type === "table.seat.character.assigned") && event.payload.character) {
      characters.set(event.payload.character.id, event.payload.character);
    }
    if (event.type === "entity.upserted" && event.payload.entity.kind === "npc") {
      npcNamesAtRequest.set(event.payload.entity.entityId, event.payload.entity.name);
    }
  }
  const attacker = characters.get(hit.request.characterId);
  const weapon = attacker && carriedWeapons(attacker).find(item => item.instanceId === hit.authorization.weaponInstanceId);
  if (!attacker || !weapon) return null;
  const escaped = (value: string) => value.normalize("NFKC").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const actor = `(?:我|${escaped(attacker.name)})?`;
  const equipment = `(?:(?:用|使用|以|持)\\s*${escaped(weapon.name)}\\s*)?`;
  const direct = new RegExp(`^${actor}\\s*${equipment}(?:攻击|攻擊|射向|打向|刺向|砍向|击中|擊中)\\s*(.+)$`, "u");
  const shot = new RegExp(`^${actor}\\s*${equipment}(?:向|朝|对|對)\\s*(.+?)\\s*(?:开枪|開槍|开火|開火|射击|射擊)$`, "u");
  const english = new RegExp(`^(?:I|${escaped(attacker.name)})\\s+(?:attack|attacks|shoot|shoots|strike|strikes)\\s+(.+)$`, "iu");
  // Accept a direct attack declaration. Extracting one clause from a longer
  // account can turn someone else's reported or hypothetical attack into this hit.
  const declaration = reason.replace(/[。.！!]+$/u, "").trim();
  const target = (direct.exec(declaration)?.[1] ?? shot.exec(declaration)?.[1] ?? english.exec(declaration)?.[1])?.trim();
  if (!target) return null;
  if (/^(?:我?(?:自己|本人|自身)|myself|self)$/iu.test(target)) return hit.request.characterId;
  const fold = (value: string) => value.normalize("NFKC").trim().toLowerCase();
  const blueprint = module && extractModuleV2Blueprint(module);
  const npcNames = [
    ...[...world.entities.values()].filter(entity => entity.kind === "npc").map(entity => entity.name),
    ...npcNamesAtRequest.values(),
    ...(module?.npcs.map(npc => npc.name) ?? []),
    ...(blueprint?.npcs.flatMap(npc => [npc.trueName, npc.safePublicAlias, ...npc.aliases]) ?? []),
  ];
  // Naming the attacker can also name a scene NPC. Only a reflexive attack
  // target above authorizes self-damage; names never imply that intent.
  const targetName = fold(target);
  const matches = [...characters.values()].filter(character => fold(character.name) === targetName);
  const original = matches[0];
  if (!original || matches.length !== 1 || original.id === hit.request.characterId
    || npcNames.some(name => fold(name) === targetName)) return null;
  if (settlementRoster) {
    const currentMatches = [...settlementRoster.values()].filter(character => fold(character.name) === targetName);
    if (currentMatches.length !== 1 || currentMatches[0]?.id !== original.id) return null;
  }
  return original.id;
}

function assertWeaponDamageTarget(hit: ReturnType<typeof successfulWeaponAttack>, targetCharacterId: string, events: readonly RoomEventV2[],
  world: RoomWorldStateV2, module?: ModulePackageV1): void {
  if (originalWeaponDamageTarget(hit, events, world, module, world.latestCharacters) !== targetCharacterId) {
    throw new Error("自动 HP 结算必须匹配原攻击请求中明确确认的完整目标；不能替换受伤角色或推定攻击者受伤，目标不明时请 KP 人工结算");
  }
}

/** Readback is derived from committed dice and exact card receipts, not narration. */
export function keeperWeaponDamageReceipts(world: RoomWorldStateV2, events: readonly RoomEventV2[], module?: ModulePackageV1) {
  return events.flatMap(event => {
    const binding = damageBinding(event);
    if (!binding || event.type !== "dice.result" || event.payload.result.kind !== "standard") return [];
    let attack: ReturnType<typeof successfulWeaponAttack>;
    try { attack = successfulWeaponAttack(world, binding.requestId, events); } catch { return []; }
    if (event.sequence <= attack.attack.sequence) return [];
    const applied = binding.targetCharacterId ? world.latestCharacters.get(binding.targetCharacterId) : undefined;
    const receipt = applied && recordedDamage(applied, false).find(row => row.roomId === world.roomId && row.requestId === binding.requestId
      && row.damageRollEventId === event.eventId && row.attackRollEventId === attack.attack.eventId
      && row.targetCharacterId === binding.targetCharacterId && row.amount === Math.max(0, event.payload.result.total)
      && row.expression === event.payload.result.expression);
    const written = receipt && originalWeaponDamageTarget(attack, events, world, module) === binding.targetCharacterId
      && events.some(update => update.type === "character.updated" && update.sequence > event.sequence
      && update.audience.kind === "room" && isKeeperV2(update.sender) && update.payload.character.id === receipt.targetCharacterId
      && update.payload.character.derived.hitPoints === receipt.after
      && recordedDamage(update.payload.character, false).some(row => JSON.stringify(row) === JSON.stringify(receipt)));
    return [{ requestId: binding.requestId, attackRollEventId: attack.attack.eventId, damageRollEventId: event.eventId,
      expression: event.payload.result.expression, amount: Math.max(0, event.payload.result.total),
      ...(binding.targetCharacterId ? { targetCharacterId: binding.targetCharacterId } : {}),
      ...(receipt && written ? { before: receipt.before, after: receipt.after, status: "applied" as const } : { status: "manual" as const }) }];
  });
}

/** Runs only after the room returned the planned real die. The victim is bound
 * into that die's reason, so a resumed write cannot substitute another card. */
export function weaponDamageCardProposal(candidate: KeeperWeaponDamageWrite, world: RoomWorldStateV2, events: readonly RoomEventV2[],
  module?: ModulePackageV1): RoomEventProposalV2 {
  const write = keeperWeaponDamageWriteSchema.parse(candidate);
  const hit = successfulWeaponAttack(world, write.requestId, events);
  if (module) assertSoloKeeperModuleIdentity(module, world);
  const activeModule = world.activeModule ?? module;
  if (write.targetModule && activeModule && (write.targetModule.moduleId !== activeModule.moduleId
    || write.targetModule.revision !== activeModule.revision)) throw new Error("伤害目标确认与当前模组版本不符，请 KP 重新核实");
  assertWeaponDamageTarget(hit, write.targetCharacterId, events, world, module);
  // Old journals did not retain the module-name ambiguity check. Explicit
  // reflexives remain sufficient, but named victims need revalidation or the
  // exact confirmation persisted by the planner before its real damage die.
  if (!module && !write.targetModule && write.targetCharacterId !== hit.request.characterId) {
    throw new Error("旧伤害写卡缺少模组目标确认，请提供当前模组核实 NPC 同名后再结算");
  }
  const character = world.latestCharacters.get(write.targetCharacterId);
  const roll = events.find(event => event.type === "dice.result" && event.causedByCommandId === write.rollCommandId);
  if (!character || hit.attack.eventId !== write.attackRollEventId || roll?.type !== "dice.result"
    || roll.payload.result.kind !== "standard" || roll.sequence <= hit.attack.sequence
    || roll.payload.result.expression !== write.expression || roll.payload.reason !== damageRollReason(write.requestId, write.targetCharacterId)
    || damageBinding(roll)?.targetCharacterId !== character.id) throw new Error("伤害写卡必须对应本次真实伤害骰与原定受伤角色");
  if (attackWeaponSnapshot(hit, events).damage !== write.expression) throw new Error("伤害骰与攻击当时的武器公式不符");
  if (recordedDamage(character).some(row => row.roomId === world.roomId && row.requestId === write.requestId)) {
    throw new Error("本次攻击伤害已经写卡，不能重复扣除 HP");
  }
  if (events.some(event => event.sequence > roll.sequence
    && (event.type === "character.updated" || event.type === "table.seat.character.assigned")
    && event.payload.character?.id === character.id)) throw new Error("伤害骰之后受伤角色卡已有改动，请 KP 核实后人工结算，避免重复扣除 HP");
  const amount = Math.max(0, roll.payload.result.total);
  const before = character.derived.hitPoints;
  const after = Math.max(0, before - amount);
  const receipt = damageReceiptSchema.parse({ roomId: world.roomId, requestId: write.requestId, attackRollEventId: hit.attack.eventId,
    damageRollEventId: roll.eventId, expression: write.expression, amount, targetCharacterId: character.id, before, after, status: "applied" });
  const seat = [...world.tableSeats.values()].find(item => item.characterId === character.id);
  return { type: "character.updated", audience: { kind: "room" }, payload: {
    expectedCharacterRevision: world.characterRevisions.get(character.id) ?? 0,
    ...(seat ? { expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0 } : {}),
    character: { ...character, derived: { ...character.derived, hitPoints: after }, updatedAt: new Date().toISOString(),
      extensions: { ...character.extensions, [damageLedgerKey]: [...recordedDamage(character), receipt] } },
  } };
}

/** A cited departure sentence cannot borrow an unrelated sentence's intent. */
function movementStatement(message: string, quote: string, location: string): string {
  const destination = message.indexOf(quote) + quote.indexOf(location);
  let start = destination;
  let end = destination + location.length;
  const boundary = /[。！？.!?\n]/u;
  // Ignore ellipses as sentence boundaries while preserving the quote offsets.
  const boundaryText = message.replace(/\.{2,}|…+/gu, ellipsis => " ".repeat(ellipsis.length));
  while (start > 0 && !boundary.test(boundaryText[start - 1]!)) start--;
  while (end < message.length && !boundary.test(boundaryText[end]!)) end++;
  // A deferral, hold or alternative can cancel the departure after the destination.
  const trailingText = message.slice(destination + location.length);
  const target = location.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const sameTarget = String.raw`(?:先|直接|快|赶紧)?(?:去|前往|赶往|到|回|往)${target}(?=$|[，,；;。！？.!?\s…])`;
  const alternative = new RegExp(String.raw`(?:(?:^|[，,；;。！？.!?\s…])还是|还是(?=去|前往|赶往|到|回|往|留|待|先))(?!${sameTarget})`, "u");
  const followUpQuestion = /^\s*[。，,；;….]*\s*(?:吗|呢|行不行|好不好|可以吗|对不对|是不是)/u;
  if (deferredMovement.test(trailingText) || explicitStay.test(trailingText) || /或者|抑或|要么/u.test(trailingText)
    || alternative.test(trailingText) || followUpQuestion.test(trailingText)
    || (/还是/u.test(trailingText) && /[?？]/u.test(trailingText))) return "";
  const terminator = /^[。！？.!?\n]+/u.exec(boundaryText.slice(end))?.[0] ?? "";
  return /[?？]/u.test(terminator) ? "" : message.slice(start, end);
}

const conditionalMovement = /(?:[?？]|吗|行不行|好不好|可不可以|能不能|要不要|去不去|是否|谁去|怎么去|哪儿|哪里|未必|不一定|假装|如果|要是|万一|不去|不进|不離開|不离开|别去|不要去|还没|尚未|假如|能否|誰去|怎麼去|有人去|想让|让你|让他|让她|叫你|叫他|叫她|建议|提议|邀请|或者|抑或|要么|或去|是.+还是|等.+再|(?:嗎|么|麼|呢)$|\b(?:if|unless|won't|wouldn't|not going|don't go)\b)/iu;
const deferredMovement = /(?:先放|放一放|缓一缓|暂缓|再说|改天|明天|晚点|以后|回头|下次|算了)/u;
// A negative must govern a motion predicate; 不/没/别/未 inside an adverb
// such as 毫不犹豫 or 特别快 does not negate the departure.
const negatedMovement = /(?:不|没|沒|未|勿|莫|非)(?:是|曾|有|再|要|会|會|能|愿意|願意|愿|願|想|准备|準備|打算|决定|決定|立刻|马上|馬上|直接|先|快|快步|赶紧|趕緊)*(?:去|往|到|进|進|入|回|走|跑|冲|衝|奔|前往|赶往|趕往|出发|出發|动身|動身|起身|返回|进入|進入|抵达|抵達)/u;
// Modal refusals govern the rest of their clause, including free-form modifiers
// such as 独自 or 小心翼翼地. Adverbs like 毫不犹豫 and 没命 stay affirmative.
const modalNegatedMovement = /(?:不会|不會|不能|不想|不打算|没打算|沒打算|未曾|并未|並未|没有|沒有|不要|不用|不必|不准备|不準備|没准备|沒準備)[^，,：:；;。！？.!?\n]*(?:去|往|到|进|進|入|回|走|跑|冲|衝|奔|前往|赶往|趕往|出发|出發|动身|動身|起身|返回|进入|進入|抵达|抵達)/u;
const prohibitiveMovement = /^(?:也|先|就|这就|這就|现在|現在|暂时|暫時|暂且|暫且|还是|還是|决定|決定|准备|準備|千万|千萬)*(?:别|別)/u;
const explicitStay = /(?:^|[^不别没未])(?:原地|留下(?!的)|留守|留在这|待在这|先不动|暂不动|不动了?|不走了?|先不去|暂不去|不去了?)|等一等|先等等|停下|算了|(?:^|[。！？.!?；;，,\n])\s*(?:我?(?:还是|先|决定|就|这就)*(?:等你|等等|慢着|且慢|先别|别去)|我(?:还是|先)?(?:留在|留这|留這|待在|呆在)|我(?:还是|先)?留(?=[，,。！？.!?；;\s]|$))/u;

function affirmativeMovement(statement: string, destination: string): boolean {
  // Ellipses do not end a nominalized phrase. Keep offsets for the destination suffix.
  const nominalizationText = statement.replace(/\.{2,}|…+/gu, ellipsis => " ".repeat(ellipsis.length));
  if (conditionalMovement.test(statement) || deferredMovement.test(statement) || /去[^。！？.!?\n;；]*的事|([\u4e00-\u9fff]{1,2})不\1/u.test(nominalizationText)) return false;
  const index = statement.indexOf(destination);
  if (index < 0 || /^[^。！？.!?\n;；]*的事/u.test(nominalizationText.slice(index + destination.length))) return false;
  const leadIn = /^[\s，,]*(?:那|我看|既然这样)?(?:我|我们|咱们)?还是(?:先|直接|快|赶紧)?(?=去|前往|赶往|到|回|往)/u.exec(statement);
  if (/还是/u.test(statement) && (!leadIn || statement.split("还是").length !== 2)) return false;
  const prefix = (leadIn ? `我${statement.slice(leadIn[0].length, index)}` : statement.slice(0, index)).trim();
  const clause = prefix.split(/[，,：:；;]/u).at(-1)!.trim();
  if (/^i\s+(?:(?:am|will|now|just)\s+)*(?:go(?:ing)?|head(?:ing)?|walk(?:ing)?|return(?:ing)?)\s+(?:to|towards?|into|back to)\s*$/iu.test(clause)) return true;
  if (/看着|看著|看见|看見|目送|听说|聽說|想知道|希望|我想/u.test(prefix)) return false;
  const subject = /^(?:我们|我們|咱们|咱們|我|自己)/u.exec(clause);
  const action = clause.slice(subject?.[0].length ?? 0).trim();
  // An own-seat declaration can use natural motion verbs and modifiers rather
  // than one closed phrase list. Requests, refusals and someone else's action
  // still cannot authorize a move. Bare motion ("去市政厅查档案") is an action.
  if (negatedMovement.test(action) || modalNegatedMovement.test(action) || prohibitiveMovement.test(action)
    || /让|讓|叫|请|請|派|命令|要求|安排|拜托|拜託|建议|建議|提议|提議|邀请|邀請/u.test(action)) return false;
  // Looking, speaking or thinking toward a place does not move the speaker.
  // A final locomotion predicate can still follow that earlier activity.
  const locomotion = /(?:走|跑|冲|衝|奔|迈|邁|爬|游|飞|飛|移动|移動)(?:向|往|到|去|进|進|入|回)?$|(?:前往|赶往|趕往|出发去|出發去|返回|进入|進入|抵达|抵達)$/u;
  if (/(?:看|望|瞥|瞪|瞄|瞧|面|朝|指)向|(?:看|望|瞧|说|說|提|谈|談|聊|讲|講|念|读|讀|写|寫|想)到|说起|說起|讨论|討論|^想/u.test(action)
    && !locomotion.test(action)) return false;
  if (/^(?:(?:正|先|直接|独自|獨自|一起|快步|慢慢)地?)*(?:朝|向)$/u.test(action)) {
    const afterDestination = statement.slice(index + destination.length).trimStart();
    return /^(?:快步|慢慢|径直|徑直)?(?:走|跑|奔|冲|衝)(?:去|来|來|过去|過去)/u.test(afterDestination);
  }
  if (!subject && !/^(?:也|先|就|这就|這就|现在|現在|立刻|马上|馬上|直接|一起|接着|接著)*(?:去|往|到|进|進|回|走|跑|冲|衝|奔|前往|赶往|趕往|出发|出發|动身|動身|起身|返回|进入|進入|抵达|抵達)/u.test(action)) return false;
  return /(?:去|往|到|进|進|入|回|抵达|抵達)$/u.test(action) || locomotion.test(action);
}

/** An explicit short destination can refer to a unique occupied location, with
 * its original spelling left intact in the evidence. */
function spokenDestination(quote: string, location: string, occupiedLocations: ReadonlySet<string>): string | undefined {
  if (quote.includes(location)) return location;
  const alias = /(?:往|去|到|前往|回到?)([\p{Script=Han}]{2,20}?)(?:去)?(?:看看|查看|会合|會合)?[。！!]?$/u.exec(quote.trim())?.[1];
  if (!alias || !occupiedLocations.has(location) || !location.endsWith(alias)) return;
  if ([...occupiedLocations].filter(name => name.endsWith(alias)).length === 1) return alias;
}

type MovementChat = Extract<RoomEventV2, { type: "chat.message" }>;

function linkedDeparture(source: MovementChat, quote: string, location: string, world: RoomWorldStateV2,
  operations: readonly SoloKeeperOperation[], history: readonly RoomEventV2[], occupied: ReadonlySet<string>): boolean {
  if (!/^我(?:就|也)?跟你(?:过去|過去|去)[。！!]?$/u.test(quote.trim()) || source.heardBy?.length) return false;
  // 不根据另一席的私聊推断跟随或取消跟随。
  const seen = investigatorSceneEvents(world, history, source.sender.seatId);
  const lead = seen.find(event => event.sequence === source.sequence - 1);
  if (lead?.type !== "chat.message" || lead.audience.kind !== "room" || lead.heardBy?.length || lead.payload.persona
    || tableLocation(world, source.sender.seatId) !== tableLocation(world, lead.sender.seatId)) return false;
  const follower = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === source.sender.seatId);
  const leader = [...world.tableSeats.values()].find(seat => seat.gameRole === "investigator" && seat.occupantSeatId === lead.sender.seatId);
  if (!follower || !leader || leader === follower) return false;
  const names = (seat: typeof leader) => new Set([seat.name, world.latestCharacters.get(seat.characterId ?? "")?.name ?? ""]
    .filter(Boolean).flatMap(name => [name, ...name.split(/[·・]/u)]));
  const addressed = (message: string, seat: typeof leader) => {
    const called = message.split(/[，,:：。！？!?\n]/u).slice(0, -1).map(fragment => fragment.trim());
    return [...names(seat)].some(name => called.includes(name) && ![...world.tableSeats.values()].some(other =>
      other.tableSeatId !== seat.tableSeatId && other.gameRole === "investigator" && other.occupantSeatId && names(other).has(name)));
  };
  if (!addressed(lead.payload.message, follower) || !addressed(source.payload.message.slice(0, source.payload.message.indexOf(quote)), leader)) return false;
  if (seen.some(event => event.sequence > source.sequence && event.type === "chat.message" && !event.payload.persona
    && (event.sender.seatId === source.sender.seatId || event.sender.seatId === lead.sender.seatId))) return false;
  return operations.some(op => op.kind === "viewpoint" && op.location === location && op.tableSeatIds.includes(leader.tableSeatId)
    && op.basis.some(basis => {
      if (basis.tableSeatId !== leader.tableSeatId || basis.eventId !== lead.eventId || !lead.payload.message.includes(basis.quote)) return false;
      const destination = spokenDestination(basis.quote, location, occupied);
      if (!destination) return false;
      const departure = movementStatement(lead.payload.message, basis.quote, destination);
      return affirmativeMovement(departure, destination);
    }));
}

/** Movement cites an already recorded action, so placing it before only local
 * observations changes no game adjudication. Never cross checks or other
 * operations that could establish a dependency, or collapse a multi-stop trip. */
function keeperOperationOrder(operations: readonly SoloKeeperOperation[]): SoloKeeperOperation[] {
  const moved = new Set<string>();
  let contentStarted = false;
  let mechanicsStarted = false;
  let normalize = false;
  for (const op of operations) {
    if (op.kind === "viewpoint" && op.tableSeatIds.length === 0) {
      // Camera-only choices retain their position, including after game
      // operations. A later movement must not be hoisted across that choice.
      mechanicsStarted = true;
      continue;
    }
    if (op.kind === "viewpoint") {
      for (const seatId of op.tableSeatIds) {
        if (moved.has(seatId)) throw new Error("同一回合不能为同一调查员安排多次移动；请按实际行动逐回合推进");
        moved.add(seatId);
      }
      if (contentStarted) {
        if (mechanicsStarted) throw new Error("地点变更不能跨越检定、线索或其他裁定；请先记录本轮已获授权的地点变更，再发布各地观察");
        normalize = true;
      }
    } else {
      contentStarted = true;
      if (op.kind !== "observe") mechanicsStarted = true;
    }
  }
  return normalize ? [...operations.filter(op => op.kind === "viewpoint" && op.tableSeatIds.length > 0), ...operations.filter(op => op.kind !== "viewpoint" || op.tableSeatIds.length === 0)] : [...operations];
}

/** Preflight the whole output against a simulated current world before publishing any part. */
export async function planSoloKeeperActions(
  candidate: SoloKeeperTurnOutput,
  module: ModulePackageV1,
  initialWorld: RoomWorldStateV2,
  sender: HostSeat,
  evidence: { sourceText?: string; events?: readonly RoomEventV2[] } = {},
): Promise<PlannedAction[]> {
  const output = soloKeeperTurnOutputSchema.parse(candidate);
  const ending = output.operations.find(operation => operation.kind === "ending");
  if (ending && !initialWorld.tableStory.facts.has(ending.causeEventId)) {
    throw new Error("结局必须引用本回合开始前已实际发生并提交的剧情事实（world.facts[].eventId）");
  }
  const operations = keeperOperationOrder(output.operations);
  const history = evidence.events ?? [];
  const occupiedLocations = new Set([...initialWorld.tableSeats.values()].flatMap(seat =>
    seat.gameRole === "investigator" && seat.occupantSeatId ? [tableLocation(initialWorld, seat.occupantSeatId)] : []));
  if (!isKeeperV2(sender)) throw new Error("只有 KP 能主持游戏");
  assertSoloKeeperModuleIdentity(module, initialWorld);
  let world = initialWorld;
  const actions: PlannedAction[] = [];
  const adjudicationId = crypto.randomUUID();
  let perceivedAt: string | undefined;
  let hearingScope: Pick<RoomEventProposalV2, "heardBy" | "hearingBasis"> | undefined;
  const add = (proposal: RoomEventProposalV2) => {
    proposal = { ...proposal, adjudicationId };
    if (perceivedAt) proposal = { ...proposal, perceivedAt };
    if (hearingScope) {
      const grant = world.tableStory.hearingAuthorizations.get(hearingScope.hearingBasis!.eventId);
      proposal = { ...proposal, ...hearingScope, ...(grant && grant.audience.kind !== "room" ? { audience: grant.audience } : {}) };
    }
    const commandId = crypto.randomUUID();
    world = validateProposal(world, proposal, sender, commandId);
    actions.push({ commandId, proposal });
  };
  const room = { kind: "room" } as const;
  const rewardRules = keeperRewardRules(module, evidence.sourceText);
  const rewardPairs = new Set<string>();
  const npcRollPairs = new Set<string>();
  const weaponDamagePairs = new Set<string>();
  const spoken = new Set<string>();
  const say = (message: string, persona?: { name: string; entityId: string }) => {
    const key = `${perceivedAt ?? "unscoped"}:${JSON.stringify(hearingScope?.heardBy ?? [])}:${persona?.entityId ?? "keeper"}:${message}`;
    if (spoken.has(key)) return;
    spoken.add(key);
    add({ type: "chat.message", audience: room, payload: { message, format: "plain", ...(persona ? { persona } : {}) } });
  };
  const notifyManualReward = (rule: ReturnType<typeof keeperRewardRules>[number], character: Coc7Character, expression: string) => {
    if (keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId && receipt.ruleId === rule.id)) {
      say(`${character.name}：这项奖励已有真实掷骰和角色卡回执，本轮不再领取。`);
      return;
    }
    if (keeperManualRewardNotices(world).some(notice => notice.ruleId === rule.id && notice.characterId === character.id)) return;
    // Emit one exact recipient-specific reminder plus a private durable notice.
    // No dice action, placeholder card write, or paid receipt is created.
    say(`${character.name}：这项奖励已确认适用，原文奖励为「${rule.clause.trim()}」。请你自己掷 ${expression}，把实际结果加到当前理智 ${character.derived.sanity}（不超过上限 ${character.derived.maxSanity}），再更新当前房间角色卡。本桌这里只记已提醒，尚未自动掷骰或加点。`);
    add(manualRewardNoticeProposal(rule, character, world, expression));
  };
  let narrated = false;
  for (let index = 0; index < operations.length; index++) {
    let op = operations[index]!;
    // One local response is one chat card. Do not merge across another place
    // or a mechanical operation: their order determines what is perceived.
    if (op.kind === "observe") {
      const paragraphs = [op.text];
      let length = op.text.length;
      while (operations[index + 1]?.kind === "observe") {
        const next = operations[index + 1]!;
        if (next.kind !== "observe" || next.location !== op.location || next.perceivedAt !== op.perceivedAt ||
          JSON.stringify(next.heardBy) !== JSON.stringify(op.heardBy) ||
          JSON.stringify(next.hearingBasis) !== JSON.stringify(op.hearingBasis) || length + 2 + next.text.length > 20_000) break;
        index++;
        if (paragraphs.at(-1) === next.text) continue;
        paragraphs.push(next.text);
        length += 2 + next.text.length;
      }
      op = { ...op, text: paragraphs.join("\n\n") };
    }
    if (op.kind !== "viewpoint") {
      if (!narrated && output.narration) say(output.narration);
      narrated = true;
    }
    perceivedAt = "perceivedAt" in op ? op.perceivedAt : undefined;
    hearingScope = "heardBy" in op && op.heardBy ? { heardBy: op.heardBy, hearingBasis: op.hearingBasis } : undefined;
    if (hearingScope && !perceivedAt && op.kind !== "observe") perceivedAt = world.tableStory.viewpoint.location;
    switch (op.kind) {
      case "npcRoll": {
        if (npcRollPairs.has(op.authorizationId)) throw new Error("同一回合不能重复行使同一NPC对抗权限");
        npcRollPairs.add(op.authorizationId);
        const receipt = world.tableStory.npcRollReceipts.get(op.authorizationId);
        if (receipt) { say(`这一次NPC${receipt.skill}对抗已有真实骰${receipt.roll}，沿用原结果，不重投。`); break; }
        const grant = selectNpcRollAuthorizations(initialWorld, module, evidence.events ?? [], evidence.sourceText).find(g => g.authorizationId === op.authorizationId);
        if (!grant) throw new Error("NPC对抗权限不在当前原文与真实事件生成的菜单中");
        if (!world.tableStory.npcRollAuthorizations.has(grant.authorizationId)) add({ type: "table.action", audience: room, payload: { action: { kind: "story.npcRoll.authorize", ...grant } } });
        const defender = grant.attack && world.checkRequests.get(grant.requestIds[0]!)?.characterName;
        const reason = defender ? `${grant.attack!.opponentName}对${defender}的近战攻击（${grant.skill}）` : `NPC ${grant.npcName}：${grant.skill}对抗`;
        actions.push({ commandId: crypto.randomUUID(), proposal: { type: "chat.message", audience: room, payload: { message: "结算正式NPC对抗骰", format: "plain" } },
          roll: { expression: "1d100", reason, target: grant.target, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, npcAuthorizationId: grant.authorizationId } });
        break;
      }
      case "viewpoint": {
        if (op.tableSeatIds.length === 0) {
          const currentLocations = [...investigatorLocations(world).values()];
          if (!currentLocations.includes(op.location)) {
            // This draft's own validated moves may have just emptied its
            // previous camera location. The cut carries no game decision.
            if (occupiedLocations.has(op.location)) break;
            throw new Error("纯切镜头只能选择当前已入座调查员实际所在的地点，不能新造地点或移动任何人");
          }
          if (world.tableStory.viewpoint.location !== op.location) add({ type: "table.action", audience: room,
            payload: { action: { kind: "story.viewpoint", location: op.location, tableSeatIds: [] } } });
          break;
        }
        if (new Set(op.tableSeatIds).size !== op.tableSeatIds.length) throw new Error("地点变更不能重复列出席位");
        const changedSeats: string[] = [];
        const basisEventIds = new Set<string>();
        for (const tableSeatId of op.tableSeatIds) {
          const seat = world.tableSeats.get(tableSeatId);
          if (!seat || seat.gameRole !== "investigator" || !seat.occupantSeatId) throw new Error("只能更新本桌已入座调查员的地点");
          if ((world.tableStory.viewpoint.locationsBySeat.get(seat.occupantSeatId) ?? DEFAULT_TABLE_LOCATION) === op.location) continue;
          const basis = op.basis.filter(item => item.tableSeatId === tableSeatId);
          if (basis.length !== 1) throw new Error("每位移动调查员都需要自己已声明或已确立的移动证据");
          const source = history.find(event => event.eventId === basis[0]!.eventId);
          const quote = basis[0]!.quote;
          const lastMove = history.filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint" && event.payload.action.tableSeatIds.includes(tableSeatId)).at(-1);
          if (!source || source.audience.kind !== "room" || source.sequence > initialWorld.lastSequence || source.sequence <= (lastMove?.sequence ?? 0)) {
            throw new Error("地点变更必须引用本桌当前移动之后的真实事件");
          }
          const ownSpeech = source.type === "chat.message" && source.sender.seatId === seat.occupantSeatId && !source.payload.persona
            && source.payload.message.includes(quote) && (!seat.aiAssignmentId || source.sender.extensions.tableAiAssignmentId === seat.aiAssignmentId);
          const established = source.type === "table.action" && source.payload.action.kind === "story.incident" && isKeeperV2(source.sender)
            && initialWorld.tableStory.facts.has(source.eventId) && source.payload.action.text.includes(quote)
            && quote.includes(op.location) && [seat.name, world.latestCharacters.get(seat.characterId ?? "")?.name].some(name => name && quote.includes(name));
          if (!ownSpeech && !established) throw new Error("不能代替其他调查员决定移动；需该席位本人的原话或已确立事实");
          // Inspect the complete original movement sentence: clipping "去邻居家"
          // out of "我不去邻居家" must not turn a refusal into authority. A later
          // sentence asking someone to testify does not undo one's own arrival.
          if (ownSpeech && source.type === "chat.message") {
            const destination = spokenDestination(quote, op.location, occupiedLocations);
            if (!destination && !linkedDeparture(source, quote, op.location, initialWorld, operations, history, occupiedLocations)) {
              throw new Error(`「${quote}」没有明确指向「${op.location}」。请引用该调查员自己的原句，使用能唯一对应的地点称呼；如去向不明，请先询问本人。`);
            }
            const statement = movementStatement(source.payload.message, quote, destination ?? "跟你");
            if (destination ? !affirmativeMovement(statement, destination) : !/^我(?:就|也)?跟你(?:过去|過去|去)$/u.test(statement.trim())) {
              throw new Error("提议、条件或否定不能当作调查员已声明移动");
            }
            basisEventIds.add(source.eventId);
          }
          changedSeats.push(tableSeatId);
        }
        if (changedSeats.length) add({ type: "table.action", audience: room, payload: { action: { kind: "story.viewpoint", location: op.location, tableSeatIds: changedSeats,
          ...(basisEventIds.size ? { basisEventIds: [...basisEventIds] } : {}) } } });
        break;
      }
      case "observe":
        perceivedAt = op.location;
        say(op.text);
        break;
      case "npc": {
        const entity = world.entities.get(op.npcId);
        const npc = module.npcs.find(npc => npc.id === op.npcId);
        if ((!entity || entity.kind !== "npc" || entity.audience.kind !== "room") && !npc) throw new Error("KP 引用了不存在或尚未公开的人物");
        // The public card contains only this spoken encounter, never the private embedded NPC card.
        let entityId = entity?.kind === "npc" && entity.audience.kind === "room" ? entity.entityId : undefined;
        let publicName = entityId ? entity!.name : op.name ?? "来访者";
        if (!entityId) {
          const existing = [...world.entities.values()].find(item => item.kind === "npc" && item.audience.kind === "room" && item.data.soloModuleNpcId === npc!.id);
          entityId = existing?.entityId ?? crypto.randomUUID();
          if (existing) publicName = existing.name;
          if (!existing) add({ type: "entity.upserted", audience: room, payload: { entity: {
            schemaVersion: 2, entityId, revision: 1, kind: "npc", name: publicName, description: "", artifactIds: [], audience: room,
            data: { soloModuleNpcId: npc!.id }, extensions: {},
          } } });
        }
        say(op.text, { name: publicName, entityId });
        break;
      }
      case "check": {
        const character = world.latestCharacters.get(op.characterId);
        if (!character) throw new Error("检定角色不在当前房间");
        const pending = op.requestId ? world.checkRequests.get(op.requestId) : undefined;
        if (op.requestId && (!pending || pending.characterId !== character.id)) throw new Error("待裁定检定与当前角色不匹配");
        const weaponInstanceId = op.weaponInstanceId ?? pending?.weaponInstanceId ?? namedAttackWeapon(character, op.skill, op.reason);
        const weapon = weaponInstanceId ? carriedWeapons(character).find(item => item.instanceId === weaponInstanceId) : undefined;
        const skillId = op.skillId ?? (weaponInstanceId ? pending?.skillId ?? weapon?.skillId ?? undefined
          : pending && normalizeCheckSkill(pending.skillName) === normalizeCheckSkill(op.skill) ? pending.skillId : undefined);
        // Legacy checks may name one exact weapon and attack skill. Tool names
        // in STR/utility reasons never select a weapon or spend ammunition.
        const binding = skillId || weaponInstanceId ? validateCharacterCheckBinding(character, { characterId: character.id,
          skillName: op.skill, ...(skillId ? { skillId } : {}), ...(weaponInstanceId ? { weaponInstanceId } : {}) }) : undefined;
        const target = binding?.skill?.value ?? soloKeeperSkillTarget(character, op.skill);
        if (!target) throw new Error(`角色卡没有可用的${op.skill}数值，KP 不能编造检定值`);
        const skillName = binding?.skill?.name ?? op.skill;
        const bound = { ...(skillId ? { skillId } : {}), ...(weaponInstanceId ? { weaponInstanceId } : {}) };
        if (weaponInstanceId && (hearingScope || pending && pending.audience.kind !== "room")) throw new Error("武器攻击必须使用公开检定，不能在私语中静默扣弹");
        const requestId = op.requestId ?? crypto.randomUUID();
        if (op.requestId) {
          const request = world.checkRequests.get(requestId);
          if (!request || request.characterId !== character.id) throw new Error("待裁定检定与当前角色不匹配");
        } else {
          if ([...world.checkRequests.values()].some(request => request.characterId === character.id && !world.checkClosures.has(request.requestId) && !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId)) {
            throw new Error("调查员已有待处理检定，请先裁定或等待实际掷骰");
          }
          add({ type: "check.requested", audience: room, payload: { requestId, characterId: character.id, characterName: character.name, skillName, ...bound, proposedTarget: target, reason: op.reason } });
        }
        add({ type: "check.authorized", audience: world.checkRequests.get(requestId)?.audience ?? room, payload: { requestId, skillName, ...bound, target, requiredDifficulty: op.difficulty,
          bonusDice: op.bonusDice ?? 0, penaltyDice: op.penaltyDice ?? 0, note: op.reason,
          ...(op.failureConsequence ? { failureConsequence: op.failureConsequence } : {}),
        } });
        break;
      }
      case "weaponDamage": {
        if (hearingScope) throw new Error("武器伤害骰必须公开，不能放入私语");
        const events = evidence.events ?? [];
        const hit = successfulWeaponAttack(world, op.requestId, events);
        if (op.targetCharacterId) assertWeaponDamageTarget(hit, op.targetCharacterId, events, world, module);
        const targetModule = op.targetCharacterId ? { moduleId: module.moduleId, revision: module.revision,
          targetCharacterId: op.targetCharacterId, attackRollEventId: hit.attack.eventId } : undefined;
        if (weaponDamagePairs.has(op.requestId)) throw new Error("本次攻击已经掷过伤害，不能重复结算或替换目标");
        weaponDamagePairs.add(op.requestId);
        const previous = events.filter(event => damageBinding(event)?.requestId === op.requestId);
        if (previous.length) {
          const die = previous[0]!;
          if (previous.length !== 1 || die.type !== "dice.result" || die.payload.result.kind !== "standard"
            || !op.targetCharacterId || damageBinding(die)?.targetCharacterId !== op.targetCharacterId || !die.causedByCommandId) {
            throw new Error("本次攻击已经掷过伤害，不能重投或替换原定目标");
          }
          const write: KeeperWeaponDamageWrite = { requestId: op.requestId, targetCharacterId: op.targetCharacterId,
            attackRollEventId: hit.attack.eventId, rollCommandId: die.causedByCommandId, expression: die.payload.result.expression, targetModule };
          const proposal = weaponDamageCardProposal(write, world, events, module);
          actions.push({ commandId: crypto.randomUUID(), proposal, weaponDamageWrite: write });
          break;
        }
        const attacker = world.latestCharacters.get(hit.request.characterId);
        const weapon = attacker && carriedWeapons(attacker).find(item => item.instanceId === hit.authorization.weaponInstanceId);
        if (!weapon?.damage || weapon.skillId !== hit.authorization.skillId) throw new Error("攻击使用的武器或伤害公式已不可用，不能编造伤害骰");
        const original = attackWeaponSnapshot(hit, events);
        if (original.damage !== weapon.damage || original.skillTarget !== weapon.skillTarget || original.malfunction !== weapon.malfunction) {
          throw new Error("攻击之后武器或角色数值已经改变，请 KP 核实原伤害后人工结算");
        }
        if (op.targetCharacterId && !world.latestCharacters.has(op.targetCharacterId)) throw new Error("自动 HP 结算只支持本桌真实角色；NPC 或物件须人工裁定");
        // Only the actual victim's ledger participates in this write. An
        // unrelated imported card cannot freeze the table's real dice.
        if (op.targetCharacterId) recordedDamage(world.latestCharacters.get(op.targetCharacterId)!);
        const commandId = crypto.randomUUID();
        const proposal: RoomEventProposalV2 = { type: "chat.message", audience: room, payload: { message: "结算本次真实武器伤害", format: "plain" } };
        actions.push({ commandId, proposal, roll: { expression: weapon.damage,
          reason: damageRollReason(op.requestId, op.targetCharacterId), bonusDice: 0, penaltyDice: 0 } });
        if (op.targetCharacterId) actions.push({ commandId: crypto.randomUUID(), proposal,
          weaponDamageWrite: { requestId: op.requestId, targetCharacterId: op.targetCharacterId, attackRollEventId: hit.attack.eventId,
            rollCommandId: commandId, expression: weapon.damage, targetModule } });
        else say("本次命中的武器伤害由房间真实掷骰；NPC、物件的 HP、护甲及其他战斗效果仍需 KP 按模组人工结算，尚未自动写入。");
        break;
      }
      case "closeCheck":
        add({ type: "check.closed", audience: world.checkRequests.get(op.requestId)?.audience ?? room, payload: { requestId: op.requestId, outcome: op.outcome, note: op.text } });
        break;
      case "checkOutcome": {
        if (!world.checkAuthorizations.get(op.requestId)?.resolvedByEventId) throw new Error("必须等待调查员实际掷骰后才能结算");
        if (world.checkOutcomes.has(op.requestId)) throw new Error("该检定已经结算");
        add({ type: "check.outcome.described", audience: world.checkRequests.get(op.requestId)?.audience ?? room, payload: { requestId: op.requestId, text: op.text } });
        break;
      }
      case "revealClue": {
        const clue = module.clues.find(clue => clue.id === op.clueId);
        if (!clue) throw new Error("KP 引用了不存在的模组线索");
        if (op.basis === "check" && (!op.requestId || world.checkAuthorizations.get(op.requestId)?.resolvedSuccess !== true)) throw new Error("检定线索需要实际成功的骰子结果");
        if (op.basis === "automatic" && op.requestId) throw new Error("自动发现不能伪装成检定结果");
        const artifactId = await newModuleClueArtifactId(module, clue.id, world.artifacts);
        add({ type: "artifact.upserted", audience: room, payload: { artifact: {
          // Parsed clue titles can themselves identify the culprit or ritual.
          schemaVersion: 2, artifactId, revision: 1, kind: "clue", title: op.title ?? "调查线索",
          description: "", body: op.text, attachments: [], audience: room, locked: true, archived: false,
          extensions: { sourceRef: { moduleId: module.moduleId, revision: module.revision, kind: "clue", id: clue.id } },
        } } });
        break;
      }
      case "showScene": {
        const current = world.entities.get(op.sceneId);
        if (current && (current.kind === "location" || current.kind === "scene") && current.audience.kind === "room") {
          if (world.activeSceneEntityId !== current.entityId) add({ type: "scene.focused", audience: room, payload: { sceneEntityId: current.entityId } });
          say(op.text);
          break;
        }
        const source = moduleSceneReference(module, op.sceneId);
        if (!source) throw new Error(`showScene.sceneId「${op.sceneId}」不在当前模组或已公开的房间场景中；请使用当前模组或房间内的准确 ID`);
        const existing = [...world.entities.values()].find(item => (item.kind === "scene" || item.kind === "location") && item.audience.kind === "room" && item.data.soloModuleSceneId === source.id);
        // Module scene names are outline headings and are not guaranteed public copy.
        const entity: RoomEntityV2 = existing ?? { schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "scene", name: op.title ?? "当前场景", description: op.text, artifactIds: [], audience: room, data: { soloModuleSceneId: source.id }, extensions: {} };
        if (!existing) add({ type: "entity.upserted", audience: room, payload: { entity } });
        if (world.activeSceneEntityId !== entity.entityId) add({ type: "scene.focused", audience: room, payload: { sceneEntityId: entity.entityId } });
        if (existing) say(op.text);
        break;
      }
      case "fact":
        if ([...world.tableStory.facts.values()].includes(op.text)) throw new Error("该剧情事实已经记录");
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.incident", text: op.text } } });
        break;
      case "sanityReward": {
        const rule = rewardRules.find(rule => rule.id === op.ruleId);
        validateRewardEvidence(rule, op.quote, op.basisEventIds, initialWorld);
        validateRewardOutcome(rule, op.outcomeEvidence, initialWorld);
        parseDiceExpression(op.expression);
        const character = world.latestCharacters.get(op.characterId);
        if (!character) throw new Error("奖励角色不在当前房间");
        if (!/(?:SAN|理智|心智)/iu.test(rule.clause) || !rule.clause.replace(/\s+/gu, "").toLowerCase().includes(op.expression.toLowerCase())
          || !op.quote.replace(/\s+/gu, "").toLowerCase().includes(op.expression.toLowerCase())) throw new Error("SAN奖励骰式必须在这项候选条款及所引用的原句中出现，其他奖励请交真人KP裁定");
        const pair = `${op.ruleId}:${character.id}`;
        if (op.delivery === "manual") {
          if (!rewardPairs.has(pair)) notifyManualReward(rule, character, op.expression);
          rewardPairs.add(pair);
          break;
        }
        if (keeperManualRewardNotices(world).some(notice => notice.ruleId === rule.id && notice.characterId === character.id)) throw new Error("该人已收到本项手动领取提示；未核实人工骰和卡片前不能再叠加自动奖励");
        if (rewardPairs.has(pair) || keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId && receipt.ruleId === rule.id)) throw new Error("该角色的这项奖励已结算，不能重复");
        rewardPairs.add(pair);
        const auditAudience = { kind: "host" } as const;
        add({ type: "artifact.upserted", audience: auditAudience, payload: { artifact: { schemaVersion: 2, artifactId: crypto.randomUUID(), revision: 1,
          kind: "note", title: "SAN奖励资格核对（KP）", description: "奖励前提与本桌达成证据，供真人KP复查。", body: JSON.stringify(op, null, 2),
          attachments: [], audience: auditAudience, locked: true, archived: false, extensions: {} } } });
        const reason = rewardRollReason(rule, character.id);
        const existingRoll = evidence.events?.find(event => event.type === "dice.result" && event.payload.reason === reason);
        const rollCommandId = existingRoll?.causedByCommandId ?? crypto.randomUUID();
        if (existingRoll && !existingRoll.causedByCommandId) throw new Error("奖励骰缺少可恢复的命令标识，请真人KP核对");
        // Placeholder proposals retain the journal's existing shape. These are
        // never published: the roll uses a real command and the card is built
        // from the actual resulting event immediately before its commit.
        if (!existingRoll) actions.push({ commandId: rollCommandId as ReturnType<Crypto["randomUUID"]>,
          proposal: { type: "chat.message", audience: room, payload: { message: "结算SAN奖励", format: "plain" } }, roll: { expression: op.expression, reason, bonusDice: 0, penaltyDice: 0 } });
        actions.push({ commandId: crypto.randomUUID(), proposal: { type: "character.updated", audience: room, payload: { character } },
          rewardWrite: { ruleId: rule.id, characterId: character.id, rollCommandId, expression: op.expression } });
        break;
      }
      case "ending": {
        for (const rule of rewardRules) for (const character of initialWorld.latestCharacters.values()) {
          const reviews = op.rewardReview?.filter(review => review.ruleId === rule.id && review.characterId === character.id) ?? [];
          if (reviews.length !== 1) throw new Error("正式结局前必须逐一核对 settlement.rules 对每位调查员的奖励资格，通过 ending.rewardReview 引用原句和本桌事实；不确定可明确留待真人KP裁定");
          const review = reviews[0]!;
          validateRewardEvidence(rule, review.quote, review.basisEventIds, initialWorld);
          if (review.status !== "eligible" && rule.requiresOutcomeEvidence) validateRewardConditionQuote(rule, review.outcomeConditionQuote);
          if (review.status === "eligible" && review.delivery === "manual") {
            if (rule.requiresOutcomeEvidence) validateRewardConditionQuote(rule, review.outcomeConditionQuote);
            const expression = rule.clause.match(/\d{1,2}[dD]\d{1,3}/u)?.[0];
            if (!expression) throw new Error("手动SAN奖励仍须有原文支持的准确骰式");
            parseDiceExpression(expression);
            notifyManualReward(rule, character, expression);
          } else if (review.status === "eligible" && !keeperRewardReceipts(character).some(receipt => receipt.roomId === initialWorld.roomId && receipt.ruleId === rule.id)) throw new Error("适用的SAN奖励尚未掷骰写卡；先用 sanityReward，下一回合读回真实角色卡再结束");
          if (review.status === "unknown") say(`${character.name}：有一项奖励资格尚未确认，保留给真人KP核对，本次未发放。`);
        }
        if (rewardRules.length) {
          const audience = { kind: "host" } as const;
          add({ type: "artifact.upserted", audience, payload: { artifact: { schemaVersion: 2, artifactId: crypto.randomUUID(), revision: 1,
            kind: "note", title: "结局奖励核对（KP）", description: "原文条件、本桌依据与未决资格供真人KP回查。",
            body: JSON.stringify({ moduleId: module.moduleId, revision: module.revision, causeEventId: op.causeEventId, decisions: op.rewardReview }, null, 2),
            attachments: [], audience, locked: true, archived: false, extensions: {} } } });
        }
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.ending", causeEventId: op.causeEventId, title: op.title, text: op.text } } });
        break;
      }
    }
  }
  if (!narrated && output.narration) { perceivedAt = undefined; say(output.narration); }
  return actions;
}
