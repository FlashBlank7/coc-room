import { sessionCanKeep } from "./table-authority-ui";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Dice5 } from "lucide-react";
import { tableCheckTarget, type ChatEventReferenceV2, type RoomEventViewV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { DiceInboxV2, useDiceInboxV2 } from "./DiceInboxV2";

export function TableCheckFloatingDice({ session, world, views = [], onReference, disabled, onError, onOpenChecks, onReturnToChat }: {
  session: RoomSessionV2; world: RoomWorldStateV2; disabled?: boolean; onError?(message?: string): void; onOpenChecks?(): void; onReturnToChat?(requestId: string): void;
  views?: readonly RoomEventViewV2[]; onReference?(reference: ChatEventReferenceV2): void;
}) {
  const [position, setPosition] = useState<{ x: number; y: number }>();
  const panelRef = useRef<HTMLElement>(null);
  const drag = useRef<{ pointer: number; x: number; y: number; originX: number; originY: number; moved: boolean }>();
  const suppressClick = useRef(false);
  const [open, setOpen] = useState(false);
  const inbox = useDiceInboxV2(world.roomId ?? session.room?.id ?? "local", session.localSeat.seatId, views, open && sessionCanKeep(session));
  const [expression, setExpression] = useState("1d100");
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const [limit, setLimit] = useState(world.tableChecks.queueLimit);
  const pending = world.tableChecks.inbox.flatMap(id => {
    const request = world.checkRequests.get(id);
    return request ? [request] : [];
  });
  useEffect(() => {
    const resize = () => setPosition(current => current && ({
      x: Math.max(8, Math.min(innerWidth - (open ? 264 : 64), current.x)),
      y: Math.max(8, Math.min(innerHeight - (open ? 160 : 64), current.y)),
    }));
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [open]);
  if (!sessionCanKeep(session)) return null;
  const run = async (work: () => Promise<unknown>) => {
    if (flight.current || disabled) return;
    flight.current = true; setBusy(true);
    try { await work(); } catch (error) { onError?.(error instanceof Error ? error.message : String(error)); }
    finally { flight.current = false; setBusy(false); }
  };
  const pointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.currentTarget.tagName !== "BUTTON" && (event.target as Element).closest("button")) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    suppressClick.current = false;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, originX: rect.left, originY: rect.top, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const pointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const start = drag.current; if (!start || start.pointer !== event.pointerId) return;
    if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
    start.moved = true;
    setPosition({ x: Math.max(8, Math.min(innerWidth - (open ? 264 : 64), start.originX + event.clientX - start.x)), y: Math.max(8, Math.min(innerHeight - (open ? 160 : 64), start.originY + event.clientY - start.y)) });
  };
  const pointerUp = () => { suppressClick.current = drag.current?.moved ?? false; drag.current = undefined; };
  const badge = inbox.unreadCount > 0 && <span aria-label={`${inbox.unreadCount} 条未读房间事件`} className="absolute -right-1 -top-1 flex h-6 min-w-6 items-center justify-center rounded-full border-2 border-zinc-950 bg-red-600 px-1 text-[11px] font-bold leading-none text-white shadow">{inbox.unreadCount}</span>;
  return <aside ref={panelRef} aria-label="KP 浮动骰子" style={position && { left: position.x, top: position.y }} className={`${position ? "fixed" : "absolute right-4 top-3"} z-40 ${open ? "w-64 max-w-[calc(100vw-1rem)] rounded-xl border border-brass/50 bg-zinc-950 shadow-2xl" : "h-14 w-14"}`}>
    {!open ? <button type="button" aria-label={`展开骰子，${pending.length} 条待批准检定`} aria-expanded={false} title="KP 骰子：点击查看待批准检定，拖动移动" className="relative flex h-14 w-14 touch-none items-center justify-center rounded-2xl border border-brass/70 bg-zinc-950 text-brass shadow-xl shadow-black/60 transition-colors hover:bg-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brass" onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp} onClick={() => { if (suppressClick.current) { suppressClick.current = false; return; } setOpen(true); }}><Dice5 className="h-9 w-9" strokeWidth={1.7} aria-hidden="true" />{badge}</button>
      : <div className="flex cursor-move touch-none items-center justify-between rounded-t-xl bg-zinc-900 p-2" onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}><b className="flex items-center gap-2 text-xs text-brass"><Dice5 className="h-5 w-5" aria-hidden="true" />KP 骰子 · 拖动移动</b><button type="button" aria-label="收起骰子" aria-expanded={true} className="relative px-2 text-zinc-300" onClick={() => setOpen(false)}>−</button></div>}
    {open && <div style={{ maxHeight: position ? Math.max(100, innerHeight - position.y - 48) : "min(52dvh, 32rem)" }} className="grid gap-3 overflow-y-auto p-3"><DiceInboxV2 views={views} onReference={onReference} disabled={disabled}/><section aria-label="待批准检定列表" className="grid gap-2"><b className="text-xs text-zinc-200">待批准检定 · {pending.length}</b>{pending.length === 0 && <p className="text-xs text-zinc-500">没有等待批准的请求。</p>}{pending.slice(0, world.tableChecks.queueLimit).map((request) => {
      const target = request.proposedTarget ?? tableCheckTarget(world, request.characterId, request.skillName);
      return <article key={request.requestId} title={request.reason} className="rounded border border-zinc-700 bg-zinc-900/50 p-2 text-xs"><b className="text-brass">{request.characterName} · {request.skillName}</b><p className="mt-1 text-zinc-500">{target ?? "待定数值"} · {{ regular: "常规", hard: "困难", extreme: "极难" }[request.suggestedDifficulty ?? "regular"]}</p><p className="mt-1 line-clamp-2 whitespace-pre-wrap text-zinc-300">{request.reason}</p><div className="mt-2 flex gap-2"><Button className="h-7 px-2 text-xs" disabled={disabled || busy || !target || !!request.pushOfRequestId} onClick={() => void run(() => session.submitConfirmed({ type: "check.authorized", audience: request.audience, payload: { requestId: request.requestId, skillName: request.skillName, target: target!, requiredDifficulty: request.suggestedDifficulty ?? "regular", bonusDice: 0, penaltyDice: 0, note: "KP 直接批准检定" } }))}>直接批准</Button><button className="text-zinc-400 underline" onClick={() => { setOpen(false); onReturnToChat?.(request.requestId); }}>{request.pushOfRequestId ? "说明强推代价" : "跳到原消息"}</button></div></article>;
    })}</section><p className="text-xs text-zinc-500">公开掷骰，由主持端抽取。调查员检定请在聊天里发起。</p><div className="flex gap-2">{["1d100", "1d6", "1d20"].map((dice) => <Button key={dice} variant="secondary" className="h-8 px-2 text-xs" disabled={disabled || busy} onClick={() => void run(() => session.rollDiceConfirmed({ expression: dice, reason: "KP 公开掷骰", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }))}>{dice}</Button>)}</div>
      {onOpenChecks && <Button variant="secondary" onClick={onOpenChecks}>打开检定列表 · {[...world.tableChecks.checks.values()].filter((check) => check.phase !== "complete" && check.phase !== "cancelled").length}</Button>}
      <div className="flex gap-2"><Input aria-label="KP 骰子表达式" value={expression} maxLength={64} onChange={(event) => setExpression(event.target.value)} /><Button disabled={disabled || busy || !expression.trim()} onClick={() => void run(() => session.rollDiceConfirmed({ expression: expression.trim(), reason: "KP 公开掷骰", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }))}>掷骰</Button></div>
      <details><summary className="cursor-pointer text-xs text-zinc-400">检定设置</summary><div className="mt-2 grid gap-2">
        <label className="text-xs">队列上限（默认 10，最多 100）<Input aria-label="检定队列上限" type="number" min={1} max={100} value={limit} onChange={(event) => setLimit(Math.min(100, Math.max(1, Math.trunc(Number(event.target.value) || 1))))} /></label>
        <Button variant="secondary" disabled={disabled || busy} onClick={() => void run(() => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.configure", queueLimit: limit, autonomousChecks: world.tableChecks.autonomousChecks, effects: [...world.tableChecks.effects] } } }))}>保存上限</Button>
        <label className="text-xs"><input type="checkbox" checked={world.tableChecks.autonomousChecks} disabled={disabled || busy} onChange={(event) => void run(() => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.configure", queueLimit: world.tableChecks.queueLimit, autonomousChecks: event.target.checked, effects: [...world.tableChecks.effects] } } }))} /> 允许玩家自主检定</label>
        <label className="text-xs">结果提示时长（默认 2 秒，最多 5 秒）<input aria-label="检定结果提示秒数" className="w-full" type="range" min={0} max={5} step={0.5} disabled={disabled || busy} value={world.tableChecks.effects[0]?.durationSeconds ?? 2} onChange={(event) => { const seconds = Number(event.target.value); void run(() => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.configure", queueLimit: world.tableChecks.queueLimit, autonomousChecks: world.tableChecks.autonomousChecks, effects: [{ id: "default", label: "骰子落定", text: "", enabled: true, durationSeconds: seconds }] } } })); }} /></label>
      </div></details>
    </div>}
  </aside>;
}
