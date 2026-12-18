import {
  expandAudienceV2,
  isAudienceMemberV2,
  isKeeperV2,
  isPregenSecretNoticeV2,
  type TableMemberV2,
  LEGACY_TABLE_SEAT_LIMIT,
  SHARED_TABLE_SEAT_LIMIT,
  isAudienceSubsetV2,
  isSameAudienceV2,
  projectRoomEventV2,
  normalizeLegacyChargenViewV2,
  roomEventV2Schema,
  type AudienceMemberV2,
  type AudienceTargetV2,
  type AudienceV2,
  type BoardEdgeV1,
  type BoardItemReferenceV1,
  type BoardItemV1,
  type BoardV1,
  type NpcInteractionSessionV1,
  type RoomArtifactV2,
  type RoomEntityV2,
  type StageContentsV2,
  requiresStageV231,
  type RoomEventV2,
  type RoomEventViewV2,
  type TableSeatV2,
} from "./schemas/room-v2.js";
import type { Coc7Character } from "./schemas/character.js";
import { entityIdSchema } from "./schemas/common.js";
import { CHARGEN_EXTENSION_NAMESPACE, isRetiredCharacter, readChargenExtension } from "./schemas/character-chargen-ext.js";
import { validateHouseRuleConsistency } from "./schemas/character-briefing.js";
import type { CharacterBriefingV1 } from "./schemas/character-briefing.js";

import { applyActivityAction, createActivityState, investigationRevealAudience, type ActivityState } from "./table-activities.js";
import { applyCharacterCheckEffect, applyCheckTableAction, applyTableCheckDiceResult, createCheckTableState, resolveCharacterCheckEffect, validateCharacterCheckBinding, type CharacterCheckEffect, type CheckTableState } from "./table-checks.js";
import { applyStoryAction, createStoryState, publishedTableClue, recordStoryFact, type StoryState } from "./table-story.js";
import { recordTablePerception } from "./table-perception.js";
import { validateHearingScopeV2 } from "./table-hearing.js";
import { isScopedKeeperIncidentV2 } from "./keeper-perception-audience.js";
import { recordNpcRollReceiptV2, recordNpcRollBasisV2 } from "./npc-opposition.js";
import { applyInventoryAction, createInventoryState, type InventoryState } from "./table-inventory.js";
import { isActivityAction, isInventoryAction, isTableCheckAction } from "./table-action.js";

export type NpcSessionMessageV2 = Extract<RoomEventV2, { type: "npc.session.message" }>["payload"] & {
  readonly occurredAt: string;
  /** Stable sender label captured with the authoritative event. Presence can
   * omit other or offline seats, so UI must not depend on live presence to
   * identify a human speaker in a targeted panel. */
  readonly speakerDisplayName?: string;
};
export type ActiveAudioCueV2 = Extract<RoomEventV2, { type: "audio.cued" }>["payload"];
export type ActiveModuleV2 = Extract<RoomEventV2, { type: "module.switched" }>["payload"];
export type ActiveModuleSelectionV2 = Pick<ActiveModuleV2, "moduleId" | "revision" | "title" | "era" | "publicIntro" | "sessionZeroBrief">;
export type CheckRequestV2 = Extract<RoomEventV2, { type: "check.requested" }>["payload"] & {
  readonly requestEventId?: string;
  readonly requestedSequence?: number;
  readonly adjudicationId?: string;
  readonly requestedBySeatId?: string;
  readonly requesterSeatId: string;
  readonly requestedAt: string;
  readonly audience: AudienceV2;
};
export type CheckAuthorizationV2 = Omit<
  Extract<RoomEventV2, { type: "check.authorized" }>["payload"],
  "skillName"
> & {
  /** Always populated in world state. Legacy authorization events inherit the
   * skill from their request during replay. */
  readonly skillName: string;
  readonly requesterSeatId: string;
  readonly authorizedAt: string;
  readonly resolvedByEventId?: string;
  readonly resolvedSuccess?: boolean;
  readonly characterEffect?: CharacterCheckEffect;
};
export type CheckClosureV2 = Extract<RoomEventV2, { type: "check.closed" }>["payload"] & {
  readonly closedBySeatId: string;
  readonly closedByRole: "host" | "player";
  readonly closedAt: string;
};
export type CheckOutcomeV2 = Extract<RoomEventV2, { type: "check.outcome.described" }>["payload"] & {
  readonly describedBySeatId: string;
  readonly describedAt: string;
  readonly audience: AudienceV2;
};
export type ClueClaimV2 = Extract<RoomEventV2, { type: "clue.claimed" }>["payload"] & {
  readonly seatId: string;
  readonly displayName: string;
  readonly claimedAt: string;
};

// 仅索引已向全桌发布的资料；不复制可能含私密字段的自由 data、extensions 或蓝图。
export interface PublicEntityProfileV2 {
  readonly moduleId: string;
  readonly kind: "npc" | "location";
  readonly entityId: string;
  readonly roomEntityId: string;
  readonly name: string;
  readonly description: string;
  readonly artifactIds: readonly string[];
}

// 编号本身允许冒号，使用元组编码避免不同模组和实体类型的键相撞。
export function publicEntityProfileKeyV2(moduleId: string, kind: PublicEntityProfileV2["kind"], entityId: string): string {
  return JSON.stringify([moduleId, kind, entityId]);
}

// 只读索引按变更复制。保密事件索引跨团保留，避免换模组后旧秘密被扩权。
interface SessionProjectionV2 {
  sessionPhase: "pre_game" | "playing";
  claimedPregenIdsBySeat: ReadonlyMap<string, string>;
  pregenClaimEventIdsBySeat: ReadonlyMap<string, string>;
  deliveredPregenClaimIds: ReadonlySet<string>;
  fixedAudienceEventIds: ReadonlySet<string>;
  publicEntityProfiles: ReadonlyMap<string, PublicEntityProfileV2>;
  visitedLocationIds: ReadonlySet<string>;
  // 私密预览只改变可见席位的焦点，不能改变公开切幕的来源。
  publicStageEntityId?: string;
  stageRevision: number;
  currentStageLocations: ReadonlyMap<string, ReadonlySet<string>>;
  currentStagePresence: ReadonlyMap<string, ReadonlySet<string>>;
  stageAppearanceHistory: ReadonlyMap<string, ReadonlySet<string>>;
  publicActionAuthors: ReadonlyMap<string, string>;
  checkRequestIdsByAction: ReadonlyMap<string, string>;
}

function sessionProjection(state?: SessionProjectionV2): SessionProjectionV2 {
  return {
    sessionPhase: state?.sessionPhase ?? "pre_game",
    claimedPregenIdsBySeat: state?.claimedPregenIdsBySeat ?? new Map(),
    pregenClaimEventIdsBySeat: state?.pregenClaimEventIdsBySeat ?? new Map(),
    deliveredPregenClaimIds: state?.deliveredPregenClaimIds ?? new Set(),
    fixedAudienceEventIds: state?.fixedAudienceEventIds ?? new Set(),
    publicEntityProfiles: state?.publicEntityProfiles ?? new Map(),
    visitedLocationIds: state?.visitedLocationIds ?? new Set(),
    publicStageEntityId: state?.publicStageEntityId,
    stageRevision: state?.stageRevision ?? 0,
    currentStageLocations: state?.currentStageLocations ?? new Map(),
    currentStagePresence: state?.currentStagePresence ?? new Map(),
    stageAppearanceHistory: state?.stageAppearanceHistory ?? new Map(),
    publicActionAuthors: state?.publicActionAuthors ?? new Map(),
    checkRequestIdsByAction: state?.checkRequestIdsByAction ?? new Map(),
  };
}

export interface RoomWorldStateV2 extends Readonly<SessionProjectionV2> {
  readonly tableActivities: ActivityState;
  readonly tableChecks: CheckTableState;
  readonly tableInventory: InventoryState;
  readonly tableStory: StoryState;
  readonly roomId?: string;
  readonly lastSequence: number;
  readonly entities: ReadonlyMap<string, RoomEntityV2>;
  readonly artifacts: ReadonlyMap<string, RoomArtifactV2>;
  readonly boards: ReadonlyMap<string, BoardV1>;
  readonly npcSessions: ReadonlyMap<string, NpcInteractionSessionV1>;
  readonly npcMessages: ReadonlyMap<string, readonly NpcSessionMessageV2[]>;
  readonly latestCharacters: ReadonlyMap<string, Coc7Character>;
  /** Last authoritative mutation sequence, including transfers of control. */
  readonly characterRevisions: ReadonlyMap<string, number>;
  readonly seatEpochs: ReadonlyMap<string, number>;
  /** A room starts one session. Selecting a different module starts another. */
  readonly sessionId?: string;
  readonly tableSeats: ReadonlyMap<string, TableSeatV2>;
  /** Removed chair IDs are never reused, including by member auto-seating. */
  readonly removedTableSeatIds: ReadonlySet<string>;
  readonly sharedTable: boolean;
  readonly members: ReadonlyMap<string, TableMemberV2>;
  readonly checkRequests: ReadonlyMap<string, CheckRequestV2>;
  readonly checkAuthorizations: ReadonlyMap<string, CheckAuthorizationV2>;
  readonly checkClosures: ReadonlyMap<string, CheckClosureV2>;
  readonly checkOutcomes: ReadonlyMap<string, CheckOutcomeV2>;
  readonly clueClaims: ReadonlyMap<string, readonly ClueClaimV2[]>;
  readonly activeAudio: ReadonlyMap<string, ActiveAudioCueV2>;
  readonly activeBoardId?: string;
  /** The host-selected narrative scene, independent from the active board. */
  readonly activeSceneEntityId?: string;
  readonly activeModule?: Readonly<ActiveModuleV2>;
  readonly defaultVisibility: "public" | "secret";
  readonly characterBriefing?: CharacterBriefingV1;
  /** Replayed public table text beneath the current module intro; never a wire field. */
  readonly unscopedCharacterBriefingText?: string;
  /** Effective audiences include monotonic `audience.expanded` updates. */
  readonly eventAudiences: ReadonlyMap<string, AudienceV2>;
  /** Content target for each snapshot event, used to replay durable expansions. */
  readonly eventAudienceTargets: ReadonlyMap<string, AudienceTargetV2>;
}

export function createRoomWorldStateV2(roomId?: string): RoomWorldStateV2 {
  return {
    ...sessionProjection(),
    ...(roomId === undefined ? {} : { roomId }),
    lastSequence: 0,
    tableActivities: createActivityState(),
    tableChecks: createCheckTableState(),
    tableInventory: createInventoryState(),
    tableStory: createStoryState(),
    entities: new Map(),
    artifacts: new Map(),
    boards: new Map(),
    npcSessions: new Map(),
    npcMessages: new Map(),
    latestCharacters: new Map(),
    characterRevisions: new Map(),
    seatEpochs: new Map(),
    sessionId: roomId,
    tableSeats: new Map(),
    removedTableSeatIds: new Set(),
    sharedTable: false,
    members: new Map(),
    checkRequests: new Map(),
    checkAuthorizations: new Map(),
    checkClosures: new Map(),
    checkOutcomes: new Map(),
    clueClaims: new Map(),
    activeAudio: new Map(),
    defaultVisibility: "public",
    eventAudiences: new Map(),
    eventAudienceTargets: new Map(),
  };
}

/** Refuse a conversion that would strand an existing turn or overflow seats. */
export function assertSharedTableCanOpenV2(world: RoomWorldStateV2, joiningSeatIds: readonly string[] = []): void {
  if (world.sharedTable) return;
  if ([...world.tableChecks.checks.values()].some(check => check.phase !== "complete" && check.phase !== "cancelled")
    || [...world.checkRequests.keys()].some(id => !world.checkClosures.has(id))) {
    throw new Error("当前还有未完成的检定，请先完成或取消检定，再启用席位分工");
  }
  if (Object.values(world.tableActivities.entries).some(activity => activity.status === "preparing" || activity.status === "selecting")
    || Object.values(world.tableActivities.investigations).some(activity => activity.status === "preparing" || activity.status === "active")) {
    throw new Error("当前还有未完成的入场或调查活动，请先完成或取消活动，再启用席位分工");
  }
  const occupied = new Set([...world.tableSeats.values()].flatMap(seat => seat.occupantSeatId ? [seat.occupantSeatId] : []));
  const vacant = [...world.tableSeats.values()].filter(seat => !seat.occupantSeatId).length;
  const missing = new Set(joiningSeatIds.filter(seatId => !occupied.has(seatId))).size;
  if (world.tableSeats.size + Math.max(0, missing - vacant) > SHARED_TABLE_SEAT_LIMIT) {
    throw new Error(`启用后席位会超过 ${SHARED_TABLE_SEAT_LIMIT} 个，请先让多余成员离线或腾出座位；现有房间尚未更改`);
  }
}

/**
 * Purely applies one already sequenced V2 event. The input maps and nested
 * board values are never mutated, which makes the function safe for Zustand,
 * React memoization, tests, and deterministic replay.
 */
export function reduceRoomWorldStateV2(
  candidateState: RoomWorldStateV2,
  candidateEvent: RoomEventV2,
  options: { readonly replay?: boolean; readonly projected?: boolean } = {},
): RoomWorldStateV2 {
  return reduceParsedRoomEventV2(candidateState, roomEventV2Schema.parse(candidateEvent), options);
}

