import {
  coc7CharacterSchema,
  createPublicModuleCatalogV2,
  entityIdSchema,
  normalizeCoc7SkillName,
  pregenCardIdV2,
  writeChargenExtension,
  type AnyModulePackage,
  type ModulePackageV2,
  type RoomEventProposalV2,
  type RoomEventV2,
  type RoomWorldStateV2,
  type SeatV2,
} from "@coc-room/protocol";
import { z } from "zod";
import { convertModuleV2PregenToCharacter, validatePregenCharacterStats } from "../lib/rules/template-characters";

export type PregenClaimEvent = Extract<RoomEventV2, { type: "chat.message" }>;
export type PregenOverrides = { name?: string; gender?: string };

export function roomModuleCatalog(pkg: AnyModulePackage) {
  const catalog = createPublicModuleCatalogV2(pkg);
  // 目录从房主保存的原卡复制完整属性。仅在缺陷卡上附加标记，正常卡沿用旧报文。
  for (const card of catalog.pregenDirectory ?? []) {
    try { validatePregenCharacterStats(card); }
    catch { card.claimable = false; }
  }
  return catalog;
}

// 认领载荷是严格协议。只在这条命令的席位扩展中携带公开选项和换卡保护条件，
// 房主重新校验并白名单复制到认领事件，重启后无需依赖客户端草稿。
const choiceKey = "org.coc-room.pregen-choice.v1";
const choiceSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  gender: z.string().trim().min(1).max(160).optional(),
  tableSeatId: entityIdSchema,
  expectedSeatEpoch: z.number().int().nonnegative(),
  expectedCharacterId: entityIdSchema.nullable(),
  expectedCharacterRevision: z.number().int().nonnegative(),
}).strict();

export function pregenClaimSender(world: RoomWorldStateV2, sender: SeatV2, overrides: PregenOverrides): SeatV2 {
  const seat = [...world.tableSeats.values()].find(row => row.occupantSeatId === sender.seatId);
  if (!seat) throw new Error("请先入座再领取预设卡");
  const choice = choiceSchema.parse({
    name: overrides.name, gender: overrides.gender, tableSeatId: seat.tableSeatId,
    expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0,
    expectedCharacterId: seat.characterId ?? null,
    expectedCharacterRevision: seat.characterId ? world.characterRevisions.get(seat.characterId) ?? 0 : 0,
  });
  return { ...sender, extensions: { ...sender.extensions, [choiceKey]: choice } };
}

// 远端自报的身份、权限和其他扩展均不可信，只接收本次认领允许的字段。
export function authenticatedClaimSender(seat: SeatV2, wire: SeatV2): SeatV2 {
  const choice = choiceSchema.optional().parse(wire.extensions[choiceKey]);
  return choice ? { ...seat, extensions: { ...seat.extensions, [choiceKey]: choice } } : seat;
}

export function preparePregenDelivery(world: RoomWorldStateV2, event: PregenClaimEvent, pkg: ModulePackageV2) {
  const claim = event.payload.pregenClaim;
  const owner = event.sender.seatId;
  const seat = [...world.tableSeats.values()].find(row => row.occupantSeatId === owner);
  const template = pkg.pregenCharacters.find(row => row.id === claim?.pregenId);
  if (!claim || pkg.moduleId !== claim.moduleId || pkg.revision !== claim.moduleRevision || !template) {
    throw new Error("房主缺少该版本的预设卡");
  }
  if (!seat || (seat.gameRole !== undefined && seat.gameRole !== "investigator")) {
    throw new Error("只有已入座的调查员可以领取预设卡");
  }
  const id = pregenCardIdV2(event.eventId);
  const existing = world.latestCharacters.get(id);
  if (existing) {
    // 已换卡或换人时不把旧秘密附到新卡，也不把旧卡重新放回座位。
    if (seat.characterId !== id || existing.ownerPeerId !== owner) throw new Error("预设卡已离开原认领席位");
    return { secretHook: template.secretHook };
  }
  const choice = choiceSchema.optional().parse(event.sender.extensions[choiceKey]);
  const epoch = world.seatEpochs.get(seat.tableSeatId) ?? 0;
  // 旧客户端没有换卡条件，只允许补到认领时仍为空的原座位。
  if (epoch > event.sequence || (choice ? choice.tableSeatId !== seat.tableSeatId : !!seat.characterId)) {
    throw new Error("座位或角色卡已变更，请重新确认认领");
  }

  // 仅转换公开数据，物品只读公开名称和外观。别名归一后若数值冲突，拒绝静默覆盖。
  validatePregenCharacterStats(template);
  const skills = new Map<string, number>();
  for (const [label, value] of Object.entries(template.skills)) {
    const key = normalizeCoc7SkillName(label);
    if (skills.has(key) && skills.get(key) !== value) throw new Error(`预设卡技能数值冲突：${key}`);
    skills.set(key, value);
  }
  const { character } = convertModuleV2PregenToCharacter({
    id: template.id, name: choice?.name ?? template.name, occupation: template.occupation,
    characteristics: template.characteristics, skills: Object.fromEntries(skills),
    initialItemIds: template.initialItemIds, publicBackstory: template.publicBackstory, anchors: [],
  }, {
    moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title,
    sourceTier: world.activeModule?.originTier, ownerPeerId: owner, playerName: event.sender.displayName,
    items: pkg.items.filter(item => template.initialItemIds.includes(item.id))
      .map(({ id, publicName, publicAppearance }) => ({ id, publicName, publicAppearance })),
  });
  const card = choice?.gender ? writeChargenExtension(character, ext => ({
    ...ext, identity: { ...ext.identity, gender: choice.gender },
  })) : character;
  const assignment: RoomEventProposalV2 = {
    type: "table.seat.character.assigned", audience: { kind: "room" },
    payload: {
      tableSeatId: seat.tableSeatId, character: coc7CharacterSchema.parse({ ...card, id, updatedAt: event.occurredAt }),
      expectedSeatEpoch: choice?.expectedSeatEpoch ?? epoch, expectedCharacterId: choice?.expectedCharacterId ?? null,
      expectedCharacterRevision: choice?.expectedCharacterRevision ?? 0,
    },
  };
  return { assignment, secretHook: template.secretHook };
}
