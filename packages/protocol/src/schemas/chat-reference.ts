import { z } from "zod";
import type { RoomEventV2 } from "./room-v2.js";

/** References carry identity only. Each recipient resolves a public event from
 * its own log; a reference cannot publish a private payload or grant access. */
export const chatEventReferenceV2Schema = z.object({
  kind: z.enum(["dice", "check", "character", "clue", "scene", "npc", "story", "activity", "status", "board", "audio", "notice"]),
  eventId: z.string().uuid(),
}).strict();

export type ChatEventReferenceV2 = z.infer<typeof chatEventReferenceV2Schema>;

/** Exhaustive policy shared by the command authority and presentation layer.
 * Recursive chat citations are omitted; every other committed event has a
 * read-only presentation. Audience checks are a separate mandatory step. */
export function chatReferenceKindForEventV2(event: RoomEventV2): ChatEventReferenceV2["kind"] | undefined {
  switch (event.type) {
    case "table.opened": case "table.member.joined": case "table.member.updated": case "table.seat.ai.assigned": return "status";
    case "chat.message": return;
    case "dice.result": return "dice";
    case "check.requested": case "check.authorized": case "check.closed": case "check.outcome.described": return "check";
    case "character.updated": return "character";
    case "table.seat.character.assigned": return event.payload.character ? "character" : "status";
    case "table.seat.removed": case "module.unmounted": return "status";
    case "table.seat.updated": case "table.seat.claimed": case "table.seat.released": case "table.seat.image.updated": case "module.switched": case "room.settings.updated": return "status";
    case "clue.claimed": case "clue.unclaimed": return "clue";
    case "scene.focused": return "scene";
    case "entity.upserted": return event.payload.entity.kind === "npc" ? "npc" : event.payload.entity.kind === "clue" ? "clue" : event.payload.entity.kind === "scene" || event.payload.entity.kind === "location" ? "scene" : "story";
    case "artifact.upserted": return event.payload.artifact.kind === "clue" ? "clue" : "story";
    case "board.created": case "board.updated": case "board.activated": case "board.item.upserted": case "board.item.removed": case "board.edge.upserted": case "board.edge.removed": case "board.fog.revealed": return "board";
    case "audio.cued": case "audio.stopped": return "audio";
    case "npc.session.upserted": case "npc.session.message": return "npc";
    case "system.notice": case "audience.expanded": return "notice";
    case "table.action": {
      const action = event.payload.action;
      switch (action.kind) {
        case "checkTable.create": case "checkTable.ready": case "checkTable.choose": case "checkTable.advance": case "checkTable.cancel": case "checkTable.skip": case "checkTable.configure": return "check";
        case "inventory.item.publish": case "inventory.item.pickup": case "inventory.handoff.offer": case "inventory.handoff.respond": case "inventory.handoff.intercept": return "activity";
        case "activity.entry.open": case "activity.entry.ready": case "activity.entry.selection.open": case "activity.entry.choose": case "activity.entry.start": case "activity.entry.cancel": case "activity.investigation.open": case "activity.investigation.ready": case "activity.investigation.start": case "activity.investigation.cancel": return "activity";
        case "story.viewpoint": case "activity.location.publish": case "activity.location.move": case "activity.location.edge.add": case "activity.location.edge.remove": return "scene";
        case "activity.character.move": case "activity.day.set": return "status";
        case "activity.canvas.stroke.add": case "activity.canvas.stroke.remove": case "activity.canvas.clear": return "board";
        case "activity.investigation.reveal": case "story.incident": case "story.ending": return "story";
        case "story.clue.publish": case "story.clue.give": return "clue";
        case "story.npc.place": case "story.npcRoll.authorize": return "npc";
        default: return unreachable(action);
      }
    }
    default: return unreachable(event);
  }
}
function unreachable(value: never): never { throw new Error("Unsupported room reference event"); }