/** Internal entry point for events validated at the public replay boundary. */
function reduceParsedRoomEventV2(
  candidateState: RoomWorldStateV2,
  event: RoomEventV2,
  options: { readonly replay?: boolean; readonly projected?: boolean } = {},
): RoomWorldStateV2 {
  validateHearingScopeV2(candidateState, event);
  if (event.perceivedAt !== undefined && !isKeeperV2(event.sender)) throw new Error("只有 KP 可以标明叙述的见证地点");
  if (event.adjudicationId !== undefined && !isKeeperV2(event.sender)) throw new Error("只有KP可以标明同次主持裁定");
  if (candidateState.roomId !== undefined && candidateState.roomId !== event.roomId) {
    throw new Error(`V2 event ${event.eventId} belongs to a different room`);
  }
  if (event.sequence !== candidateState.lastSequence + 1) {
    throw new Error(
      `V2 event sequence ${event.sequence} does not follow ${candidateState.lastSequence}`,
    );
  }
  if (candidateState.eventAudiences.has(event.eventId)) {
    throw new Error(`Duplicate V2 event ID: ${event.eventId}`);
  }

  const state: MutableRoomWorldStateV2 = {
    ...sessionProjection(candidateState),
    roomId: candidateState.roomId ?? event.roomId,
    lastSequence: event.sequence,
    tableActivities: candidateState.tableActivities,
    tableChecks: candidateState.tableChecks,
    tableInventory: candidateState.tableInventory,
    tableStory: candidateState.tableStory,
    entities: new Map(candidateState.entities),
    artifacts: new Map(candidateState.artifacts),
    boards: candidateState.boards,
    npcSessions: new Map(candidateState.npcSessions),
    npcMessages: new Map(
      [...candidateState.npcMessages].map(([sessionId, messages]) => [sessionId, [...messages]]),
    ),
    latestCharacters: new Map(candidateState.latestCharacters),
    characterRevisions: new Map(candidateState.characterRevisions),
    seatEpochs: new Map(candidateState.seatEpochs),
    sessionId: candidateState.sessionId ?? event.roomId,
    tableSeats: new Map(candidateState.tableSeats),
    removedTableSeatIds: new Set(candidateState.removedTableSeatIds),
    sharedTable: candidateState.sharedTable,
    members: new Map(candidateState.members),
    checkRequests: new Map(candidateState.checkRequests),
    checkAuthorizations: new Map(candidateState.checkAuthorizations),
    checkClosures: new Map(candidateState.checkClosures),
    checkOutcomes: new Map(candidateState.checkOutcomes),
    clueClaims: new Map(
      [...candidateState.clueClaims].map(([artifactId, claims]) => [artifactId, [...claims]]),
    ),
    activeAudio: new Map(candidateState.activeAudio),
    activeBoardId: candidateState.activeBoardId,
    activeSceneEntityId: candidateState.activeSceneEntityId,
    activeModule: candidateState.activeModule,
    defaultVisibility: candidateState.defaultVisibility,
    characterBriefing: candidateState.characterBriefing,
    unscopedCharacterBriefingText: candidateState.unscopedCharacterBriefingText
      ?? (candidateState.characterBriefing?.moduleId === undefined && candidateState.characterBriefing?.moduleRevision === undefined
        ? candidateState.characterBriefing?.text : undefined),
    eventAudiences: new Map(candidateState.eventAudiences),
    eventAudienceTargets: new Map(candidateState.eventAudienceTargets),
  };

  // 只有公开的舞台操作参与版本校验。聊天、骰子和私密事件不会使确认框失效。
  if ((event.type === "scene.focused" || event.type === "entity.upserted" || event.type === "table.action")
    && requiresStageV231(event)) {
    requirePublicTableEvent(event);
    if (!isKeeperV2(event.sender)) throw new Error("只有 KP 可以变更舞台");
    if (event.payload.expectedStageRevision !== undefined && event.payload.expectedStageRevision !== state.stageRevision) {
      throw new Error("舞台或在场名单已变更，请重新确认");
    }
  }
  switch (event.type) {
    case "table.opened": {
      requirePublicTableEvent(event);
      if (event.sender.role !== "host") throw new Error("Only the transport authority may initialize a table");
      if (state.sharedTable) throw new Error("Table already initialized");
      assertSharedTableCanOpenV2(candidateState, [event.sender.seatId]);
      state.sharedTable = true;
      break;
    }
    case "table.member.joined": {
      requirePublicTableEvent(event);
      if (!state.sharedTable || event.sender.role !== "host") throw new Error("Only the authority may register authenticated members");
      if (state.members.has(event.payload.seatId)) throw new Error("Member already joined");
      if (event.payload.gameRole !== "unassigned") throw new Error("Members choose their own gameplay role");
      const occupied = [...state.tableSeats.values()].find(seat => seat.occupantSeatId === event.payload.seatId);
      const preferred = event.payload.preferredTableSeatId ? state.tableSeats.get(event.payload.preferredTableSeatId) : undefined;
      const vacant = occupied ?? (preferred && !preferred.occupantSeatId ? preferred : undefined)
        ?? (event.payload.createNewSeat ? undefined : [...state.tableSeats.values()].find(seat => !seat.occupantSeatId));
      if (!vacant && state.tableSeats.size >= SHARED_TABLE_SEAT_LIMIT) throw new Error(`房间最多支持 ${SHARED_TABLE_SEAT_LIMIT} 个席位（包含 KP）`);
      const { preferredTableSeatId: _preferred, createNewSeat: _create, ...member } = event.payload;
      state.members.set(event.payload.seatId, member);
      let tableSeatId = vacant?.tableSeatId ?? `human:${event.payload.seatId}`.slice(0, 128);
      if (!vacant) {
        let suffix = 1;
        const base = tableSeatId;
        while (state.tableSeats.has(tableSeatId) || state.removedTableSeatIds.has(tableSeatId)) {
          const ending = `:${suffix++}`;
          tableSeatId = base.slice(0, 128 - ending.length) + ending;
        }
      }
      if (vacant && !occupied) transferTableCharacter(state, vacant, event.payload.seatId, event.occurredAt, event.payload.displayName);
      state.tableSeats.set(tableSeatId, {
        ...(occupied ? vacant : vacant && withoutSeatMedia(vacant)),
        tableSeatId, name: occupied?.name ?? event.payload.displayName, keeperSeatId: occupied?.keeperSeatId ?? event.sender.seatId,
        occupantSeatId: event.payload.seatId, occupantKind: "human", gameRole: event.payload.gameRole,
      });
      break;
    }
    case "table.member.updated": {
      requirePublicTableEvent(event);
      const member = state.members.get(event.payload.seatId);
      if (!member || event.sender.seatId !== member.seatId) throw new Error("Members may only choose their own gameplay role");
      if (event.payload.gameRole !== "investigator" && member.gameRole === "investigator") {
        for (const seat of state.tableSeats.values()) if (seat.occupantSeatId === member.seatId) requireCharacterNotAwaitingRoll(state, seat.characterId);
      }
      state.members.set(member.seatId, { ...member, gameRole: event.payload.gameRole });
      for (const [id, seat] of state.tableSeats) if (seat.occupantSeatId === member.seatId) {
        state.tableSeats.set(id, { ...seat, gameRole: event.payload.gameRole });
      }
      break;
    }
    case "table.seat.ai.assigned": {
      requirePublicTableEvent(event);
      if (!state.sharedTable || (!isKeeperV2(event.sender) && event.sender.role !== "host")) throw new Error("Only a keeper or creator may assign AI");
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      if (seat.occupantSeatId) throw new Error("AI requires an empty seat");
      const actorId = `ai:${seat.tableSeatId}`;
      transferTableCharacter(state, seat, actorId, event.occurredAt, event.payload.displayName);
      state.tableSeats.set(seat.tableSeatId, { ...withoutSeatMedia(seat), occupantSeatId: actorId, occupantKind: "ai", gameRole: event.payload.gameRole, name: event.payload.displayName, aiAssignmentId: event.eventId });
      break;
    }
    case "table.action": {
      const { action } = event.payload;
      if (action.kind === "activity.location.publish" || action.kind === "activity.location.move") {
        if (event.payload.updateMode && (action.locationId !== state.publicStageEntityId
          || state.entities.has(action.locationId) || !Object.hasOwn(state.tableActivities.locations, action.locationId))) {
          throw new Error("只能更新当前画布地点");
        }
        if (action.locationId === state.publicStageEntityId) state.stageRevision = event.sequence;
      }
      const privateAction = action.kind === "activity.day.set" || action.kind === "story.npc.place";
      if (action.kind === "activity.investigation.reveal" && action.audience === "present_only") {
        if (!isSameAudienceV2(event.audience, investigationRevealAudience(candidateState, action.activityId))) throw new Error("调查揭示必须使用实际在场席位的可见范围");
      } else if (event.audience.kind !== (privateAction ? "host" : "room") && !isScopedKeeperIncidentV2(candidateState, event)) throw new Error("这项操作使用了错误的可见范围");
      const context = { ...event.sender, role: isKeeperV2(event.sender) ? "host" as const : "player" as const, isRoomCreator: event.sender.role === "host", occurredAt: event.occurredAt, world: candidateState };
      if (isActivityAction(action)) state.tableActivities = applyActivityAction(state.tableActivities, action, context);
      else if (isInventoryAction(action)) state.tableInventory = applyInventoryAction(state.tableInventory, action, { ...context, replay: options.replay === true });
      else if (isTableCheckAction(action)) {
        const legacyReady = action.kind === "checkTable.create" && action.participants.length > 1 && action.orderSelection === undefined;
        state.tableChecks = applyCheckTableAction(state.tableChecks, action, { ...context, legacyReady, replay: options.replay, projected: options.projected });
      } else {
        state.tableStory = applyStoryAction(state.tableStory, action, context);
        if (action.kind === "story.clue.publish") applyArtifact(state, publishedTableClue(action), event.audience);
      }
      if (action.kind === "activity.investigation.reveal" && action.audience === "present_only") {
        const activity = state.tableActivities.investigations[action.activityId]!;
        state.tableActivities = { ...state.tableActivities, investigations: {
          ...state.tableActivities.investigations, [action.activityId]: { ...activity, revealedByEventId: event.eventId },
        } };
      }
      break;
    }
    case "chat.message":
      if (event.payload.pregenClaim) {
        // 认领本身公开，秘密另发。以认证成员为键，换椅子或断线不会换人。
        requirePublicTableEvent(event);
        const claim = event.payload.pregenClaim;
        const selected = state.activeModule;
        if (selected?.moduleId !== claim.moduleId || selected.revision !== claim.moduleRevision
          || !selected.pregenDirectory?.some(pregen => pregen.id === claim.pregenId)) {
          throw new Error("预设卡与本桌选定的模组修订不符");
        }
        if (![...state.tableSeats.values()].some(seat => seat.occupantSeatId === event.sender.seatId && activeInvestigatorSeat(seat))) {
          throw new Error("只有已入座的调查员可以领取预设卡");
        }
        const seatId = event.sender.seatId;
        const taken = [...state.claimedPregenIdsBySeat.values()].includes(claim.pregenId);
        const previous = state.claimedPregenIdsBySeat.get(seatId);
        // 旧档曾允许重复领取，回放保留首个有效归属；新命令一律在串行提交时拒绝。
        if (!options.replay) {
          if (state.sessionPhase !== "pre_game") throw new Error("开场后不能再领取或更换预设卡");
          if (previous) throw new Error("你已领取预设卡，换卡前请另一位 KP 解除认领");
          if (taken) throw new Error("这张预设卡已被其他调查员领取，请选择另一张");
        }
        if (!taken && !previous) {
          state.claimedPregenIdsBySeat = new Map(state.claimedPregenIdsBySeat).set(seatId, claim.pregenId);
          state.pregenClaimEventIdsBySeat = new Map(state.pregenClaimEventIdsBySeat).set(seatId, event.eventId);
        }
      } else if (event.audience.kind === "room" && !event.payload.persona && !isKeeperV2(event.sender)) {
        // 只索引公开的本人行动，不把私聊、扮演 NPC 或认领消息当成检定依据。
        state.publicActionAuthors = new Map(state.publicActionAuthors).set(event.eventId, event.sender.seatId);
      }
      if (event.payload.persona !== undefined && !isKeeperV2(event.sender)) {
        throw new Error("only the host may speak as an NPC");
      }
      break;
    case "system.notice":
      // 解除必须公开且由另一位 KP 操作，避免玩家切为 KP 后自行轮领全部秘密。
      if (event.payload.pregenRelease) {
        requirePublicTableEvent(event);
        const { claimantSeatId, claimEventId } = event.payload.pregenRelease;
        if (!isKeeperV2(event.sender) || event.sender.seatId === claimantSeatId) throw new Error("请由另一位 KP 解除认领");
        if (state.sessionPhase !== "pre_game") throw new Error("开场后不能解除预设卡认领");
        if (state.pregenClaimEventIdsBySeat.get(claimantSeatId) !== claimEventId) throw new Error("预设卡认领记录已变更");
        // 卡可能随空椅转交，按认领事件匹配，不能清掉原成员后来换上的其他卡。
        const cardId = pregenCardIdV2(claimEventId);
        for (const seat of state.tableSeats.values()) {
          if (seat.characterId !== cardId) continue;
          if (!options.replay) requireCharacterNotAwaitingRoll(state, cardId);
          unbindSeatCharacter(state, seat);
        }
        const claims = new Map(state.claimedPregenIdsBySeat);
        const receipts = new Map(state.pregenClaimEventIdsBySeat);
        claims.delete(claimantSeatId);
        receipts.delete(claimantSeatId);
        state.claimedPregenIdsBySeat = claims;
        state.pregenClaimEventIdsBySeat = receipts;
      } else if (isPregenSecretNoticeV2(event)) {
        // 只接受房主权威投递。回放旧通知时保留历史收件席位，不把正文写进世界快照。
        const claimId = event.payload.pregenSecret?.claimEventId ?? event.causedByCommandId;
        const target = event.audience.kind === "seats" && event.audience.seatIds.length === 1 ? event.audience.seatIds[0] : undefined;
        if (event.sender.role !== "host" || !claimId || !target) throw new Error("预设卡秘密必须由房主单独交付");
        if (!options.replay || event.payload.pregenSecret) {
          if (state.pregenClaimEventIdsBySeat.get(target) !== claimId) throw new Error("预设卡秘密收件人与当前认领记录不符");
          if (state.deliveredPregenClaimIds.has(claimId)) throw new Error("该次认领的秘密已经交付");
        }
        state.deliveredPregenClaimIds = new Set(state.deliveredPregenClaimIds).add(claimId);
        state.fixedAudienceEventIds = new Set(state.fixedAudienceEventIds).add(event.eventId);
      }
      break;
    case "dice.result": {
      state.tableStory = recordNpcRollReceiptV2(state, event);
      const requestId = event.payload.checkRequestId;
      // Old logs contain no character receipt. A projected replay can be missing
      // earlier private shots, so consume the recorded absolute ammo count.
      const receipt = event.payload.characterEffect;
      const expected = !options.projected && (!options.replay || receipt)
        ? resolveCharacterCheckEffect(candidateState, event.payload, event.payload.result) : undefined;
      if (receipt && !options.projected && JSON.stringify(expected) !== JSON.stringify(receipt)) throw new Error("骰子与角色结算记录不符");
      const effect = receipt ?? expected;
      if (event.payload.tableCheckId) {
        if (requestId || event.audience.kind !== "room") throw new Error("桌上检定需要公开且独立的结果");
        state.tableChecks = applyTableCheckDiceResult(state.tableChecks, event.payload.tableCheckId, event.sender.seatId,
          event.payload.result, event.eventId, event.occurredAt, effect);
      }
      if (effect) {
        const card = state.latestCharacters.get(effect.characterId);
        if (card) setRoomCharacter(state, applyCharacterCheckEffect(card, effect, event.eventId, event.occurredAt));
      }
      if (requestId === undefined) break;
      if (state.checkClosures.has(requestId)) throw new Error(`check ${requestId} was closed`);
      const authorization = state.checkAuthorizations.get(requestId);
      if (authorization === undefined) throw new Error(`check ${requestId} was not authorized`);
      if (authorization.resolvedByEventId !== undefined) throw new Error(`check ${requestId} was already rolled`);
      if (authorization.requesterSeatId !== event.sender.seatId) {
        throw new Error(`check ${requestId} may only be rolled by its requester`);
      }
      const result = event.payload.result;
      if (
        result.kind !== "percentile"
        || result.check === undefined
        || result.check.target !== authorization.target
        || result.check.requiredDifficulty !== authorization.requiredDifficulty
        || result.bonusDice !== authorization.bonusDice
        || result.penaltyDice !== authorization.penaltyDice
      ) {
        throw new Error(`check ${requestId} result does not match its authorization`);
      }
      state.checkAuthorizations.set(requestId, {
        ...authorization,
        resolvedByEventId: event.eventId,
        resolvedSuccess: result.check.success,
        ...(effect ? { characterEffect: effect } : {}),
      });
      break;
    }
    case "table.seat.updated": {
      requirePublicTableEvent(event);
      if (!isKeeperV2(event.sender) && event.sender.role !== "host") throw new Error("只有 KP 或房间创建者可以设置桌上座位");
      if (state.removedTableSeatIds.has(event.payload.tableSeatId)) {
        if (options.replay) break;
        throw new Error("A removed seat cannot be recreated");
      }
      const previous = state.tableSeats.get(event.payload.tableSeatId);
      const limit = state.sharedTable ? SHARED_TABLE_SEAT_LIMIT : LEGACY_TABLE_SEAT_LIMIT;
      if (!previous && state.tableSeats.size >= limit) throw new Error(state.sharedTable ? `房间最多支持 ${limit} 个席位（包含 KP）` : `房间最多放置 ${limit} 个玩家座位`);
      state.tableSeats.set(event.payload.tableSeatId, { ...previous, ...event.payload, keeperSeatId: event.sender.seatId });
      break;
    }
    case "table.seat.removed": {
      requirePublicTableEvent(event);
      if (event.sender.role !== "host") throw new Error("Only the transport authority may remove a seat");
      if (event.payload.removedBySeatId !== undefined && event.payload.removedBySeatId !== event.sender.seatId) throw new Error("Seat removal actor does not match the authority");
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      if (seat.occupantSeatId === event.sender.seatId) throw new Error("You cannot remove your own occupied seat");
      if (event.payload.expectedEpoch !== undefined && event.payload.expectedEpoch !== (state.seatEpochs.get(seat.tableSeatId) ?? 0)) throw new Error("seat epoch conflict");
      cancelRemovedSeatChecks(state, seat, event);
      transferTableCharacter(state, seat, event.sender.seatId, event.occurredAt);
      state.tableSeats.delete(seat.tableSeatId);
      state.removedTableSeatIds.add(seat.tableSeatId);
      state.seatEpochs.set(seat.tableSeatId, event.sequence);
      if (seat.characterId) state.characterRevisions.set(seat.characterId, event.sequence);
      if (seat.occupantSeatId) {
        const locationsBySeat = new Map(state.tableStory.viewpoint.locationsBySeat);
        locationsBySeat.delete(seat.occupantSeatId);
        state.tableStory = { ...state.tableStory, viewpoint: { ...state.tableStory.viewpoint, locationsBySeat } };
        state.members.delete(seat.occupantSeatId);
      }
      break;
    }
    case "table.seat.claimed": {
      requirePublicTableEvent(event);
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      if (seat.occupantSeatId) throw new Error("这个座位已经有人，请选择空位");
      if ([...state.tableSeats.values()].some((item) => item.occupantSeatId === event.sender.seatId)) throw new Error("你已经入座，请先离开原座位");
      transferTableCharacter(state, seat, event.sender.seatId, event.occurredAt, event.sender.displayName);
      state.tableSeats.set(seat.tableSeatId, { ...withoutSeatMedia(seat), occupantSeatId: event.sender.seatId, occupantKind: "human", gameRole: event.sender.gameRole ?? (event.sender.role === "host" ? "keeper" : "investigator") });
      break;
    }
    case "table.seat.released": {
      requirePublicTableEvent(event);
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      if (seat.occupantKind !== "ai" || event.sender.role !== "host") requireTableControl(seat, event.sender);
      transferTableCharacter(state, seat, seat.keeperSeatId, event.occurredAt);
      const { occupantSeatId: _occupant, aiAssignmentId: _assignment, ...vacant } = withoutSeatMedia(seat);
      state.tableSeats.set(seat.tableSeatId, { ...vacant, occupantKind: "empty", gameRole: "unassigned" });
      break;
    }
    case "table.seat.character.assigned": {
      requirePublicTableEvent(event);
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      requireTableControl(seat, event.sender);
      requireCharacterNotAwaitingRoll(state, seat.characterId);
      const character = event.payload.character;
      const existing = character && state.latestCharacters.get(character.id);
      if (!options.replay) {
        checkCharacterWrite(state, event.payload, seat.characterId ?? character?.id, seat);
        if (state.sharedTable && seat.characterId && seat.characterId !== character?.id
          && (event.payload.expectedCharacterId === undefined || event.payload.expectedCharacterRevision === undefined || event.payload.expectedSeatEpoch === undefined)) {
          throw new Error("character revision conflict: clearing or replacing a card requires its identity, revision and seat epoch");
        }
        if (character) {
          validateLiveCharacter(existing ?? undefined, character, state.sessionId, seat);
          // Re-seating can carry a pre-session library card with a fresh timestamp.
          // A replacement's revision refers to the outgoing card, never the incoming one.
          if (existing && (seat.characterId !== character.id || event.payload.expectedCharacterRevision === undefined)
            && liveResourcesDiffer(existing, character)) throw new Error("character revision conflict: use the current room card");
        }
      }
      if (character) {
        requireCharacterNotAwaitingRoll(state, character.id);
        const owner = seat.occupantSeatId ?? seat.keeperSeatId;
        if (character.ownerPeerId !== owner) throw new Error("角色卡必须归属于这个座位的玩家；空位由 KP 保管");
        if ([...state.tableSeats.values()].some((item) => item.tableSeatId !== seat.tableSeatId && item.characterId === character.id)) throw new Error("这张角色卡已放在另一个座位，请使用独立副本");
        if (existing && existing.ownerPeerId !== owner) throw new Error("不能借放置角色卡取得其他玩家的角色");
        setRoomCharacter(state, character);
        const { portrait: _portrait, ...base } = seat;
        const portrait = event.payload.portrait === undefined && seat.characterId === character.id ? seat.portrait : event.payload.portrait;
        state.tableSeats.set(seat.tableSeatId, { ...base, characterId: character.id, ...(portrait ? { portrait } : {}) });
      } else {
        unbindSeatCharacter(state, seat);
      }
      break;
    }
    case "table.seat.image.updated": {
      requirePublicTableEvent(event);
      const seat = requireTableSeat(state, event.payload.tableSeatId);
      if (!seat.occupantSeatId || seat.occupantSeatId !== event.payload.occupantSeatId) throw new Error("Seat occupant changed or seat is empty");
      if (seat.occupantKind === "ai") {
        if (event.sender.seatId.startsWith("ai:") || (event.sender.role !== "host" && !isKeeperV2(event.sender))) throw new Error("Only a creator or keeper may manage AI images");
        if (!event.payload.aiAssignmentId || seat.aiAssignmentId !== event.payload.aiAssignmentId) throw new Error("AI seat assignment changed");
      } else if (event.sender.seatId !== seat.occupantSeatId || event.sender.seatId.startsWith("ai:")) {
        throw new Error("Only the human occupant may update their seat images");
      }
      const updated = { ...seat };
      if (event.payload.asset) updated[event.payload.slot] = event.payload.asset;
      else delete updated[event.payload.slot];
      state.tableSeats.set(seat.tableSeatId, updated);
      break;
    }
    case "character.updated": {
      const character = event.payload.character;
      const existing = state.latestCharacters.get(character.id);
      if (!options.replay) {
        const seat = [...state.tableSeats.values()].find(item => item.characterId === character.id);
        checkCharacterWrite(state, event.payload, character.id, seat);
        validateLiveCharacter(existing, character, state.sessionId, seat);
        if (existing && event.payload.expectedCharacterRevision === undefined
          && ((activeInvestigatorSeat(seat) && restoresSpentResources(existing, character))
            || (Date.parse(character.updatedAt) < Date.parse(existing.updatedAt) && liveResourcesDiffer(existing, character)))) {
          throw new Error("character revision conflict: stale resource snapshot");
        }
      }
      if (existing !== undefined && existing.ownerPeerId !== character.ownerPeerId) {
        throw new Error(`character ${character.id} changed owner in authoritative history`);
      }
      if (
        existing === undefined
        && !isKeeperV2(event.sender)
        && [...state.entities.values()].some((entity) => entity.kind === "character"
          && typeof entity.data.ownerSeatId !== "string"
          && entity.data.characterId === character.id)
      ) {
        throw new Error(`character ${character.id} is already referenced by an unowned token; only the host may establish its owner`);
      }
      setRoomCharacter(state, character);
      break;
    }
    case "check.requested": {
      if (state.checkRequests.has(event.payload.requestId)) {
        throw new Error(`duplicate check request ${event.payload.requestId}`);
      }
      const character = state.latestCharacters.get(event.payload.characterId);
      if (character === undefined || (!isKeeperV2(event.sender) && character.ownerPeerId !== event.sender.seatId)) {
        throw new Error("a check request requires the requester's room character");
      }
      if (character.ownerPeerId !== event.sender.seatId && !isAudienceMemberV2(event.audience, { seatId: character.ownerPeerId, role: "player" })) {
        throw new Error("a keeper-initiated check must be visible to the investigator");
      }
      if (character.name !== event.payload.characterName) {
        throw new Error("check request character name does not match the room character");
      }
      // 原聊天与快捷行动任一编号已用即冲突。撤回或免骰裁定也不重新开放同一行动。
      const { sourceMessageId, actionCorrelationId, requestId } = event.payload;
      if (sourceMessageId || actionCorrelationId) {
        if (sourceMessageId && state.publicActionAuthors.get(sourceMessageId) !== character.ownerPeerId) {
          throw new Error("行动必须来自该调查员的公开聊天消息");
        }
        const actions = new Map(state.checkRequestIdsByAction);
        for (const id of new Set([sourceMessageId, actionCorrelationId])) {
          if (!id) continue;
          if (actions.has(id)) throw new Error("这次行动已有检定申请或裁定，请查看原记录");
          actions.set(id, requestId);
        }
        state.checkRequestIdsByAction = actions;
      }
      if (!options.projected && (event.payload.weaponInstanceId || event.payload.skillId)) validateCharacterCheckBinding(character, event.payload);
      if (event.payload.pushOfRequestId !== undefined) {
        const originalRequest = state.checkRequests.get(event.payload.pushOfRequestId);
        const originalAuthorization = state.checkAuthorizations.get(event.payload.pushOfRequestId);
        if (originalRequest === undefined || originalAuthorization?.resolvedByEventId === undefined) {
          throw new Error("a pushed check requires one completed original check");
        }
        if (originalAuthorization.resolvedSuccess !== false) {
          throw new Error("only a failed check may be pushed");
        }
        if (originalRequest.pushOfRequestId !== undefined) {
          throw new Error("a pushed check cannot be pushed again");
        }
        if (!state.checkOutcomes.has(originalRequest.requestId)) {
          throw new Error("a pushed check requires the original failed outcome to be described first");
        }
        if (
          originalRequest.requesterSeatId !== event.sender.seatId
          || originalRequest.characterId !== event.payload.characterId
        ) {
          throw new Error("a check may only be pushed by the original investigator");
        }
        if (!isSameAudienceV2(event.audience, originalRequest.audience)) {
          throw new Error("a pushed check must use the original request audience");
        }
        if (event.payload.skillName !== originalAuthorization.skillName) {
          throw new Error("a pushed check must use the original authorized skill");
        }
        if (
          event.payload.suggestedSkillName !== undefined
          && event.payload.suggestedSkillName.trim() !== originalAuthorization.skillName
        ) {
          throw new Error("a pushed check suggestion must use the original authorized skill");
        }
        const originalApproach = originalRequest.approach ?? originalRequest.reason;
        const pushedApproach = event.payload.approach ?? event.payload.reason;
        if (normalizeCheckApproach(pushedApproach) === normalizeCheckApproach(originalApproach)) {
          throw new Error("a pushed check requires a different approach");
        }
        const previousPushes = [...state.checkRequests.values()].filter(
          ({ pushOfRequestId }) => pushOfRequestId === event.payload.pushOfRequestId,
        );
        const alreadyHasLiveOrConsumedPush = previousPushes.some(({ requestId }) => {
          if (state.checkAuthorizations.has(requestId)) return true;
          const closure = state.checkClosures.get(requestId);
          return closure === undefined || closure.outcome === "no-roll";
        });
        if (alreadyHasLiveOrConsumedPush) {
          throw new Error("a failed check may only be pushed once");
        }
      }
      state.checkRequests.set(event.payload.requestId, {
        ...event.payload,
        requesterSeatId: character.ownerPeerId,
        requestedAt: event.occurredAt,
        requestEventId: event.eventId,
        requestedBySeatId: event.sender.seatId,
        requestedSequence: event.sequence,
        ...(event.adjudicationId ? { adjudicationId: event.adjudicationId } : {}),
        audience: event.audience,
      });
      break;
    }
    case "check.authorized": {
      if (!isKeeperV2(event.sender)) throw new Error("only the host may authorize checks");
      if (state.checkClosures.has(event.payload.requestId)) {
        throw new Error(`check ${event.payload.requestId} was closed`);
      }
      if (state.checkAuthorizations.has(event.payload.requestId)) {
        throw new Error(`check ${event.payload.requestId} was already authorized`);
      }
      const request = state.checkRequests.get(event.payload.requestId);
      if (request === undefined) throw new Error(`check request ${event.payload.requestId} does not exist`);
      // 批准可以省略关联字段并继承原申请，但不能把裁定改绑到另一条行动。
      if ((event.payload.sourceMessageId && event.payload.sourceMessageId !== request.sourceMessageId)
        || (event.payload.actionCorrelationId && event.payload.actionCorrelationId !== request.actionCorrelationId)) {
        throw new Error("检定批准与原行动不符");
      }
      if (!isSameAudienceV2(event.audience, request.audience)) {
        throw new Error(`check ${event.payload.requestId} authorization must use the request audience`);
      }
      if (request.pushOfRequestId !== undefined && !event.payload.failureConsequence?.trim()) {
        throw new Error("authorizing a pushed check requires its failure consequence");
      }
      const skillName = event.payload.skillName ?? request.skillName;
      if (!skillName) throw new Error("批准行动申请时，KP 必须指定检定技能");
      if (request.weaponInstanceId && event.payload.weaponInstanceId && request.weaponInstanceId !== event.payload.weaponInstanceId) throw new Error("武器实例与检定申请不符");
      const weaponInstanceId = event.payload.weaponInstanceId ?? request.weaponInstanceId;
      const skillId = event.payload.skillId ?? (skillName === request.skillName ? request.skillId : undefined);
      if (!options.projected && (skillId || weaponInstanceId)) {
        const character = state.latestCharacters.get(request.characterId);
        if (!character) throw new Error("检定角色不存在");
        validateCharacterCheckBinding(character, { characterId: character.id, skillId, skillName, weaponInstanceId });
      }
      state.checkAuthorizations.set(event.payload.requestId, {
        ...event.payload,
        ...(request.sourceMessageId && { sourceMessageId: request.sourceMessageId }),
        ...(request.actionCorrelationId && { actionCorrelationId: request.actionCorrelationId }),
        skillName,
        ...(weaponInstanceId ? { weaponInstanceId } : {}),
        ...(skillId ? { skillId } : {}),
        requesterSeatId: request.requesterSeatId,
        authorizedAt: event.occurredAt,
      });
      break;
    }
    case "check.closed": {
      const request = state.checkRequests.get(event.payload.requestId);
      if (request === undefined) throw new Error(`check request ${event.payload.requestId} does not exist`);
      const authorization = state.checkAuthorizations.get(event.payload.requestId);
      if (authorization !== undefined) {
        if (event.payload.onlyIfPending === true) {
          throw new Error("该检定申请已被 KP 批准，无法作为待批替换撤回");
        }
        // An authorized check whose dice have not yet been rolled may still be
        // walked back with an explicit cancellation: the host withdraws a
        // mistaken ruling, or the requester declines the roll (for a push this
        // is the informed choice after reading the consequence). Once the dice
        // have landed the check is terminal and only its outcome may follow.
        const cancelsUnrolledAuthorization = authorization.resolvedByEventId === undefined
          && event.payload.outcome === "cancelled"
          && (isKeeperV2(event.sender) || event.sender.seatId === request.requesterSeatId);
        if (!cancelsUnrolledAuthorization) {
          throw new Error(authorization.resolvedByEventId !== undefined
            ? `check ${event.payload.requestId} was already rolled`
            : `check ${event.payload.requestId} was already authorized`);
        }
      }
      if (state.checkClosures.has(event.payload.requestId)) {
        throw new Error(`check ${event.payload.requestId} was already closed`);
      }
      if (!isSameAudienceV2(event.audience, request.audience)) {
        throw new Error(`check ${event.payload.requestId} closure must use the request audience`);
      }
      if (
        !isKeeperV2(event.sender)
        && (
          event.sender.seatId !== request.requesterSeatId
          || event.payload.outcome !== "cancelled"
        )
      ) {
        throw new Error("only the host may resolve a check; its requester may only cancel it");
      }
      state.checkClosures.set(event.payload.requestId, {
        ...event.payload,
        closedBySeatId: event.sender.seatId,
        closedByRole: event.sender.role,
        closedAt: event.occurredAt,
      });
      break;
    }
    case "check.outcome.described": {
      if (!isKeeperV2(event.sender)) {
        throw new Error("only the host may describe a check outcome");
      }
      const request = state.checkRequests.get(event.payload.requestId);
      if (request === undefined) {
        throw new Error(`check request ${event.payload.requestId} does not exist`);
      }
      if (!isSameAudienceV2(event.audience, request.audience)) {
        throw new Error(`check ${event.payload.requestId} outcome must use the request audience`);
      }
      const authorization = state.checkAuthorizations.get(event.payload.requestId);
      if (authorization?.resolvedByEventId === undefined) {
        throw new Error(`check ${event.payload.requestId} outcome requires a completed roll`);
      }
      if (state.checkOutcomes.has(event.payload.requestId)) {
        throw new Error(`check ${event.payload.requestId} outcome was already described`);
      }
      state.checkOutcomes.set(event.payload.requestId, {
        ...event.payload,
        describedBySeatId: event.sender.seatId,
        describedAt: event.occurredAt,
        audience: event.audience,
      });
      break;
    }
    case "clue.claimed": {
      const artifact = state.artifacts.get(event.payload.artifactId);
      if (artifact === undefined || artifact.kind !== "clue" || artifact.archived) {
        throw new Error(`clue artifact ${event.payload.artifactId} is not available`);
      }
      if (!isSameAudienceV2(event.audience, artifact.audience) || !isAudienceMemberV2(artifact.audience, event.sender)) {
        throw new Error(`clue ${artifact.artifactId} is not visible to the claimant`);
      }
      const character = state.latestCharacters.get(event.payload.characterId);
      if (character === undefined || character.ownerPeerId !== event.sender.seatId) {
        throw new Error("a clue may only be claimed for the claimant's room character");
      }
      if (character.name !== event.payload.characterName) {
        throw new Error("clue claim character name does not match the room character");
      }
      const claims = state.clueClaims.get(artifact.artifactId) ?? [];
      if (claims.some(({ seatId, characterId }) => seatId === event.sender.seatId && characterId === character.id)) {
        throw new Error(`clue ${artifact.artifactId} was already claimed by ${character.id}`);
      }
      state.clueClaims.set(artifact.artifactId, [...claims, {
        ...event.payload,
        seatId: event.sender.seatId,
        displayName: event.sender.displayName,
        claimedAt: event.occurredAt,
      }]);
      break;
    }
    case "clue.unclaimed": {
      const artifact = state.artifacts.get(event.payload.artifactId);
      if (artifact === undefined || artifact.kind !== "clue" || artifact.archived) {
        throw new Error(`clue artifact ${event.payload.artifactId} is not available`);
      }
      if (!isSameAudienceV2(event.audience, artifact.audience) || !isAudienceMemberV2(artifact.audience, event.sender)) {
        throw new Error(`clue ${artifact.artifactId} is not visible to the claimant`);
      }
      const character = state.latestCharacters.get(event.payload.characterId);
      if (character === undefined) {
        throw new Error(`clue claim character ${event.payload.characterId} does not exist`);
      }
      if (!isKeeperV2(event.sender) && character.ownerPeerId !== event.sender.seatId) {
        throw new Error("a player may only remove their own clue claim");
      }
      if (character.name !== event.payload.characterName) {
        throw new Error("clue unclaim character name does not match the room character");
      }
      const claims = state.clueClaims.get(artifact.artifactId) ?? [];
      const targetSeatId = character.ownerPeerId;
      if (!claims.some(({ seatId, characterId }) => seatId === targetSeatId && characterId === character.id)) {
        throw new Error(`clue ${artifact.artifactId} is not claimed by ${character.id}`);
      }
      const remaining = claims.filter(
        ({ seatId, characterId }) => seatId !== targetSeatId || characterId !== character.id,
      );
      if (remaining.length === 0) state.clueClaims.delete(artifact.artifactId);
      else state.clueClaims.set(artifact.artifactId, remaining);
      break;
    }
    case "module.switched":
      // 公开入场信息须与整桌同步。同模组原位升级保留已开场状态和认领，不能借升级重新取密。
      if (event.audience.kind !== "room" && (!options.replay || event.payload.pregenDirectory || event.payload.sessionZeroBrief)) {
        throw new Error("入场资料与预设卡公开目录必须让全房间可见");
      }
      if (state.activeModule?.moduleId !== event.payload.moduleId) {
        resetSession(state, event.eventId);
      } else if (state.sessionPhase === "pre_game" || event.payload.revision < state.activeModule.revision) {
        // 准备阶段的私下预览或回退旧修订都不等于继续当前调查。保留同模组的领卡限制。
        state.activeSceneEntityId = undefined;
        state.publicStageEntityId = undefined;
        state.sessionPhase = "pre_game";
        state.currentStagePresence = new Map();
        state.currentStageLocations = new Map();
      }
      if (state.characterBriefing
        && ((state.characterBriefing.moduleId !== undefined && state.characterBriefing.moduleId !== event.payload.moduleId)
          || (state.characterBriefing.moduleRevision !== undefined && state.characterBriefing.moduleRevision !== event.payload.revision))) {
        clearModuleCharacterBriefing(state);
      }
      state.activeModule = event.payload;
      break;
    case "module.unmounted":
      requirePublicTableEvent(event);
      if (event.sender.role !== "host" && !isKeeperV2(event.sender)) throw new Error("Only a keeper or creator may unmount a module");
      // 卸载立即回到开场前，旧焦点不再触发本桌的开场判断。
      resetSession(state, event.eventId);
      state.activeModule = undefined;
      if (state.characterBriefing?.moduleId !== undefined || state.characterBriefing?.moduleRevision !== undefined) clearModuleCharacterBriefing(state);
      break;
    case "room.settings.updated":
      if (event.payload.characterBriefing && !options.replay) {
        const issues = validateHouseRuleConsistency(event.payload.characterBriefing);
        if (issues.length) throw new Error(issues.join("；"));
      }
      if (!isKeeperV2(event.sender)) throw new Error("only the host may change room settings");
      if (event.payload.characterBriefing && event.audience.kind !== "room") throw new Error("character briefing must be public");
      if (event.payload.characterBriefing) {
        state.characterBriefing = event.payload.characterBriefing;
        if (state.characterBriefing.moduleId === undefined && state.characterBriefing.moduleRevision === undefined) {
          state.unscopedCharacterBriefingText = state.characterBriefing.text;
        }
      }
      state.defaultVisibility = event.payload.defaultVisibility;
      break;
    case "artifact.upserted":
      // 私发实例只能由 KP 发行，逐版冻结目标，正文与附件共同受限。
      if (event.payload.artifact.targetSeatIds) {
        if (!isKeeperV2(event.sender)) throw new Error("只有 KP 可以定向发放线索或资料");
        // 按认证成员而非桌椅号发放。离线成员保留座位，历史修订保留原收件人。
        if (state.sharedTable && event.payload.artifact.revision === 1 && event.payload.artifact.targetSeatIds.some(id =>
          ![...state.tableSeats.values()].some(seat => seat.occupantSeatId === id && activeInvestigatorSeat(seat)))) {
          throw new Error("请指定已入座的调查员接收私发资料");
        }
        state.fixedAudienceEventIds = new Set(state.fixedAudienceEventIds).add(event.eventId);
      }
      // 旧式资料也不能靠直接升版扩权，否则未收到第一版的席位无法重放后续版本。
      if (!options.replay && (event.payload.artifact.kind === "clue" || event.payload.artifact.kind === "handout")) {
        const artifact = event.payload.artifact;
        requireExactPayloadAudience(event.audience, artifact.audience, "线索或资料");
        const previous = state.artifacts.get(artifact.artifactId);
        if (previous && !isSameAudienceV2(previous.audience, artifact.audience)) {
          throw new Error("私发资料不能通过修订更改可见范围，请另发公开稿");
        }
      }
      applyArtifact(state, event.payload.artifact, event.audience);
      break;
    case "entity.upserted": {
      const { entity, updateMode, stagePresence } = event.payload;
      if (requiresStageV231(event) && (entity.audience.kind !== "room" || !entity.name.trim())) {
        throw new Error("舞台仅接受有名称的公开实体");
      }
      if (updateMode && (state.publicStageEntityId !== entity.entityId || !state.entities.has(entity.entityId))) {
        throw new Error("只能更新当前舞台");
      }
      const stageId = state.publicStageEntityId;
      const touchesStage = stagePresence || entity.entityId === stageId || isEntityOnStageV2(state, entity.entityId)
        || (stageId && hasLegacyMarker(entity, stageId));
      if (event.audience.kind === "room" && touchesStage) state.stageRevision = event.sequence;
      if (entity.kind === "location" && entity.audience.kind === "room" && event.audience.kind === "room") {
        syncLocationMarkers(state, entity);
      }
      applyEntity(state, event.payload.entity, event.audience);
      // 名片更新和登退场是独立意图，只有显式指令才能改变在场集合。
      recordEntityPresentation(state, candidateState, event, !!options.replay);
      break;
    }
    case "scene.focused": {
      if (!isKeeperV2(event.sender)) throw new Error("only the host may focus the current scene");
      const { stageContents, sceneEntityId, sceneEntity } = event.payload;
      if (stageContents) {
        if (sceneEntityId === state.publicStageEntityId) throw new Error("当前舞台请使用描述更新");
        replaceStageContents(state, sceneEntityId, stageContents);
        if (sceneEntity) {
          if (Object.hasOwn(state.tableActivities.locations, sceneEntityId)) throw new Error("画布地点不能替换为场景");
          applyEntity(state, sceneEntity, event.audience);
        }
      }
      if (event.audience.kind === "room") state.stageRevision = event.sequence;
      const scene = state.entities.get(event.payload.sceneEntityId);
      if (scene === undefined) {
        // Shared-table sites use independent instance IDs rather than room
        // entity cards. They still use this one authoritative narrative focus.
        const locationId = event.payload.sceneEntityId;
        if (!Object.hasOwn(state.tableActivities.locations, locationId)) throw new Error(`scene entity ${locationId} does not exist`);
        if (event.audience.kind !== "room") throw new Error("shared location focus must use room audience");
        focusStage(state, locationId, true);
        break;
      }
      if (scene.kind !== "scene" && scene.kind !== "location") {
        throw new Error(`entity ${scene.entityId} is not a scene or location`);
      }
      if (!isSameAudienceV2(event.audience, scene.audience)) {
        throw new Error(`scene focus must use scene ${scene.entityId} audience`);
      }
      focusStage(state, scene.entityId, event.audience.kind === "room");
      break;
    }
    case "npc.session.upserted":
      applyNpcSession(state, event.payload.session, event.audience);
      break;
    case "board.created":
      applyBoardCreated(state, event.payload.board, event.audience);
      break;
    case "board.updated":
      applyBoardUpdated(state, event.payload.board, event.audience);
      break;
    case "board.activated": {
      const board = requireBoard(state, event.payload.boardId);
      requireExactPayloadAudience(event.audience, board.audience, `board ${board.boardId}`);
      if (board.archived) throw new Error(`archived board ${board.boardId} cannot be activated`);
      state.activeBoardId = board.boardId;
      break;
    }
    case "board.item.upserted":
      applyBoardItemUpserted(
        state,
        event.payload.boardId,
        event.payload.boardRevision,
        event.payload.item,
        event.audience,
      );
      break;
    case "board.item.removed":
      applyBoardItemRemoved(
        state,
        event.payload.boardId,
        event.payload.boardRevision,
        event.payload.itemId,
        event.audience,
      );
      break;
    case "board.edge.upserted":
      applyBoardEdgeUpserted(
        state,
        event.payload.boardId,
        event.payload.boardRevision,
        event.payload.edge,
        event.audience,
      );
      break;
    case "board.edge.removed":
      applyBoardEdgeRemoved(
        state,
        event.payload.boardId,
        event.payload.boardRevision,
        event.payload.edgeId,
        event.audience,
      );
      break;
    case "board.fog.revealed":
      applyFogReveal(state, event.payload, event.audience);
      break;
    case "audience.expanded":
      // The expansion event itself may only expose a target identifier to the
      // resulting audience (or a narrower subset of it).
      if (!isAudienceSubsetV2(event.audience, event.payload.audience)) {
        throw new Error("audience expansion event is broader than its resulting audience");
      }
      applyAudienceExpansion(state, event.payload.target, event.payload.audience);
      break;
    case "npc.session.message": {
      const session = requireNpcSession(state, event.payload.sessionId);
      requirePayloadAudience(event.audience, session.audience, `NPC session ${session.sessionId}`);
      if (session.status !== "active") throw new Error(`NPC session ${session.sessionId} is not active`);
      const messages = state.npcMessages.get(session.sessionId) ?? [];
      if (messages.some(({ messageId }) => messageId === event.payload.messageId)) {
        throw new Error(`duplicate NPC session message ${event.payload.messageId}`);
      }
      state.npcMessages.set(session.sessionId, [
        ...messages,
        {
          ...event.payload,
          occurredAt: event.occurredAt,
          ...(event.payload.role === "human" ? { speakerDisplayName: event.sender.displayName } : {}),
        },
      ]);
      break;
    }
    case "audio.cued":
      state.activeAudio.set(event.payload.cueId, event.payload);
      break;
    case "audio.stopped":
      state.activeAudio.delete(event.payload.cueId);
      break;
  }

  if (event.type === "module.switched" || event.type === "module.unmounted") state.stageRevision = event.sequence;
  if (event.type.startsWith("table.seat.") || event.type.startsWith("table.member.")
    || event.type === "module.switched" || event.type === "module.unmounted"
    || (event.type === "system.notice" && event.payload.pregenRelease)) {
    for (const [id, seat] of state.tableSeats) {
      const previous = candidateState.tableSeats.get(id);
      if (previous && previous.occupantSeatId === seat.occupantSeatId && previous.gameRole === seat.gameRole
        && previous.characterId === seat.characterId
        && !(event.type === "table.seat.character.assigned" && event.payload.tableSeatId === id)) continue;
      const character = seat.characterId && state.latestCharacters.get(seat.characterId);
      if (!options.replay && character && activeInvestigatorSeat(seat) && isRetiredCharacter(character)) throw new Error("已退场角色不能进入调查员席位");
      state.seatEpochs.set(id, event.sequence);
      if (previous?.characterId) state.characterRevisions.set(previous.characterId, event.sequence);
      if (seat.characterId) state.characterRevisions.set(seat.characterId, event.sequence);
    }
  }
  if (event.type === "check.requested") {
    const inbox = [event.payload.requestId, ...state.tableChecks.inbox].slice(0, state.tableChecks.queueLimit);
    state.tableChecks = { ...state.tableChecks, inbox };
  } else if (event.type === "check.authorized" || event.type === "check.closed") {
    const inbox = state.tableChecks.inbox.filter(id => id !== event.payload.requestId);
    state.tableChecks = { ...state.tableChecks, inbox };
  }
  state.tableStory = recordStoryFact(state.tableStory, event, state);
  state.tableStory = recordNpcRollBasisV2(state, event);
  if (state.sharedTable) state.tableStory = recordTablePerception(state, candidateState, event);
  state.eventAudiences.set(event.eventId, event.audience);
  const target = audienceTargetForEvent(event);
  if (target !== undefined) state.eventAudienceTargets.set(event.eventId, target);
  return freezeStateShape(state);
}

