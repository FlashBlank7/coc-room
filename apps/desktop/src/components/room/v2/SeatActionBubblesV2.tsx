import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { tableCheckTarget, type CheckDifficulty, type CheckRequestV2, type InventoryAction, type InventoryHandoff, type RoomWorldStateV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { sessionCanKeep } from "./table-authority-ui";
import { hasConcreteSkill } from "./TableCheckComposer";

export interface SeatActionBubblesV2Props {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  seat: TableSeatV2;
  anchor: HTMLElement | null;
  displayName(seat: TableSeatV2): string;
  disabled?: boolean;
  onJumpToCheck?(requestId: string): void;
}

const collapseMs = 320;
const skewAllowanceMs = 3_000;
const difficultyLabels: Record<CheckDifficulty, string> = { regular: "常规", hard: "困难", extreme: "极难" };
interface RequestClock { startMs: number }
// A remounted gallery must not restart a request's clock. Nothing here closes
// the request: it remains available in the permanent dice queue.
const requestClocks = new WeakMap<RoomSessionV2, Map<string, RequestClock>>();

function requestClock(session: RoomSessionV2, request: CheckRequestV2, firstSeenAtMs: number, initial: boolean): RequestClock {
  let clocks = requestClocks.get(session);
  if (!clocks) { clocks = new Map(); requestClocks.set(session, clocks); }
  const previous = clocks.get(request.requestId);
  if (previous) return previous;
  const requestedAtMs = Date.parse(request.requestedAt);
  // Only a newly arriving event may use the small skew allowance. History
  // already older than the configured duration never gains another window on mount.
  const withinSkew = !initial && Math.abs(firstSeenAtMs - requestedAtMs) <= skewAllowanceMs;
  const start = withinSkew ? Math.max(requestedAtMs, firstSeenAtMs) : requestedAtMs;
  const clock = { startMs: Number.isFinite(start) ? Math.min(start, firstSeenAtMs) : firstSeenAtMs };
  clocks.set(request.requestId, clock);
  return clock;
}

interface BubblePosition { left: number; top: number; width: number; maxHeight: number; arrowLeft: number }
function useBubblePosition(anchor: HTMLElement | null, active: boolean): BubblePosition | undefined {
  const [position, setPosition] = useState<BubblePosition>();
  useLayoutEffect(() => {
    if (!anchor || !active) { setPosition(undefined); return; }
    let frame = 0;
    const navigation = document.querySelector('nav[aria-label="现场视图"]');
    const dice = document.querySelector("[data-table-floating-dice]");
    const measure = () => {
      frame = 0;
      const rect = anchor.getBoundingClientRect();
      const viewport = window.visualViewport;
      const viewLeft = viewport?.offsetLeft ?? 0; const viewTop = viewport?.offsetTop ?? 0;
      const viewRight = viewLeft + (viewport?.width ?? window.innerWidth);
      const viewBottom = viewTop + (viewport?.height ?? window.innerHeight);
      let left = Math.max(viewLeft + 8, rect.left); let right = Math.min(viewRight - 8, rect.right);
      let top = Math.max(viewTop, rect.top); let bottom = Math.min(viewBottom, rect.bottom);
      for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent); const bounds = parent.getBoundingClientRect();
        if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) { left = Math.max(left, bounds.left); right = Math.min(right, bounds.right); }
        if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) { top = Math.max(top, bounds.top); bottom = Math.min(bottom, bounds.bottom); }
      }
      if (!anchor.isConnected || right <= left || bottom <= top) { setPosition(undefined); return; }
      const center = (left + right) / 2;
      const width = Math.min(Math.max(164, rect.width), viewRight - viewLeft - 16);
      let bubbleTop = Math.max(viewTop + 8, bottom + 8, (navigation?.getBoundingClientRect().bottom ?? 0) + 4);
      let bubbleLeft = Math.max(viewLeft + 8, Math.min(viewRight - width - 8, center - width / 2));
      let bubbleBottom = viewBottom - 8;
      const diceBounds = dice?.getBoundingClientRect();
      if (diceBounds && diceBounds.bottom > bubbleTop && diceBounds.top < bubbleBottom
        && bubbleLeft < diceBounds.right + 8 && bubbleLeft + width > diceBounds.left - 8) {
        if (diceBounds.left - width - 8 >= viewLeft + 8) bubbleLeft = diceBounds.left - width - 8;
        else if (diceBounds.right + width + 8 <= viewRight - 8) bubbleLeft = diceBounds.right + 8;
        else if (diceBounds.top - bubbleTop >= 100) bubbleBottom = diceBounds.top - 8;
        else if (bubbleBottom - diceBounds.bottom >= 100) bubbleTop = diceBounds.bottom + 8;
      }
      if (width <= 0 || bubbleBottom <= bubbleTop) { setPosition(undefined); return; }
      const next = { left: bubbleLeft, top: bubbleTop, width, maxHeight: bubbleBottom - bubbleTop,
        arrowLeft: Math.max(12, Math.min(width - 12, center - bubbleLeft)) };
      setPosition(previous => previous && Object.keys(next).every(key => previous[key as keyof BubblePosition] === next[key as keyof BubblePosition]) ? previous : next);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    window.addEventListener("scroll", schedule, true); window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule); window.visualViewport?.addEventListener("resize", schedule);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    for (let element: HTMLElement | null = anchor; element; element = element.parentElement) observer?.observe(element);
    if (navigation) observer?.observe(navigation);
    if (dice) observer?.observe(dice);
    const diceObserver = dice && typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : undefined;
    if (dice) diceObserver?.observe(dice, { attributes: true, attributeFilter: ["style", "class"] });
    return () => {
      cancelAnimationFrame(frame); observer?.disconnect(); diceObserver?.disconnect();
      window.removeEventListener("scroll", schedule, true); window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule); window.visualViewport?.removeEventListener("resize", schedule);
    };
  }, [anchor, active]);
  return position;
}

