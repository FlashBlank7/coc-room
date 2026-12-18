import { z } from "zod";
import { inventoryActionSchema } from "../table-inventory.js";
import { activityActionSchema, investigationCompletionSchema } from "../table-activities.js";
import { characterCheckEffectSchema, checkTableActionSchema } from "../table-checks.js";
import { storyActionSchema } from "../table-story.js";

import { diceRollResultSchema } from "../dice.js";
import { coc7CharacterSchema } from "./character.js";
import { historicalCharacterBriefingSchema } from "./character-briefing.js";
import { chatEventReferenceV2Schema } from "./chat-reference.js";
import { pregenCharacterBlueprintV2Schema } from "./module-v2.js";
import { extractModuleV2Blueprint, type AnyModulePackage } from "./module.js";
import { createPublicSessionZeroBriefV2, getModuleSessionZero, sessionZeroBriefV1Schema } from "./module-extensions.js";
import {
  entityIdSchema,
  extensionsSchema,
  isoDateTimeSchema,
  peerIdSchema,
  roomIdSchema,
} from "./common.js";

const eventIdV2Schema = z.string().uuid();
const commandIdV2Schema = z.string().uuid();
const revisionSchema = z.number().int().positive();
export const LEGACY_TABLE_SEAT_LIMIT = 7;
export const SHARED_TABLE_SEAT_LIMIT = 8;

/**
 * Keepers are implicit members of every audience (legacy hosts default to
 * keeper). `seats` describes additional recipients, while `room` means every
 * authenticated seat in the room.
 */
export const audienceV2Schema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("room") }).strict(),
    z.object({ kind: z.literal("host") }).strict(),
    z
      .object({
        kind: z.literal("seats"),
        seatIds: z.array(entityIdSchema).min(1).max(8),
      })
      .strict(),
  ])
  .superRefine((audience, context) => {
    if (audience.kind === "seats" && new Set(audience.seatIds).size !== audience.seatIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["seatIds"],
        message: "audience seat IDs must be unique",
      });
    }
  });

export const seatV2Schema = z
  .object({
    seatId: entityIdSchema,
    role: z.enum(["host", "player"]),
    /** Gameplay capability; transport host identity remains unchanged. */
    gameRole: z.enum(["keeper", "investigator", "unassigned"]).optional(),
    displayName: z.string().trim().min(1).max(80),
    peerId: peerIdSchema.optional(),
    extensions: extensionsSchema,
  })
  .strict();

/** A seat-scoped invitation; unlike V1, one token identifies one stable seat. */
export const roomInvitationPayloadV2Schema = z
  .object({
    protocolVersion: z.literal(2),
    roomId: roomIdSchema,
    /** Human label used to identify this investigation in the invitee's local history. */
    roomName: z.string().trim().min(1).max(120).optional(),
    seatId: entityIdSchema,
    role: z.literal("player"),
    relayToken: z.string().min(20).max(128),
    seatSecret: z.string().min(32).max(256),
    credentialVersion: z.number().int().positive().default(1),
    hostSeatId: entityIdSchema,
    hostPeerId: peerIdSchema,
    relayUrl: z.string().url(),
    expiresAt: isoDateTimeSchema.optional(),
  })
  .strict()
  .superRefine((invitation, context) => {
    if (invitation.seatId === invitation.hostSeatId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["seatId"],
        message: "a player invitation cannot target the host seat",
      });
    }
  });

/** Alias retained for callers that use the shorter invitation name. */
export const invitationPayloadV2Schema = roomInvitationPayloadV2Schema;
export const roomInvitePayloadV2Schema = roomInvitationPayloadV2Schema;

export const assetDescriptorV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    assetId: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    mediaType: z
      .string()
      .min(3)
      .max(127)
      .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i),
    byteLength: z.number().int().positive().max(256 * 1024 * 1024),
    width: z.number().int().positive().max(16_384).optional(),
    height: z.number().int().positive().max(16_384).optional(),
    durationMs: z.number().int().nonnegative().max(24 * 60 * 60 * 1_000).optional(),
  })
  .strict()
  .superRefine((asset, context) => {
    if ((asset.width === undefined) !== (asset.height === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: asset.width === undefined ? ["width"] : ["height"],
        message: "asset width and height must be provided together",
      });
    }
  });

/** Seat media uses the same managed, content-addressed images as room assets. */
export const seatImageAssetV1Schema = assetDescriptorV1Schema.refine(
  (asset) => /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(asset.mediaType),
  { message: "Seat media must be an image" },
);

// 通用描述符仍可描述旧媒体。房间传输与资料发布边界明确排除 KP 私有 PDF。
export const roomMediaDescriptorV2Schema = assetDescriptorV1Schema.refine(
  descriptor => descriptor.mediaType.toLowerCase() !== "application/pdf",
  "模组 PDF 原件不能作为房间媒体发布",
);

// 定向发行明确记录收件席位，旧资料没有此字段，仍保留原有共享语义。
const deliverySeatsV2Schema = z.array(entityIdSchema).min(1).max(SHARED_TABLE_SEAT_LIMIT)
  .refine(ids => new Set(ids).size === ids.length, "私发席位不能重复");

// 列表顺序不影响送达。校验期间不再次 parse 尚未通过校验的对象，保证 safeParse 不抛错。
function matchesDeliverySeats(audience: AudienceV2, targets: readonly string[]): boolean {
  return audience.kind === "seats" && audience.seatIds.length === targets.length
    && targets.every(id => audience.seatIds.includes(id));
}

export const roomArtifactV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    artifactId: entityIdSchema,
    revision: revisionSchema,
    kind: z.enum([
      "clue",
      "handout",
      "note",
      "image",
      "file",
      "location-background",
      "npc-portrait",
      "handout-image",
      "map-background",
      "ambience-audio",
      "document",
      "other",
    ]),
    title: z.string().min(1).max(240),
    description: z.string().max(4_000),
    body: z.string().max(50_000).default(""),
    attachments: z.array(roomMediaDescriptorV2Schema).max(32).default([]),
    /** Compatibility shortcut for single-asset visual artifacts. */
    asset: roomMediaDescriptorV2Schema.optional(),
    sourceEntityId: entityIdSchema.optional(),
    targetSeatIds: deliverySeatsV2Schema.optional(),
    audience: audienceV2Schema,
    locked: z.boolean().default(false),
    archived: z.boolean().default(false),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((artifact, context) => {
    // 发行实例的目标与可见范围必须一致，不能只靠界面隐藏正文。
    if (artifact.targetSeatIds && (!(artifact.kind === "clue" || artifact.kind === "handout")
      || !matchesDeliverySeats(artifact.audience, artifact.targetSeatIds))) {
      context.addIssue({ code: "custom", path: ["targetSeatIds"], message: "私发线索或资料必须仅送达指定席位和 KP" });
    }
    const descriptors = [...artifact.attachments, ...(artifact.asset ? [artifact.asset] : [])];
    if (new Set(descriptors.map(({ assetId }) => assetId)).size !== descriptors.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["attachments"],
        message: "artifact asset IDs must be unique",
      });
    }
    if (!artifact.body && descriptors.length === 0 && ["handout", "note", "image", "file"].includes(artifact.kind)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["body"],
        message: "a room artifact requires text or an attachment",
      });
    }
  });

/**
 * A location, NPC, clue, character, or other room-visible concept. NPCs are
 * intentionally independent of locations and boards; placement is a board
 * item concern, so the same NPC may appear on multiple boards.
 */
export const roomEntityV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    entityId: entityIdSchema,
    revision: revisionSchema,
    kind: z.enum(["location", "npc", "character", "clue", "handout", "scene", "custom"]),
    name: z.string().min(1).max(240),
    description: z.string().max(20_000),
    artifactIds: z.array(entityIdSchema).max(100),
    audience: audienceV2Schema,
    data: z.record(z.unknown()),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((entity, context) => {
    if (new Set(entity.artifactIds).size !== entity.artifactIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["artifactIds"],
        message: "entity artifact IDs must be unique",
      });
    }
  });

export const boardPointV1Schema = z
  .object({
    x: z.number().int().min(0).max(10_000),
    y: z.number().int().min(0).max(10_000),
  })
  .strict();