/** Sorts an unordered set of authoritative events and deterministically replays it. */
export function deriveRoomWorldStateV2(
  candidateEvents: readonly RoomEventV2[],
): RoomWorldStateV2 {
  const events = roomEventV2Schema.array().parse(candidateEvents);
  const roomIds = new Set<string>();
  const eventIds = new Set<string>();
  const sequences = new Set<number>();
  for (const event of events) {
    roomIds.add(event.roomId);
    if (eventIds.has(event.eventId)) throw new Error(`Duplicate V2 event ID: ${event.eventId}`);
    if (sequences.has(event.sequence)) {
      throw new Error(`Duplicate V2 event sequence: ${event.sequence}`);
    }
    eventIds.add(event.eventId);
    sequences.add(event.sequence);
  }
  if (roomIds.size > 1) throw new Error("Cannot derive a V2 world from multiple rooms");

  const roomId = events[0]?.roomId;
  let state = createRoomWorldStateV2(roomId);
  for (const event of [...events].sort((left, right) => left.sequence - right.sequence)) {
    state = reduceParsedRoomEventV2(state, event, { replay: true });
  }
  return state;
}

/** Replays a seat-specific stream. Private investigation headers complete only
 * the public phase; the revelation itself is never synthesized for absent seats. */
export function deriveRoomWorldStateFromViewsV2(
  candidateViews: readonly RoomEventViewV2[],
): RoomWorldStateV2 {
  const views = candidateViews.map(normalizeLegacyChargenViewV2).sort((left, right) => viewSequence(left) - viewSequence(right));
  let state = createRoomWorldStateV2(viewRoomId(views[0]));
  for (const view of views) {
    const sequence = viewSequence(view);
    if (sequence !== state.lastSequence + 1) {
      throw new Error(`V2 event view sequence ${sequence} does not follow ${state.lastSequence}`);
    }
    if (view.view === "redacted") {
      if (view.investigationRevealed) {
        const activityId = view.investigationRevealed.activityId;
        const activity = state.tableActivities.investigations[activityId];
        if (!activity || activity.status !== "active") throw new Error("私密调查完成标记必须对应正在进行的调查");
        state = { ...state, tableActivities: { ...state.tableActivities, investigations: {
          ...state.tableActivities.investigations,
          [activityId]: { ...activity, status: "revealed", completedAt: view.occurredAt, revealedByEventId: view.eventId },
        } } };
      }
      state = { ...state, lastSequence: sequence };
    } else {
      state = reduceParsedRoomEventV2(state, view.event, { replay: true, projected: true });
    }
  }
  return state;
}

