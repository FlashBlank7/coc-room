import type { ModulePackageV1, RoomCommandV2, RoomEventProposalV2, RoomEventV2, RoomWorldStateV2, SeatV2, TableSeatV2 } from "@coc-room/protocol";
import { readChargenExtension } from "@coc-room/protocol";
import type { LocalRepository } from "../data/repository";
import { personalSessionSnapshot } from "../lib/table-seating";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { buildSoloKeeperTurnRequest, isKeeperAcknowledgementOnly, keeperPendingArrivals, keeperSessionEnded, keeperWeaponDamageWriteSchema, planSoloKeeperActions, validateAllAiKeeperProgress, validateKeeperArrivals, validateKeeperViewpointProgress, validateSoloKeeperResponse, weaponDamageCardProposal, type KeeperWeaponDamageWrite } from "./solo-keeper-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { AllAiKeeperBeat, KeeperArrival, SoloKeeperTrigger, SoloKeeperTurnOutput, SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { buildTableInvestigatorContext, draftTableInvestigatorTurn, TableInvestigatorOutputError, type TableInvestigatorRequest, type TableInvestigatorTurn } from "./table-investigator-provider";
import { rewardCardProposal, type KeeperRewardWrite } from "./keeper-settlement";
import { tableSpeakers } from "./table-speakers";
import { canGatherTableDeclarations } from "./table-declarations";
import { withKeeperMovementSources } from "./keeper-scene-context";
import { localRollRuling } from "./local-roll-ruling";
import { addressedKeeperParagraphs, validateKeeperPassageAudience } from "./keeper-addressed-paragraphs";
import { newModuleClueArtifactId } from "../lib/module-clue-id";
import { awaitingGroupDice, groupRollWait, type GroupRollWait } from "./table-group-rolls";
import { pendingNpcMeleeContext, selectNpcRollAuthorizations } from "./keeper-npc-opposition";
import { requestedStunDie, sourceStunDuration } from "./table-effect-dice";
import { requestedSanityDie } from "./table-sanity-dice";
import { requestedSanitySettlement } from "./table-sanity-settlement";
import { requestedAcceptedFreeDie } from "./table-accepted-free-dice";
import { publicFollowupEvents, unansweredPrivateQuestions } from "./table-private-questions";
import { confirmedPositions } from "./keeper-confirmed-positions";
import { keeperPerceptionRoutingNeed, planKeeperPerceptionDelivery, type KeeperPerceptionPlan } from "./keeper-perception-delivery";
import { acceptInvestigatorSleep, directlyAddresses, evaluateInvestigatorWait, handoffEventText, keeperNextSchema, tableLocation, validateKeeperNext, witnessedEvents, type CommittedHandoff, type KeeperNext, type WaitingSeat } from "./table-handoff";

type Repository = Pick<LocalRepository, "getSetting" | "setSetting" | "listAuthorityEventsV2">
  & Partial<Pick<LocalRepository, "listPersonalCharactersV2">>;
type DicePayload = Extract<RoomCommandV2, { type: "dice.roll" }>["payload"];
type Action = { commandId: ReturnType<Crypto["randomUUID"]> } & ({ kind: "event"; proposal: RoomEventProposalV2; rewardWrite?: KeeperRewardWrite; weaponDamageWrite?: KeeperWeaponDamageWrite } | { kind: "roll"; payload: DicePayload });
interface Turn { tableSeatId: string; assignmentId?: string; role: "keeper" | "investigator" | "roll"; trigger: SoloKeeperTrigger; phase: "pending" | "applying" | "done" | "error"; requestId: string; baseline?: number; actions?: Action[]; error?: string; correction?: string; afterSequence?: number; dialogueAfter?: number; giveFloor?: boolean; handoffNext?: KeeperNext; handoffRoot?: string; waiting?: WaitingSeat; groupRolls?: GroupRollWait; perceptionPlan?: KeeperPerceptionPlan; allAiBeat?: AllAiKeeperBeat; pendingArrivals?: KeeperArrival[] }
interface AllAiRound {
  trigger: SoloKeeperTrigger;
  keeper: Pick<Turn, "tableSeatId" | "assignmentId">;
  investigated: boolean;
  respondedToAdvance?: boolean;
  arrivalResponders?: string[];
  respondedToArrival?: boolean;
}
interface Journal { version: 1; paused: boolean; watermark: number; turns: Turn[]; completed: boolean; waiting?: Record<string, WaitingSeat>; handoff?: CommittedHandoff; allAiRound?: AllAiRound; allAiReadThrough?: number }
const maxAllAiReadbacks = 4;
const activeRunners = new Set<string>();
const closingRunners = new Map<string, Promise<void>>();
export interface TableAiSnapshot { status: "idle" | "thinking" | "applying" | "paused" | "error" | "completed"; pendingCount: number; completedCount: number; activeSeatId?: string; error?: string }
export interface TableAiEngineOptions {
  host: RoomSessionV2; repository: Repository; module?: ModulePackageV1; sourceText?: string;
  provider: "codex" | "deepseek"; model: string;
  /** Shared-table AI investigators only. Codex always keeps the main model. */
  investigatorModel?: string | (() => string);
  /** Experimental turn taking. A real check still grants its owner a roll independently of speech. */
  turnTaking?: "spotlight" | "shared-declarations" | "keeper-handoff";
  /** Combine declaration gathering with keeper-handoff without spotlight filtering. */
  sharedDeclarations?: boolean;
  /** Also allow bounded all-AI rounds with human Keeper seats present, for an observing host. */
  allAiRounds?: boolean;
  localKeeperSearch?: boolean;
  /** Experimental exact-source, mechanical-only dice handling. Defaults off. */
  localRollRuling?: boolean;
  collectGroupRolls?: boolean;
  collectMatchingSanity?: boolean;
  restrictNamedObservations?: boolean;
  localNpcOpposition?: boolean;
  localEffectDice?: boolean;
  localSanityDice?: boolean;
  /** Experimental own-seat arithmetic for settled small SAN losses. Defaults off. */
  localSanitySettlement?: boolean;
  /** Also record the numeric loss after this seat's verified follow-up INT ruling. */
  settledMajorSanityLoss?: boolean;
  /** Experimental witnessed Keeper free dice explicitly accepted by this AI. Defaults off. */
  localAcceptedFreeDice?: boolean;
  /** Experimental short exact evidence from this seat's already known cards. Defaults off. */
  readableClues?: boolean;
  separatePrivateQuestions?: boolean;
  reconcileWaitLocations?: boolean;
  /** Experimental delivery of a committed direct question to one AI. At most
   * two distinct AI addressees per human-triggered round. Defaults off. */
  deliverAiHandoffs?: boolean;
  /** Opt-in only. The caller must review this one turn's semantic evidence and
   * exact passage partition. Missing/invalid plans stop delivery; they never
   * fall back to publishing an ambiguous scene to everybody. */
  reviewedPerceptionPlan?: (request: SoloKeeperTurnRequest, output: SoloKeeperTurnOutput, events: readonly RoomEventV2[]) => Promise<KeeperPerceptionPlan>;
  /** Share ordinary conversation between companions, also when direct handoffs are enabled. */
  rotateConversation?: boolean;
  runKeeper?: (request: SoloKeeperTurnRequest, signal: AbortSignal) => Promise<SoloKeeperTurnOutput>;
  runInvestigator?: (request: TableInvestigatorRequest, signal: AbortSignal) => Promise<TableInvestigatorTurn>;
}

/** One authority-owned runner for the ordinary shared table. A human trigger (or
 * explicit Continue) permits a bounded round. Opt-in handoff delivery may add
 * at most two distinct directly addressed AI responses and Keeper readbacks.
 * Persisted command IDs make partial commits and real dice safe to resume. */