export const boardSizeV1Schema = z
  .object({
    width: z.number().int().positive().max(10_000),
    height: z.number().int().positive().max(10_000),
  })
  .strict();

export const boardItemReferenceV1Schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("entity"), entityId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("artifact"), artifactId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("npc-session"), sessionId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().max(20_000) }).strict(),
]);

export const boardItemV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    itemId: entityIdSchema,
    reference: boardItemReferenceV1Schema,
    label: z.string().max(240),
    position: boardPointV1Schema,
    size: boardSizeV1Schema.optional(),
    rotationDegrees: z.number().min(-360).max(360).default(0),
    scale: z.number().min(0.05).max(20).default(1),
    zIndex: z.number().int().min(-10_000).max(10_000).default(0),
    locked: z.boolean().default(false),
    audience: audienceV2Schema,
    extensions: extensionsSchema,
  })
  .strict();

export const boardEdgeV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    edgeId: entityIdSchema,
    fromItemId: entityIdSchema,
    toItemId: entityIdSchema,
    kind: z.string().min(1).max(120),
    label: z.string().max(500),
    audience: audienceV2Schema,
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((edge, context) => {
    if (edge.fromItemId === edge.toItemId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["toItemId"],
        message: "a board edge must connect two different items",
      });
    }
  });

export const fogRevealRegionV1Schema = z
  .object({
    regionId: entityIdSchema,
    points: z.array(boardPointV1Schema).min(3).max(1_024),
  })
  .strict();

export const fogMaskV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    maskId: entityIdSchema,
    revision: revisionSchema,
    mode: z.literal("cover-all"),
    audience: audienceV2Schema,
    revealedRegions: z.array(fogRevealRegionV1Schema).max(10_000),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((mask, context) => {
    if (new Set(mask.revealedRegions.map(({ regionId }) => regionId)).size !== mask.revealedRegions.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["revealedRegions"],
        message: "fog reveal region IDs must be unique",
      });
    }
  });

export const boardV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    boardId: entityIdSchema,
    revision: revisionSchema,
    kind: z.enum(["scene", "map", "evidence"]),
    name: z.string().min(1).max(240),
    description: z.string().max(4_000),
    audience: audienceV2Schema,
    logicalSize: boardSizeV1Schema.default({ width: 10_000, height: 10_000 }),
    backgroundArtifactId: entityIdSchema.optional(),
    archived: z.boolean().default(false),
    items: z.array(boardItemV1Schema).max(5_000),
    edges: z.array(boardEdgeV1Schema).max(10_000),
    fogMask: fogMaskV1Schema.optional(),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((board, context) => {
    const itemIds = new Set<string>();
    const items = new Map<string, z.infer<typeof boardItemV1Schema>>();
    board.items.forEach((item, index) => {
      if (itemIds.has(item.itemId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items", index, "itemId"],
          message: `duplicate board item ID: ${item.itemId}`,
        });
      }
      itemIds.add(item.itemId);
      items.set(item.itemId, item);
      if (!isSameAudienceV2(item.audience, board.audience)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items", index, "audience"],
          message: "board items embedded in a snapshot must use the board audience",
        });
      }
    });

    const edgeIds = new Set<string>();
    board.edges.forEach((edge, index) => {
      if (edgeIds.has(edge.edgeId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["edges", index, "edgeId"],
          message: `duplicate board edge ID: ${edge.edgeId}`,
        });
      }
      edgeIds.add(edge.edgeId);
      const from = items.get(edge.fromItemId);
      const to = items.get(edge.toItemId);
      if (from === undefined || to === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["edges", index],
          message: "board edge endpoints must reference existing items",
        });
      } else if (
        !isSameAudienceV2(edge.audience, board.audience) ||
        !isSameAudienceV2(edge.audience, from.audience) ||
        !isSameAudienceV2(edge.audience, to.audience)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["edges", index, "audience"],
          message: "board edges embedded in a snapshot must use the board and endpoint audience",
        });
      }
    });

    if (board.fogMask !== undefined && !isSameAudienceV2(board.fogMask.audience, board.audience)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fogMask", "audience"],
        message: "a fog mask embedded in a snapshot must use the board audience",
      });
    }
  });

export const npcInteractionSessionV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    sessionId: entityIdSchema,
    revision: revisionSchema,
    npcEntityId: entityIdSchema,
    title: z.string().min(1).max(240),
    description: z.string().max(4_000),
    status: z.enum(["active", "paused", "closed"]),
    audience: audienceV2Schema,
    provider: z.enum(["deepseek", "codex"]).default("codex"),
    model: z.string().max(200).default(""),
    autoReply: z.boolean().default(false),
    mode: z.enum(["shadow", "autonomous"]).default("shadow"),
    pinnedContext: z
      .array(z.object({
        pinId: entityIdSchema,
        title: z.string().min(1).max(240),
        body: z.string().max(100_000),
      }).strict())
      .max(64)
      .default([]),
    startedAt: isoDateTimeSchema,
    endedAt: isoDateTimeSchema.optional(),
    extensions: extensionsSchema,
  })
  .strict()
  .superRefine((session, context) => {
    if (session.status === "closed" && session.endedAt === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endedAt"],
        message: "a closed NPC interaction session requires endedAt",
      });
    }
    if (session.status !== "closed" && session.endedAt !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endedAt"],
        message: "only a closed NPC interaction session may have endedAt",
      });
    }
    if (session.status === "closed" && session.autoReply) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["autoReply"],
        message: "a closed NPC interaction session cannot keep auto reply enabled",
      });
    }
  });

export const audienceTargetV2Schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("event"), eventId: eventIdV2Schema }).strict(),
  z.object({ kind: z.literal("entity"), entityId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("artifact"), artifactId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("board"), boardId: entityIdSchema }).strict(),
  z
    .object({ kind: z.literal("board-item"), boardId: entityIdSchema, itemId: entityIdSchema })
    .strict(),
  z
    .object({ kind: z.literal("board-edge"), boardId: entityIdSchema, edgeId: entityIdSchema })
    .strict(),
  z.object({ kind: z.literal("fog-mask"), boardId: entityIdSchema, maskId: entityIdSchema }).strict(),
  z.object({ kind: z.literal("npc-session"), sessionId: entityIdSchema }).strict(),
]);

export const roomEventV2BaseSchema = z.object({
  protocolVersion: z.literal(2),
  roomId: roomIdSchema,
  eventId: eventIdV2Schema,
  sequence: z.number().int().positive(),
  sender: seatV2Schema,
  occurredAt: isoDateTimeSchema,
  audience: audienceV2Schema,
  causedByCommandId: commandIdV2Schema.optional(),
  adjudicationId: z.string().uuid().optional(),
  perceivedAt: z.string().trim().min(1).max(500).optional(),
  heardBy: z.array(z.string().min(1).max(120)).min(1).max(8).optional(),
  hearingBasis: z.object({ eventId: z.string().uuid(), quote: z.string().trim().min(1).max(4_000) }).strict().optional(),
});

export const modulePregenClaimV2Schema = z.object({
  moduleId: entityIdSchema, moduleRevision: revisionSchema, pregenId: entityIdSchema,
}).strict();

// 解除与交付都绑定认领事件，不能凭同名角色或可被重新占用的桌椅编号操作。
const pregenReceiptV2Schema = z.object({
  claimEventId: eventIdV2Schema,
  claimantSeatId: entityIdSchema,
}).strict();

// 正文只存于通知 message，标记只负责授权，绝不写入公开目录或角色快照。
export const pregenSecretV2Schema = pregenReceiptV2Schema.extend({ kind: z.literal("claimer_only") }).strict();

export const chatMessageEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("chat.message"),
    payload: z.object({
      message: z.string().min(1).max(20_000),
      format: z.enum(["plain", "markdown"]),
      pregenClaim: modulePregenClaimV2Schema.optional(),
      /** Explicit player consent for in-character whispered replies; human stage visibility is unchanged. */
      whisperTo: z.array(z.string().min(1).max(120)).min(1).max(8).optional(),
      references: z.array(chatEventReferenceV2Schema).max(8).optional(),
      // "Speak as": the host voices an NPC directly in the shared story
      // stream, the way a keeper does at a real table. Host-only (enforced by
      // the reducer); entityId links the line to the NPC card when it exists.
      persona: z.object({
        name: z.string().min(1).max(160),
        entityId: z.string().min(1).max(120).optional(),
      }).strict().optional(),
    }).strict(),
  })
  .strict();