/** Alias for callers that name reducers after the event they apply. */
export const reduceRoomWorldEventV2 = reduceRoomWorldStateV2;

/** Resolve transport identities against the shared roster before projecting private events. */
export function resolveAudienceMemberV2(state: RoomWorldStateV2, member: AudienceMemberV2): AudienceMemberV2 {
  const ai = [...state.tableSeats.values()].find(seat => seat.occupantKind === "ai" && seat.occupantSeatId === member.seatId);
  const viewer = ai ? { ...member, controller: "ai" as const } : member;
  if (!state.sharedTable) return viewer;
  const rosterRole = state.members.get(member.seatId)?.gameRole ?? ai?.gameRole ?? "unassigned";
  // A restricted viewer may request a narrower projection than its current roster role.
  return { ...viewer, gameRole: rosterRole === "keeper" ? member.gameRole ?? rosterRole : rosterRole };
}

/** Projects an event using the effective audience reconstructed by the reducer. */
export function projectRoomEventFromWorldV2(
  state: RoomWorldStateV2,
  event: RoomEventV2,
  member: AudienceMemberV2,
): RoomEventViewV2 {
  const effectiveAudience = state.eventAudiences.get(event.eventId);
  return projectRoomEventV2(event, resolveAudienceMemberV2(state, member), effectiveAudience);
}

