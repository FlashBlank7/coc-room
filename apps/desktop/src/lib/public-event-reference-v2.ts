import { applyActivityAction, chatEventReferenceV2Schema, chatReferenceKindForEventV2, createRoomWorldStateV2, tableActionLabel, type ChatEventReferenceV2, type Coc7Character, type RoomEventV2, type RoomEventViewV2 } from "@coc-room/protocol";

export const ROOM_EVENT_REFERENCE_MIME = "application/x-coc-room-public-event-v2";
export const referenceKindLabels: Record<ChatEventReferenceV2["kind"], string> = {
  dice: "掷骰", check: "检定", character: "角色卡", clue: "线索", scene: "场景", npc: "人物", story: "剧情",
  activity: "活动", status: "状态", board: "画布", audio: "音频", notice: "通知",
};
type PublicCharacter = Pick<Coc7Character, "name" | "playerName" | "occupation" | "age" | "characteristics" | "derived"> & {
  skills: ReadonlyArray<Pick<Coc7Character["skills"][number], "name" | "specialization" | "value">>;
};
type ReferenceContent = { title: string; paragraphs: string[]; fields: Array<{ label: string; value: string }> };
export type PublicEventPresentationV2 = ReferenceContent & (
  | { kind: "character"; character: PublicCharacter }
  | { kind: Exclude<ChatEventReferenceV2["kind"], "character">; character?: never }
);

export function publicReferenceForEvent(event: RoomEventV2): ChatEventReferenceV2 | undefined {
  if (event.audience.kind !== "room") return;
  if (event.type === "entity.upserted" && event.payload.entity.audience.kind !== "room") return;
  if (event.type === "artifact.upserted" && event.payload.artifact.audience.kind !== "room") return;
  if ((event.type === "board.created" || event.type === "board.updated") && event.payload.board.audience.kind !== "room") return;
  return inboxReferenceForEvent(event);
}
export function inboxReferenceForEvent(event: RoomEventV2): ChatEventReferenceV2 | undefined {
  const kind = chatReferenceKindForEventV2(event);
  return kind ? { kind, eventId: event.eventId } : undefined;
}

export function publicReferenceEvents(views: readonly RoomEventViewV2[]): RoomEventV2[] {
  return referenceLog(views, false).events.filter(event=>!!publicReferenceForEvent(event));
}
export function inboxReferenceEvents(views: readonly RoomEventViewV2[]): RoomEventV2[] { return referenceLog(views, true).events.filter(event=>!!inboxReferenceForEvent(event)); }

/** No world/module access: the host's world may contain newer secret revisions.
 * Resolve only allowlisted fields of the exact public event and public history. */
export function resolvePublicEventReference(reference: ChatEventReferenceV2, views: readonly RoomEventViewV2[]): PublicEventPresentationV2 | undefined {
  return resolveReference(reference, views, false);
}
/** Caller must be the host inbox. Full events have already been audience
 * projected by the transport; private summaries never enter public messages. */