export const systemNoticeEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("system.notice"),
    payload: z.object({
      message: z.string().min(1).max(20_000),
      level: z.enum(["info", "warning", "error"]),
      pregenSecret: pregenSecretV2Schema.optional(),
      pregenRelease: pregenReceiptV2Schema.optional(),
    }).strict().refine(p => !(p.pregenSecret && p.pregenRelease), "公开解除和秘密交付不能共用一条通知"),
  })
  .strict();

export const chargenRollMetaV2Schema = z.object({
  rollSetNumber: z.number().int().positive(),
  characteristic: z.string().trim().min(1).max(120),
}).strict();
export type ChargenRollMetaV2 = z.infer<typeof chargenRollMetaV2Schema>;

export const diceResultEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("dice.result"),
    payload: z.object({
      result: diceRollResultSchema,
      chargenMeta: chargenRollMetaV2Schema.optional(),
      characterEffect: characterCheckEffectSchema.optional(),
      reason: z.string().max(500),
      checkRequestId: entityIdSchema.optional(),
      npcAuthorizationId: entityIdSchema.optional(),
      tableCheckId: entityIdSchema.optional(),
    }).strict(),
  })
  .strict();

const characterWriteConditions = {
  expectedCharacterId: entityIdSchema.nullable().optional(),
  expectedCharacterRevision: z.number().int().nonnegative().optional(),
  expectedSeatEpoch: z.number().int().nonnegative().optional(),
};

export const characterUpdatedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("character.updated"),
    payload: z.object({ character: coc7CharacterSchema, ...characterWriteConditions }).strict(),
  })
  .strict();

/** Table positions are separate from authenticated participant identities. */
export const tableSeatV2Schema = z.object({
  tableSeatId: entityIdSchema,
  name: z.string().trim().min(1).max(80),
  keeperSeatId: entityIdSchema,
  occupantSeatId: entityIdSchema.optional(),
  characterId: entityIdSchema.optional(),
  gameRole: z.enum(["keeper", "investigator", "unassigned"]).optional(),
  occupantKind: z.enum(["human", "ai", "empty"]).optional(),
  aiAssignmentId: z.string().uuid().optional(),
  avatar: seatImageAssetV1Schema.optional(),
  cover: seatImageAssetV1Schema.optional(),
  portrait: seatImageAssetV1Schema.optional(),
}).strict();
export type TableSeatV2 = z.infer<typeof tableSeatV2Schema>;
export const gameRoleV2Schema = z.enum(["keeper", "investigator", "unassigned"]);
export type GameRoleV2 = z.infer<typeof gameRoleV2Schema>;
export const tableMemberV2Schema = z.object({
  seatId: entityIdSchema, displayName: z.string().trim().min(1).max(80), gameRole: gameRoleV2Schema,
}).strict();
export type TableMemberV2 = z.infer<typeof tableMemberV2Schema>;
export const tableOpenedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.opened"), payload: z.object({}).strict(),
}).strict();
export const tableMemberJoinedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.member.joined"), payload: tableMemberV2Schema.extend({
    preferredTableSeatId: entityIdSchema.optional(),
    /** Leave existing vacancies reserved for other pending invitations. */
    createNewSeat: z.boolean().optional(),
  }).strict(),
}).strict();
export const tableMemberUpdatedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.member.updated"), payload: z.object({ seatId: entityIdSchema, gameRole: gameRoleV2Schema }).strict(),
}).strict();
export const tableSeatAiAssignedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.ai.assigned"), payload: z.object({
    tableSeatId: entityIdSchema, gameRole: z.enum(["keeper", "investigator"]), displayName: z.string().trim().min(1).max(80),
  }).strict(),
}).strict();

export const tableSeatUpdatedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.updated"),
  payload: z.object({ tableSeatId: entityIdSchema, name: z.string().trim().min(1).max(80) }).strict(),
}).strict();
export const tableSeatRemovedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.removed"),
  payload: z.object({
    tableSeatId: entityIdSchema,
    expectedEpoch: z.number().int().nonnegative().optional(),
    removedBySeatId: entityIdSchema.optional(),
  }).strict(),
}).strict();
export const tableSeatClaimedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.claimed"),
  payload: z.object({ tableSeatId: entityIdSchema }).strict(),
}).strict();
export const tableSeatReleasedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.released"),
  payload: z.object({ tableSeatId: entityIdSchema }).strict(),
}).strict();
export const tableSeatCharacterAssignedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.character.assigned"),
  payload: z.object({ tableSeatId: entityIdSchema, character: coc7CharacterSchema.nullable(), portrait: seatImageAssetV1Schema.nullable().optional(), ...characterWriteConditions }).strict(),
}).strict();
export const tableSeatImageUpdatedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.seat.image.updated"),
  audience: audienceV2Schema.refine((audience): boolean => audience.kind === "room", { message: "Seat images must be public room events" }),
  payload: z.object({
    tableSeatId: entityIdSchema, occupantSeatId: entityIdSchema,
    slot: z.enum(["avatar", "cover"]), asset: seatImageAssetV1Schema.nullable(),
    aiAssignmentId: z.string().uuid().optional(),
  }).strict(),
}).strict();

// 聊天行动绑定真实消息事件；快捷或口头行动可独立使用稳定的关联编号。
const checkCorrelationFields = {
  sourceMessageId: eventIdV2Schema.optional(),
  actionCorrelationId: entityIdSchema.optional(),
};

export const checkRequestedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("check.requested"),
    payload: z.object({
      requestId: entityIdSchema,
      ...checkCorrelationFields,
      characterId: entityIdSchema,
      characterName: z.string().min(1).max(160),
      /** An empty label leaves the choice of skill to the Keeper. */
      skillName: z.string().trim().max(160).default(""),
      skillId: entityIdSchema.optional(),
      weaponInstanceId: entityIdSchema.optional(),
      targetItemId: entityIdSchema.optional(),
      targetItemName: z.string().trim().min(1).max(240).optional(),
      proposedTarget: z.number().int().min(1).max(100).optional(),
      suggestedDifficulty: z.enum(["regular", "hard", "extreme"]).optional(),
      goal: z.string().min(1).max(1_000).optional(),
      approach: z.string().min(1).max(1_000).optional(),
      suggestedSkillName: z.string().min(1).max(160).optional(),
      reason: z.string().min(1).max(1_000),
      /** The first failed check this request is pushing. A pushed request may
       * never point at another pushed request. */
      pushOfRequestId: entityIdSchema.optional(),
    }).strict().refine((payload) => payload.skillName !== "" || payload.reason.trim() !== "", {
      message: "请描述希望 KP 裁定的行动",
      path: ["reason"],
    }),
  })
  .strict();

export const checkAuthorizedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("check.authorized"),
    payload: z.object({
      requestId: entityIdSchema,
      ...checkCorrelationFields,
      /** Keeper-authoritative skill. Older events omit it and replay with the
       * legacy skill recorded on check.requested. */
      skillName: z.string().trim().min(1).max(160).optional(),
      skillId: entityIdSchema.optional(),
      weaponInstanceId: entityIdSchema.optional(),
      target: z.number().int().min(1).max(100),
      requiredDifficulty: z.enum(["regular", "hard", "extreme"]),
      bonusDice: z.number().int().min(0).max(2),
      penaltyDice: z.number().int().min(0).max(2),
      note: z.string().max(4_000),
      /** Required when authorizing a pushed roll so the investigator can make
       * an informed choice before taking the one allowed reroll. */
      failureConsequence: z.string().min(1).max(4_000).optional(),
    }).strict().superRefine((payload, context) => {
      if (payload.bonusDice > 0 && payload.penaltyDice > 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["penaltyDice"],
          message: "bonusDice and penaltyDice cannot both be positive",
        });
      }
    }),
  })
  .strict();

export const checkClosedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("check.closed"),
    payload: z.object({
      requestId: entityIdSchema,
      outcome: z.enum(["no-roll", "declined", "cancelled"]),
      note: z.string().min(1).max(4_000),
      onlyIfPending: z.boolean().optional(),
    }).strict(),
  })
  .strict();