/** Reopens a local archive with the member's last selected gameplay role. */
export function projectRoomViewsForSeatV2(
  views: readonly RoomEventViewV2[], member: AudienceMemberV2,
): RoomEventViewV2[] {
  const raw = deriveRoomWorldStateFromViewsV2(views);
  const effective = resolveAudienceMemberV2(raw, member);
  return views.map(candidate => {
    const view = normalizeLegacyChargenViewV2(candidate);
    return view.view === "full" ? projectRoomEventV2(view.event, effective, raw.eventAudiences.get(view.event.eventId)) : view;
  });
}

interface MutableRoomWorldStateV2 extends SessionProjectionV2 {
  tableActivities: ActivityState;
  tableChecks: CheckTableState;
  tableInventory: InventoryState;
  tableStory: StoryState;
  roomId: string;
  lastSequence: number;
  entities: Map<string, RoomEntityV2>;
  artifacts: Map<string, RoomArtifactV2>;
  boards: ReadonlyMap<string, BoardV1>;
  npcSessions: Map<string, NpcInteractionSessionV1>;
  npcMessages: Map<string, NpcSessionMessageV2[]>;
  latestCharacters: Map<string, Coc7Character>;
  characterRevisions: Map<string, number>;
  seatEpochs: Map<string, number>;
  sessionId: string;
  tableSeats: Map<string, TableSeatV2>;
  removedTableSeatIds: Set<string>;
  sharedTable: boolean;
  members: Map<string, TableMemberV2>;
  checkRequests: Map<string, CheckRequestV2>;
  checkAuthorizations: Map<string, CheckAuthorizationV2>;
  checkClosures: Map<string, CheckClosureV2>;
  checkOutcomes: Map<string, CheckOutcomeV2>;
  clueClaims: Map<string, ClueClaimV2[]>;
  activeAudio: Map<string, ActiveAudioCueV2>;
  activeBoardId?: string;
  activeSceneEntityId?: string;
  activeModule?: ActiveModuleV2;
  defaultVisibility: "public" | "secret";
  characterBriefing?: CharacterBriefingV1;
  unscopedCharacterBriefingText?: string;
  eventAudiences: Map<string, AudienceV2>;
  eventAudienceTargets: Map<string, AudienceTargetV2>;
}

function requirePublicTableEvent(event: RoomEventV2): void {
  if (event.audience.kind !== "room") throw new Error("桌上座位变更必须让全房间可见");
}

// 清除这一团的舞台、行动与认领索引。保留事件、旧实体和永久冻结的投递边界供回放。
function resetSession(state: MutableRoomWorldStateV2, sessionId: string): void {
  // 先解绑再清认领；兼容旧档直接使用模板编号的卡，其他来源的个人卡继续留桌。
  const pregenIds = new Set(state.claimedPregenIdsBySeat.values());
  for (const seat of state.tableSeats.values()) {
    if (seat.characterId && (seat.characterId.startsWith("pregen:") || pregenIds.has(seat.characterId))) {
      unbindSeatCharacter(state, seat);
    }
  }
  Object.assign(state, sessionProjection(), { fixedAudienceEventIds: state.fixedAudienceEventIds });
  state.sessionId = sessionId;
  state.activeSceneEntityId = undefined;
}

// 私人查看不会替全桌开场。地点按房间实例记忆，同一模板的两个实例互不覆盖。
function focusStage(state: MutableRoomWorldStateV2, id: string, shared: boolean): void {
  state.activeSceneEntityId = id;
  if (!shared) return;
  state.publicStageEntityId = id;
  state.sessionPhase = "playing";
  state.visitedLocationIds = new Set(state.visitedLocationIds).add(id);
}

function hasLegacyMarker(entity: RoomEntityV2 | undefined, sceneId: string): boolean {
  const ids = entity?.data.presentedInSceneEntityIds;
  return Array.isArray(ids) && ids.includes(sceneId);
}

// 旧版地点通过名片标记挂载。只采纳显式增删，名片普通升版不得复活已清场的地点。
function syncLocationMarkers(state: MutableRoomWorldStateV2, entity: RoomEntityV2): void {
  const previous = state.entities.get(entity.entityId);
  for (const [sceneId, locations] of state.currentStageLocations) {
    const present = hasLegacyMarker(entity, sceneId);
    if (present === hasLegacyMarker(previous, sceneId)) continue;
    const next = new Set(locations);
    if (present) next.add(entity.entityId);
    else next.delete(entity.entityId);
    state.currentStageLocations = new Map(state.currentStageLocations).set(sceneId, next);
  }
}

type StageWorld = Pick<RoomWorldStateV2, "entities" | "currentStagePresence" | "currentStageLocations" | "publicStageEntityId" | "activeModule">;

/** 单张名片只查自身，不为人物牌堆中的每一个人遍历整桌实体。 */
export function isEntityOnStageV2(world: StageWorld, entityId: string, sceneId = world.publicStageEntityId): boolean {
  const entity = world.entities.get(entityId);
  if (!sceneId || entity?.audience.kind !== "room" || (entity.kind !== "npc" && entity.kind !== "location")) return false;
  const ref = entity.data.sourceRef;
  if (ref && typeof ref === "object" && "moduleId" in ref && world.activeModule && ref.moduleId !== world.activeModule.moduleId) return false;
  const ids = (entity.kind === "npc" ? world.currentStagePresence : world.currentStageLocations).get(sceneId);
  return ids?.has(entityId) ?? hasLegacyMarker(entity, sceneId);
}

