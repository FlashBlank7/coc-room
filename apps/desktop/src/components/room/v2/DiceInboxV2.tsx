import { useEffect, useMemo, useState } from "react";
import type { ChatEventReferenceV2, RoomEventViewV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { inboxReferenceEvents, inboxReferenceForEvent, publicReferenceForEvent, referenceKindLabels, resolveInboxEventReference, ROOM_EVENT_REFERENCE_MIME } from "../../../lib/public-event-reference-v2";
import { EventDetailsDisclosureV2 } from "./PublicEventReferenceV2";
import { CheckResultBadges } from "./TableCheckStage";

export function useDiceInboxV2(roomId: string, seatId: string, views: readonly RoomEventViewV2[], world: RoomWorldStateV2, open: boolean) {
  const key = `coc-room:v2:dice-inbox-seen:${roomId}:${seatId}`;
  const events = useMemo(() => inboxReferenceEvents(views), [views]);
  const [readMarker, setReadMarker] = useState(() => ({ key, sequence: readSeen(key) }));
  const seen = readMarker.key === key ? readMarker.sequence : readSeen(key);
  const latest = events.at(-1)?.sequence ?? 0;
  useEffect(() => {
    if (!open || !latest) return;
    const next = Math.max(readSeen(key), latest);
    setReadMarker(current => ({ key, sequence: current.key === key ? Math.max(current.sequence, next) : next }));
    try { localStorage.setItem(key, String(next)); } catch { /* per-device read marker */ }
  }, [key, latest, open]);
  const pending = [...new Set(world.tableChecks.inbox)].flatMap(id => {
    const request = world.checkRequests.get(id);
    return request && !world.checkAuthorizations.has(id) && !world.checkClosures.has(id) ? [request] : [];
  });
  const pendingIds = new Set(pending.map(request => request.requestId));
  const unreadNonPendingCount = events.filter(event => event.sender.seatId !== seatId && event.sequence > seen
    && !(event.type === "check.requested" && pendingIds.has(event.payload.requestId))).length;
  return { pending, badgeCount: pending.length + unreadNonPendingCount };
}

export function DiceInboxV2({ views, onReference, disabled }: { views: readonly RoomEventViewV2[]; onReference?(reference: ChatEventReferenceV2): void; disabled?: boolean }) {
  const events = useMemo(()=>inboxReferenceEvents(views).reverse(),[views]);
  const [expanded, setExpanded] = useState<string>();
  return <section aria-label="骰子收件箱" className="grid gap-2 border-t border-zinc-800 pt-3">
    <b className="text-xs text-zinc-200">房间事件收件箱 · {events.length}</b>
    <p className="text-[11px] leading-4 text-zinc-500">查看你有权接收的掷骰、检定、活动与房间事件；普通聊天留在现场，避免重复引用。公开事件可点选引用或拖入发言框，私密事件仅供查看。</p>
    {!events.length && <p className="text-xs text-zinc-500">还没有可引用的公开事件。</p>}
    <div className="grid max-h-80 gap-2 overflow-y-auto">{events.map(event => {
      const reference = inboxReferenceForEvent(event)!;
      const publicReference = publicReferenceForEvent(event);
      const presentation = resolveInboxEventReference(reference, views)!;
      const dice = event.type === "dice.result" ? event.payload : undefined;
      const result = dice?.result;
      const groups = result?.kind === "standard" ? result.terms : undefined;
      return <article key={event.eventId} draggable={!disabled && !!publicReference} onDragStart={drag=>{if(!publicReference){drag.preventDefault();return;}drag.dataTransfer.setData(ROOM_EVENT_REFERENCE_MIME, JSON.stringify(publicReference));drag.dataTransfer.effectAllowed="copy";}} className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-2">
        <p className="text-[10px] text-zinc-500">{event.sender.displayName} · {new Date(event.occurredAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})} · {publicReference ? "公开" : "私密，仅限获准成员"}</p>
        <EventDetailsDisclosureV2 presentation={presentation} kind={reference.kind} detailLabel={publicReference ? "公开引用" : "私密事件"} open={expanded===event.eventId} onToggle={()=>setExpanded(value=>value===event.eventId?undefined:event.eventId)}/>
        {groups && result?.kind === "standard" && <p aria-label="分组骰点" className="my-1 break-words text-xs tabular-nums text-zinc-300">
          {groups.map(term => `${term.count}D${term.sides} [${term.rolls.join("、")}]`).join(" + ")}
          {result.modifier !== 0 && ` ${result.modifier > 0 ? "+" : "−"} ${Math.abs(result.modifier)}`} = <b>{result.total}</b>
        </p>}
        {dice?.characterEffect && <div className="my-1"><CheckResultBadges effect={dice.characterEffect} /></div>}
        {onReference && publicReference && <button type="button" disabled={disabled} className="text-xs text-brass disabled:opacity-40" aria-label={`引用${referenceKindLabels[reference.kind]}：${presentation.title}`} onClick={()=>onReference(publicReference)}>引用到发言</button>}
        {!publicReference && <p className="text-[10px] text-zinc-500">此事件不能引用到公开发言。</p>}
      </article>;
    })}</div>
  </section>;
}
function readSeen(key: string): number { try { const value = Number(localStorage.getItem(key)); return Number.isSafeInteger(value) && value >= 0 ? value : 0; } catch { return 0; } }