export const checkOutcomeDescribedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("check.outcome.described"),
    payload: z.object({
      requestId: entityIdSchema,
      text: z.string().min(1).max(4_000),
    }).strict(),
  })
  .strict();

export const clueClaimedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("clue.claimed"),
    payload: z.object({
      artifactId: entityIdSchema,
      characterId: entityIdSchema,
      characterName: z.string().min(1).max(160),
    }).strict(),
  })
  .strict();

/** Removes one investigator's personal focus marker from a clue. This is a
 * first-class room event so replay can distinguish an intentional unclaim
 * from editing, archiving, or otherwise changing the shared clue itself. */
export const clueUnclaimedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("clue.unclaimed"),
    payload: z.object({
      artifactId: entityIdSchema,
      characterId: entityIdSchema,
      characterName: z.string().min(1).max(160),
    }).strict(),
  })
  .strict();

// 白名单剥离私密动机与原文证据。公开资料不能反向携带蓝图。
export const publicPregenV2Schema = pregenCharacterBlueprintV2Schema.pick({
  id: true, name: true, occupation: true, publicBackstory: true,
  skills: true, initialItemIds: true,
}).extend({
  // 公开摘要可省略属性。原卡仍须提供属性表，认领时由房主复核。
  characteristics: pregenCharacterBlueprintV2Schema.shape.characteristics.default({}),
  claimable: z.boolean().optional(),
}).strict();

export function createPublicPregenDirectoryV2(pregens: readonly z.input<typeof pregenCharacterBlueprintV2Schema>[]) {
  return pregens.map(pregen => publicPregenV2Schema.strip().parse(pregen));
}

const publicModuleFields = z.object({
  // 入场卷宗仅使用公开字段，禁止主持节奏、原件和原文锚点。
  sessionZeroBrief: sessionZeroBriefV1Schema.optional(),
  era: z.string().max(240).optional(),
  publicIntro: z.string().max(8_000).optional(),
  originTier: z.enum(["official", "module", "custom"]).optional(),
  pregenDirectory: z.array(publicPregenV2Schema).max(500)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, "duplicate public pregen id").optional(),
}).strict();

// 房主从选定修订一次提取两份公开目录，V1 兼容视图也能找到蓝图，绝不展开整个 extensions。
export function createPublicModuleCatalogV2(pkg: AnyModulePackage) {
  const blueprint = extractModuleV2Blueprint(pkg);
  const sessionZeroBrief = createPublicSessionZeroBriefV2(getModuleSessionZero(blueprint ?? pkg));
  return publicModuleFields.parse({
    ...(sessionZeroBrief && { sessionZeroBrief }),
    ...(blueprint && { pregenDirectory: createPublicPregenDirectoryV2(blueprint.pregenCharacters) }),
  });
}

export const moduleSwitchedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("module.switched"),
    payload: z.object({
      moduleId: entityIdSchema,
      revision: revisionSchema,
      title: z.string().min(1).max(240),
      ...publicModuleFields.shape,
    }).strict(),
  })
  .strict();

export const moduleUnmountedEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("module.unmounted"),
  payload: z.object({ reason: z.string().max(500).optional() }).strict(),
}).strict();

export const roomSettingsUpdatedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("room.settings.updated"),
    payload: z.object({
      defaultVisibility: z.enum(["public", "secret"]),
      characterBriefing: historicalCharacterBriefingSchema.optional(),
    }).strict(),
  })
  .strict();

// 在场变动属于本次发布指令，不能从旧资料上的历史登场列表恢复在场状态。
// 旧记录只含 present。新指令使用 inScene，避免两个布尔值互相矛盾。
export const stagePresenceV2Schema = z.union([
  z.object({ sceneEntityId: entityIdSchema, present: z.boolean() }).strict(),
  z.object({ sceneEntityId: entityIdSchema, inScene: z.boolean() }).strict(),
]);
export const stagePresentationV2Schema = z.enum(["banner", "silent", "profile"]);
export const stageUpdateModeV2Schema = z.enum(["description", "state_change"]);
export const stageContentsV2Schema = z.object({
  keepNpcIds: z.array(entityIdSchema).max(500),
  keepLocationIds: z.array(entityIdSchema).max(500),
}).strict().refine(({ keepNpcIds, keepLocationIds }) =>
  new Set([...keepNpcIds, ...keepLocationIds]).size === keepNpcIds.length + keepLocationIds.length,
  "舞台名单不能重复");
export type StageContentsV2 = z.infer<typeof stageContentsV2Schema>;
export type StagePresentationV2 = z.infer<typeof stagePresentationV2Schema>;
export type StageUpdateModeV2 = z.infer<typeof stageUpdateModeV2Schema>;
const expectedStageRevision = z.number().int().nonnegative().safe().optional();

export const entityUpsertedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("entity.upserted"),
    payload: z.object({
      entity: roomEntityV2Schema, stagePresence: stagePresenceV2Schema.optional(),
      presentation: stagePresentationV2Schema.optional(), updateMode: stageUpdateModeV2Schema.optional(),
      expectedStageRevision,
    }).strict().refine(({ entity, stagePresence, presentation, updateMode, expectedStageRevision: revision }) => {
      if (updateMode) return !presentation && !stagePresence && revision !== undefined
        && (entity.kind === "scene" || entity.kind === "location");
      if (stagePresence) {
        const modern = "inScene" in stagePresence;
        return entity.kind === "npc" && presentation !== "profile"
          && (presentation !== "banner" || (modern ? stagePresence.inScene : stagePresence.present))
          && (!(modern || presentation) || revision !== undefined);
      }
      return presentation === undefined ? revision === undefined
        : presentation === "profile" && (entity.kind === "npc" || entity.kind === "location");
    }, "登退场、名片和场景更新须分别提交并校验舞台版本"),
  })
  .strict();

/**
 * The host's authoritative narrative focus. The referenced scene remains an
 * independent room entity; the reducer verifies both its kind and audience.
 */
export const sceneFocusedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("scene.focused"),
    payload: z.object({
      sceneEntityId: entityIdSchema, announcement: z.string().min(1).max(500).optional(),
      stageContents: stageContentsV2Schema.optional(), expectedStageRevision,
      // 首次呈现可随切幕创建目标，校验失败不留下半发布的舞台。
      sceneEntity: roomEntityV2Schema.optional(),
    }).strict().refine(({ sceneEntityId, sceneEntity, stageContents, expectedStageRevision: revision }) =>
      (stageContents !== undefined) === (revision !== undefined) && (!sceneEntity ||
        (stageContents && sceneEntity.entityId === sceneEntityId && sceneEntity.kind === "scene" && sceneEntity.audience.kind === "room")),
    "切幕须绑定舞台版本及同一公开场景"),
  })
  .strict();

export const artifactUpsertedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("artifact.upserted"),
    payload: z.object({ artifact: roomArtifactV2Schema }).strict(),
  })
  .strict();

export const boardCreatedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.created"),
    payload: z.object({ board: boardV1Schema }).strict(),
  })
  .strict();

export const boardUpdatedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.updated"),
    payload: z.object({ board: boardV1Schema }).strict(),
  })
  .strict();

export const boardActivatedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.activated"),
    payload: z.object({ boardId: entityIdSchema }).strict(),
  })
  .strict();

export const boardItemUpsertedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.item.upserted"),
    payload: z
      .object({
        boardId: entityIdSchema,
        boardRevision: revisionSchema,
        item: boardItemV1Schema,
      })
      .strict(),
  })
  .strict();

export const boardItemRemovedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.item.removed"),
    payload: z
      .object({
        boardId: entityIdSchema,
        boardRevision: revisionSchema,
        itemId: entityIdSchema,
      })
      .strict(),
  })
  .strict();

export const boardEdgeUpsertedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.edge.upserted"),
    payload: z
      .object({
        boardId: entityIdSchema,
        boardRevision: revisionSchema,
        edge: boardEdgeV1Schema,
      })
      .strict(),
  })
  .strict();

export const boardEdgeRemovedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.edge.removed"),
    payload: z
      .object({
        boardId: entityIdSchema,
        boardRevision: revisionSchema,
        edgeId: entityIdSchema,
      })
      .strict(),
  })
  .strict();