/** 供舞台栏和切幕确认共用。显式空集合优先于旧版展示标记。 */
export function stageContentsV2(world: StageWorld, sceneId = world.publicStageEntityId): StageContentsV2 {
  const result: StageContentsV2 = { keepNpcIds: [], keepLocationIds: [] };
  if (!sceneId) return result;
  for (const entity of world.entities.values()) {
    if (isEntityOnStageV2(world, entity.entityId, sceneId)) {
      (entity.kind === "npc" ? result.keepNpcIds : result.keepLocationIds).push(entity.entityId);
    }
  }
  return result;
}

function replaceStageContents(state: MutableRoomWorldStateV2, target: string, keep: StageContentsV2): void {
  const from = state.publicStageEntityId;
  const current = stageContentsV2(state);
  const npcs = new Set(current.keepNpcIds);
  const locations = new Set(current.keepLocationIds);
  if (keep.keepNpcIds.some(id => !npcs.has(id)) || keep.keepLocationIds.some(id => !locations.has(id))) {
    throw new Error("只能携带当前舞台的公开人物和地点");
  }
  const next = new Map(state.currentStagePresence);
  const sites = new Map(state.currentStageLocations);
  const history = new Map(state.stageAppearanceHistory);
  if (from) {
    next.set(from, new Set());
    sites.set(from, new Set());
    history.set(from, new Set([...(history.get(from) ?? []), ...npcs]));
  }
  state.currentStagePresence = next.set(target, new Set(keep.keepNpcIds));
  state.currentStageLocations = sites.set(target, new Set(keep.keepLocationIds));
  state.stageAppearanceHistory = history.set(target, new Set([...(history.get(target) ?? []), ...keep.keepNpcIds]));
}

// 复用现有桌面发布的 sourceRef，仅提取合法身份；无来源的自建实体用房间编号。
function recordEntityPresentation(
  state: MutableRoomWorldStateV2,
  before: RoomWorldStateV2,
  event: Extract<RoomEventV2, { type: "entity.upserted" }>,
  replay: boolean,
): void {
  const { entity, stagePresence } = event.payload;
  const isPublic = entity.audience.kind === "room" && event.audience.kind === "room";
  if (stagePresence) {
    // 登场和退场只能针对当前公开舞台，迟到的旧舞台指令不能覆盖新焦点。
    const { sceneEntityId } = stagePresence;
    const present = "inScene" in stagePresence ? stagePresence.inScene : stagePresence.present;
    if (!isKeeperV2(event.sender) || !isPublic || entity.kind !== "npc") throw new Error("只有 KP 能安排公开人物登退场");
    const modern = requiresStageV231(event);
    if ((modern ? state.publicStageEntityId : state.activeSceneEntityId) !== sceneEntityId || !state.visitedLocationIds.has(sceneEntityId)) {
      throw new Error("当前舞台已变更，请重新选择人物");
    }
    const here = new Set(state.currentStagePresence.get(sceneEntityId)
      ?? (modern ? stageContentsV2(before).keepNpcIds : []));
    if (modern && here.has(entity.entityId) === present) throw new Error("人物在场状态已变更");
    if (modern && !state.currentStagePresence.has(sceneEntityId)) {
      state.stageAppearanceHistory = new Map(state.stageAppearanceHistory).set(sceneEntityId,
        new Set([...(state.stageAppearanceHistory.get(sceneEntityId) ?? []), ...here]));
    }
    if (present) {
      here.add(entity.entityId);
      const history = new Set(state.stageAppearanceHistory.get(sceneEntityId)).add(entity.entityId);
      state.stageAppearanceHistory = new Map(state.stageAppearanceHistory).set(sceneEntityId, history);
    } else {
      // 离场只改当前集合，不能根据历史登场记录把人物重新放回现场。
      here.delete(entity.entityId);
    }
    state.currentStagePresence = new Map(state.currentStagePresence).set(sceneEntityId, here);
  }
  if (!isPublic || (entity.kind !== "npc" && entity.kind !== "location")) return;
  const ref = entity.data.sourceRef;
  const moduleId = state.activeModule?.moduleId ?? state.sessionId;
  let entityId = entity.entityId;
  if (ref && typeof ref === "object" && "moduleId" in ref && "kind" in ref && "id" in ref) {
    // 旧模组的实体仍可回看，不能在新团中冒充同名的蓝图对象。
    const sourceId = entityIdSchema.safeParse(ref.id);
    if (ref.moduleId !== moduleId || ref.kind !== entity.kind || !sourceId.success) {
      if (stagePresence || requiresStageV231(event)) throw new Error("人物或地点与本桌模组不符");
      return;
    }
    entityId = sourceId.data;
  }
  const key = publicEntityProfileKeyV2(moduleId, entity.kind, entityId);
  // 两位 KP 同时首次发布时，只能有一个房间实体占用同一模组身份。旧日志仍照原顺序重放。
  const owner = state.publicEntityProfiles.get(key);
  if (!replay && owner && owner.roomEntityId !== entity.entityId) throw new Error("名片已发布，请重新读取最新名片");
  state.publicEntityProfiles = new Map(state.publicEntityProfiles).set(key, {
    moduleId, kind: entity.kind, entityId, roomEntityId: entity.entityId, name: entity.name,
    description: entity.description, artifactIds: [...entity.artifactIds],
  });
}

function clearModuleCharacterBriefing(state: MutableRoomWorldStateV2): void {
  if (!state.characterBriefing) return;
  const { moduleId: _moduleId, moduleRevision: _moduleRevision, text: _text, ...rules } = state.characterBriefing;
  // A module intro scopes its text, not the table's numeric/boolean house rules.
  const hasRules = rules.recommendedSkills.length > 0 || Object.keys(rules).some(key => key !== "recommendedSkills");
  state.characterBriefing = state.unscopedCharacterBriefingText !== undefined || hasRules
    ? { ...rules, text: state.unscopedCharacterBriefingText ?? "" } : undefined;
}

function activeInvestigatorSeat(seat?: TableSeatV2): boolean {
  return !!seat?.occupantSeatId && (seat.gameRole === "investigator" || seat.gameRole === undefined);
}

function validateLiveCharacter(previous: Coc7Character | undefined, next: Coc7Character, sessionId: string, seat?: TableSeatV2): void {
  if (isRetiredCharacter(next)) {
    if (activeInvestigatorSeat(seat)) throw new Error("已退场角色不能进入调查员席位");
  } else if (previous && isRetiredCharacter(previous)) throw new Error("不能移除同一角色的退场记录");
  const raw = next.extensions[CHARGEN_EXTENSION_NAMESPACE];
  if (raw && typeof raw === "object" && "version" in raw && raw.version === 1 && !readChargenExtension(next)) {
    throw new Error("invalid chargen extension");
  }
  const ledger = (card?: Coc7Character) => {
    const records = card ? readChargenExtension(card)?.sessionSkillSuccesses : undefined;
    return Object.entries(records ?? {}).filter(([, record]) => record.sessionId === sessionId)
      .sort(([left], [right]) => left.localeCompare(right));
  };
  if (JSON.stringify(ledger(previous)) !== JSON.stringify(ledger(next))) throw new Error("character revision conflict: only resolved checks may change the session ledger");
}

function checkCharacterWrite(state: MutableRoomWorldStateV2, conditions: { expectedCharacterId?: string | null; expectedCharacterRevision?: number; expectedSeatEpoch?: number }, characterId?: string, seat?: TableSeatV2): void {
  if (conditions.expectedCharacterId !== undefined && conditions.expectedCharacterId !== (seat ? seat.characterId ?? null : characterId ?? null)) throw new Error("character identity conflict");
  const revision = characterId ? state.characterRevisions.get(characterId) ?? 0 : 0;
  if (conditions.expectedCharacterRevision !== undefined && conditions.expectedCharacterRevision !== revision) throw new Error("character revision conflict");
  const epoch = seat ? state.seatEpochs.get(seat.tableSeatId) ?? 0 : 0;
  if (conditions.expectedSeatEpoch !== undefined && conditions.expectedSeatEpoch !== epoch) throw new Error("seat epoch conflict");
}

function liveResourcesDiffer(previous: Coc7Character, next: Coc7Character): boolean {
  const resources = (card: Coc7Character) => {
    const extension = readChargenExtension(card);
    return [card.derived.hitPoints, card.derived.magicPoints, card.derived.sanity,
      extension?.weapons?.map(weapon => [weapon.instanceId, weapon.snapshot.ammo]), extension?.sessionSkillSuccesses];
  };
  return JSON.stringify(resources(previous)) !== JSON.stringify(resources(next));
}

/** A library snapshot may have a brand-new updatedAt. Explicit healing and
 * reloading on a seated card therefore use its observed room revision. */
function restoresSpentResources(previous: Coc7Character, next: Coc7Character): boolean {
  if (next.derived.hitPoints > previous.derived.hitPoints || next.derived.magicPoints > previous.derived.magicPoints
    || next.derived.sanity > previous.derived.sanity) return true;
  const nextWeapons = new Map(readChargenExtension(next)?.weapons?.map(weapon => [weapon.instanceId, weapon.snapshot]));
  return readChargenExtension(previous)?.weapons?.some(({ instanceId, snapshot }) => {
    const replacement = nextWeapons.get(instanceId);
    return replacement && snapshot.ammo !== null && (replacement.ammo === null || replacement.ammo > snapshot.ammo);
  }) ?? false;
}

function setRoomCharacter(state: MutableRoomWorldStateV2, character: Coc7Character): void {
  state.latestCharacters.set(character.id, character);
  state.characterRevisions.set(character.id, state.lastSequence);
}

function requireTableSeat(state: MutableRoomWorldStateV2, id: string): TableSeatV2 {
  const seat = state.tableSeats.get(id);
  if (!seat) throw new Error("座位不存在，请等待 KP 设置座位");
  return seat;
}

function withoutSeatMedia(seat: TableSeatV2): TableSeatV2 {
  const { avatar: _avatar, cover: _cover, portrait: _portrait, ...rest } = seat;
  return rest;
}

/** 认领、重试和解除必须引用同一张房间卡，不以可重复的模组模板编号匹配。 */
export function pregenCardIdV2(claimEventId: string): string {
  return `pregen:${claimEventId}`;
}

function unbindSeatCharacter(state: MutableRoomWorldStateV2, seat: TableSeatV2): void {
  const { characterId: _character, portrait: _portrait, ...empty } = seat;
  state.tableSeats.set(seat.tableSeatId, empty);
}

function requireTableControl(seat: TableSeatV2, sender: RoomEventV2["sender"]): void {
  if (sender.role === "host" && seat.occupantKind !== "human") return;
  if (!isKeeperV2(sender) && seat.occupantSeatId !== sender.seatId) throw new Error("只能调整自己座位上的角色卡");
}

function requireCharacterNotAwaitingRoll(state: MutableRoomWorldStateV2, characterId?: string): void {
  if (!characterId) return;
  if ([...state.tableChecks.checks.values()].some(check => check.phase !== "complete" && check.phase !== "cancelled" && check.participants.some(p => p.characterId === characterId)) || [...state.checkRequests.values()].some((request) => request.characterId === characterId
    && !state.checkClosures.has(request.requestId) && !state.checkAuthorizations.get(request.requestId)?.resolvedByEventId)) {
    throw new Error("这张角色卡还有未完成的检定，请先完成或取消检定再调整座位");
  }
}

function cancelRemovedSeatChecks(state: MutableRoomWorldStateV2, seat: TableSeatV2, event: Extract<RoomEventV2, { type: "table.seat.removed" }>): void {
  if (!seat.occupantSeatId || seat.occupantKind === "ai") return;
  const belongsToSeat = (seatId: string, characterId: string) => (seat.occupantSeatId !== undefined && seatId === seat.occupantSeatId)
    || (seat.characterId !== undefined && characterId === seat.characterId);
  // Removal cannot wait for an evicted participant. Use the normal cancellation
  // transition so an unrelated queued check can start, retaining all roll history.
  for (const check of state.tableChecks.checks.values()) {
    if (check.phase === "complete" || check.phase === "cancelled" || !check.participants.some(participant => belongsToSeat(participant.seatId, participant.characterId))) continue;
    state.tableChecks = applyCheckTableAction(state.tableChecks, { kind: "checkTable.cancel", id: check.id }, {
      seatId: event.sender.seatId, role: "host", occurredAt: event.occurredAt, world: state,
    });
  }
  const cancelledRequests = new Set<string>();
  // A public removal derives closures only for requests present in this replay.
  // Redacted private requests remain absent from another participant's projection.
  for (const request of state.checkRequests.values()) {
    const belongsToHuman = request.characterId === seat.characterId
      || state.latestCharacters.get(request.characterId)?.ownerPeerId === seat.occupantSeatId;
    if (!belongsToHuman || state.checkClosures.has(request.requestId)
      || state.checkAuthorizations.get(request.requestId)?.resolvedByEventId !== undefined) continue;
    state.checkClosures.set(request.requestId, {
      requestId: request.requestId, outcome: "cancelled", note: "座位已被移除，取消未完成的检定",
      closedBySeatId: event.sender.seatId, closedByRole: event.sender.role, closedAt: event.occurredAt,
    });
    cancelledRequests.add(request.requestId);
  }
  if (cancelledRequests.size) state.tableChecks = { ...state.tableChecks, inbox: state.tableChecks.inbox.filter(id => !cancelledRequests.has(id)) };
}

function transferTableCharacter(state: MutableRoomWorldStateV2, seat: TableSeatV2, ownerSeatId: string, updatedAt: string, playerName?: string): void {
  requireCharacterNotAwaitingRoll(state, seat.characterId);
  const character = seat.characterId ? state.latestCharacters.get(seat.characterId) : undefined;
  if (!character || character.ownerPeerId === ownerSeatId) return;
  setRoomCharacter(state, { ...character, ownerPeerId: ownerSeatId, updatedAt, ...(playerName ? { playerName } : {}) });
  // Existing tokens follow the same explicit transfer, including after replay.
  for (const entity of state.entities.values()) if (entity.kind === "character" && entity.data.characterId === character.id
    && (typeof entity.data.ownerSeatId !== "string" || entity.data.ownerSeatId === character.ownerPeerId)) {
    state.entities.set(entity.entityId, { ...entity, revision: entity.revision + 1, data: { ...entity.data, ownerSeatId } });
  }
}