export function SeatActionBubblesV2(props: SeatActionBubblesV2Props) {
  const { session, world, seat, anchor } = props;
  const initial = useRef(true);
  const shownRequest = useRef<string>();
  const checkBubbleRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(Date.now);
  const observedAt = Date.now();
  const lifetimeMs = Math.max(5, Math.min(60, world.tableChecks?.bubbleDurationSeconds ?? 15)) * 1000;
  const requests = seat.gameRole !== "investigator" ? [] : [...world.checkRequests.values()].filter(request => {
    if (request.audience.kind !== "room" || world.checkAuthorizations.has(request.requestId) || world.checkClosures.has(request.requestId)) return false;
    if (request.characterId === seat.characterId) return true;
    return !!seat.occupantSeatId && request.requesterSeatId === seat.occupantSeatId
      && ![...world.tableSeats.values()].some(entry => entry.characterId === request.characterId);
  });
  requests.sort((a, b) => (b.requestedSequence ?? 0) - (a.requestedSequence ?? 0) || Date.parse(b.requestedAt) - Date.parse(a.requestedAt));
  // Register every candidate, so an older request cannot get a fresh clock
  // merely because a newer request is later handled.
  for (const request of requests) requestClock(session, request, observedAt, initial.current);
  const latest = requests[0];
  const clock = latest ? requestClock(session, latest, observedAt, initial.current) : undefined;
  const expiresAt = clock ? clock.startMs + lifetimeMs : 0;
  const remainingMs = Math.max(0, expiresAt - Math.max(now, observedAt));
  const collapsing = Boolean(latest && latest.requestId === shownRequest.current && remainingMs === 0
    && Math.max(now, observedAt) < expiresAt + collapseMs);
  const request = remainingMs > 0 || collapsing ? latest : undefined;
  const handoff = Object.values(world.tableInventory?.handoffs ?? {}).filter(value => value.status === "pending" && value.toTableSeatId === seat.tableSeatId && world.tableInventory.items[value.itemId])
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  useEffect(() => { initial.current = false; }, []);
  useEffect(() => {
    if (!latest || expiresAt + collapseMs <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    const start = setTimeout(() => { clearInterval(timer); setNow(Date.now()); }, Math.max(0, expiresAt - Date.now()));
    const end = setTimeout(() => setNow(Date.now()), expiresAt + collapseMs - Date.now());
    return () => { clearInterval(timer); clearTimeout(start); clearTimeout(end); };
  }, [latest?.requestId, expiresAt]);
  const position = useBubblePosition(anchor, Boolean(request || handoff));
  useLayoutEffect(() => {
    if (request && position && remainingMs > 0) shownRequest.current = request.requestId;
  }, [request, position, remainingMs]);
  useLayoutEffect(() => {
    const bubble = checkBubbleRef.current;
    if (!collapsing || !bubble || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
    const rect = bubble.getBoundingClientRect();
    const dice = document.querySelector("[data-table-floating-dice]")?.getBoundingClientRect();
    const x = (dice ? dice.left + Math.min(dice.width, 56) / 2 : window.innerWidth - 36) - (rect.left + rect.width / 2);
    const y = (dice ? dice.top + Math.min(dice.height, 56) / 2 : rect.top + 24) - (rect.top + rect.height / 2);
    const animation = bubble.animate?.([
      { transform: "translate(0, 0) scale(1)", opacity: 1 },
      { transform: `translate(${x}px, ${y}px) scale(0.15)`, opacity: 0 },
    ], { duration: 300, easing: "cubic-bezier(0.4, 0, 0.8, 0.8)", fill: "forwards" });
    return () => animation?.cancel();
  }, [collapsing, request?.requestId]);
  if (!position || !request && !handoff || typeof document === "undefined") return null;
  return createPortal(<aside aria-label={`${props.displayName(seat)}的行动气泡`} data-seat-action-bubble={seat.tableSeatId}
    className="pointer-events-none fixed z-[35] flex flex-col gap-2 text-zinc-100"
    style={{ left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }}
    onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
    {(!collapsing || handoff) && <span aria-hidden="true" className="absolute -top-1 h-2 w-2 rotate-45 border-l border-t border-brass/50 bg-zinc-950" style={{ left: position.arrowLeft - 4 }} />}
    {handoff && <section key={handoff.handoffId} className="pointer-events-auto relative shrink-0 overflow-y-auto rounded-xl border border-brass/50 bg-zinc-950 p-2 shadow-xl" style={{ maxHeight: position.maxHeight }}>
      <HandoffBubble {...props} handoff={handoff} />
    </section>}
    {request && <section key={request.requestId} ref={checkBubbleRef} aria-hidden={collapsing || undefined}
      className={`relative min-h-0 overflow-y-auto rounded-xl border border-brass/50 bg-zinc-950 p-2 shadow-xl ${collapsing ? "motion-reduce:invisible" : "pointer-events-auto"}`}>
      <CheckBubble {...props} disabled={props.disabled || collapsing} request={request} remainingMs={remainingMs} lifetimeMs={lifetimeMs} />
    </section>}
  </aside>, document.body);
}

function Countdown({ remainingMs, lifetimeMs }: { remainingMs: number; lifetimeMs: number }) {
  const circumference = 2 * Math.PI * 14;
  const seconds = Math.ceil(remainingMs / 1000);
  return <svg role="timer" aria-label={`行动气泡剩余 ${seconds} 秒`} viewBox="0 0 36 36" className="h-9 w-9 shrink-0 text-brass">
    <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.2" />
    <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray={circumference} strokeDashoffset={circumference * (1 - remainingMs / lifetimeMs)} transform="rotate(-90 18 18)" className="transition-[stroke-dashoffset] duration-100 ease-linear motion-reduce:transition-none" />
    <text x="18" y="18" dy=".35em" textAnchor="middle" fill="currentColor" fontSize="11">{seconds}</text>
  </svg>;
}

function useBubbleSubmit(disabled?: boolean) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string>(); const flight = useRef(false);
  const run = async (work: () => Promise<unknown>) => {
    if (disabled || flight.current) return;
    flight.current = true; setBusy(true); setError(undefined);
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { flight.current = false; setBusy(false); }
  };
  return { blocked: Boolean(disabled) || busy, error, run };
}

const controlClass = "min-w-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs";
function BubbleActions({ children }: { children: ReactNode }) { return <div className="mt-2 flex flex-wrap items-center gap-1.5">{children}</div>; }

function CheckBubble({ session, world, disabled, request, remainingMs, lifetimeMs, onJumpToCheck }: SeatActionBubblesV2Props & { request: CheckRequestV2; remainingMs: number; lifetimeMs: number }) {
  const hasSkill = hasConcreteSkill(request.skillName);
  const suggestedSkill = request.suggestedSkillName ?? "";
  const [skill, setSkill] = useState(hasConcreteSkill(suggestedSkill) ? suggestedSkill : request.skillName);
  const [target, setTarget] = useState(() => hasSkill ? request.proposedTarget ?? tableCheckTarget(world, request.characterId, skill) ?? 50 : NaN);
  const [difficulty, setDifficulty] = useState<CheckDifficulty>(request.suggestedDifficulty ?? "regular");
  const [editing, setEditing] = useState(false); const [consequence, setConsequence] = useState("");
  const { blocked, error, run } = useBubbleSubmit(disabled);
  const keeper = sessionCanKeep(session);
  const validTarget = Number.isInteger(target) && target >= 1 && target <= 100;
  const validConsequence = !request.pushOfRequestId || consequence.trim().length > 0;
  const approve = () => run(() => session.submitConfirmed({ type: "check.authorized", audience: request.audience, payload: {
    requestId: request.requestId, skillName: skill.trim(), target, requiredDifficulty: difficulty, bonusDice: 0, penaltyDice: 0,
    note: "KP 确认通过", ...(request.pushOfRequestId ? { failureConsequence: consequence.trim() } : {}),
  } }));
  return <>
    <div className="flex items-start justify-between gap-1"><p className="min-w-0 break-words text-sm font-medium text-brass">🎲 {request.pushOfRequestId ? "强推" : "申请"}：{hasSkill ? `${request.skillName}（${difficultyLabels[request.suggestedDifficulty ?? "regular"]}）` : "行动裁定（待 KP 指定技能）"}</p><Countdown remainingMs={remainingMs} lifetimeMs={lifetimeMs} /></div>
    {request.targetItemName && <p className="mt-1 line-clamp-2 break-words text-xs text-zinc-300">🎯 {request.targetItemName}</p>}
    <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-xs text-zinc-300">{request.goal && request.reason && request.goal.trim() !== request.reason.trim() ? `${request.goal} · ${request.reason}` : request.reason || request.goal}</p>
    {keeper && request.pushOfRequestId && editing && <label className="mt-2 block text-xs text-amber-200">再次失败的具体代价<input aria-label="强推失败代价" className={`${controlClass} mt-1 w-full`} maxLength={1000} disabled={blocked} value={consequence} placeholder="写明再次失败会发生什么" onChange={event => setConsequence(event.target.value)} /></label>}
    {keeper && <BubbleActions>{hasSkill ? <>
      <Button type="button" className="h-7 px-2 text-xs" disabled={blocked || !hasConcreteSkill(skill) || !validTarget || !validConsequence} onClick={() => void approve()}>✓ 确认</Button>
      <Button type="button" variant="secondary" className="h-7 px-2 text-xs" aria-expanded={editing} disabled={blocked} onClick={() => setEditing(!editing)}>{request.pushOfRequestId ? "改判/填代价" : "改判"}</Button>
    </> : <Button type="button" variant="secondary" className="h-7 px-2 text-xs" disabled={blocked || !onJumpToCheck} onClick={() => onJumpToCheck?.(request.requestId)}>指定技能 / 裁定</Button>}</BubbleActions>}
    {keeper && editing && <div className="mt-2 space-y-2 border-t border-zinc-800 pt-2">
      <input aria-label="气泡裁定技能" placeholder="填写裁定技能" className={`${controlClass} w-full`} disabled={blocked} value={skill} maxLength={160} onChange={event => {
        const next = event.target.value;
        setSkill(next);
        const nextTarget = next.trim() ? tableCheckTarget(world, request.characterId, next.trim()) : undefined;
        if (nextTarget !== undefined) setTarget(nextTarget);
      }} />
      <div className="flex flex-wrap gap-2"><label className="text-xs">检定值 <input aria-label="气泡检定值" type="number" min={1} max={100} className={`${controlClass} w-16`} disabled={blocked} value={Number.isFinite(target) ? target : ""} onChange={event => setTarget(Number(event.target.value))} /></label><select aria-label="气泡检定难度" className={controlClass} disabled={blocked} value={difficulty} onChange={event => setDifficulty(event.target.value as CheckDifficulty)}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select></div>
      <Button type="button" variant="ghost" className="h-7 px-2 text-xs" disabled={blocked} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId: request.requestId, outcome: "declined", note: "KP 未批准此检定" } }))}>不批准</Button></div>}
    {keeper && hasSkill && onJumpToCheck && <button type="button" disabled={disabled} className="mt-2 text-[10px] text-zinc-400 underline hover:text-brass" onClick={() => onJumpToCheck(request.requestId)}>跳到原消息</button>}
    {error && <p role="alert" className="mt-2 break-words text-xs text-red-300">{error}</p>}
  </>;
}