export class TableAiEngine {
  private journal?: Journal;
  private disposed = false;
  private busy = false;
  private abort?: AbortController;
  private activeSeatId?: string;
  private state: TableAiSnapshot["status"] = "idle";
  private error?: string;
  private writes: Promise<void> = Promise.resolve();
  private serial: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private releaseAuthority?: () => Promise<void>;
  private readonly settingKey: string;
  constructor(private readonly options: TableAiEngineOptions) {
    if (!options.host.isHost) throw new Error("共享桌 AI 必须由房间连接管理端运行");
    const module = options.module;
    this.settingKey = `tableAi.v1.${options.host.room.id}.${module ? `${module.moduleId}.${module.revision}` : "no-module"}`;
  }
  get snapshot(): TableAiSnapshot {
    const turns = this.journal?.turns ?? [];
    return { status: this.journal?.paused ? "paused" : this.journal?.completed ? "completed" : this.state,
      pendingCount: turns.filter(turn => turn.phase !== "done").length, completedCount: turns.filter(turn => turn.phase === "done").length,
      ...(this.activeSeatId ? { activeSeatId: this.activeSeatId } : {}), ...(this.error ? { error: this.error } : {}) };
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private notify(): void { for (const listener of this.listeners) listener(); }
  private save(): Promise<void> {
    const value = JSON.stringify(this.journal);
    const next = this.writes.then(() => this.options.repository.setSetting(this.settingKey, value));
    this.writes = next.catch(() => undefined); return next;
  }
  private serialize(action: () => Promise<void>): Promise<void> {
    const next = this.serial.then(action); this.serial = next.catch(() => undefined); return next;
  }
  private world(): RoomWorldStateV2 { return this.options.host.authorityWorld; }
  private assertModule(): void {
    const active = this.world().activeModule, module = this.options.module;
    if (active && module && (active.moduleId !== module.moduleId || active.revision !== module.revision)) throw new Error("房间模组已变化，请重新载入该房间指定的模组修订后继续 AI");
  }
  async start(): Promise<void> {
    try { await this.serialize(async () => {
      if (this.journal || this.disposed) return;
      await this.acquireAuthority();
      if (this.disposed) { await this.releaseAuthority?.(); this.releaseAuthority = undefined; return; }
      if (!this.world().sharedTable) throw new Error("共享桌 AI 只能运行在普通多人房间");
      this.assertModule();
      const stored = await this.options.repository.getSetting(this.settingKey);
      if (stored) {
        const value = JSON.parse(stored) as Journal;
        if (value.version !== 1 || !Array.isArray(value.turns) || typeof value.paused !== "boolean" || !Number.isInteger(value.watermark)) throw new Error("共享桌 AI 进度记录无效，不能自动重放");
        this.journal = value;
      } else {
        const world = this.world();
        const completed = world.tableStory.endings.size > 0 && keeperSessionEnded(world,
          await this.options.repository.listAuthorityEventsV2(this.options.host.room.id));
        this.journal = { version: 1, paused: false, watermark: world.lastSequence, turns: [], completed };
        if (!this.journal.completed) this.schedule({ id: "start", kind: world.activeSceneEntityId ? "continue" : "start" });
      }
      this.error = this.journal.turns.find(turn => turn.phase === "error")?.error;
      if (this.error) this.state = "error";
      await this.scan(); await this.save(); this.notify();
    }); } catch (cause) { await this.releaseAuthority?.(); this.releaseAuthority = undefined; throw cause; }
    this.kick();
  }
  private async acquireAuthority(): Promise<void> {
    const id = this.options.host.room.id;
    await closingRunners.get(id);
    if (activeRunners.has(id)) throw new Error("这间房的 AI 已在另一个窗口运行，请先关闭那里的房间");
    activeRunners.add(id);
    let releaseLock: (() => void) | undefined;
    let lockRequest: Promise<unknown> | undefined;
    let releasing: Promise<void> | undefined;
    this.releaseAuthority = () => {
      releaseLock?.();
      // Returning from the held callback only requests release. Browsers may
      // acknowledge that release later by settling navigator.locks.request.
      releasing ??= (lockRequest ?? Promise.resolve()).then(() => { activeRunners.delete(id); }, () => { activeRunners.delete(id); });
      return releasing;
    };
    if (typeof window === "undefined") return;
    if (!navigator.locks) throw new Error("当前环境缺少房间 AI 的本机独占锁，请更新浏览器后重试");
    await new Promise<void>((resolve, reject) => {
      lockRequest = navigator.locks.request(`coc-room-table-ai:${id}`, { ifAvailable: true }, async lock => {
        if (!lock) { reject(new Error("这间房的 AI 已在另一个窗口运行，请先关闭那里的房间")); return; }
        await new Promise<void>(release => { releaseLock = release; if (this.disposed) release(); resolve(); });
      });
      void lockRequest.catch(reject);
    });
  }
  async observe(): Promise<void> {
    await this.serialize(async () => { if (!this.journal || this.disposed) return; await this.scan(); await this.save(); this.notify(); });
    this.kick();
  }
  private async scan(): Promise<void> {
    const journal = this.journal!;
    const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
    if (events.some(event => event.sequence > journal.watermark && event.type === "table.action" && event.payload.action.kind === "story.ending")) {
      journal.completed = true; this.abort?.abort();
      delete journal.allAiRound;
      for (const turn of journal.turns) if (turn.phase !== "done") turn.phase = "done";
    }
    // Exclude persisted AI actor identities even if a seat was subsequently removed.
    const real = events.filter(event => event.sequence > journal.watermark && !event.sender.seatId.startsWith("ai:")
      && event.audience.kind === "room" && (["chat.message", "dice.result", "check.requested", "check.authorized", "check.closed", "check.outcome.described", "scene.focused"].includes(event.type)
        || event.type === "table.action" && (event.payload.action.kind.startsWith("story.") || ["activity.entry.start", "activity.location.move", "activity.investigation.start", "activity.investigation.reveal", "activity.day.set"].includes(event.payload.action.kind))));
    journal.watermark = Math.max(journal.watermark, ...events.map(event => event.sequence));
    const latest = real.at(-1);
    if (latest && !journal.completed && !journal.allAiRound) this.schedule({ id: latest.eventId, kind: "event", eventId: latest.eventId },
      (this.options.turnTaking === "shared-declarations" || this.options.sharedDeclarations) && real.length === 1 && canGatherTableDeclarations(this.world(), latest, events));
    if (journal.allAiRound && !journal.completed && !journal.paused && journal.turns.every(turn => turn.phase === "done")) {
      this.advanceAllAiRound(journal, journal.allAiRound, events);
    } else if (!latest && !journal.allAiRound && !this.usesAllAiRounds()
      && this.options.deliverAiHandoffs && this.options.turnTaking === "keeper-handoff" && !journal.completed && !journal.paused
      && journal.turns.every(turn => turn.phase === "done")) this.deliverPendingHandoff(journal, events);
  }
  private allAiInvestigators(): TableSeatV2[] {
    const occupied = [...this.world().tableSeats.values()].filter(seat => seat.gameRole === "investigator" && seat.occupantSeatId);
    if (occupied.some(seat => seat.occupantKind !== "ai")) return [];
    return occupied.filter(seat => seat.characterId && this.options.host.getAiSeat(seat.tableSeatId))
      .sort((a, b) => a.tableSeatId.localeCompare(b.tableSeatId));
  }
  private usesAllAiRounds(): boolean {
    if (this.options.allAiRounds === false || !this.allAiInvestigators().length) return false;
    return this.options.allAiRounds === true || ![...this.world().tableSeats.values()]
      .some(seat => seat.occupantKind === "human" && seat.occupantSeatId
        && (seat.gameRole === "keeper" || seat.gameRole === "investigator"));
  }
  private queueAllAiKeeper(round: AllAiRound, kind: AllAiKeeperBeat["kind"], events: readonly RoomEventV2[] = []): void {
    this.journal!.turns.push({ ...round.keeper, role: "keeper", trigger: round.trigger, phase: "pending",
      requestId: crypto.randomUUID(), allAiBeat: { kind, eventIds: events.map(event => event.eventId) } });
  }
  private advanceAllAiRound(journal: Journal, round: AllAiRound, events: readonly RoomEventV2[]): void {
    const investigators = this.allAiInvestigators();
    const keeper = this.options.host.getAiSeat(round.keeper.tableSeatId);
    if (!this.usesAllAiRounds() || keeper?.gameRole !== "keeper" || keeper.extensions.tableAiAssignmentId !== round.keeper.assignmentId) {
      delete journal.allAiRound;
      return;
    }
    const turns = journal.turns.filter(turn => turn.trigger.id === round.trigger.id);
    const readbacks = turns.filter(turn => turn.allAiBeat?.kind === "resolution" && !turn.pendingArrivals).length;
    const world = this.world();
    const currentActors = new Map(investigators.map(seat => [seat.occupantSeatId!, seat.aiAssignmentId]));
    const isCurrentInvestigator = (event: RoomEventV2) => currentActors.has(event.sender.seatId)
      && currentActors.get(event.sender.seatId) === event.sender.extensions.tableAiAssignmentId;
    const rollCommands = new Set(journal.turns.filter(turn => turn.allAiBeat || turn.role === "roll").flatMap(turn =>
      (turn.actions ?? []).flatMap(action => action.kind === "roll" ? [action.commandId as string] : [])));
    // Completing a dice readback cannot acknowledge a simultaneous declaration,
    // nor can a camera correction or a failed/partial commit consume its batch.
    const committed = new Set(events.map(event => event.causedByCommandId));
    const handled = new Set(journal.turns.flatMap(turn => turn.phase === "done" && turn.actions?.length
      && turn.actions.every(action => committed.has(action.commandId))
      && (turn.allAiBeat?.kind === "action" || turn.allAiBeat?.kind === "resolution") ? turn.allAiBeat.eventIds : []));
    const fresh = events.filter(event => event.sequence > (journal.allAiReadThrough ?? 0)
      && !handled.has(event.eventId) && event.audience.kind === "room" && !event.heardBy?.length);
    const rolls = fresh.filter(event => event.type === "dice.result" && (event.payload.checkRequestId && isCurrentInvestigator(event)
      || rollCommands.has(event.causedByCommandId ?? "")));
    const add = (seat: TableSeatV2, role: "roll" | "investigator") => journal.turns.push({
      tableSeatId: seat.tableSeatId, assignmentId: seat.aiAssignmentId, role, trigger: round.trigger,
      phase: "pending", requestId: crypto.randomUUID() });
    const ready = investigators.filter(seat => {
      const projected = this.options.host.projectForSeat(seat.occupantSeatId!);
      const seen = projected.views.flatMap(view => view.view === "full" ? [view.event] : []);
      return approvedInvestigatorChecks(projected.world, seat.characterId!, seat.occupantSeatId!).length > 0
        || this.requestedEffectDie(projected.world, seen, seat.occupantSeatId!)
        || this.requestedSanityWrite(projected.world, seen, seat.occupantSeatId!);
    });
    if (ready.length || rolls.length) {
      if (readbacks >= maxAllAiReadbacks) delete journal.allAiRound;
      else if (ready.length) ready.forEach(seat => add(seat, "roll"));
      else this.queueAllAiKeeper(round, "resolution", rolls);
      return;
    }
    const declarations = fresh.filter(event => isCurrentInvestigator(event)
      && (event.type === "chat.message" && !event.payload.persona || event.type === "check.requested"));
    if (declarations.length) this.queueAllAiKeeper(round, "action", declarations);
    else if (round.arrivalResponders?.length && !round.respondedToArrival) {
      round.respondedToArrival = true;
      round.respondedToAdvance = true;
      investigators.filter(seat => round.arrivalResponders!.includes(seat.tableSeatId)).forEach(seat => add(seat, "investigator"));
      delete round.arrivalResponders;
    }
    else if (!round.investigated) {
      round.investigated = true;
      investigators.forEach(seat => add(seat, "investigator"));
    } else if (!round.respondedToAdvance && turns.some(turn => turn.allAiBeat?.kind === "advance"
      && turn.actions?.some(action => committed.has(action.commandId)))) {
      // A local reply or a committed departure can wake waiting investigators
      // in this round. Each seat still checks its own view before calling the model.
      round.respondedToAdvance = true;
      investigators.forEach(seat => add(seat, "investigator"));
    } else if (!turns.some(turn => turn.allAiBeat)) this.queueAllAiKeeper(round, "advance");
    else delete journal.allAiRound;
  }
  /** At the end of a bounded round a Keeper sometimes asks an AI, while the
   * empty queue would hand control back to a human. Deliver that one question
   * to the specific addressee; a human never receives an automatic reply. */
  private deliverPendingHandoff(journal: Journal, events: readonly RoomEventV2[]): void {
    const handoff = journal.handoff;
    const parsed = keeperNextSchema.safeParse(handoff?.next);
    if (!handoff || !parsed.success || parsed.data.kind !== "seat") return;
    const next = parsed.data;
    const target = this.world().tableSeats.get(next.tableSeatId);
    if (target?.occupantKind !== "ai" || target.gameRole !== "investigator" || !target.occupantSeatId || !target.aiAssignmentId) return;
    const view = this.options.host.projectForSeat(target.occupantSeatId);
    const seen = witnessedEvents(view.world, view.views.flatMap(v => v.view === "full" ? [v.event] : []), target.occupantSeatId);
    const ask = [...seen].reverse().find(e => handoff.eventIds.includes(e.eventId) && e.sender.gameRole === "keeper"
      && handoffEventText(e).includes(next.quote));
    if (!ask || !ask.causedByCommandId || ask.sequence <= handoff.afterSequence
      || ask.roomId !== this.options.host.room.id
      || !validateKeeperNext(next, { narration: handoffEventText(ask), operations: [] }, this.world(), events)) return;
    const speaker = [...journal.turns].reverse().find(t => t.role === "keeper" && t.phase === "done" && t.baseline === handoff.afterSequence
      && t.handoffNext?.kind === "seat" && t.handoffNext.tableSeatId === target.tableSeatId && t.handoffNext.quote === next.quote
      && t.actions?.some(a => a.commandId === ask.causedByCommandId));
    if (!speaker) return;
    const keeper = this.options.host.getAiSeat(speaker.tableSeatId);
    if (keeper?.gameRole !== "keeper" || keeper.seatId !== ask.sender.seatId
      || keeper.extensions.tableAiAssignmentId !== speaker.assignmentId) return;
    const packet = new Set(speaker.actions!.map(a => a.commandId as string));
    // Any intervening authority change outside this committed Keeper packet
    // invalidates its idle delivery. A fresh ordinary turn can reassess it.
    if (events.some(e => e.sequence > ask.sequence && !packet.has(e.causedByCommandId ?? ""))) return;
    if (journal.turns.some(t => t.role === "investigator" && t.tableSeatId === target.tableSeatId
      && t.assignmentId === target.aiAssignmentId && t.baseline !== undefined && t.baseline >= ask.sequence)) return;
    const root = speaker.handoffRoot ?? speaker.trigger.id;
    const deliveries = journal.turns.filter(t => t.role === "investigator" && t.handoffRoot === root);
    if (deliveries.length >= 2 || deliveries.some(t => t.tableSeatId === target.tableSeatId)) return;
    const trigger: SoloKeeperTrigger = {id:"deliver-handoff:"+ask.eventId, kind:"event", eventId:ask.eventId};
    if (journal.turns.some(t => t.trigger.id === trigger.id)) return;
    journal.turns.push({tableSeatId:target.tableSeatId, assignmentId:target.aiAssignmentId, role:"investigator",
      trigger, handoffRoot:root, phase:"pending", requestId:crypto.randomUUID()},
      {tableSeatId:speaker.tableSeatId, assignmentId:speaker.assignmentId, role:"keeper", trigger,
        handoffRoot:root, afterSequence:this.world().lastSequence, phase:"pending", requestId:crypto.randomUUID()});
  }
  private schedule(trigger: SoloKeeperTrigger, declarationsFirst = false): void {
    const journal = this.journal!;
    if (journal.turns.some(turn => turn.trigger.id === trigger.id)) return;
    const seats = [...this.world().tableSeats.values()].filter(seat => seat.occupantKind === "ai" && this.options.host.getAiSeat(seat.tableSeatId)).sort((a, b) => a.tableSeatId.localeCompare(b.tableSeatId));
    const keepers = seats.filter(seat => seat.gameRole === "keeper" && this.options.module && this.world().activeModule);
    const investigators = seats.filter(seat => seat.gameRole === "investigator");
    // Only one designated AI KP answers a trigger even when several are seated.
    const keeper = keepers.length ? keepers[hash(trigger.id) % keepers.length] : undefined;
    if (keeper && journal.turns.every(turn => turn.phase === "done") && this.usesAllAiRounds()) {
      const actor = this.options.host.getAiSeat(keeper.tableSeatId)!;
      const round: AllAiRound = { trigger, keeper: { tableSeatId: keeper.tableSeatId, assignmentId: actor.extensions.tableAiAssignmentId as string },
        investigated: false };
      journal.allAiRound = round;
      journal.allAiReadThrough ??= this.world().lastSequence;
      if (trigger.kind === "start") this.queueAllAiKeeper(round, "opening");
      return;
    }
    const add = (tableSeatId: string, role: Turn["role"], afterSequence?: number) => journal.turns.push({ tableSeatId, role, trigger,
      assignmentId: this.options.host.getAiSeat(tableSeatId)?.extensions.tableAiAssignmentId as string | undefined,
      phase: "pending", requestId: crypto.randomUUID(), ...(afterSequence === undefined ? {} : { afterSequence }),
      ...((this.options.rotateConversation || this.options.turnTaking && this.options.turnTaking !== "keeper-handoff")
        && keeper && role === "investigator" ? { dialogueAfter: baseline } : {}) });
    const baseline = this.world().lastSequence;
    if (this.options.localEffectDice || this.options.localSanityDice || this.options.localSanitySettlement || this.options.localAcceptedFreeDice) {
      for (const seat of investigators) {
        const self = this.options.host.projectForSeat(seat.occupantSeatId!);
        const seen = self.views.flatMap(view => view.view === "full" ? [view.event] : []);
        if (this.requestedEffectDie(self.world, seen, seat.occupantSeatId!) || this.requestedSanityWrite(self.world, seen, seat.occupantSeatId!)) add(seat.tableSeatId, "roll");
      }
    }
    if (keeper && !declarationsFirst) add(keeper.tableSeatId, "keeper");
    for (const seat of investigators) add(seat.tableSeatId, "investigator");
    if (keeper && declarationsFirst) add(keeper.tableSeatId, "keeper");
    else if (keeper && investigators.length) add(keeper.tableSeatId, "keeper", baseline);
    for (const seat of investigators) add(seat.tableSeatId, "roll");
    if (keeper && investigators.length) add(keeper.tableSeatId, "keeper", baseline);
  }
  async pause(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort();
    await this.serialize(async () => { if (this.journal) await this.save(); this.notify(); });
  }
  async resume(): Promise<void> {
    await this.serialize(async () => { if (!this.journal || this.disposed) return; this.journal.paused = false; await this.scan(); await this.save(); this.notify(); });
    this.kick();
  }
  async continue(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      this.assertModule();
      if (this.journal.completed && this.journal.allAiReadThrough !== undefined && this.usesAllAiRounds()) return;
      const failed = this.journal.turns.find(turn => turn.phase === "error");
      if (failed) {
        if (failed.actions) {
          const own = new Set(failed.actions.map(action => action.commandId as string));
          const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
          if (events.some(event => event.sequence > failed.baseline! && !own.has(event.causedByCommandId ?? ""))) delete failed.actions;
        }
        failed.phase = failed.actions ? "applying" : "pending";
        if (!failed.actions) {
          failed.requestId = crypto.randomUUID();
          if (failed.allAiBeat || failed.pendingArrivals) failed.correction = failed.error?.slice(0, 2_000);
        }
        delete failed.error;
      }
      else if (!this.journal.turns.some(turn => turn.phase !== "done")) this.schedule({ id: crypto.randomUUID(), kind: "continue" });
      this.journal.paused = false; this.journal.completed = false; this.error = undefined; this.state = "idle";
      if (this.journal.allAiRound) await this.scan();
      await this.save(); this.notify();
    });
    this.kick();
  }
  async cancel(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort();
    await this.serialize(async () => {
      if (!this.journal) return;
      for (const turn of this.journal.turns) if (turn.phase !== "done") turn.phase = "done";
      delete this.journal.handoff;
      delete this.journal.allAiRound;
      this.state = "idle"; this.error = undefined;
      await this.save(); this.notify();
    });
  }
  dispose(): void {
    this.disposed = true; this.abort?.abort(); this.listeners.clear();
    const release = this.releaseAuthority; this.releaseAuthority = undefined;
    if (release) {
      const id = this.options.host.room.id;
      const closing = Promise.all([this.options.host.whenCommandsIdle(), this.writes, this.serial]).then(release, release);
      closingRunners.set(id, closing);
      void closing.then(() => { if (closingRunners.get(id) === closing) closingRunners.delete(id); });
    }
  }
  private kick(): void {
    if (this.busy || this.disposed || !this.journal || this.journal.paused || this.journal.completed || this.state === "error") return;
    const turn = this.journal.turns.find(item => item.phase === "pending" || item.phase === "applying");
    if (!turn) { this.state = "idle"; this.notify(); return; }
    this.busy = true;
    void this.execute(turn).catch(cause => { this.state = "error"; this.error = cause instanceof Error ? cause.message : String(cause); this.notify(); })
      .finally(() => { this.busy = false; this.activeSeatId = undefined; this.kick(); });
  }
  private async execute(turn: Turn): Promise<void> {
    const abort = new AbortController(); this.abort = abort;
    try {
      this.assertModule();
      const actor = this.options.host.getAiSeat(turn.tableSeatId);
      if (!actor || actor.extensions.tableAiAssignmentId !== turn.assignmentId) { turn.phase = "done"; await this.save(); return; }
      this.activeSeatId = actor.seatId;
      if (!turn.actions) {
        if (turn.role === "keeper" && this.options.reconcileWaitLocations && turn.trigger.kind === "event"
          && !turn.trigger.id.startsWith("confirmed-positions:") && !turn.trigger.id.startsWith("private-question:")) {
          const history = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
          const trigger = history.find(event => event.eventId === turn.trigger.eventId);
          const key = "confirmed-positions:" + turn.trigger.eventId;
          if (trigger?.type === "chat.message" && trigger.sender.gameRole === "investigator" && /等候|等到|等待|守候|等.{0,5}分钟/u.test(trigger.payload.message)
            && !this.journal!.turns.some(t => t.trigger.id === key) && confirmedPositions(this.world(), history).length) {
            this.journal!.turns.splice(this.journal!.turns.indexOf(turn), 0, { role: "keeper", tableSeatId: turn.tableSeatId,
              assignmentId: turn.assignmentId, trigger: {id:key, kind:"event", eventId:trigger.eventId}, phase:"pending", requestId:crypto.randomUUID() });
            await this.save();
            return;
          }
        }
        if (turn.role === "keeper" && this.options.separatePrivateQuestions && turn.afterSequence !== undefined
          && !turn.trigger.id.startsWith("private-question:")) {
          const turns = this.journal!.turns;
          const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
          const privateTurns = unansweredPrivateQuestions(this.world(), events, turn.afterSequence)
            .filter(event => event.eventId !== turn.trigger.eventId && !turns.some(t => t.trigger.id === "private-question:" + event.eventId))
            .map((event): Turn => ({tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
              role: "keeper", trigger: {id: "private-question:" + event.eventId, kind: "event", eventId: event.eventId},
              phase: "pending", requestId: crypto.randomUUID()}));
          if (privateTurns.length) {
            turns.splice(turns.indexOf(turn), 0, ...privateTurns);
            await this.save();
            return;
          }
        }
        delete turn.waiting; delete turn.handoffNext; delete turn.perceptionPlan;
        this.state = "thinking"; this.notify();
        turn.baseline = this.world().lastSequence; await this.save();
        turn.actions = await this.plan(turn, actor, abort.signal);
        if (abort.signal.aborted || this.disposed || this.journal!.paused) { delete turn.actions; return; }
        if (this.options.host.getAiSeat(turn.tableSeatId)?.extensions.tableAiAssignmentId !== turn.assignmentId) { delete turn.actions; turn.phase = "done"; await this.save(); return; }
        if (this.world().lastSequence !== turn.baseline) { delete turn.actions; throw new Error("现场已有新行动，旧 AI 结果已停止；请继续以当前现场行动"); }
        turn.phase = "applying"; await this.save();
      }
      this.state = "applying"; this.notify();
      for (const action of turn.actions) {
        if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
        if (this.options.host.getAiSeat(turn.tableSeatId)?.extensions.tableAiAssignmentId !== turn.assignmentId) { turn.phase = "done"; await this.save(); return; }
        this.assertModule();
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        if (events.some(event => event.causedByCommandId === action.commandId)) continue;
        const own = new Set(turn.actions.map(item => item.commandId));
        if (events.some(event => event.sequence > turn.baseline! && !own.has(event.causedByCommandId as ReturnType<Crypto["randomUUID"]>))) throw new Error("现场变化后已停止未执行的旧 AI 行动；请取消后继续");
        if (action.kind === "roll") await this.options.host.rollAsAiSeat(turn.tableSeatId, action.payload, action.commandId);
        else await this.options.host.submitAsAiSeat(turn.tableSeatId, action.weaponDamageWrite ? weaponDamageCardProposal(action.weaponDamageWrite, this.world(), events)
          : action.rewardWrite ? rewardCardProposal(action.rewardWrite, this.world(), events) : action.proposal, action.commandId);
        await this.save();
      }
      if (this.options.turnTaking === "keeper-handoff") {
        const journal = this.journal!;
        if (turn.handoffNext) {
          const ids = new Set(turn.actions.map(action => action.commandId as string));
          const committed = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
          const next = turn.handoffNext;
          journal.handoff = { next, afterSequence: turn.baseline!, eventIds: committed.filter(event => ids.has(event.causedByCommandId ?? "")
            && (next.kind === "action" || handoffEventText(event).includes(next.quote))).map(event => event.eventId) };
        }
        if (turn.waiting) (journal.waiting ??= {})[turn.tableSeatId] = { ...turn.waiting, lastSequence: this.world().lastSequence };
      }
      turn.phase = "done"; this.error = undefined;
      if (turn.role === "keeper") {
        const arrivals = !turn.pendingArrivals
          ? keeperPendingArrivals(turn.actions.filter(action => action.kind === "event"), this.world()) : undefined;
        if (arrivals) this.journal!.turns.splice(this.journal!.turns.indexOf(turn) + 1, 0, {
          role: "keeper", tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
          trigger: turn.trigger, allAiBeat: turn.allAiBeat, handoffRoot: turn.handoffRoot,
          requestId: crypto.randomUUID(), phase: "pending", pendingArrivals: arrivals,
        });
        if (turn.pendingArrivals) {
          const round = this.journal!.allAiRound;
          if (round?.trigger.id === turn.trigger.id && !round.respondedToArrival) {
            const destinations = new Set(turn.pendingArrivals.map(arrival => arrival.location));
            round.arrivalResponders = this.allAiInvestigators()
              .filter(seat => destinations.has(tableLocation(this.world(), seat.occupantSeatId!)))
              .map(seat => seat.tableSeatId);
          }
        }
      }
      // A Keeper may confirm a real loss in the final turn of a bounded round.
      // Add only the earned local card writes, never another model/Keeper round.
      if (this.options.localSanitySettlement && turn.role === "keeper" && !turn.allAiBeat) {
        const writes: Turn[] = [];
        for (const seat of this.world().tableSeats.values()) {
          if (seat.occupantKind !== "ai" || seat.gameRole !== "investigator" || !seat.occupantSeatId) continue;
          const self = this.options.host.projectForSeat(seat.occupantSeatId);
          const visible = self.views.flatMap(view => view.view === "full" ? [view.event] : []);
          const write = this.requestedSanityWrite(self.world, visible, seat.occupantSeatId);
          if (!write) continue;
          const id = `sanity-write:${write.identity}`;
          if (!this.journal!.turns.some(t => t.trigger.id === id)) writes.push({ tableSeatId: seat.tableSeatId, assignmentId: seat.aiAssignmentId,
            role: "roll", trigger: { id, kind: "event", eventId: write.basisEventIds.at(-1) }, phase: "pending", requestId: crypto.randomUUID() });
        }
        if (writes.length) this.journal!.turns.splice(this.journal!.turns.indexOf(turn) + 1, 0, ...writes);
      }
      if (this.options.localNpcOpposition && turn.role === "keeper" && !turn.allAiBeat && !turn.trigger.id.startsWith("npc-readback:")) {
        const results = [...this.world().tableStory.npcRollReceipts.values()];
        const earned = turn.actions.flatMap(action => action.kind === "roll" && action.payload.npcAuthorizationId
          ? results.filter(result => result.authorizationId === action.payload.npcAuthorizationId) : []);
        const receipt = earned.at(-1);
        if (receipt) {
          const id = "npc-readback:" + receipt.eventId;
          if (!this.journal!.turns.some(t => t.trigger.id === id)) this.journal!.turns.splice(this.journal!.turns.indexOf(turn) + 1, 0, {
            tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId, role: "keeper", requestId: crypto.randomUUID(),
            trigger: { id, kind: "event", eventId: receipt.eventId }, phase: "pending" });
        }
      }
      if (turn.actions.some(action => action.kind === "event" && action.proposal.type === "table.action" && action.proposal.payload.action.kind === "story.ending")) {
        this.journal!.completed = true;
        delete this.journal!.allAiRound;
        for (const queued of this.journal!.turns) if (queued.phase === "pending") queued.phase = "done";
      }
      await this.serialize(async () => { await this.scan(); await this.save(); });
      this.state = "idle";
    } catch (cause) {
      if (!abort.signal.aborted && !this.disposed) {
        turn.phase = "error"; turn.error = cause instanceof Error ? cause.message : String(cause);
        this.state = "error"; this.error = turn.error; await this.save();
      }
    } finally { if (this.abort === abort) this.abort = undefined; this.notify(); }
  }
  private requestedEffectDie(projected: RoomWorldStateV2, events: readonly RoomEventV2[], seatId: string) {
    const { module, sourceText, localEffectDice, localSanityDice, localAcceptedFreeDice } = this.options;
    const authority = this.world();
    const stun = localEffectDice && module && sourceText && sourceStunDuration(authority, module, sourceText);
    return (stun ? requestedStunDie(stun, projected, events, seatId) : undefined)
      ?? (localSanityDice && module && sourceText ? requestedSanityDie(authority, module, sourceText, projected, events, seatId) : undefined)
      ?? (localAcceptedFreeDice ? requestedAcceptedFreeDie(authority, projected, events, seatId) : undefined);
  }
  private requestedSanityWrite(projected: RoomWorldStateV2, events: readonly RoomEventV2[], seatId: string) {
    const { module, sourceText, localSanitySettlement } = this.options;
    return localSanitySettlement && module && sourceText
      ? requestedSanitySettlement(this.world(), module, sourceText, projected, events, seatId, this.options.settledMajorSanityLoss) : undefined;
  }
  private async plan(turn: Turn, actor: SeatV2, signal: AbortSignal): Promise<Action[]> {
    const host = this.options.host;
    const tableSeat = this.world().tableSeats.get(turn.tableSeatId);
    if (!tableSeat || tableSeat.occupantKind !== "ai" || (turn.role === "keeper" ? tableSeat.gameRole !== "keeper" : tableSeat.gameRole !== "investigator")) return [];
    if (turn.role === "keeper") {
      const module = this.options.module;
      if (!module || !this.world().activeModule) throw new Error("AI KP 需要当前房间已经指定的真实模组版本");
      const events = await this.options.repository.listAuthorityEventsV2(host.room.id);
      if (!turn.pendingArrivals && turn.allAiBeat?.kind === "advance" && !turn.allAiBeat.eventIds.length) {
        // Waits are silent. Pin their cited public questions even when resuming
        // an older checkpoint whose failed advance had an empty event list.
        const seats = this.allAiInvestigators();
        const waitingOn = seats.flatMap(seat => {
          const wait = this.journal!.waiting?.[seat.tableSeatId];
          if (!wait || wait.assignmentId !== seat.aiAssignmentId) return [];
          const declarations = events.filter(event => event.sequence <= wait.lastSequence
            && event.type === "chat.message" && !event.payload.persona && event.audience.kind === "room" && !event.heardBy?.length
            && seat.occupantSeatId === event.sender.seatId && seat.aiAssignmentId === event.sender.extensions.tableAiAssignmentId);
          // A wait can cite the KP's last acknowledgement. Retain the seat's
          // recorded declaration as context even when that is not its quote.
          const basis = declarations.find(event => event.eventId === wait.basis.eventId) ?? declarations.at(-1);
          return basis ? [basis] : [];
        });
        turn.allAiBeat.eventIds = waitingOn.sort((a, b) => a.sequence - b.sequence).map(event => event.eventId);
      }
      if (this.options.reconcileWaitLocations && turn.trigger.id.startsWith("confirmed-positions:")) {
        const operations = confirmedPositions(this.world(), events);
        if (!operations.length) return [];
        const actions = await planSoloKeeperActions({narration:"", operations}, module, this.world(), actor, {events});
        return actions.map(action => ({...action, kind:"event" as const}));
      }
      const privateTurn = this.options.separatePrivateQuestions && turn.trigger.id.startsWith("private-question:");
      if (privateTurn && !this.world().tableStory.hearingAuthorizations.has(turn.trigger.eventId!)) return [];
      const previous = this.journal!.turns.slice(0, this.journal!.turns.indexOf(turn)).reverse().find(item => item.trigger.id === turn.trigger.id && item.role === "keeper" && item.phase === "done");
      const npcGrants = this.options.localNpcOpposition && !privateTurn
        ? selectNpcRollAuthorizations(this.world(), module, events, this.options.sourceText) : [];
      const onlyGrant = npcGrants.length === 1 ? npcGrants[0] : undefined;
      const grantMatchesBeat = !turn.allAiBeat || (turn.allAiBeat.kind === "resolution" && turn.allAiBeat.eventIds.length > 0
        && turn.allAiBeat.eventIds.every(eventId => onlyGrant?.requestIds.some(id => this.world().checkAuthorizations.get(id)?.resolvedByEventId === eventId)));
      if (!turn.pendingArrivals && grantMatchesBeat && onlyGrant && !turn.trigger.id.startsWith("npc-readback:") && onlyGrant.requestIds.every(id => this.world().checkAuthorizations.get(id)?.resolvedByEventId)) {
        const anchor = events.find(e => e.eventId === onlyGrant.basisEventId);
        const newer = anchor ? events.filter(e => e.sequence > anchor.sequence) : [];
        const justDice = newer.every(e => e.sender.gameRole === "keeper" || e.type === "dice.result"
          && !!e.payload.checkRequestId && onlyGrant.requestIds.includes(e.payload.checkRequestId));
        const explicitlyContinued = turn.trigger.kind === "continue" && turn.afterSequence === undefined;
        if (anchor && (explicitlyContinued || justDice)) {
          const planned = await planSoloKeeperActions({ narration: "", operations: [{ kind: "npcRoll", authorizationId: onlyGrant.authorizationId }] },
            module, this.world(), actor, { events, sourceText: this.options.sourceText });
          return planned.map(a => a.roll ? { kind: "roll", payload: a.roll, commandId: a.commandId } : { ...a, kind: "event" });
        }
      }
      if (!turn.pendingArrivals && !turn.allAiBeat && !privateTurn && this.options.collectGroupRolls && (turn.trigger.kind === "event" || turn.afterSequence !== undefined)) {
        const group = this.journal!.turns.slice(0, this.journal!.turns.indexOf(turn)).reverse()
          .find(item => item.groupRolls && item.phase === "done")?.groupRolls;
        if (group && awaitingGroupDice(group, this.world(), events)) return [];
      }
      // Follow-up KP turns require new actual investigator activity since its last answer.
      if (turn.afterSequence !== undefined && !events.some(event => event.sequence > (previous?.baseline ?? turn.afterSequence!) && event.sender.seatId !== actor.seatId
        && event.audience.kind === "room" && ["chat.message", "dice.result", "check.requested"].includes(event.type) && event.sender.gameRole !== "keeper")) return [];
      const singleRoll = turn.allAiBeat?.kind === "resolution" && turn.allAiBeat.eventIds.length === 1 ? turn.allAiBeat.eventIds[0] : undefined;
      if (!turn.pendingArrivals && (!turn.allAiBeat || singleRoll) && !privateTurn && this.options.localRollRuling) {
        const latest = events.at(-1);
        // An AI's actual roll belongs to the existing bounded round. It need
        // not masquerade as a new human trigger, nor schedule another round.
        const diceTrigger = singleRoll ? { id: singleRoll, kind: "event" as const, eventId: singleRoll }
          : turn.afterSequence !== undefined && latest?.type === "dice.result"
          && latest.sequence > (previous?.baseline ?? turn.afterSequence)
          ? { id: latest.eventId, kind: "event" as const, eventId: latest.eventId } : turn.trigger;
        const local = localRollRuling({ trigger: diceTrigger, world: this.world(), events, module,
          keeper: actor, sourceText: this.options.sourceText });
        if (local.kind === "local") return (await planSoloKeeperActions(local.output, module, this.world(), actor,
          { sourceText: this.options.sourceText, events })).map(action => ({ ...action, kind: "event" as const }));
      }
      // An advance can cite older questions that the seats are waiting on.
      // Retain its continue trigger so those declarations are not new actions.
      const beatEventId = turn.allAiBeat?.kind === "advance" ? undefined : turn.allAiBeat?.eventIds.at(-1);
      const trigger: SoloKeeperTrigger = turn.pendingArrivals ? { ...turn.trigger, kind: "continue", eventId: beatEventId ?? turn.trigger.eventId }
        : beatEventId ? { id: turn.trigger.id, kind: "event", eventId: beatEventId }
        : turn.afterSequence === undefined ? turn.trigger : { ...turn.trigger, kind: "continue" };
      const completedPrivate = this.options.separatePrivateQuestions && !privateTurn
        ? new Set(this.journal!.turns.filter(t => t.phase === "done" && t.trigger.id.startsWith("private-question:"))
          .map(t => t.trigger.eventId!)) : new Set<string>();
      const draftEvents = completedPrivate.size ? publicFollowupEvents(events, completedPrivate) : events;
      if (completedPrivate.size && turn.afterSequence !== undefined && !draftEvents.some(e => e.sequence > (previous?.baseline ?? turn.afterSequence!)
        && e.sender.gameRole === "investigator" && ["chat.message", "check.requested", "dice.result"].includes(e.type))) return [];
      const request = buildSoloKeeperTurnRequest({ module, provider: this.options.provider, model: this.options.model, sourceText: this.options.sourceText }, turn.requestId, trigger, this.world(), draftEvents, turn.pendingArrivals);
      if (turn.allAiBeat) {
        request.context.world.allAiBeat = turn.allAiBeat;
        const recent = request.context.recentPublicEvents;
        const missing = new Set(turn.allAiBeat.eventIds);
        for (const event of recent) missing.delete(event.eventId);
        for (const event of draftEvents) {
          if (missing.has(event.eventId) && event.audience.kind === "room" && !event.heardBy?.length
            && (event.type === "chat.message" || event.type === "check.requested" || event.type === "dice.result")) {
            recent.push({ ...event, sender: { ...event.sender, extensions: {} } });
          }
        }
        recent.sort((a, b) => a.sequence - b.sequence);
      }
      if (turn.correction) request.context.correction = { reason: turn.correction };
      if (completedPrivate.size && request.context.world.hearingAuthorizations) {
        request.context.world.hearingAuthorizations = request.context.world.hearingAuthorizations.filter(grant => !completedPrivate.has(grant.eventId));
      }
      if (turn.afterSequence !== undefined && events.some(event => completedPrivate.has(event.eventId)
        && event.sequence > (previous?.baseline ?? turn.afterSequence!))) {
        request.context.world.pendingPublicStatements = draftEvents.filter(event =>
          event.sequence > (previous?.baseline ?? turn.afterSequence!) && event.sender.gameRole === "investigator"
          && event.type === "chat.message" && !event.payload.persona).map(event => event.eventId);
      }
      if (this.options.localNpcOpposition) {
        request.context.world.npcRollAuthorizations = npcGrants;
        request.context.world.npcRollReceipts = [...this.world().tableStory.npcRollReceipts.values()].slice(-8);
        if (!privateTurn) request.context.world.pendingNpcMelee = pendingNpcMeleeContext(this.world(), module, this.options.sourceText);
      }
      if (this.options.turnTaking === "keeper-handoff") request.context.world.turnHandoffEnabled = true;
      if (this.options.collectGroupRolls) request.context.world.collectGroupRolls = true;
      if (this.options.localKeeperSearch) {
        request.localSearchSource = this.options.sourceText;
        request.context = withKeeperMovementSources(request.context, events);
      }
      request.context.tableRole = { seatId: actor.seatId, displayName: actor.displayName, mode: "multiplayer",
        roomId: host.room.id, tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
        agentId: JSON.stringify([host.room.id, actor.seatId, turn.assignmentId ?? turn.tableSeatId]) };
      for (let attempt = 0; attempt < (turn.pendingArrivals ? 1 : 2); attempt++) {
        const output = await (this.options.runKeeper ?? draftSoloKeeperTurn)(request, signal);
        let usedPerceptionRouting = false;
        try {
          if (privateTurn && (output.narration || !output.operations.length || output.operations.some(op =>
            !("hearingBasis" in op) || op.hearingBasis?.eventId !== trigger.eventId || !op.heardBy?.length))) {
            throw new Error("这句悄声提问的答复只能提交给原事件授权的听众");
          }
          validateSoloKeeperResponse(output, module, trigger, request.context.world);
          const routingEvents = this.options.reviewedPerceptionPlan ? await this.options.repository.listAuthorityEventsV2(host.room.id) : events;
          if(this.options.reviewedPerceptionPlan && this.world().lastSequence !== turn.baseline) throw new Error("现场已变化，旧回答未再请求听众路由");
          const routingNeed = this.options.reviewedPerceptionPlan ? keeperPerceptionRoutingNeed(this.world(), routingEvents, output) : undefined;
          if (routingNeed?.required) {
            // A second model's audience decision cannot make an existing card new.
            for (const op of output.operations) {
              if (op.kind === "revealClue") await newModuleClueArtifactId(module, op.clueId, this.world().artifacts);
            }
          }
          usedPerceptionRouting = Boolean(routingNeed?.required);
          const scopePlan = usedPerceptionRouting ? await this.options.reviewedPerceptionPlan!(request, output, routingEvents) : undefined;
          const delivery = await planKeeperPerceptionDelivery({ enabled: usedPerceptionRouting, plan: scopePlan,
            turn: output, module, world: this.world(), actor, events:usedPerceptionRouting?routingEvents:events, sourceText: this.options.sourceText });
          if (scopePlan) { turn.perceptionPlan = scopePlan; await this.save(); }
          // The delivery boundary predates weapon damage. Validate and retain
          // its actual deferred write rather than erasing it in the older type.
          const delivered = delivery.actions.map(action => ({ ...action, ...("weaponDamageWrite" in action
            ? { weaponDamageWrite: keeperWeaponDamageWriteSchema.parse(action.weaponDamageWrite) } : {}) }));
          const prepared = this.options.restrictNamedObservations ? delivered.flatMap(action => {
            if (action.proposal.type !== "chat.message" || action.proposal.payload.persona || action.roll || action.rewardWrite || action.weaponDamageWrite) return [action];
            return addressedKeeperParagraphs(this.world(), action.proposal).map((proposal, index) => ({...action, proposal,
              commandId:index === 0 ? action.commandId : crypto.randomUUID()}));
          }) : delivered;
          if (this.options.restrictNamedObservations) {
            validateKeeperPassageAudience(this.world(), routingEvents, prepared.map(action => action.proposal));
          }
          if (turn.pendingArrivals) validateKeeperArrivals(prepared, this.world(), turn.pendingArrivals);
          if (turn.allAiBeat) validateAllAiKeeperProgress(prepared, this.world(), actor, events, turn.allAiBeat);
          else if (!turn.pendingArrivals) validateKeeperViewpointProgress(prepared);
          const actions = prepared.map(action => action.roll
            ? { commandId: action.commandId, kind: "roll" as const, payload: action.roll }
            : { ...action, kind: "event" as const });
          if (this.options.turnTaking === "keeper-handoff") turn.handoffNext = validateKeeperNext(output.next, output, this.world(), events);
          if (this.options.collectGroupRolls) turn.groupRolls = groupRollWait(output, actions, this.world(), this.options.collectMatchingSanity);
          return actions;
        } catch (cause) {
          if (turn.pendingArrivals || usedPerceptionRouting) throw cause;
          if (attempt || signal.aborted || this.world().lastSequence !== turn.baseline) throw cause;
          request.requestId = crypto.randomUUID(); turn.requestId = request.requestId;
          request.context.correction = { reason: (cause instanceof Error ? cause.message : String(cause)).slice(0, 2_000), previousOutput: output };
          await this.save();
        }
      }
      throw new Error("AI KP没有返回可执行的裁定");
    }
    const projected = host.projectForSeat(actor.seatId);
    const world = projected.world;
    const character = tableSeat.characterId ? world.latestCharacters.get(tableSeat.characterId) : undefined;
    if (!character) return [];
    const approved = approvedInvestigatorChecks(world, character.id, actor.seatId);
    if (approved.length) return approved.map(request => {
      const auth = world.checkAuthorizations.get(request.requestId)!;
      return { kind: "roll" as const, commandId: crypto.randomUUID(), payload: { expression: "1d100", reason: request.reason.slice(0, 500),
        checkRequestId: request.requestId, target: auth.target, requiredDifficulty: auth.requiredDifficulty, bonusDice: auth.bonusDice, penaltyDice: auth.penaltyDice } };
    });
    const events = projected.views.flatMap(view => view.view === "full" ? [view.event] : []);
    const sanityWrite = this.requestedSanityWrite(world, events, actor.seatId);
    if (sanityWrite) return [{ kind: "event", commandId: crypto.randomUUID(), proposal: sanityWrite.proposal }];
    const effectDie = this.requestedEffectDie(world, events, actor.seatId);
    if (effectDie) return [{ kind: "roll", commandId: crypto.randomUUID(), payload: effectDie }];
    const pending = openInvestigatorChecks(world, character.id);
    if (turn.role === "roll" || pending.some(request => !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId
      || !world.checkOutcomes.has(request.requestId))) return [];
    // Real checks above always outrank conversational waiting. This branch can
    // only suspend a seat that voluntarily opted in during its own earlier call.
    let resumption: { plan: string; reason: string } | undefined;
    if (this.options.turnTaking === "keeper-handoff") {
      const waits = this.journal!.waiting ??= {};
      const previousWait = waits[turn.tableSeatId];
      const evaluation = evaluateInvestigatorWait(previousWait, world, events, turn.tableSeatId, turn.assignmentId, this.journal!.handoff);
      const activeRound = this.journal!.allAiRound;
      const keeperProgress = previousWait && evaluation.wait && activeRound?.trigger.id === turn.trigger.id
        && witnessedKeeperProgress(world, events, tableSeat, previousWait);
      if (evaluation.wait && !keeperProgress) { waits[turn.tableSeatId] = evaluation.wait; await this.save(); return []; }
      if (previousWait && evaluation.reason !== "assignment") {
        resumption = { plan: previousWait.plan, reason: keeperProgress || evaluation.reason };
      }
      delete waits[turn.tableSeatId];
    }
    if (turn.dialogueAfter !== undefined) {
      if (turn.giveFloor === undefined) {
        const authorityEvents = await this.options.repository.listAuthorityEventsV2(host.room.id);
        const chosen = tableSpeakers(this.world(), authorityEvents, turn.dialogueAfter, turn.trigger.id);
        for (const peer of this.journal!.turns) {
          if (peer.role === "investigator" && peer.trigger.id === turn.trigger.id) peer.giveFloor = chosen.has(peer.tableSeatId);
        }
        await this.save();
      }
      if (!turn.giveFloor && !resumption) return [];
    }
    // A library reference travels with the public card. Only a locally archived
    // entry snapshot proves this AI seat actually received that card's notes.
    const reference = readChargenExtension(character)?.sourceCardRef;
    const libraryCard = (await this.options.repository.listPersonalCharactersV2?.())
      ?.find(record => record.characterId === (reference?.libraryCardId ?? character.id));
    const snapshot = reference && libraryCard && personalSessionSnapshot(libraryCard, character, world.sessionId ?? host.room.id);
    const privateSource = reference ? snapshot : libraryCard;
    const ownPrivateNotes = privateSource?.character.ownerPeerId === actor.seatId && privateSource.privateNotes
      ? { characterId: character.id, ownerSeatId: actor.seatId, privateNotes: privateSource.privateNotes } : undefined;
    if (signal.aborted || host.getAiSeat(turn.tableSeatId)?.extensions.tableAiAssignmentId !== turn.assignmentId
      || this.world().tableSeats.get(turn.tableSeatId)?.characterId !== character.id) return [];
    const context = buildTableInvestigatorContext(world, events, actor, character, {
      roomId: host.room.id, seatId: actor.seatId, tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
      agentId: JSON.stringify([host.room.id, actor.seatId, turn.assignmentId ?? turn.tableSeatId]),
    }, this.options.turnTaking === "keeper-handoff", resumption, this.options.readableClues, ownPrivateNotes);
    const override = this.options.provider === "deepseek" ? this.options.investigatorModel : undefined;
    const investigatorModel = typeof override === "function" ? override() : override ?? this.options.model;
    const runInvestigator = this.options.runInvestigator ?? draftTableInvestigatorTurn;
    const directlyHandedOff = turn.handoffRoot !== undefined || resumption?.reason === "addressed";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await runInvestigator({ requestId: turn.requestId, provider: this.options.provider,
          model: investigatorModel, context, correction: turn.correction }, signal);
        const publicText = typeof result === "string" ? result : result?.message;
        if (typeof publicText !== "string") throw new TableInvestigatorOutputError("公开行动必须是文本");
        const message = publicText.trim();
        const decision = typeof result === "string" ? undefined : result.decision;
        const sleep = typeof result === "string" || decision === "pass" ? undefined : result.sleep;
        const citedEvent = context.turnHandoff?.visibleBasis.find(event => event.eventId === sleep?.basis?.eventId);
        const quoteMatches = typeof sleep?.basis?.quote === "string" && citedEvent?.text.includes(sleep.basis.quote.trim());
        const citedWait = quoteMatches
          ? acceptInvestigatorSleep(sleep, world, events, actor.seatId, turn.assignmentId) : undefined;
        if (message.length > 8_000) throw new TableInvestigatorOutputError("公开行动超过 8000 字符");
        if (!message && !(context.turnHandoff?.allowSilentWait && citedWait) && decision !== "wait" && decision !== "pass") {
          let reason = "公开行动为空，且缺少 wait/pass 决定或有依据的 sleep";
          if (sleep) {
            if (!citedEvent) reason = "sleep.basis.eventId 不在本席的 visibleBasis 中，请从同一条可见记录复制事件 ID 与引文";
            else if (!quoteMatches) reason = "sleep.basis.quote 与此事件不符，请从 visibleBasis 对应事件原样复制";
            else reason = "sleep 缺少可登记的等待计划或实际见闻";
          }
          throw new TableInvestigatorOutputError(reason);
        }
        turn.waiting = citedWait;
        delete turn.correction;
        return message ? [{ kind: "event", commandId: crypto.randomUUID(), proposal: { type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } } }] : [];
      } catch (cause) {
        if (!(cause instanceof TableInvestigatorOutputError) || signal.aborted || this.disposed
          || this.world().lastSequence !== turn.baseline) throw cause;
        turn.correction = cause.reason.slice(0, 500);
        if (attempt) {
          // Conversational gaps must not discard other seats' declarations.
          // Checks and effect dice were already handled above this model call.
          if (directlyHandedOff) throw cause;
          return [];
        }
        turn.requestId = crypto.randomUUID();
        await this.save();
        if (signal.aborted || this.disposed || this.world().lastSequence !== turn.baseline) throw cause;
      }
    }
    throw new Error("AI 调查员未能完成本次行动");
  }
}