function applyArtifact(
  state: MutableRoomWorldStateV2,
  artifact: RoomArtifactV2,
  eventAudience: AudienceV2,
): void {
  requirePayloadAudience(eventAudience, artifact.audience, `artifact ${artifact.artifactId}`);
  const previous = state.artifacts.get(artifact.artifactId);
  requireNextRevision(previous?.revision, artifact.revision, `artifact ${artifact.artifactId}`);
  if (previous !== undefined) {
    // 私发记录禁止增删定向标记、改绑来源或扩大范围。公开版须使用独立编号从第 1 版开始。
    if ((previous.targetSeatIds || artifact.targetSeatIds) && (!previous.targetSeatIds || !artifact.targetSeatIds
      || previous.sourceEntityId !== artifact.sourceEntityId || !isSameAudienceV2(previous.audience, artifact.audience))) {
      throw new Error("私发资料的收件人和来源不能更改，请单独发行新版本");
    }
    if (previous.kind !== artifact.kind) {
      throw new Error(`artifact ${artifact.artifactId} cannot change kind`);
    }
    expandAudienceV2(previous.audience, artifact.audience);
  }
  state.artifacts.set(artifact.artifactId, artifact);
}

function applyEntity(
  state: MutableRoomWorldStateV2,
  entity: RoomEntityV2,
  eventAudience: AudienceV2,
): void {
  requirePayloadAudience(eventAudience, entity.audience, `entity ${entity.entityId}`);
  const previous = state.entities.get(entity.entityId);
  requireNextRevision(previous?.revision, entity.revision, `entity ${entity.entityId}`);
  if (previous !== undefined) {
    if (previous.kind !== entity.kind) throw new Error(`entity ${entity.entityId} cannot change kind`);
    expandAudienceV2(previous.audience, entity.audience);
  }
  for (const artifactId of entity.artifactIds) {
    const artifact = requireArtifact(state, artifactId);
    if (!isAudienceSubsetV2(entity.audience, artifact.audience)) {
      throw new Error(`entity ${entity.entityId} exposes artifact ${artifactId} beyond its audience`);
    }
  }
  state.entities.set(entity.entityId, entity);
}

function applyNpcSession(
  state: MutableRoomWorldStateV2,
  session: NpcInteractionSessionV1,
  eventAudience: AudienceV2,
): void {
  requirePayloadAudience(eventAudience, session.audience, `NPC session ${session.sessionId}`);
  const npc = state.entities.get(session.npcEntityId);
  if (npc?.kind !== "npc") {
    throw new Error(`NPC session ${session.sessionId} requires an existing NPC entity`);
  }
  if (!isAudienceSubsetV2(session.audience, npc.audience)) {
    throw new Error(`NPC session ${session.sessionId} is broader than its NPC audience`);
  }
  const previous = state.npcSessions.get(session.sessionId);
  requireNextRevision(previous?.revision, session.revision, `NPC session ${session.sessionId}`);
  if (previous !== undefined) {
    if (previous.npcEntityId !== session.npcEntityId) {
      throw new Error(`NPC session ${session.sessionId} cannot change NPC`);
    }
    expandAudienceV2(previous.audience, session.audience);
    if (previous.status === "closed") throw new Error(`closed NPC session ${session.sessionId} cannot be updated`);
  }
  state.npcSessions.set(session.sessionId, session);
}

function applyBoardCreated(
  state: MutableRoomWorldStateV2,
  board: BoardV1,
  eventAudience: AudienceV2,
): void {
  requireExactPayloadAudience(eventAudience, board.audience, `board ${board.boardId}`);
  if (state.boards.has(board.boardId)) throw new Error(`board ${board.boardId} already exists`);
  requireNextRevision(undefined, board.revision, `board ${board.boardId}`);
  validateBoardReferences(state, board);
  setBoard(state, board.boardId, board);
}

function applyBoardUpdated(
  state: MutableRoomWorldStateV2,
  board: BoardV1,
  eventAudience: AudienceV2,
): void {
  const previous = requireBoard(state, board.boardId);
  requireNextRevision(previous.revision, board.revision, `board ${board.boardId}`);
  requireExactPayloadAudience(eventAudience, board.audience, `board ${board.boardId}`);
  if (previous.kind !== board.kind) throw new Error(`board ${board.boardId} cannot change kind`);
  expandAudienceV2(previous.audience, board.audience);
  validateBoardReferences(state, board);
  setBoard(state, board.boardId, board);
  if (board.archived && state.activeBoardId === board.boardId) state.activeBoardId = undefined;
}

function applyBoardItemUpserted(
  state: MutableRoomWorldStateV2,
  boardId: string,
  boardRevision: number,
  item: BoardItemV1,
  eventAudience: AudienceV2,
): void {
  const board = requireBoard(state, boardId);
  requireNextRevision(board.revision, boardRevision, `board ${boardId}`);
  requireExactPayloadAudience(eventAudience, item.audience, `board item ${item.itemId}`);
  validateBoardItem(state, board, item);
  const previous = board.items.find(({ itemId }) => itemId === item.itemId);
  if (previous !== undefined) {
    if (JSON.stringify(previous.reference) !== JSON.stringify(item.reference)) {
      throw new Error(`board item ${item.itemId} cannot change reference`);
    }
    expandAudienceV2(previous.audience, item.audience);
  }
  const items = previous === undefined
    ? [...board.items, item]
    : board.items.map((candidate) => candidate.itemId === item.itemId ? item : candidate);
  setBoard(state, boardId, { ...board, revision: boardRevision, items });
}

function applyBoardItemRemoved(
  state: MutableRoomWorldStateV2,
  boardId: string,
  boardRevision: number,
  itemId: string,
  eventAudience: AudienceV2,
): void {
  const board = requireBoard(state, boardId);
  requireNextRevision(board.revision, boardRevision, `board ${boardId}`);
  requireExactPayloadAudience(eventAudience, board.audience, `board ${boardId}`);
  if (!board.items.some((item) => item.itemId === itemId)) {
    throw new Error(`board item ${itemId} does not exist on ${boardId}`);
  }
  setBoard(state, boardId, {
    ...board,
    revision: boardRevision,
    items: board.items.filter((item) => item.itemId !== itemId),
    edges: board.edges.filter(
      (edge) => edge.fromItemId !== itemId && edge.toItemId !== itemId,
    ),
  });
}

function applyBoardEdgeUpserted(
  state: MutableRoomWorldStateV2,
  boardId: string,
  boardRevision: number,
  edge: BoardEdgeV1,
  eventAudience: AudienceV2,
): void {
  const board = requireBoard(state, boardId);
  requireNextRevision(board.revision, boardRevision, `board ${boardId}`);
  requireExactPayloadAudience(eventAudience, edge.audience, `board edge ${edge.edgeId}`);
  validateBoardEdge(board, edge);
  const previous = board.edges.find(({ edgeId }) => edgeId === edge.edgeId);
  if (previous !== undefined) {
    if (
      previous.fromItemId !== edge.fromItemId ||
      previous.toItemId !== edge.toItemId
    ) {
      throw new Error(`board edge ${edge.edgeId} cannot change endpoints`);
    }
    expandAudienceV2(previous.audience, edge.audience);
  }
  const edges = previous === undefined
    ? [...board.edges, edge]
    : board.edges.map((candidate) => candidate.edgeId === edge.edgeId ? edge : candidate);
  setBoard(state, boardId, { ...board, revision: boardRevision, edges });
}

function applyBoardEdgeRemoved(
  state: MutableRoomWorldStateV2,
  boardId: string,
  boardRevision: number,
  edgeId: string,
  eventAudience: AudienceV2,
): void {
  const board = requireBoard(state, boardId);
  requireNextRevision(board.revision, boardRevision, `board ${boardId}`);
  requireExactPayloadAudience(eventAudience, board.audience, `board ${boardId}`);
  if (!board.edges.some((edge) => edge.edgeId === edgeId)) {
    throw new Error(`board edge ${edgeId} does not exist on ${boardId}`);
  }
  setBoard(state, boardId, {
    ...board,
    revision: boardRevision,
    edges: board.edges.filter((edge) => edge.edgeId !== edgeId),
  });
}

function applyFogReveal(
  state: MutableRoomWorldStateV2,
  payload: Extract<RoomEventV2, { type: "board.fog.revealed" }>['payload'],
  eventAudience: AudienceV2,
): void {
  const board = requireBoard(state, payload.boardId);
  requireNextRevision(board.revision, payload.boardRevision, `board ${board.boardId}`);
  const mask = board.fogMask;
  if (mask === undefined || mask.maskId !== payload.maskId) {
    throw new Error(`fog mask ${payload.maskId} does not exist on ${board.boardId}`);
  }
  requireNextRevision(mask.revision, payload.maskRevision, `fog mask ${mask.maskId}`);
  requireExactPayloadAudience(eventAudience, mask.audience, `fog mask ${mask.maskId}`);
  if (mask.revealedRegions.some(({ regionId }) => regionId === payload.region.regionId)) {
    throw new Error(`fog region ${payload.region.regionId} has already been revealed`);
  }
  setBoard(state, board.boardId, {
    ...board,
    revision: payload.boardRevision,
    fogMask: {
      ...mask,
      revision: payload.maskRevision,
      revealedRegions: [...mask.revealedRegions, payload.region],
    },
  });
}

