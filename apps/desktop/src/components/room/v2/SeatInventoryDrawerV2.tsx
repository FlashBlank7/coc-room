import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { GripVertical } from "lucide-react";
import { createPublicTextResolver, DEFAULT_TABLE_LOCATION, inventoryActionSchema, type CheckDifficulty, type CheckRequestV2, type InventoryAction, type InventoryHolder, type InventoryItem, type RoomEventProposalV2, type RoomWorldStateV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Field";
import { sessionCanKeep } from "./table-authority-ui";
import { pendingPlayerCheck, ReplaceCheckPrompt, submitReplacingCheck } from "./TableCheckComposer";

export const TABLE_INVENTORY_ITEM_DRAG_MIME = "application/x-coc-room-inventory-item";

/** The module description is shown to KP as a draft for the public appearance. */
export interface InventoryModuleItemV2 {
  readonly name: string;
  readonly description: string;
  readonly sourceItemId: string;
  readonly legacySourceItemId?: string;
  readonly sourceModuleId: string;
  readonly sourceRevision: number;
}

export type TableInventoryDrop =
  | { mode: "kp-publish"; itemId: string; name: string; description: string; sourceItemId?: string; sourceModuleId?: string; sourceRevision?: number }
  | { mode: "peer-handoff"; itemId: string; fromTableSeatId: string };

/** Validate untrusted drag data before the seat strip turns it into a room command. */
export function readTableInventoryDrop(transfer: Pick<DataTransfer, "getData">): TableInventoryDrop | undefined {
  try {
    const value: unknown = JSON.parse(transfer.getData(TABLE_INVENTORY_ITEM_DRAG_MIME));
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { mode, ...payload } = value as Record<string, unknown>;
    if (mode === "kp-publish") {
      const result = inventoryActionSchema.safeParse({ ...payload, kind: "inventory.item.publish", holder: { kind: "seat", tableSeatId: "drop-target" } });
      if (!result.success || result.data.kind !== "inventory.item.publish") return undefined;
      const { kind: _kind, holder: _holder, ...item } = result.data;
      return { mode, ...item };
    }
    if (mode === "peer-handoff") {
      const result = inventoryActionSchema.safeParse({ ...payload, kind: "inventory.handoff.offer", handoffId: "drop-offer", toTableSeatId: "drop-target" });
      if (!result.success || result.data.kind !== "inventory.handoff.offer") return undefined;
      return { mode, itemId: result.data.itemId, fromTableSeatId: result.data.fromTableSeatId };
    }
  } catch { /* External drags and unavailable data are not inventory drops. */ }
  return undefined;
}

export interface SeatInventoryDrawerV2Props {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  seat?: TableSeatV2;
  displayName?: (seat: TableSeatV2) => string;
  moduleItems?: readonly InventoryModuleItemV2[];
  disabled?: boolean;
  onInventoryDrag?(payload?: TableInventoryDrop): void;
  onClose(): void;
}

const fieldClass = "min-w-0 rounded border border-zinc-700 bg-zinc-900 p-2 text-sm text-ink";
const publicText = createPublicTextResolver();

// 旧桌道具与模组草稿共用公开文案，来源、持有关系和拖放标识保持原值。
function publicItem<T extends InventoryItem | InventoryModuleItemV2>(item: T) {
  return { ...item, name: publicText(item.name) || "道具", description: publicText(item.description) };
}

function InventoryItemHeading({ name, draggable }: { name: string; draggable?: boolean }) {
  return <p draggable={draggable} title={draggable ? "拖到调查员席位" : undefined}
    className={`flex items-start gap-1.5 break-words font-medium ${draggable ? "cursor-grab active:cursor-grabbing" : ""}`}>
    {draggable && <GripVertical aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" />}
    <span className="min-w-0">{name}</span>
  </p>;
}

function publishPayload(item: InventoryItem): Extract<TableInventoryDrop, { mode: "kp-publish" }> {
  return { mode: "kp-publish", itemId: item.itemId, name: item.name, description: item.description,
    ...(item.sourceItemId !== undefined ? { sourceItemId: item.sourceItemId } : {}),
    ...(item.sourceModuleId !== undefined ? { sourceModuleId: item.sourceModuleId } : {}),
    ...(item.sourceRevision !== undefined ? { sourceRevision: item.sourceRevision } : {}),
  };
}

function canonicalViewpoint(viewpoint: string | undefined, locationId: string, locationName: string): string {
  if (viewpoint === undefined) return DEFAULT_TABLE_LOCATION;
  if (viewpoint === locationId || viewpoint === locationName || viewpoint === `${locationName}（${locationId}）`) return locationId;
  return viewpoint;
}

export function sameInventoryLocation(world: RoomWorldStateV2, from: TableSeatV2, to: TableSeatV2): boolean {
  if (!from.characterId || !to.characterId) return false;
  const locationId = world.tableActivities.characterLocations[from.characterId];
  if (!locationId || !Object.hasOwn(world.tableActivities.locations, locationId)) return false;
  if (locationId !== world.tableActivities.characterLocations[to.characterId]) return false;
  const location = world.tableActivities.locations[locationId]!;
  const fromViewpoint = world.tableStory.viewpoint.locationsBySeat.get(from.occupantSeatId ?? "");
  const toViewpoint = world.tableStory.viewpoint.locationsBySeat.get(to.occupantSeatId ?? "");
  return canonicalViewpoint(fromViewpoint, locationId, location.name)
    === canonicalViewpoint(toViewpoint, locationId, location.name);
}

/** Nonmodal: the seat strip and table remain reachable while dragging an item. */
export function SeatInventoryDrawerV2({ session, world, seat, displayName, moduleItems = [], disabled, onInventoryDrag, onClose }: SeatInventoryDrawerV2Props) {
  const headingId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose); onCloseRef.current = onClose;
  const inFlight = useRef(false);
  const alive = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [destination, setDestination] = useState("");
  const [recipients, setRecipients] = useState<Record<string, string>>({});
  const [actionItemId, setActionItemId] = useState<string>();
  const [reason, setReason] = useState("");
  const [skill, setSkill] = useState("");
  const [replacement, setReplacement] = useState<CheckRequestV2>();
  const [moduleDescriptions, setModuleDescriptions] = useState<Record<string, { text: string; reviewed: boolean }>>({});
  const [difficulty, setDifficulty] = useState<CheckDifficulty>("regular");
  const moduleIds = useRef(new Map<string, string>());
  const keeper = sessionCanKeep(session);
  const toolbox = !seat;
  const blocked = Boolean(disabled || busy);
  const actualSeat = seat ? world.tableSeats.get(seat.tableSeatId) : undefined;
  const character = actualSeat?.characterId ? world.latestCharacters.get(actualSeat.characterId) : undefined;
  const controlled = Boolean(actualSeat && (actualSeat.occupantSeatId ?? actualSeat.keeperSeatId) === session.localSeat.seatId);
  const investigator = (value: TableSeatV2) => value.gameRole === "investigator" || (!world.sharedTable && value.gameRole === undefined);
  const canAct = Boolean(controlled && actualSeat && investigator(actualSeat) && character);
  const positions = [...world.tableSeats.values()].filter(investigator);
  const items = Object.values(world.tableInventory?.items ?? {}).map(publicItem);
  const held = actualSeat ? items.filter(item => item.holder.kind === "seat" && item.holder.tableSeatId === actualSeat.tableSeatId) : [];
  const locationId = character ? world.tableActivities.characterLocations[character.id] : undefined;
  const location = locationId ? world.tableActivities.locations[locationId] : undefined;
  const nearby = locationId ? items.filter(item => item.holder.kind === "location" && item.holder.locationId === locationId) : [];
  const viewpoint = actualSeat ? world.tableStory.viewpoint.locationsBySeat.get(actualSeat.occupantSeatId ?? "") : undefined;
  const canPickup = canAct && Boolean(location) && (keeper || viewpoint === undefined || viewpoint === locationId || viewpoint === location?.name || viewpoint === `${location?.name}（${locationId}）`);
  const targets = actualSeat ? positions.filter(candidate => candidate.tableSeatId !== actualSeat.tableSeatId && candidate.characterId && world.latestCharacters.has(candidate.characterId) && sameInventoryLocation(world, actualSeat, candidate)) : [];
  const label = (value: TableSeatV2) => publicText(displayName?.(value) ?? world.latestCharacters.get(value.characterId ?? "")?.name ?? value.name) || "调查员";
  const holderLabel = (item: InventoryItem) => {
    if (item.holder.kind === "location") return publicText(world.tableActivities.locations[item.holder.locationId]?.name ?? "") || "原地点";
    const owner = world.tableSeats.get(item.holder.tableSeatId);
    return owner ? label(owner) : "原座位";
  };
  const destinations = [...positions.map(value => ({ value: `seat:${value.tableSeatId}`, label: `座位 · ${label(value)}` })), ...Object.values(world.tableActivities.locations).map(value => ({ value: `location:${value.locationId}`, label: `地点 · ${publicText(value.name) || "地点"}` }))];
  const selectedDestination = destinations.some(value => value.value === destination) ? destination : "";
  const holder = (): InventoryHolder | undefined => selectedDestination.startsWith("seat:")
    ? { kind: "seat", tableSeatId: selectedDestination.slice(5) }
    : selectedDestination.startsWith("location:") ? { kind: "location", locationId: selectedDestination.slice(9) } : undefined;

  useEffect(() => {
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    closeRef.current?.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onCloseRef.current(); } };
    document.addEventListener("keydown", escape);
    return () => { alive.current = false; document.removeEventListener("keydown", escape); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => { setActionItemId(undefined); setReplacement(undefined); setReason(""); setError(""); setNotice(""); }, [seat?.tableSeatId]);

  const run = async (proposal: RoomEventProposalV2, success: string, previous?: CheckRequestV2) => {
    if (disabled || inFlight.current) return false;
    inFlight.current = true; setBusy(true); setError(""); setNotice("");
    try {
      if (proposal.type === "check.requested") {
        const warning = await submitReplacingCheck(session, proposal, previous);
        if (warning && alive.current) setError(warning);
      } else await session.submitConfirmed(proposal);
      if (alive.current) setNotice(success);
      return true;
    }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); return false; }
    finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const submit = (action: InventoryAction, success: string) => run({ type: "table.action", audience: { kind: "room" }, payload: { action } }, success);
  const publish = async (payload: Extract<TableInventoryDrop, { mode: "kp-publish" }>) => {
    const target = holder(); if (!keeper || !target) return false;
    const { mode: _mode, ...item } = payload;
    return submit({ kind: "inventory.item.publish", ...item, holder: target }, `已放置“${publicText(item.name) || "道具"}”。`);
  };
  const drag = (event: DragEvent, payload: TableInventoryDrop) => {
    if (blocked) { event.preventDefault(); return; }
    event.dataTransfer.effectAllowed = payload.mode === "kp-publish" ? "copyMove" : "move";
    event.dataTransfer.setData(TABLE_INVENTORY_ITEM_DRAG_MIME, JSON.stringify(payload));
    onInventoryDrag?.(payload);
  };
  const moduleItemKey = (item: InventoryModuleItemV2) => JSON.stringify([item.sourceModuleId, item.sourceRevision, item.sourceItemId]);
  const publishedModuleItem = (item: InventoryModuleItemV2) => items.find(value =>
    value.sourceModuleId === item.sourceModuleId && value.sourceRevision === item.sourceRevision
    && (value.sourceItemId === item.sourceItemId || (item.legacySourceItemId !== undefined && value.sourceItemId === item.legacySourceItemId)));
  const modulePayload = (item: InventoryModuleItemV2, publicDescription: string): Extract<TableInventoryDrop, { mode: "kp-publish" }> => {
    const key = moduleItemKey(item);
    const existing = publishedModuleItem(item);
    if (existing) return { ...publishPayload(existing), description: publicDescription };
    let itemId = moduleIds.current.get(key);
    if (!itemId) { itemId = crypto.randomUUID(); moduleIds.current.set(key, itemId); }
    return { mode: "kp-publish", itemId, name: item.name, description: publicDescription, sourceItemId: item.sourceItemId, sourceModuleId: item.sourceModuleId, sourceRevision: item.sourceRevision };
  };
  const pending = (itemId: string) => Object.values(world.tableInventory?.handoffs ?? {}).some(value => value.itemId === itemId && value.status === "pending");
  const requestCheck = async (item: InventoryItem, confirmed?: CheckRequestV2) => {
    if (blocked || !canAct || !character || !reason.trim()) return;
    const previous = pendingPlayerCheck(world, character.id, session.localSeat.seatId);
    if (previous && previous.requestId !== confirmed?.requestId) { setReplacement(previous); return; }
    const skillName = skill.trim();
    const target = skillName ? character.skills.find(value => value.name === skillName)?.value : undefined;
    if (await run({ type: "check.requested", audience: { kind: "room" }, payload: {
      requestId: crypto.randomUUID(), characterId: character.id, characterName: character.name,
      targetItemId: item.itemId, targetItemName: item.name, skillName,
      ...(skillName ? { suggestedSkillName: skillName, suggestedDifficulty: difficulty } : {}),
      ...(target !== undefined && Number.isInteger(target) && target >= 1 && target <= 100 ? { proposedTarget: target } : {}), reason: reason.trim(),
    } }, "行动已提交，等待 KP 裁定。", previous)) { setReplacement(undefined); setActionItemId(undefined); setReason(""); }
  };

  if (toolbox && !keeper) return null;
  return createPortal(<aside role="dialog" aria-modal="false" aria-labelledby={headingId} onDragEnd={() => onInventoryDrag?.()} className="fixed bottom-3 right-3 z-50 flex h-[min(32rem,55dvh)] w-[min(26rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-xl border border-brass/40 bg-zinc-950 text-ink shadow-2xl">
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-800 p-4"><h2 id={headingId} className="font-display text-xl text-brass">{toolbox ? "KP 道具箱" : `${label(actualSeat ?? seat)}的背包`}</h2><Button ref={closeRef} type="button" variant="ghost" aria-label="关闭背包与道具箱" onClick={onClose}>关闭</Button></header>
    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
      <p className="text-xs leading-5 text-zinc-400">{toolbox ? "把道具拖到上方调查员席位，或选择座位、公开地点后放置。这里只填写玩家可以看到的名称与外观。" : "可将自己持有的道具拖到同地点调查员的席位，请对方确认接收；也可以使用下方的递交按钮。"}</p>
      {error && <p role="alert" className="rounded border border-red-900 p-2 text-sm text-red-300">{error}</p>}
      {notice && <p role="status" className="text-sm text-brass">{notice}</p>}
      {toolbox ? <>
        <label className="grid gap-1 text-sm">放置到<select aria-label="道具放置目标" className={fieldClass} disabled={blocked} value={selectedDestination} onChange={event => setDestination(event.target.value)}><option value="">选择调查员座位或公开地点…</option>{destinations.map(value => <option key={value.value} value={value.value}>{value.label}</option>)}</select></label>
        <form className="grid gap-2 rounded-lg border border-zinc-800 p-3" onSubmit={async event => {
          event.preventDefault();
          if (!name.trim() || blocked) return;
          const saved = await publish({ mode: "kp-publish", itemId: crypto.randomUUID(), name: name.trim(), description });
          if (saved && alive.current) { setName(""); setDescription(""); }
        }}>
          <h3 className="text-sm text-brass">新建公开道具</h3>
          <label className="grid gap-1 text-xs">道具名称<Input aria-label="道具名称" value={name} maxLength={240} disabled={blocked} onChange={event => setName(event.target.value)} required /></label>
          <label className="grid gap-1 text-xs">公开外观（可选）<Textarea aria-label="道具公开外观" value={description} maxLength={8000} disabled={blocked} onChange={event => setDescription(event.target.value)} /></label>
          <Button type="submit" disabled={blocked || !name.trim() || !selectedDestination}>创建并放置</Button>
        </form>
        <section aria-label="已公开道具" className="space-y-2">
          <h3 className="text-sm text-brass">已公开道具 · {items.length}</h3>
          {!items.length && <p className="text-xs text-zinc-500">还没有公开道具。</p>}
          {items.map(item => <article key={item.itemId} draggable={!blocked} onDragStart={event => drag(event, publishPayload(item))}
            aria-label={`公开道具：${item.name}`} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
            <InventoryItemHeading name={item.name} draggable={!blocked} />
            {item.description && <p className="whitespace-pre-wrap break-words text-xs text-zinc-400">{item.description}</p>}
            <p className="text-xs text-zinc-500">{holderLabel(item)}</p>
            <Button type="button" variant="secondary" disabled={blocked || !selectedDestination} aria-label={`放置${item.name}`}
              onClick={() => void publish(publishPayload(item))}>放置到所选位置</Button>
          </article>)}
        </section>
        <section aria-label="模组道具" className="space-y-2">
          <h3 className="text-sm text-brass">模组道具 · {moduleItems.length}</h3>
          {!moduleItems.length && <p className="text-xs text-zinc-500">本桌没有可用的模组道具，也可以直接新建。</p>}
          {moduleItems.map(source => {
            const item = publicItem(source);
            const key = moduleItemKey(item);
            const published = publishedModuleItem(item);
            const draft = moduleDescriptions[key] ?? { text: published?.description ?? item.description, reviewed: Boolean(published) || !item.description };
            const ready = !blocked && draft.reviewed;
            return <article key={key} draggable={ready}
              onDragStart={event => { if (ready) drag(event, modulePayload(item, draft.text)); else event.preventDefault(); }}
              aria-label={`模组道具：${item.name}`} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
              <InventoryItemHeading name={item.name} draggable={ready} />
              <label className="block text-xs text-zinc-300">公开外观
                <Textarea maxLength={8000} disabled={blocked} value={draft.text} onChange={event =>
                  setModuleDescriptions(current => ({ ...current, [key]: { text: event.target.value, reviewed: false } }))}
                  placeholder="只保留玩家拿到道具时能看到的描述" />
              </label>
              {!draft.reviewed && <Button type="button" variant="secondary" disabled={blocked}
                onClick={() => setModuleDescriptions(current => ({ ...current, [key]: { text: publicText(draft.text), reviewed: true } }))}>确认公开外观</Button>}
              <Button type="button" variant="secondary" disabled={!ready || !selectedDestination} aria-label={`公开${item.name}`}
                onClick={() => void publish(modulePayload(item, draft.text))}>公开到所选位置</Button>
            </article>;
          })}
        </section>
      </> : <>
        {!actualSeat && <p role="status" className="text-sm text-zinc-400">该座位已移除。</p>}
        {!character && <p className="text-sm text-zinc-400">请先在座位放置调查员角色卡。</p>}
        <section aria-label="持有道具" className="space-y-2">
          <h3 className="text-sm text-brass">持有道具 · {held.length}</h3>
          {!held.length && <p className="text-sm text-zinc-500">背包暂时是空的。</p>}
          {held.map(item => {
            const recipient = targets.find(value => value.tableSeatId === recipients[item.itemId]);
            const awaitingResponse = pending(item.itemId);
            const handoffDisabled = blocked || awaitingResponse;
            return <article key={item.itemId} draggable={canAct && !blocked} onDragStart={event => {
              if (canAct && actualSeat) drag(event, { mode: "peer-handoff", itemId: item.itemId, fromTableSeatId: actualSeat.tableSeatId });
              else event.preventDefault();
            }} aria-label={`持有道具：${item.name}`} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
              <InventoryItemHeading name={item.name} draggable={canAct && !blocked} />
              {item.description && <p className="whitespace-pre-wrap break-words text-sm leading-5 text-zinc-300">{item.description}</p>}
              {canAct && <>
                <div className="flex flex-wrap gap-2">
                  <select aria-label={`递交${item.name}的对象`} className={`${fieldClass} flex-1`} disabled={handoffDisabled}
                    value={recipient?.tableSeatId ?? ""} onChange={event => setRecipients(previous => ({ ...previous, [item.itemId]: event.target.value }))}>
                    <option value="">选择同地点调查员…</option>
                    {targets.map(value => <option key={value.tableSeatId} value={value.tableSeatId}>{label(value)}</option>)}
                  </select>
                  <Button type="button" variant="secondary" aria-label={`递交${item.name}`} disabled={handoffDisabled || !recipient} onClick={() => {
                    if (!actualSeat || !recipient) return;
                    void submit({ kind: "inventory.handoff.offer", handoffId: crypto.randomUUID(), itemId: item.itemId,
                      fromTableSeatId: actualSeat.tableSeatId, toTableSeatId: recipient.tableSeatId }, "递交已发出，等待对方接收。");
                  }}>递交</Button>
                </div>
                {awaitingResponse && <p className="text-xs text-amber-300">等待对方回应递交。</p>}
                {!awaitingResponse && !targets.length && <p className="text-xs text-zinc-500">当前没有同地点且已放置角色卡的其他调查员。</p>}
                <Button type="button" variant="ghost" aria-expanded={actionItemId === item.itemId} aria-label={`对${item.name}发起行动`} disabled={blocked}
                  onClick={() => { setActionItemId(actionItemId === item.itemId ? undefined : item.itemId); setReplacement(undefined); setReason(""); setSkill(""); }}>对道具行动 / 申请检定</Button>
                {actionItemId === item.itemId && <form className="grid gap-2 border-t border-zinc-800 pt-2"
                  onSubmit={event => { event.preventDefault(); void requestCheck(item); }}>
                  <label className="grid gap-1 text-xs">行动说明
                    <Textarea aria-label={`对${item.name}的行动说明`} value={reason} maxLength={1000} disabled={blocked} required
                      onChange={event => setReason(event.target.value)} placeholder="想用这个道具做什么？" />
                  </label>
                  <label className="grid gap-1 text-xs">建议技能（选填）
                    <Input aria-label={`对${item.name}的建议技能`} value={skill} maxLength={160} disabled={blocked} placeholder="留空由 KP 裁定技能，或填建议技能（如：锁匠）" onChange={event => setSkill(event.target.value)} />
                  </label>
                  <label className="grid gap-1 text-xs">建议难度
                    <select aria-label={`对${item.name}的建议难度`} className={fieldClass} value={difficulty} disabled={blocked}
                      onChange={event => setDifficulty(event.target.value as CheckDifficulty)}>
                      <option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option>
                    </select>
                  </label>
                  {replacement ? <ReplaceCheckPrompt request={replacement} disabled={blocked || !reason.trim()}
                    onConfirm={() => void requestCheck(item, replacement)} onCancel={() => setReplacement(undefined)} />
                    : <Button type="submit" disabled={blocked || !reason.trim()}>提交行动，等待 KP 裁定</Button>}
                </form>}
              </>}
            </article>;
          })}
        </section>
        <section aria-label="所在地点道具" className="space-y-2">
          <h3 className="text-sm text-brass">{publicText(location?.name ?? "") || "所在地点"}的道具 · {nearby.length}</h3>
          {!nearby.length && <p className="text-xs text-zinc-500">当前地点没有公开道具。</p>}
          {nearby.map(item => <article key={item.itemId} className="space-y-2 rounded-lg border border-zinc-800 p-3">
            <InventoryItemHeading name={item.name} />
            {item.description && <p className="whitespace-pre-wrap break-words text-xs text-zinc-400">{item.description}</p>}
            {canAct && <Button type="button" variant="secondary" disabled={blocked || !canPickup} aria-label={`拾取${item.name}入包`} onClick={() => {
              if (actualSeat && canPickup) void submit({ kind: "inventory.item.pickup", itemId: item.itemId, tableSeatId: actualSeat.tableSeatId }, `已拾取“${item.name}”。`);
            }}>拾取入包</Button>}
          </article>)}
          {canAct && nearby.length > 0 && !canPickup && <p className="text-xs text-amber-300">请等待 KP 将你的现场视角与所在地点对齐后拾取。</p>}
        </section>
      </>}
    </div>
  </aside>, document.body);
}