export function resolveInboxEventReference(reference: ChatEventReferenceV2, views: readonly RoomEventViewV2[]): PublicEventPresentationV2 | undefined {
  return resolveReference(reference, views, true);
}
function resolveReference(reference: ChatEventReferenceV2, views: readonly RoomEventViewV2[], privateInbox: boolean): PublicEventPresentationV2 | undefined {
  const parsed = chatEventReferenceV2Schema.safeParse(reference);
  if (!parsed.success) return;
  const log = referenceLog(views, privateInbox);
  const event = log.byId.get(reference.eventId);
  if (!event || (privateInbox ? inboxReferenceForEvent(event) : publicReferenceForEvent(event))?.kind !== reference.kind) return;
  const content: ReferenceContent = { title: referenceKindLabels[reference.kind], paragraphs: [], fields: [] };
  const text = (...values: Array<string | undefined>) => { content.paragraphs.push(...values.filter((value): value is string => !!value)); };
  const field = (label: string, value: string | number | undefined) => { if (value !== undefined && value !== "") content.fields.push({ label, value: String(value) }); };
  switch (event.type) {
    case "character.updated": case "table.seat.character.assigned": {
      const card = event.payload.character;
      if (!card) { content.title = "从座位取下角色卡"; break; }
      const character: PublicCharacter = { name: card.name, playerName: card.playerName, occupation: card.occupation, age: card.age,
        characteristics: { ...card.characteristics }, derived: { ...card.derived },
        skills: card.skills.map(({ name, specialization, value }) => ({ name, specialization, value })) };
      return { ...content, kind: "character", title: card.name, character };
    }
    case "dice.result": {
      const result = event.payload.result;
      content.title = `${event.sender.displayName} · ${result.total}`;
      text(event.payload.reason); field("骰式", result.expression); field("掷骰结果", result.total);
      if (result.kind === "percentile") {
        field("奖励骰 / 惩罚骰", `${result.bonusDice} / ${result.penaltyDice}`);
        field("候选骰", result.candidates.join("、"));
        if (result.check) {
          field("目标值", result.check.target); field("难度", difficulty(result.check.requiredDifficulty));
          field("结果", `${outcome(result.check.outcome)} · ${result.check.success ? "通过" : "未通过"}`);
        }
      } else field("各骰", result.rolls.join("、"));
      break;
    }
    case "check.requested":
      content.title = `${event.payload.characterName} · ${event.payload.skillName || "行动裁定"}`;
      text(event.payload.goal ?? event.payload.reason, event.payload.approach); field("建议技能", event.payload.suggestedSkillName ?? event.payload.skillName);
      field("目标物品", event.payload.targetItemName);
      field("建议目标值", event.payload.proposedTarget); field("建议难度", event.payload.suggestedDifficulty && difficulty(event.payload.suggestedDifficulty)); break;
    case "check.authorized":
      content.title = `KP 批准 · ${event.payload.skillName ?? "检定"}`; text(event.payload.note);
      field("目标值", event.payload.target); field("难度", difficulty(event.payload.requiredDifficulty)); field("奖励骰 / 惩罚骰", `${event.payload.bonusDice} / ${event.payload.penaltyDice}`); break;
    case "check.closed": content.title = "检定结束"; text(event.payload.note); field("处理", {"no-roll":"无需掷骰",declined:"不可行",cancelled:"已撤回"}[event.payload.outcome]); break;
    case "check.outcome.described": content.title = "检定叙述结果"; text(event.payload.text); break;
    case "entity.upserted": content.title = event.payload.entity.name; text(event.payload.entity.description); break;
    case "artifact.upserted": content.title = event.payload.artifact.title; text(event.payload.artifact.description, event.payload.artifact.body); break;
    case "scene.focused": {
      const source = latestBefore(log.sources.get(event.payload.sceneEntityId), event.sequence);
      if (source?.type === "entity.upserted") { content.title = source.payload.entity.name; text(source.payload.entity.description); }
      else if (source?.type === "table.action" && source.payload.action.kind === "activity.location.publish") { content.title = source.payload.action.name; text(source.payload.action.text); }
      else text("KP 已切换到这个公开场景。场景正文尚未载入。");
      break;
    }
    case "table.action": {
      const action = event.payload.action;
      const itemName = (itemId: string) => {
        const source = latestBefore(log.inventoryItems.get(itemId), event.sequence);
        if (source?.type === "table.action" && source.payload.action.kind === "inventory.item.publish") return source.payload.action.name;
      };
      switch (action.kind) {
        case "checkTable.create":
          content.title = action.skill; text(action.reason);
          for (const participant of action.participants) field(participant.characterName, `目标 ${participant.target} · ${difficulty(participant.difficulty)} · 奖励 ${participant.bonusDice} / 惩罚 ${participant.penaltyDice}`);
          for (const roll of log.tableRolls.get(action.id) ?? []) if (roll.type === "dice.result") field(roll.sender.displayName, `${roll.payload.result.total}${roll.payload.result.kind === "percentile" && roll.payload.result.check ? ` · ${outcome(roll.payload.result.check.outcome)}` : ""}`);
          break;
        case "story.clue.publish": content.title = action.title; text(action.body); break;
        case "story.clue.give": {
          const source = latestBefore(log.sources.get(action.artifactId), event.sequence);
          content.title = source?.type === "artifact.upserted" ? source.payload.artifact.title : source?.type === "table.action" && source.payload.action.kind === "story.clue.publish" ? source.payload.action.title : "分享线索";
          text(source?.type === "artifact.upserted" ? source.payload.artifact.body : source?.type === "table.action" && source.payload.action.kind === "story.clue.publish" ? source.payload.action.body : "这条公开线索被分享给了其他调查员。");
          break;
        }
        case "story.incident": content.title = "突发事件"; text(action.text); break;
        case "story.ending": content.title = action.title; text(action.text); break;
        case "activity.investigation.reveal": content.title = "调查发现"; text(action.text); break;
        case "activity.location.publish": {
          content.title = action.name;
          text(action.text);
          const connected = (action.connectedLocationIds ?? []).map((id) => {
            const source = latestBefore(log.sources.get(id), event.sequence);
            const targetName = source?.type === "table.action" && source.payload.action.kind === "activity.location.publish"
              ? source.payload.action.name
              : source?.type === "entity.upserted" && source.payload.entity.kind === "location"
                ? source.payload.entity.name
                : "已公开地点";
            return `${action.name} ↔ ${targetName}`;
          });
          if (connected.length) field("已自动连线", connected.join("；"));
          break;
        }
        case "activity.location.edge.add":
        case "activity.location.edge.remove": {
          const edge = log.locationEdgeDetails.get(event.eventId);
          content.title = edge ? `${tableActionLabel(action)} · ${edge.endpoints}` : tableActionLabel(action);
          field("地点", edge?.endpoints);
          text(edge?.label);
          break;
        }
        case "inventory.item.publish": content.title = tableActionLabel(action); text(action.description); break;
        case "inventory.item.pickup":
        case "inventory.handoff.offer": content.title = tableActionLabel(action); field("物品", itemName(action.itemId)); break;
        case "inventory.handoff.respond":
        case "inventory.handoff.intercept": {
          content.title = tableActionLabel(action);
          const offer = latestBefore(log.handoffOffers.get(action.handoffId), event.sequence);
          if (offer?.type === "table.action" && offer.payload.action.kind === "inventory.handoff.offer") field("物品", itemName(offer.payload.action.itemId));
          if (action.kind === "inventory.handoff.intercept") text(action.note);
          break;
        }
        case "activity.entry.open": case "activity.investigation.open": content.title = tableActionLabel(action); field("参与座位数", action.tableSeatIds.length); break;
        case "activity.entry.ready": case "activity.investigation.ready": content.title = tableActionLabel(action); field("操作人", event.sender.displayName); break;
        case "activity.entry.selection.open": case "activity.entry.start": case "activity.entry.cancel": case "activity.investigation.start": case "activity.investigation.cancel": content.title = tableActionLabel(action); break;
        case "activity.entry.choose": content.title = tableActionLabel(action); field("操作人", event.sender.displayName); break;
        case "activity.location.move": case "activity.character.move": content.title = tableActionLabel(action); field("位置", `${action.position.x}, ${action.position.y}`); break;
        case "activity.canvas.stroke.add": content.title = tableActionLabel(action); field("笔迹点数", action.points.length); field("线宽", action.width); break;
        case "activity.canvas.stroke.remove": case "activity.canvas.clear": content.title = tableActionLabel(action); break;
        case "activity.day.set": content.title = tableActionLabel(action); field("天数", action.day); break;
        case "checkTable.ready": case "checkTable.cancel": content.title = tableActionLabel(action); break;
        case "checkTable.choose": content.title = tableActionLabel(action); field("选择顺序", action.position); break;
        case "checkTable.advance": content.title = tableActionLabel(action); field("参与者数", action.lottery.length); break;
        case "checkTable.skip": content.title = "跳过检定"; text(action.note); break;
        case "checkTable.configure": content.title = tableActionLabel(action); field("队列上限", action.queueLimit); field("玩家自主检定", action.autonomousChecks ? "开启" : "关闭"); break;
        case "story.viewpoint": content.title = tableActionLabel(action); field("移动的调查员人数", action.tableSeatIds.length); break;
        case "story.npc.place": content.title = tableActionLabel(action); text(action.locationId ? "人物已放置到地点。" : "人物离开原地点。"); break;
        case "story.npcRoll.authorize": content.title = tableActionLabel(action); field("技能", action.skill); field("目标", action.target); break;
        default: assertNever(action);
      }
      break;
    }
    case "table.seat.updated": content.title = "设置座位"; text(event.payload.name); break;
    case "table.seat.claimed": content.title = "入座"; text(`${event.sender.displayName} 已入座。`); break;
    case "table.seat.removed": content.title = "移除桌上座位"; field("座位", event.payload.tableSeatId); break;
    case "table.seat.released": content.title = "离开座位"; text(`${event.sender.displayName} 已离座。`); break;
    case "table.seat.image.updated": content.title = event.payload.slot === "avatar" ? "更新座位头像" : "更新座位封面"; text(event.payload.asset ? "已更新共享座位图片。" : "已移除共享座位图片。"); break;
    case "clue.claimed": case "clue.unclaimed": content.title = event.type === "clue.claimed" ? "标记线索重点" : "取消线索重点"; text(event.payload.characterName); break;
    case "module.switched": content.title = "更换模组"; text(event.payload.title); field("版本", event.payload.revision); break;
    case "module.unmounted": content.title = "卸下模组"; text(event.payload.reason); break;
    case "room.settings.updated": content.title = "房间设置更新"; text(event.payload.characterBriefing?.text); field("新内容默认可见性", event.payload.defaultVisibility === "public" ? "公开" : "私密"); break;
    case "board.created": case "board.updated": content.title = event.payload.board.name; field("标记数", event.payload.board.items.length); field("关系线数", event.payload.board.edges.length); break;
    case "board.activated": content.title = "切换当前画面"; break;
    case "board.item.upserted": content.title = "放置或移动画面标记"; text(event.payload.item.label); field("位置",`${event.payload.item.position.x}, ${event.payload.item.position.y}`); break;
    case "board.item.removed": content.title = "移除画面标记"; break;
    case "board.edge.upserted": content.title = "添加或调整关系线"; text(event.payload.edge.label); break;
    case "board.edge.removed": content.title = "移除关系线"; break;
    case "board.fog.revealed": content.title = "揭开地图区域"; field("画面版本", event.payload.boardRevision); break;
    case "npc.session.upserted": content.title = event.payload.session.title; text(event.payload.session.description); field("交谈状态",event.payload.session.status); break;
    case "npc.session.message": content.title = event.payload.role === "npc" ? "人物发言" : "交谈发言"; text(event.payload.spokenText); break;
    case "audio.cued": content.title = "开始播放音频"; field("循环", event.payload.loop ? "是" : "否"); field("音量",`${Math.round(event.payload.volume*100)}%`); break;
    case "audio.stopped": content.title = "停止音频"; field("淡出毫秒", event.payload.fadeOutMs); break;
    case "system.notice": content.title = "房间通知"; text(event.payload.message); break;
    case "audience.expanded": content.title = "扩大资料可见范围"; text(event.payload.audience.kind === "room" ? "已对房间公开。" : "已增加允许查看的成员。"); break;
    case "table.opened": content.title = "开桌"; break;
    case "table.member.joined": content.title = "成员入座"; text(event.payload.displayName); break;
    case "table.member.updated": content.title = "成员身份"; text(event.payload.gameRole); break;
    case "table.seat.ai.assigned": content.title = "AI 入座"; text(event.payload.displayName); break;
    case "chat.message": return;
    default: assertNever(event);
  }
  return { ...content, kind: reference.kind as Exclude<ChatEventReferenceV2["kind"], "character"> };
}