function applyAudienceExpansion(
  state: MutableRoomWorldStateV2,
  target: AudienceTargetV2,
  next: AudienceV2,
): void {
  switch (target.kind) {
    case "event": {
      // 即使只针对单条历史事件也不允许绕过认领者专属或私发资料的限制。
      if (state.fixedAudienceEventIds.has(target.eventId)) throw new Error("专属通知和私发资料不能扩大可见范围");
      // Investigation audience is selected at reveal time; generic expansion
      // cannot turn a present-only revelation into an unintended room broadcast.
      if (Object.values(state.tableActivities.investigations).some(activity => activity.revealedByEventId === target.eventId)) {
        throw new Error("调查揭示不能通过扩大事件受众更改，请明确选择揭示受众");
      }
      const current = state.eventAudiences.get(target.eventId);
      if (current === undefined) throw new Error(`V2 event ${target.eventId} does not exist`);
      state.eventAudiences.set(target.eventId, expandAudienceV2(current, next));
      return;
    }
    case "artifact": {
      const current = requireArtifact(state, target.artifactId);
      // 普通旧资料仍可按原规则共享，定向发行必须另发独立公开稿。
      if (current.targetSeatIds) throw new Error("私发资料不能扩大可见范围，请另发公开稿");
      state.artifacts.set(target.artifactId, {
        ...current,
        audience: expandAudienceV2(current.audience, next),
      });
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "entity": {
      const current = requireEntity(state, target.entityId);
      for (const artifactId of current.artifactIds) {
        const artifact = requireArtifact(state, artifactId);
        if (!isAudienceSubsetV2(next, artifact.audience)) {
          throw new Error(`expanded entity audience exceeds artifact ${artifactId}`);
        }
      }
      state.entities.set(target.entityId, {
        ...current,
        audience: expandAudienceV2(current.audience, next),
      });
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "npc-session": {
      const current = requireNpcSession(state, target.sessionId);
      const npc = requireEntity(state, current.npcEntityId);
      if (!isAudienceSubsetV2(next, npc.audience)) {
        throw new Error(`expanded NPC session audience exceeds NPC ${npc.entityId}`);
      }
      state.npcSessions.set(target.sessionId, {
        ...current,
        audience: expandAudienceV2(current.audience, next),
      });
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "board": {
      const current = requireBoard(state, target.boardId);
      if (current.items.length > 0 || current.edges.length > 0 || current.fogMask !== undefined) {
        throw new Error(
          `non-empty board ${current.boardId} must expand visibility through a new board.updated snapshot`,
        );
      }
      if (current.backgroundArtifactId !== undefined) {
        const background = requireArtifact(state, current.backgroundArtifactId);
        if (!isAudienceSubsetV2(next, background.audience)) {
          throw new Error(`expanded board audience exceeds its background artifact audience`);
        }
      }
      const audience = expandAudienceV2(current.audience, next);
      if (!hasSameAudienceValue(current.audience, audience)) {
        setBoard(state, target.boardId, { ...current, audience });
      }
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "board-item": {
      const board = requireBoard(state, target.boardId);
      const current = board.items.find(({ itemId }) => itemId === target.itemId);
      if (current === undefined) throw new Error(`board item ${target.itemId} does not exist`);
      if (!isAudienceSubsetV2(next, board.audience)) {
        throw new Error(`expanded item audience exceeds board ${board.boardId}`);
      }
      validateReferenceAudience(state, current.reference, next);
      const audience = expandAudienceV2(current.audience, next);
      if (!hasSameAudienceValue(current.audience, audience)) {
        setBoard(state, board.boardId, {
          ...board,
          items: board.items.map((item) => item.itemId === current.itemId ? { ...item, audience } : item),
        });
      }
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "board-edge": {
      const board = requireBoard(state, target.boardId);
      const current = board.edges.find(({ edgeId }) => edgeId === target.edgeId);
      if (current === undefined) throw new Error(`board edge ${target.edgeId} does not exist`);
      const expanded = { ...current, audience: expandAudienceV2(current.audience, next) };
      validateBoardEdge(board, expanded);
      if (!hasSameAudienceValue(current.audience, expanded.audience)) {
        setBoard(state, board.boardId, {
          ...board,
          edges: board.edges.map((edge) => edge.edgeId === current.edgeId ? expanded : edge),
        });
      }
      expandTargetEventAudiences(state, target, next);
      return;
    }
    case "fog-mask": {
      const board = requireBoard(state, target.boardId);
      const current = board.fogMask;
      if (current === undefined || current.maskId !== target.maskId) {
        throw new Error(`fog mask ${target.maskId} does not exist`);
      }
      if (!isAudienceSubsetV2(next, board.audience)) {
        throw new Error(`expanded fog audience exceeds board ${board.boardId}`);
      }
      const audience = expandAudienceV2(current.audience, next);
      if (!hasSameAudienceValue(current.audience, audience)) {
        setBoard(state, board.boardId, { ...board, fogMask: { ...current, audience } });
      }
      expandTargetEventAudiences(state, target, next);
    }
  }
}

function expandTargetEventAudiences(
  state: MutableRoomWorldStateV2,
  target: AudienceTargetV2,
  next: AudienceV2,
): void {
  const key = audienceTargetKey(target);
  for (const [eventId, candidate] of state.eventAudienceTargets) {
    if (audienceTargetKey(candidate) !== key) continue;
    const current = state.eventAudiences.get(eventId);
    if (current !== undefined) state.eventAudiences.set(eventId, expandAudienceV2(current, next));
  }
}

function audienceTargetForEvent(event: RoomEventV2): AudienceTargetV2 | undefined {
  switch (event.type) {
    case "artifact.upserted":
      return { kind: "artifact", artifactId: event.payload.artifact.artifactId };
    case "entity.upserted":
      return { kind: "entity", entityId: event.payload.entity.entityId };
    case "scene.focused":
      return { kind: "entity", entityId: event.payload.sceneEntityId };
    case "npc.session.upserted":
      return { kind: "npc-session", sessionId: event.payload.session.sessionId };
    case "board.created":
    case "board.updated":
      return { kind: "board", boardId: event.payload.board.boardId };
    case "board.item.upserted":
      return { kind: "board-item", boardId: event.payload.boardId, itemId: event.payload.item.itemId };
    case "board.edge.upserted":
      return { kind: "board-edge", boardId: event.payload.boardId, edgeId: event.payload.edge.edgeId };
    case "board.fog.revealed":
      return { kind: "fog-mask", boardId: event.payload.boardId, maskId: event.payload.maskId };
    default:
      return undefined;
  }
}

function audienceTargetKey(target: AudienceTargetV2): string {
  switch (target.kind) {
    case "event": return `event:${target.eventId}`;
    case "artifact": return `artifact:${target.artifactId}`;
    case "entity": return `entity:${target.entityId}`;
    case "npc-session": return `npc-session:${target.sessionId}`;
    case "board": return `board:${target.boardId}`;
    case "board-item": return `board-item:${target.boardId}:${target.itemId}`;
    case "board-edge": return `board-edge:${target.boardId}:${target.edgeId}`;
    case "fog-mask": return `fog-mask:${target.boardId}:${target.maskId}`;
  }
}

function validateBoardReferences(state: MutableRoomWorldStateV2, board: BoardV1): void {
  if (board.backgroundArtifactId !== undefined) {
    const artifact = requireArtifact(state, board.backgroundArtifactId);
    if (!isAudienceSubsetV2(board.audience, artifact.audience)) {
      throw new Error(`board ${board.boardId} is broader than its background artifact audience`);
    }
  }
  for (const item of board.items) validateBoardItem(state, board, item);
  for (const edge of board.edges) validateBoardEdge(board, edge);
}

function validateBoardItem(
  state: MutableRoomWorldStateV2,
  board: BoardV1,
  item: BoardItemV1,
): void {
  if (!isSameAudienceV2(item.audience, board.audience)) {
    throw new Error(`board item ${item.itemId} must use board ${board.boardId} audience`);
  }
  // A public board must never advertise the existence/ID of a secret
  // reference, even when the individual item event is targeted. Every viewer
  // of the board must already be entitled to the referenced content.
  validateReferenceAudience(state, item.reference, board.audience);
}

function validateReferenceAudience(
  state: MutableRoomWorldStateV2,
  reference: BoardItemReferenceV1,
  audience: AudienceV2,
): void {
  let targetAudience: AudienceV2 | undefined;
  let label: string | undefined;
  switch (reference.kind) {
    case "text":
      return;
    case "entity": {
      const entity = requireEntity(state, reference.entityId);
      targetAudience = entity.audience;
      label = `entity ${reference.entityId}`;
      break;
    }
    case "artifact": {
      const artifact = requireArtifact(state, reference.artifactId);
      targetAudience = artifact.audience;
      label = `artifact ${reference.artifactId}`;
      break;
    }
    case "npc-session": {
      const session = requireNpcSession(state, reference.sessionId);
      targetAudience = session.audience;
      label = `NPC session ${reference.sessionId}`;
      break;
    }
  }
  if (!isAudienceSubsetV2(audience, targetAudience)) {
    throw new Error(`board item audience exceeds referenced ${label}`);
  }
}

function validateBoardEdge(board: BoardV1, edge: BoardEdgeV1): void {
  const from = board.items.find(({ itemId }) => itemId === edge.fromItemId);
  const to = board.items.find(({ itemId }) => itemId === edge.toItemId);
  if (from === undefined || to === undefined) {
    throw new Error(`board edge ${edge.edgeId} endpoints must exist on ${board.boardId}`);
  }
  if (
    !isSameAudienceV2(edge.audience, board.audience) ||
    !isSameAudienceV2(edge.audience, from.audience) ||
    !isSameAudienceV2(edge.audience, to.audience)
  ) {
    throw new Error(`board edge ${edge.edgeId} must use its board and endpoint audience`);
  }
}

function requirePayloadAudience(
  eventAudience: AudienceV2,
  payloadAudience: AudienceV2,
  label: string,
): void {
  if (!isAudienceSubsetV2(eventAudience, payloadAudience)) {
    throw new Error(`event audience exposes ${label} beyond its audience`);
  }
}

function requireExactPayloadAudience(
  eventAudience: AudienceV2,
  payloadAudience: AudienceV2,
  label: string,
): void {
  if (!isSameAudienceV2(eventAudience, payloadAudience)) {
    throw new Error(`event audience must match ${label} audience`);
  }
}

function requireNextRevision(
  previous: number | undefined,
  next: number,
  label: string,
): void {
  const expected = previous === undefined ? 1 : previous + 1;
  if (next !== expected) {
    throw new Error(`${label} revision conflict: expected ${expected}, received ${next}`);
  }
}

function requireArtifact(state: MutableRoomWorldStateV2, artifactId: string): RoomArtifactV2 {
  const artifact = state.artifacts.get(artifactId);
  if (artifact === undefined) throw new Error(`artifact ${artifactId} does not exist`);
  return artifact;
}

function requireEntity(state: MutableRoomWorldStateV2, entityId: string): RoomEntityV2 {
  const entity = state.entities.get(entityId);
  if (entity === undefined) throw new Error(`entity ${entityId} does not exist`);
  return entity;
}

function requireBoard(state: MutableRoomWorldStateV2, boardId: string): BoardV1 {
  const board = state.boards.get(boardId);
  if (board === undefined) throw new Error(`board ${boardId} does not exist`);
  return board;
}

/** Only exact repeats are machine-rejected. Whether a changed description is
 * substantively different remains a Keeper ruling. */
function normalizeCheckApproach(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

function requireNpcSession(
  state: MutableRoomWorldStateV2,
  sessionId: string,
): NpcInteractionSessionV1 {
  const session = state.npcSessions.get(sessionId);
  if (session === undefined) throw new Error(`NPC session ${sessionId} does not exist`);
  return session;
}

/** Board writes are the only point that copies the map and its changed value. */
function setBoard(state: MutableRoomWorldStateV2, boardId: string, board: BoardV1): void {
  const boards = new Map(state.boards);
  boards.set(boardId, cloneBoard(board));
  state.boards = boards;
}

/** Unlike membership equality, stored seat order is part of the audience value. */
function hasSameAudienceValue(left: AudienceV2, right: AudienceV2): boolean {
  return left.kind === right.kind && (left.kind !== "seats" || (right.kind === "seats"
    && left.seatIds.length === right.seatIds.length
    && left.seatIds.every((seatId, index) => seatId === right.seatIds[index])));
}

function cloneAudience(audience: AudienceV2): AudienceV2 {
  return audience.kind === "seats" ? { ...audience, seatIds: [...audience.seatIds] } : { ...audience };
}

function cloneBoard(board: BoardV1): BoardV1 {
  // Native structured cloning shares SharedArrayBuffer memory and rejects
  // legacy callbacks. Use the same snapshot semantics for every board write.
  return cloneBoardValue(board, new WeakMap());
}

function isSharedBoardBuffer(value: object): value is SharedArrayBuffer {
  return typeof SharedArrayBuffer === "undefined"
    ? Object.prototype.toString.call(value) === "[object SharedArrayBuffer]"
    : value instanceof SharedArrayBuffer;
}

function cloneBoardValue<T>(value: T, seen: WeakMap<object, unknown>): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value) as T;
  let copy: object;
  let nativeErrorStack: PropertyDescriptor | undefined;
  if (value instanceof Error) {
    // Keep the native Error brand without invoking a possibly custom constructor.
    // Its own descriptors below provide the original message, stack and cause.
    const cloned = new Error();
    nativeErrorStack = Object.getOwnPropertyDescriptor(cloned, "stack");
    for (const key of Reflect.ownKeys(cloned)) Reflect.deleteProperty(cloned, key);
    Object.setPrototypeOf(cloned, Object.getPrototypeOf(value));
    copy = cloned;
  } else if (value instanceof Date) {
    copy = new Date(value.getTime());
  } else if (value instanceof RegExp) {
    const cloned = new RegExp(value.source, value.flags);
    cloned.lastIndex = value.lastIndex;
    copy = cloned;
  } else if (value instanceof Map) {
    const cloned = new Map();
    seen.set(value, cloned);
    for (const [key, entry] of value) cloned.set(cloneBoardValue(key, seen), cloneBoardValue(entry, seen));
    copy = cloned;
  } else if (value instanceof Set) {
    const cloned = new Set();
    seen.set(value, cloned);
    for (const entry of value) cloned.add(cloneBoardValue(entry, seen));
    copy = cloned;
  } else if (value instanceof ArrayBuffer) {
    copy = value.slice(0);
  } else if (isSharedBoardBuffer(value)) {
    const cloned = typeof SharedArrayBuffer === "undefined"
      ? new ArrayBuffer(value.byteLength) : new SharedArrayBuffer(value.byteLength);
    new Uint8Array(cloned).set(new Uint8Array(value));
    copy = cloned;
  } else if (ArrayBuffer.isView(value)) {
    // Copy each backing buffer once. Overlapping views still see each other
    // within this snapshot, never the bytes in an earlier snapshot.
    const buffer = cloneBoardValue(value.buffer, seen);
    if (seen.has(value)) return seen.get(value) as T; // A property on the buffer may point back to this view.
    const View = Object.getPrototypeOf(value).constructor as {
      new(buffer: ArrayBufferLike, byteOffset: number, length: number): ArrayBufferView;
      readonly BYTES_PER_ELEMENT: number;
    };
    copy = value instanceof DataView
      ? new DataView(buffer, value.byteOffset, value.byteLength)
      : new View(buffer, value.byteOffset, value.byteLength / View.BYTES_PER_ELEMENT);
  } else {
    copy = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
  }
  seen.set(value, copy);
  const indexed = ArrayBuffer.isView(value) && !(value instanceof DataView);
  for (const key of Reflect.ownKeys(value)) {
    if (indexed && typeof key === "string" && key === String(Number(key))) continue; // Bytes already copied.
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (key === "stack" && descriptor.get !== undefined && descriptor.get === nativeErrorStack?.get && nativeErrorStack.set) {
      // Newer V8 keeps stack data in Error internals behind a shared accessor.
      // Copy those internals through its native setter before restoring the descriptor.
      nativeErrorStack.set.call(copy, cloneBoardValue(descriptor.get.call(value), seen));
    }
    // Custom accessors remain descriptors; only data values are recursively cloned.
    if ("value" in descriptor) descriptor.value = cloneBoardValue(descriptor.value, seen);
    Object.defineProperty(copy, key, descriptor);
  }
  return copy as T;
}

function freezeStateShape(state: MutableRoomWorldStateV2): RoomWorldStateV2 {
  return {
    ...sessionProjection(state),
    roomId: state.roomId,
    lastSequence: state.lastSequence,
    tableActivities: state.tableActivities,
    tableChecks: state.tableChecks,
    tableInventory: state.tableInventory,
    tableStory: state.tableStory,
    entities: new Map(state.entities),
    artifacts: new Map(state.artifacts),
    boards: state.boards,
    npcSessions: new Map(state.npcSessions),
    npcMessages: new Map(
      [...state.npcMessages].map(([sessionId, messages]) => [sessionId, [...messages]]),
    ),
    latestCharacters: new Map(state.latestCharacters),
    characterRevisions: state.characterRevisions,
    seatEpochs: state.seatEpochs,
    sessionId: state.sessionId,
    tableSeats: new Map(state.tableSeats),
    removedTableSeatIds: new Set(state.removedTableSeatIds),
    sharedTable: state.sharedTable,
    members: new Map(state.members),
    checkRequests: new Map(state.checkRequests),
    checkAuthorizations: new Map(state.checkAuthorizations),
    checkClosures: new Map(state.checkClosures),
    checkOutcomes: new Map(state.checkOutcomes),
    clueClaims: new Map(
      [...state.clueClaims].map(([artifactId, claims]) => [artifactId, [...claims]]),
    ),
    activeAudio: new Map(state.activeAudio),
    ...(state.activeBoardId === undefined ? {} : { activeBoardId: state.activeBoardId }),
    ...(state.activeSceneEntityId === undefined
      ? {}
      : { activeSceneEntityId: state.activeSceneEntityId }),
    ...(state.activeModule === undefined ? {} : { activeModule: { ...state.activeModule } }),
    defaultVisibility: state.defaultVisibility,
    ...(state.characterBriefing === undefined ? {} : { characterBriefing: { ...state.characterBriefing, recommendedSkills: [...state.characterBriefing.recommendedSkills] } }),
    ...(state.unscopedCharacterBriefingText === undefined ? {} : { unscopedCharacterBriefingText: state.unscopedCharacterBriefingText }),
    eventAudiences: new Map(state.eventAudiences),
    eventAudienceTargets: new Map(state.eventAudienceTargets),
  };
}

function viewSequence(view: RoomEventViewV2): number {
  return view.view === "full" ? view.event.sequence : view.sequence;
}

function viewRoomId(view: RoomEventViewV2 | undefined): string | undefined {
  return view?.view === "full" ? view.event.roomId : view?.roomId;
}