export const boardFogRevealedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("board.fog.revealed"),
    payload: z
      .object({
        boardId: entityIdSchema,
        boardRevision: revisionSchema,
        maskId: entityIdSchema,
        maskRevision: revisionSchema,
        region: fogRevealRegionV1Schema,
      })
      .strict(),
  })
  .strict();

export const audienceExpandedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("audience.expanded"),
    payload: z
      .object({
        target: audienceTargetV2Schema,
        audience: audienceV2Schema,
      })
      .strict(),
  })
  .strict();

export const npcSessionUpsertedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("npc.session.upserted"),
    payload: z.object({ session: npcInteractionSessionV1Schema }).strict(),
  })
  .strict();

export const npcSessionMessageEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("npc.session.message"),
    payload: z.object({
      sessionId: entityIdSchema,
      messageId: eventIdV2Schema,
      role: z.enum(["human", "npc", "system"]),
      speakerSeatId: entityIdSchema.optional(),
      spokenText: z.string().min(1).max(20_000),
      stageDirection: z.string().max(4_000).optional(),
      emotion: z.string().max(120).optional(),
    }).strict().superRefine((message, context) => {
      if (message.role === "human" && message.speakerSeatId === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["speakerSeatId"],
          message: "human NPC-panel messages require a speaker seat",
        });
      }
      if (message.role !== "human" && message.speakerSeatId !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["speakerSeatId"],
          message: "only human NPC-panel messages may identify a speaker seat",
        });
      }
    }),
  })
  .strict();

export const audioCuedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("audio.cued"),
    payload: z.object({
      cueId: entityIdSchema,
      asset: roomMediaDescriptorV2Schema,
      loop: z.boolean(),
      volume: z.number().min(0).max(1),
      fadeInMs: z.number().int().nonnegative().max(60_000),
      startOffsetMs: z.number().int().nonnegative().max(24 * 60 * 60 * 1_000),
    }).strict(),
  })
  .strict();

export const audioStoppedEventV2Schema = roomEventV2BaseSchema
  .extend({
    type: z.literal("audio.stopped"),
    payload: z.object({
      cueId: entityIdSchema,
      fadeOutMs: z.number().int().nonnegative().max(60_000),
    }).strict(),
  })
  .strict();

export const tableActionEventV2Schema = roomEventV2BaseSchema.extend({
  type: z.literal("table.action"),
  payload: z.object({
    action: z.union([activityActionSchema, checkTableActionSchema, inventoryActionSchema, storyActionSchema]),
    updateMode: stageUpdateModeV2Schema.optional(), expectedStageRevision,
  }).strict().refine(({ action, updateMode, expectedStageRevision: revision }) =>
    updateMode ? action.kind === "activity.location.publish" && revision !== undefined : revision === undefined,
  "只有当前画布地点支持舞台描述更新"),
}).strict();

export const roomEventV2Schema = z.discriminatedUnion("type", [
  tableOpenedEventV2Schema,
  tableMemberJoinedEventV2Schema,
  tableMemberUpdatedEventV2Schema,
  tableSeatAiAssignedEventV2Schema,
  tableActionEventV2Schema,
  chatMessageEventV2Schema,
  systemNoticeEventV2Schema,
  diceResultEventV2Schema,
  characterUpdatedEventV2Schema,
  tableSeatUpdatedEventV2Schema,
  tableSeatRemovedEventV2Schema,
  tableSeatClaimedEventV2Schema,
  tableSeatReleasedEventV2Schema,
  tableSeatCharacterAssignedEventV2Schema,
  tableSeatImageUpdatedEventV2Schema,
  checkRequestedEventV2Schema,
  checkAuthorizedEventV2Schema,
  checkClosedEventV2Schema,
  checkOutcomeDescribedEventV2Schema,
  clueClaimedEventV2Schema,
  clueUnclaimedEventV2Schema,
  moduleSwitchedEventV2Schema,
  moduleUnmountedEventV2Schema,
  roomSettingsUpdatedEventV2Schema,
  entityUpsertedEventV2Schema,
  sceneFocusedEventV2Schema,
  artifactUpsertedEventV2Schema,
  boardCreatedEventV2Schema,
  boardUpdatedEventV2Schema,
  boardActivatedEventV2Schema,
  boardItemUpsertedEventV2Schema,
  boardItemRemovedEventV2Schema,
  boardEdgeUpsertedEventV2Schema,
  boardEdgeRemovedEventV2Schema,
  boardFogRevealedEventV2Schema,
  audienceExpandedEventV2Schema,
  npcSessionUpsertedEventV2Schema,
  npcSessionMessageEventV2Schema,
  audioCuedEventV2Schema,
  audioStoppedEventV2Schema,
]).superRefine((event, context) => {
  // 实时帧和历史分页共用这层校验，防止外层公开、内层私密的混合信封。
  if (event.type === "system.notice" && event.payload.pregenSecret
    && (event.audience.kind !== "seats" || event.audience.seatIds.length !== 1
      || event.audience.seatIds[0] !== event.payload.pregenSecret.claimantSeatId)) {
    context.addIssue({ code: "custom", path: ["audience"], message: "预设秘密只能交给认领者本人" });
  }
  if (event.type === "artifact.upserted" && event.payload.artifact.targetSeatIds
    && !matchesDeliverySeats(event.audience, event.payload.artifact.targetSeatIds)) {
    context.addIssue({ code: "custom", path: ["audience"], message: "私发事件和资料的收件人必须一致" });
  }
});

export const roomEventTypeV2Schema = z.enum([
  "table.opened",
  "table.member.joined",
  "table.member.updated",
  "table.seat.ai.assigned",
  "table.action",
  "chat.message",
  "system.notice",
  "dice.result",
  "character.updated",
  "table.seat.updated",
  "table.seat.removed",
  "table.seat.claimed",
  "table.seat.released",
  "table.seat.character.assigned",
  "table.seat.image.updated",
  "check.requested",
  "check.authorized",
  "check.closed",
  "check.outcome.described",
  "clue.claimed",
  "clue.unclaimed",
  "module.switched",
  "module.unmounted",
  "room.settings.updated",
  "entity.upserted",
  "scene.focused",
  "artifact.upserted",
  "board.created",
  "board.updated",
  "board.activated",
  "board.item.upserted",
  "board.item.removed",
  "board.edge.upserted",
  "board.edge.removed",
  "board.fog.revealed",
  "audience.expanded",
  "npc.session.upserted",
  "npc.session.message",
  "audio.cued",
  "audio.stopped",
]);

/**
 * Commands deliberately carry a data-only event proposal. The host inserts
 * identity, sequence, event ID and time, then validates the resulting event
 * with roomEventV2Schema before it can reach persistence or peers.
 */
export const submitRoomEventCommandV2Schema = z
  .object({
    protocolVersion: z.literal(2),
    roomId: roomIdSchema,
    commandId: commandIdV2Schema,
    sender: seatV2Schema,
    sentAt: isoDateTimeSchema,
    type: z.literal("event.submit"),
    proposal: z.object({
      type: roomEventTypeV2Schema,
      audience: audienceV2Schema,
      perceivedAt: z.string().trim().min(1).max(500).optional(),
      adjudicationId: z.string().uuid().optional(),
      heardBy: z.array(z.string().min(1).max(120)).min(1).max(8).optional(),
      hearingBasis: z.object({ eventId: z.string().uuid(), quote: z.string().trim().min(1).max(4_000) }).strict().optional(),
      payload: z.unknown(),
    }).strict(),
  })
  .strict();

export const rollDiceCommandV2Schema = z
  .object({
    protocolVersion: z.literal(2),
    roomId: roomIdSchema,
    commandId: commandIdV2Schema,
    sender: seatV2Schema,
    sentAt: isoDateTimeSchema,
    type: z.literal("dice.roll"),
    audience: audienceV2Schema,
    payload: z.object({
      expression: z.string().min(1).max(64),
      chargenMeta: chargenRollMetaV2Schema.optional(),
      reason: z.string().max(500),
      bonusDice: z.number().int().min(0).max(2),
      penaltyDice: z.number().int().min(0).max(2),
      target: z.number().int().min(1).max(100).optional(),
      requiredDifficulty: z.enum(["regular", "hard", "extreme"]).optional(),
      checkRequestId: entityIdSchema.optional(),
      tableCheckId: entityIdSchema.optional(),
      npcAuthorizationId: entityIdSchema.optional(),
    }).strict().superRefine((payload, context) => {
      if (payload.bonusDice > 0 && payload.penaltyDice > 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["penaltyDice"],
          message: "bonusDice and penaltyDice cannot both be positive",
        });
      }
      if (payload.requiredDifficulty !== undefined && payload.target === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["requiredDifficulty"],
          message: "requiredDifficulty requires a target",
        });
      }
      if (payload.checkRequestId !== undefined && (payload.target === undefined || payload.requiredDifficulty === undefined)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["checkRequestId"],
          message: "checkRequestId requires target and requiredDifficulty",
        });
      }
    }),
  })
  .strict();