function HandoffBubble({ session, world, seat, displayName, disabled, handoff }: SeatActionBubblesV2Props & { handoff: InventoryHandoff }) {
  const { blocked, error, run } = useBubbleSubmit(disabled);
  const item = world.tableInventory.items[handoff.itemId];
  const from = world.tableSeats.get(handoff.fromTableSeatId);
  const recipient = (seat.occupantSeatId ?? seat.keeperSeatId) === session.localSeat.seatId;
  const action = (value: InventoryAction) => run(() => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: value } }));
  if (!item) return null;
  return <>
    <div className="flex items-start gap-2"><span role="img" aria-label="等待接收" className="mt-1 h-3 w-3 shrink-0 rounded-full border-2 border-brass" /><p className="min-w-0 break-words text-sm text-brass">🎁 {from ? displayName(from) : "调查员"} 递来【{item.name}】</p></div>
    {recipient && <BubbleActions><Button type="button" className="h-7 px-2 text-xs" disabled={blocked} onClick={() => void action({ kind: "inventory.handoff.respond", handoffId: handoff.handoffId, accept: true })}>接住</Button><Button type="button" variant="secondary" className="h-7 px-2 text-xs" disabled={blocked} onClick={() => void action({ kind: "inventory.handoff.respond", handoffId: handoff.handoffId, accept: false })}>不要</Button></BubbleActions>}
    {sessionCanKeep(session) && <BubbleActions><Button type="button" variant="ghost" className="h-7 px-2 text-xs" disabled={blocked} onClick={() => void action({ kind: "inventory.handoff.intercept", handoffId: handoff.handoffId, note: "KP 拦下道具递交" })}>拦下</Button></BubbleActions>}
    {!recipient && !sessionCanKeep(session) && <p className="mt-2 text-xs text-zinc-400">等待接收方回应</p>}
    {error && <p role="alert" className="mt-2 break-words text-xs text-red-300">{error}</p>}
  </>;
}