type ReferenceLog = {
  events: RoomEventV2[];
  byId: Map<string, RoomEventV2>;
  sources: Map<string, RoomEventV2[]>;
  tableRolls: Map<string, RoomEventV2[]>;
  inventoryItems: Map<string, RoomEventV2[]>;
  handoffOffers: Map<string, RoomEventV2[]>;
  locationEdgeDetails: Map<string, { endpoints: string; label?: string }>;
};
const publicLogs = new WeakMap<readonly RoomEventViewV2[], ReferenceLog>();
const inboxLogs = new WeakMap<readonly RoomEventViewV2[], ReferenceLog>();
function referenceLog(views: readonly RoomEventViewV2[], includePrivate: boolean): ReferenceLog {
  const cache = includePrivate ? inboxLogs : publicLogs;
  const existing = cache.get(views); if (existing) return existing;
  const events = views.flatMap(view=>view.view === "full" && (includePrivate || view.event.audience.kind === "room") ? [view.event] : []).sort((a,b)=>a.sequence-b.sequence);
  const result: ReferenceLog = {events,byId:new Map(),sources:new Map(),tableRolls:new Map(),inventoryItems:new Map(),handoffOffers:new Map(),locationEdgeDetails:new Map()};
  const world = createRoomWorldStateV2();
  let locations = world.tableActivities;
  const append=(map:Map<string,RoomEventV2[]>,key:string,event:RoomEventV2)=>{const list=map.get(key)??[];list.push(event);map.set(key,list);};
  for(const event of events){
    result.byId.set(event.eventId,event);
    if(event.type === "entity.upserted" && (includePrivate || event.payload.entity.audience.kind === "room")) append(result.sources,event.payload.entity.entityId,event);
    if(event.type === "artifact.upserted" && (includePrivate || event.payload.artifact.audience.kind === "room")) append(result.sources,event.payload.artifact.artifactId,event);
    if(event.type === "table.action" && event.payload.action.kind === "activity.location.publish") append(result.sources,event.payload.action.locationId,event);
    if(event.type === "table.action" && event.payload.action.kind === "story.clue.publish") append(result.sources,event.payload.action.artifactId,event);
    if(event.type === "table.action" && event.payload.action.kind === "inventory.item.publish") append(result.inventoryItems,event.payload.action.itemId,event);
    if(event.type === "table.action" && event.payload.action.kind === "inventory.handoff.offer") append(result.handoffOffers,event.payload.action.handoffId,event);
    if(event.type === "dice.result" && event.payload.tableCheckId) append(result.tableRolls,event.payload.tableCheckId,event);
    if (event.type !== "table.action") continue;
    const action = event.payload.action;
    if (action.kind === "activity.location.edge.add" || action.kind === "activity.location.edge.remove") {
      const edge = action.kind === "activity.location.edge.add" ? action
        : Object.hasOwn(locations.edges, action.edgeId) ? locations.edges[action.edgeId] : undefined;
      if (edge) {
        const name = (id: string) => {
          if (Object.hasOwn(locations.locations, id)) return locations.locations[id]!.name;
          const source = latestBefore(result.sources.get(id), event.sequence);
          return source?.type === "entity.upserted" && source.payload.entity.kind === "location"
            ? source.payload.entity.name : "地点未载入";
        };
        result.locationEdgeDetails.set(event.eventId, { endpoints: `${name(edge.fromLocationId)} ↔ ${name(edge.toLocationId)}`, label: edge.label });
      }
    }
    if (action.kind === "activity.location.publish" || action.kind === "activity.location.edge.add" || action.kind === "activity.location.edge.remove") {
      // Reuse the reducer so automatic publication edges have the same IDs as the room log.
      try {
        locations = applyActivityAction(locations, action, { world, role: "host", seatId: event.sender.seatId, occurredAt: event.occurredAt });
      } catch { /* A filtered or incomplete history can omit an endpoint. */ }
    }
  }
  cache.set(views,result);return result;
}
function latestBefore(events: RoomEventV2[] | undefined, sequence: number): RoomEventV2 | undefined { if(!events)return;let left=0,right=events.length;while(left<right){const mid=(left+right)>>>1;if(events[mid]!.sequence<=sequence)left=mid+1;else right=mid;}return events[left-1]; }
function assertNever(value: never): never { throw new Error("Unsupported room event presentation"); }

export function readPublicEventReferenceDrop(transfer: Pick<DataTransfer, "getData">): ChatEventReferenceV2 | undefined {
  try { const parsed = chatEventReferenceV2Schema.safeParse(JSON.parse(transfer.getData(ROOM_EVENT_REFERENCE_MIME))); return parsed.success ? parsed.data : undefined; }
  catch { return; }
}
function difficulty(value: string): string { return ({ regular: "常规", hard: "困难", extreme: "极难" } as Record<string,string>)[value] ?? value; }
function outcome(value: string): string { return ({ critical: "大成功", extreme: "极难成功", hard: "困难成功", regular: "常规成功", failure: "失败", fumble: "大失败" } as Record<string,string>)[value] ?? value; }