export const roomCommandV2Schema = z.discriminatedUnion("type", [
  submitRoomEventCommandV2Schema,
  rollDiceCommandV2Schema,
]);

export const fullRoomEventViewV2Schema = z
  .object({
    view: z.literal("full"),
    event: roomEventV2Schema,
  })
  .strict();

/**
 * A redacted view preserves event identity, time and ordering while omitting
 * audience membership and payload. Investigation completion
 * exposes only the already-public activity ID so absent replicas can advance.
 */
export const redactedRoomEventViewV2Schema = z
  .object({
    view: z.literal("redacted"),
    protocolVersion: z.literal(2),
    roomId: roomIdSchema,
    eventId: eventIdV2Schema,
    sequence: z.number().int().positive(),
    occurredAt: isoDateTimeSchema,
    investigationRevealed: investigationCompletionSchema.optional(),
  })
  .strict();

export const roomEventViewV2Schema = z.discriminatedUnion("view", [
  fullRoomEventViewV2Schema,
  redactedRoomEventViewV2Schema,
]);

export type AudienceV2 = z.infer<typeof audienceV2Schema>;
export type SeatV2 = z.infer<typeof seatV2Schema>;
export type RoomInvitationPayloadV2 = z.infer<typeof roomInvitationPayloadV2Schema>;
export type InvitationPayloadV2 = RoomInvitationPayloadV2;
export type RoomInvitePayloadV2 = RoomInvitationPayloadV2;
export type AssetDescriptorV1 = z.infer<typeof assetDescriptorV1Schema>;
export type RoomArtifactV2 = z.infer<typeof roomArtifactV2Schema>;
export type RoomEntityV2 = z.infer<typeof roomEntityV2Schema>;
export type BoardPointV1 = z.infer<typeof boardPointV1Schema>;
export type BoardSizeV1 = z.infer<typeof boardSizeV1Schema>;
export type BoardItemReferenceV1 = z.infer<typeof boardItemReferenceV1Schema>;
export type BoardItemV1 = z.infer<typeof boardItemV1Schema>;
export type BoardEdgeV1 = z.infer<typeof boardEdgeV1Schema>;
export type FogRevealRegionV1 = z.infer<typeof fogRevealRegionV1Schema>;
export type FogMaskV1 = z.infer<typeof fogMaskV1Schema>;
export type BoardV1 = z.infer<typeof boardV1Schema>;
export type NpcInteractionSessionV1 = z.infer<typeof npcInteractionSessionV1Schema>;
export type AudienceTargetV2 = z.infer<typeof audienceTargetV2Schema>;
export type RoomEventV2 = z.infer<typeof roomEventV2Schema>;
export type RoomEventTypeV2 = RoomEventV2["type"];
export type RoomEventViewV2 = z.infer<typeof roomEventViewV2Schema>;
export type RoomEventViewKindV2 = RoomEventViewV2["view"];
export type FullRoomEventViewV2 = z.infer<typeof fullRoomEventViewV2Schema>;
export type RedactedRoomEventViewV2 = z.infer<typeof redactedRoomEventViewV2Schema>;
export type RoomCommandV2 = z.infer<typeof roomCommandV2Schema>;

type SequencedV2Fields = "protocolVersion" | "roomId" | "eventId" | "sequence" | "occurredAt";
export type RoomEventDraftV2 = RoomEventV2 extends infer Event
  ? Event extends RoomEventV2
    ? Omit<Event, SequencedV2Fields> & { readonly roomId?: string }
    : never
  : never;
export type RoomEventProposalV2 = RoomEventV2 extends infer Event
  ? Event extends RoomEventV2
    ? Pick<Event, "type" | "audience" | "perceivedAt" | "heardBy" | "hearingBasis" | "adjudicationId"> & {
        payload: Event extends { type: "table.action" } ? z.input<typeof tableActionEventV2Schema>["payload"]
          : Event extends { type: "check.requested" } ? z.input<typeof checkRequestedEventV2Schema>["payload"]
          : Event["payload"];
      }
    : never
  : never;

export type AudienceMemberV2 = Readonly<Pick<SeatV2, "seatId" | "role" | "gameRole"> & { controller?: "human" | "ai" }>;

// 旧版房主用认领事件 ID 作为系统通知的命令 ID，旧档也必须在 KP 快捷放行前拦截。
export function isPregenSecretNoticeV2(event: RoomEventV2): boolean {
  return event.type === "system.notice" && (event.payload.pregenSecret !== undefined
    || (event.sender.role === "host" && event.sender.seatId === "system:table"
      && event.causedByCommandId !== undefined && event.audience.kind === "seats"));
}

// 公开认领记录只提供身份，同一原文秘密单独交付；房主使用 claimEventId 幂等提交。
export function createPregenSecretNoticeV2(claim: RoomEventV2, secretHook: string): RoomEventProposalV2 {
  if (claim.type !== "chat.message" || !claim.payload.pregenClaim) throw new Error("缺少预设卡认领记录");
  const claimantSeatId = claim.sender.seatId;
  return {
    type: "system.notice", audience: { kind: "seats", seatIds: [claimantSeatId] },
    payload: { level: "info", message: secretHook,
      pregenSecret: { kind: "claimer_only", claimEventId: claim.eventId, claimantSeatId } },
  };
}

// 同源私发与公开各用新编号和第 1 版。只接收本次确认的文案、附件，绝不复制旧稿。
export function createClueDeliveryV2(input: {
  artifactId: string; sourceEntityId?: string; kind: "clue" | "handout"; title: string; body: string;
  targetSeatIds?: readonly string[]; attachments?: readonly AssetDescriptorV1[];
}): RoomEventProposalV2 {
  const targets = input.targetSeatIds === undefined ? undefined : deliverySeatsV2Schema.parse(input.targetSeatIds);
  const audience: AudienceV2 = targets ? { kind: "seats", seatIds: targets } : { kind: "room" };
  const artifact = roomArtifactV2Schema.parse({
    schemaVersion: 2, artifactId: input.artifactId, revision: 1, kind: input.kind, title: input.title,
    description: "", body: input.body, attachments: input.attachments ?? [], locked: true, archived: false,
    ...(input.sourceEntityId !== undefined ? { sourceEntityId: input.sourceEntityId } : {}),
    ...(targets ? { targetSeatIds: targets } : {}), audience, extensions: {},
  });
  return { type: "artifact.upserted", audience, payload: { artifact } };
}

// 登退场沿用已发布的 NPC 资料与画像，不需要重新输入介绍，也不读取 KP 蓝图。
export function createStagePresenceV2(entity: RoomEntityV2, sceneEntityId: string, present: boolean): RoomEventProposalV2 {
  if (entity.kind !== "npc" || entity.audience.kind !== "room") throw new Error("请选择已公开的人物");
  return { type: "entity.upserted", audience: { kind: "room" },
    payload: { entity: { ...entity, revision: entity.revision + 1 }, stagePresence: { sceneEntityId, present } } };
}

/** A durable marker, including legacy A notes. Malformed markers remain private. */
export const HUMAN_KEEPER_WORKBENCH_KEY_V2 = "coc-room.scene-judgment";
export function isHumanKeeperWorkbenchArtifactV2(artifact: Pick<RoomArtifactV2, "extensions">): boolean {
  return Object.prototype.hasOwnProperty.call(artifact.extensions, HUMAN_KEEPER_WORKBENCH_KEY_V2);
}
export function isHumanKeeperV2(member: AudienceMemberV2): boolean {
  return isKeeperV2(member) && member.controller !== "ai" && !member.seatId.startsWith("ai:");
}