/** Only committed, witnessed Keeper progress can interrupt these all-AI waits.
 * A named question belongs to its addressee even when everyone hears it. */
function witnessedKeeperProgress(world: RoomWorldStateV2, events: readonly RoomEventV2[], seat: TableSeatV2, wait: WaitingSeat): "addressed" | "task" | undefined {
  const seats = [...world.tableSeats.values()].filter(other => other.gameRole === "investigator" && other.occupantSeatId);
  const names = new Map(seats.map(other => [other.tableSeatId, [...new Set([other.name, world.latestCharacters.get(other.characterId ?? "")?.name ?? ""]
    .filter(Boolean).flatMap(name => [name, ...name.split(/[·・]/u)]))]]));
  const counts = new Map<string, number>();
  for (const list of names.values()) for (const name of list) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const event of witnessedEvents(world, events, seat.occupantSeatId!).reverse()) {
    if (event.sequence <= wait.lastSequence) break;
    if (event.sender.gameRole !== "keeper" || event.audience.kind !== "room" || event.heardBy?.length) continue;
    if (event.type === "scene.focused" || event.type === "artifact.upserted" && event.payload.artifact.kind === "clue"
      || event.type === "table.action" && ["story.clue.publish", "story.clue.give", "inventory.item.publish", "activity.investigation.reveal"].includes(event.payload.action.kind)) return "task";
    if (event.type !== "chat.message" && (event.type !== "table.action" || event.payload.action.kind !== "story.incident")) continue;
    const reply = handoffEventText(event);
    if (isKeeperAcknowledgementOnly(reply)) continue;
    const text = reply.replace(/[“「『]/gu, "\n");
    const addressees = seats.filter(other => names.get(other.tableSeatId)!.some(name => counts.get(name) === 1
      && (directlyAddresses(text, [name, name + "先生", name + "小姐", name + "女士"])
        || text.split(/[。！？!?\n]/u).some(part => {
          const sentence = part.trimStart();
          return sentence.startsWith(name) && /^(?:可以|请先|請先|接下来)/u.test(sentence.slice(name.length));
        }))));
    if (addressees.some(other => other.tableSeatId === seat.tableSeatId)) return "addressed";
    if (addressees.length === 0 && /(?:接下来|接下來|接着|接著|下一步)[^。！？!?\n]{0,30}(?:去哪|怎么做|怎麼做|做什么|做什麼|[？?])/u.test(text)) return "addressed";
    if (addressees.length === 0 && text.trim()) return "task";
  }
}

function openInvestigatorChecks(world: RoomWorldStateV2, characterId: string) {
  return [...world.checkRequests.values()].filter(request => request.characterId === characterId && !world.checkClosures.has(request.requestId));
}
function approvedInvestigatorChecks(world: RoomWorldStateV2, characterId: string, seatId: string) {
  return openInvestigatorChecks(world, characterId).filter(request => {
    const auth = world.checkAuthorizations.get(request.requestId);
    return auth && !auth.resolvedByEventId && auth.requesterSeatId === seatId;
  });
}
function hash(value: string): number { let result = 0; for (const char of value) result = (Math.imul(result, 31) + char.charCodeAt(0)) >>> 0; return result; }