/** Explicit demotion takes precedence over legacy host defaults. */
export function isKeeperV2(member: Pick<SeatV2, "role" | "gameRole">): boolean {
  return member.gameRole === undefined ? member.role === "host" : member.gameRole === "keeper";
}

/** Returns true when the seat is entitled to receive the audience payload. */
export function isAudienceMemberV2(
  candidateAudience: AudienceV2,
  member: AudienceMemberV2,
): boolean {
  const audience = audienceV2Schema.parse(candidateAudience);
  if (isKeeperV2(member)) return true;
  if (audience.kind === "room") return true;
  return audience.kind === "seats" && audience.seatIds.includes(member.seatId);
}

/** Alias that reads naturally at call sites handling seats. */
export const isSeatInAudienceV2 = isAudienceMemberV2;

/**
 * Whether every non-host recipient of `candidateSubset` is also a recipient
 * of `candidateContainer`. Hosts are implicit in both values.
 */
export function isAudienceSubsetV2(
  candidateSubset: AudienceV2,
  candidateContainer: AudienceV2,
): boolean {
  const subset = audienceV2Schema.parse(candidateSubset);
  const container = audienceV2Schema.parse(candidateContainer);
  if (subset.kind === "host") return true;
  if (container.kind === "room") return true;
  if (subset.kind === "room" || container.kind === "host") return false;
  const containerSeats = new Set(container.seatIds);
  return subset.seatIds.every((seatId) => containerSeats.has(seatId));
}

/** Event-level redaction cannot safely hide nested board members individually. */
export function isSameAudienceV2(left: AudienceV2, right: AudienceV2): boolean {
  return isAudienceSubsetV2(left, right) && isAudienceSubsetV2(right, left);
}

export function isAudienceExpansionV2(current: AudienceV2, next: AudienceV2): boolean {
  return isAudienceSubsetV2(current, next);
}

/** Validates and returns a monotonic audience expansion. */
export function expandAudienceV2(current: AudienceV2, next: AudienceV2): AudienceV2 {
  const parsedCurrent = audienceV2Schema.parse(current);
  const parsedNext = audienceV2Schema.parse(next);
  if (!isAudienceExpansionV2(parsedCurrent, parsedNext)) {
    throw new Error("audience updates may only expand visibility");
  }
  return parsedNext;
}

/** Projects one authoritative event into a payload-bearing or redacted view. */
export function projectRoomEventV2(
  candidateEvent: RoomEventV2,
  member: AudienceMemberV2,
  effectiveAudience?: AudienceV2,
): RoomEventViewV2 {
  const event = roomEventV2Schema.parse(candidateEvent);
  const privateReveal = event.type === "table.action" && event.payload.action.kind === "activity.investigation.reveal"
    && event.payload.action.audience === "present_only" ? event.payload.action : undefined;
  if (privateReveal && event.audience.kind === "room") throw new Error("在场调查揭示必须指定席位范围");
  // 专属通知与定向发行的接收范围在提交时冻结，外部传入的扩权值也无效。
  const secret = isPregenSecretNoticeV2(event);
  const targeted = event.type === "artifact.upserted" && event.payload.artifact.targetSeatIds !== undefined;
  const audience = secret || targeted || privateReveal || effectiveAudience === undefined
    ? event.audience
    : expandAudienceV2(event.audience, effectiveAudience);
  const humanWorkbench = event.type === "artifact.upserted" && isHumanKeeperWorkbenchArtifactV2(event.payload.artifact);
  // KP 可读普通私发线索，但不能凭身份获得认领者的秘密通知。
  const visible = secret
    ? audience.kind === "seats" && audience.seatIds.length === 1 && audience.seatIds[0] === member.seatId
    : isAudienceMemberV2(audience, member);
  if (visible && (!humanWorkbench || isHumanKeeperV2(member))) {
    return fullRoomEventViewV2Schema.parse({ view: "full", event });
  }
  return redactedRoomEventViewV2Schema.parse({
    view: "redacted",
    protocolVersion: 2,
    roomId: event.roomId,
    eventId: event.eventId,
    sequence: event.sequence,
    occurredAt: event.occurredAt,
    ...(privateReveal ? { investigationRevealed: { activityId: privateReveal.activityId } } : {}),
  });
}

export const toRoomEventViewV2 = projectRoomEventV2;

/** 只从本次事件推导聊天展示，不让后续名片修订继承上次的登场意图。 */
export function stagePresentationV2(event: RoomEventV2 | RoomEventProposalV2): StagePresentationV2 | undefined {
  if (event.type !== "entity.upserted") return undefined;
  const { presentation, stagePresence } = event.payload;
  return presentation ?? (stagePresence && "inScene" in stagePresence ? (stagePresence.inScene ? "banner" : "silent") : undefined);
}

export function requiresStageV231(event: RoomEventV2 | RoomEventProposalV2): boolean {
  switch (event.type) {
    case "scene.focused": return event.payload.stageContents !== undefined;
    case "entity.upserted": return !!(event.payload.presentation || event.payload.updateMode || event.payload.expectedStageRevision !== undefined);
    case "table.action": return !!event.payload.updateMode;
    default: return false;
  }
}

/** These changes cannot be projected without changing the older peer's world. */
export function slice1CompatibilityReasonV2(event: RoomEventV2 | RoomEventProposalV2): string | undefined {
  switch (event.type) {
    // 旧端无法执行这些授权和状态约束，禁止将其降级为普通通知或可扩权资料。
    case "system.notice":
      if (event.payload.pregenSecret || event.payload.pregenRelease) return "预设卡专属通知";
      break;
    case "artifact.upserted":
      if (event.payload.artifact.targetSeatIds) return "定向发放资料";
      break;
    case "entity.upserted":
      if (event.payload.stagePresence) return "人物登场和退场";
      break;
    case "table.seat.removed": return "移除座位";
    case "module.unmounted": return "卸下模组";
    case "table.member.joined":
      if (event.payload.preferredTableSeatId !== undefined || event.payload.createNewSeat !== undefined) return "预留座位分配";
      break;
    case "room.settings.updated":
      if (event.payload.characterBriefing?.allowFullSetRerolls !== undefined) return "整组属性重掷房规";
      break;
    case "dice.result":
      if (event.payload.chargenMeta !== undefined) return "车卡骰组记录";
      break;
  }
  return undefined;
}

/** Lossless transport metadata for strict 4f9cacb readers. It never contains a card or an audience. */
export const LEGACY_CHARGEN_VIEW_EXTENSION = "coc-room.chargen.legacy-view";
const legacyChargenBindingSchema = z.object({ skillId: entityIdSchema.optional(), weaponInstanceId: entityIdSchema.optional() }).strict();
const legacyChargenViewMetadataSchema = z.object({
  version: z.literal(1),
  eventId: eventIdV2Schema,
  eventType: roomEventTypeV2Schema,
  characterEffect: characterCheckEffectSchema.optional(),
  chargenMeta: chargenRollMetaV2Schema.optional(),
  conditions: z.object(characterWriteConditions).strict().optional(),
  // 旧端隐藏关联字段，新端按原请求恢复，不改变参与者的技能绑定格式。
  binding: legacyChargenBindingSchema.extend(checkCorrelationFields).optional(),
  publicModule: publicModuleFields.optional(),
  pregenClaim: modulePregenClaimV2Schema.optional(),
  participants: z.array(z.object({
    index: z.number().int().min(0).max(6), seatId: z.string().min(1).max(160), characterId: z.string().min(1).max(160),
    binding: legacyChargenBindingSchema,
  }).strict()).max(7).optional(),
  briefing: z.object({
    moduleRevision: z.number().int().positive().optional(),
    enforceLimits: z.boolean().optional(),
    allowAttributeRerolls: z.number().int().min(-1).max(10).optional(),
    allowAttributeSwap: z.boolean().optional(),
  }).strict().optional(),
  compound: z.object({
    expression: z.string().min(1).max(1_024),
    terms: z.array(z.object({ count: z.number().int().min(1).max(100), sides: z.number().int().min(2).max(1_000),
      rolls: z.array(z.number().int().positive().max(1_000)).min(1).max(100),
    }).strict()).min(2).max(100),
  }).strict().optional(),
}).strict().superRefine((value, context) => {
  const fields = Object.keys(value).filter(key => !["version", "eventId", "eventType"].includes(key));
  const allowed = value.eventType === "dice.result" ? ["characterEffect", "compound", "chargenMeta"]
    : value.eventType === "character.updated" || value.eventType === "table.seat.character.assigned" ? ["conditions"]
      : value.eventType === "check.requested" || value.eventType === "check.authorized" ? ["binding"]
        : value.eventType === "table.action" ? ["participants"]
          : value.eventType === "room.settings.updated" ? ["briefing"]
            : value.eventType === "module.switched" ? ["publicModule"]
              : value.eventType === "chat.message" ? ["pregenClaim"] : [];
  if (fields.length === 0 || fields.some(field => !allowed.includes(field))) context.addIssue({ code: z.ZodIssueCode.custom, message: "legacy chargen metadata does not match its event type" });
  if (value.participants && new Set(value.participants.map(item => item.index)).size !== value.participants.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["participants"], message: "duplicate legacy participant index" });
  const maxBytes = value.publicModule ? 4 * 1024 * 1024 : 32_768;
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > maxBytes) context.addIssue({ code: z.ZodIssueCode.custom, message: "legacy chargen metadata exceeds its byte limit" });
});

/** Restore only explicitly typed chargen fields, bound to this exact event. */
export function normalizeLegacyChargenViewV2(candidate: RoomEventViewV2): RoomEventViewV2 {
  const view = roomEventViewV2Schema.parse(candidate);
  if (view.view !== "full") return view;
  if (view.event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION] === undefined) return view;
  const metadata = legacyChargenViewMetadataSchema.safeParse(view.event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION]);
  if (!metadata.success || metadata.data.eventId !== view.event.eventId || metadata.data.eventType !== view.event.type) return view;
  const data = metadata.data;
  const event = view.event;
  switch (event.type) {
    case "module.switched":
      Object.assign(event.payload, data.publicModule);
      break;
    case "chat.message":
      if (data.pregenClaim) event.payload.pregenClaim = data.pregenClaim;
      break;
    case "dice.result":
      if (data.characterEffect) event.payload.characterEffect = data.characterEffect;
      if (data.chargenMeta) event.payload.chargenMeta = data.chargenMeta;
      if (data.compound && event.payload.result.kind === "standard") {
        event.payload.result = { ...event.payload.result, expression: data.compound.expression, terms: data.compound.terms };
      }
      break;
    case "character.updated":
    case "table.seat.character.assigned":
      Object.assign(event.payload, data.conditions);
      break;
    case "check.requested":
    case "check.authorized":
      Object.assign(event.payload, data.binding);
      break;
    case "table.action":
      if (event.payload.action.kind === "checkTable.create" && data.participants) {
        const participants = event.payload.action.participants;
        for (const item of data.participants) {
          const participant = participants[item.index];
          if (!participant || participant.seatId !== item.seatId || participant.characterId !== item.characterId) throw new Error("legacy participant binding does not match its event");
          Object.assign(participant, item.binding);
        }
      }
      break;
    case "room.settings.updated":
      if (event.payload.characterBriefing && data.briefing) Object.assign(event.payload.characterBriefing, data.briefing);
      break;
  }
  delete event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION];
  return roomEventViewV2Schema.parse({ view: "full", event });
}

/** Project new optional fields into the extension map accepted by strict old seats. */
export function encodeLegacyChargenViewV2(candidate: RoomEventViewV2): RoomEventViewV2 {
  const view = normalizeLegacyChargenViewV2(candidate);
  if (view.view !== "full") return view;
  const event = view.event;
  const data: z.infer<typeof legacyChargenViewMetadataSchema> = { version: 1, eventId: event.eventId, eventType: event.type };
  switch (event.type) {
    case "module.switched": {
      const { moduleId, revision, title, ...extra } = event.payload;
      if (Object.keys(extra).length) data.publicModule = extra;
      event.payload = { moduleId, revision, title };
      break;
    }
    case "chat.message":
      if (event.payload.pregenClaim) {
        data.pregenClaim = event.payload.pregenClaim;
        delete event.payload.pregenClaim;
      }
      break;
    case "dice.result": {
      const { characterEffect, chargenMeta } = event.payload;
      if (chargenMeta) { data.chargenMeta = chargenMeta; delete event.payload.chargenMeta; }
      if (characterEffect) { data.characterEffect = characterEffect; delete event.payload.characterEffect; }
      const result = event.payload.result;
      if (result.kind === "standard" && result.terms) {
        data.compound = { expression: result.expression, terms: result.terms };
        const { terms: _terms, ...legacy } = result;
        const modifier = result.modifier === 0 ? "" : result.modifier > 0 ? `+${result.modifier}` : String(result.modifier);
        // Preserve every sampled die and total. Old readers show an aggregate
        // die size; upgraded readers recover the original groups exactly.
        event.payload.result = { ...legacy, expression: `${result.count}d${result.sides}${modifier}` };
      }
      break;
    }
    case "character.updated":
    case "table.seat.character.assigned": {
      const { expectedCharacterId, expectedCharacterRevision, expectedSeatEpoch } = event.payload;
      if (expectedCharacterId !== undefined || expectedCharacterRevision !== undefined || expectedSeatEpoch !== undefined) {
        data.conditions = { ...(expectedCharacterId !== undefined ? { expectedCharacterId } : {}), ...(expectedCharacterRevision !== undefined ? { expectedCharacterRevision } : {}), ...(expectedSeatEpoch !== undefined ? { expectedSeatEpoch } : {}) };
        delete event.payload.expectedCharacterId; delete event.payload.expectedCharacterRevision; delete event.payload.expectedSeatEpoch;
      }
      break;
    }
    case "check.requested":
    case "check.authorized": {
      const { skillId, weaponInstanceId, sourceMessageId, actionCorrelationId } = event.payload;
      if (skillId || weaponInstanceId || sourceMessageId || actionCorrelationId) {
        data.binding = { ...(skillId && { skillId }), ...(weaponInstanceId && { weaponInstanceId }),
          ...(sourceMessageId && { sourceMessageId }), ...(actionCorrelationId && { actionCorrelationId }) };
        delete event.payload.sourceMessageId; delete event.payload.actionCorrelationId;
        delete event.payload.skillId; delete event.payload.weaponInstanceId;
      }
      break;
    }
    case "table.action":
      if (event.payload.action.kind === "checkTable.create") {
        const participants: NonNullable<typeof data.participants> = [];
        event.payload.action.participants.forEach((participant, index) => {
          const { skillId, weaponInstanceId } = participant;
          if (skillId === undefined && weaponInstanceId === undefined) return;
          participants.push({ index, seatId: participant.seatId, characterId: participant.characterId,
            binding: { ...(skillId !== undefined ? { skillId } : {}), ...(weaponInstanceId !== undefined ? { weaponInstanceId } : {}) } });
          delete participant.skillId; delete participant.weaponInstanceId;
        });
        if (participants.length > 0) data.participants = participants;
      }
      break;
    case "room.settings.updated": {
      const briefing = event.payload.characterBriefing;
      if (briefing) {
        const { moduleRevision, enforceLimits, allowAttributeRerolls, allowAttributeSwap } = briefing;
        if ([moduleRevision, enforceLimits, allowAttributeRerolls, allowAttributeSwap].some(value => value !== undefined)) {
          data.briefing = { ...(moduleRevision !== undefined ? { moduleRevision } : {}), ...(enforceLimits !== undefined ? { enforceLimits } : {}),
            ...(allowAttributeRerolls !== undefined ? { allowAttributeRerolls } : {}), ...(allowAttributeSwap !== undefined ? { allowAttributeSwap } : {}) };
          delete briefing.moduleRevision; delete briefing.enforceLimits; delete briefing.allowAttributeRerolls; delete briefing.allowAttributeSwap;
        }
      }
      break;
    }
  }
  if (Object.keys(data).length === 3) return view;
  if (event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION] !== undefined) throw new Error("reserved legacy chargen extension already exists");
  event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION] = legacyChargenViewMetadataSchema.parse(data);
  return roomEventViewV2Schema.parse({ view: "full", event });
}
