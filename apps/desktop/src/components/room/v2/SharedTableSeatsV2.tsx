import { useEffect, useRef, useState, type DragEvent } from "react";
import { SHARED_TABLE_SEAT_LIMIT, type AssetDescriptorV1, type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2, type SeatV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import { auditCharacterCreation, characterPromptWithBriefing, currentCharacterBriefing } from "../../../lib/character-creation-guidance";
import { cardForTable, prepareGeneratedCharacter } from "../../../lib/table-seating";
import { sessionCanKeep } from "./table-authority-ui";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { RoomTaskDialog } from "./RoomTaskDialog";
import type { ResolveRoomAssetV2 } from "./ArtifactAttachmentViewerV2";
import { SeatAppearanceEditor, SeatMediaTile } from "./SeatMediaV2";
import { resolveCardPortrait } from "../../../lib/seat-media";
import { SeatActionBubblesV2 } from "./SeatActionBubblesV2";
import { readTableInventoryDrop, sameInventoryLocation, SeatInventoryDrawerV2, TABLE_INVENTORY_ITEM_DRAG_MIME, type InventoryModuleItemV2, type TableInventoryDrop } from "./SeatInventoryDrawerV2";

export interface TableSeatingPropsV2 {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  participants: readonly SeatV2[];
  disabled?: boolean;
  requestCharacterDraft?: (prompt: string, playerName: string) => Promise<Coc7Character>;
  aiDraftStage?: string;
  resolveAsset?: ResolveRoomAssetV2;
}

const roleName = (seat: TableSeatV2) => seat.gameRole === "keeper" ? "KP" : seat.gameRole === "investigator" ? "调查员" : "待选分工";

/** Shared tables show physical seats once; controls belong to the selected seat. */
export function SharedTableSeatsV2({ session, world, participants, disabled, requestCharacterDraft, aiDraftStage, resolveAsset, moduleItems, onJumpToCheck, onInventoryDropError, onShowCharacterLocation }: TableSeatingPropsV2 & {
  moduleItems?: readonly InventoryModuleItemV2[];
  onJumpToCheck?(requestId: string): void;
  onInventoryDropError?(message?: string): void;
  onShowCharacterLocation?(characterId: string): void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [inventory, setInventory] = useState<{ kind: "toolbox" } | { kind: "seat"; tableSeatId: string }>();
  const [library, setLibrary] = useState<PersonalCharacterV2[]>([]);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [draggedItem, setDraggedItem] = useState<TableInventoryDrop>();
  const [dragOverSeatId, setDragOverSeatId] = useState<string>();
  const [dropFeedback, setDropFeedback] = useState<{ seatId: string; label: string }>();
  const dropFeedbackTimer = useRef<ReturnType<typeof setTimeout>>();
  const inFlight = useRef(false);
  const alive = useRef(true);
  const latestWorld = useRef(world); latestWorld.current = world;
  const positions = [...world.tableSeats.values()];
  const selected = selectedId ? world.tableSeats.get(selectedId) : undefined;
  const canKeep = sessionCanKeep(session);
  const canManageTable = session.isHost || canKeep;
  const briefing = currentCharacterBriefing(world);
  const blocked = disabled || Boolean(busy);
  const label = (seat: TableSeatV2) => seat.occupantKind === "human"
    ? participants.find(item => item.seatId === seat.occupantSeatId)?.displayName ?? world.members.get(seat.occupantSeatId ?? "")?.displayName ?? seat.name
    : seat.name;
  useEffect(() => {
    alive.current = true;
    void getRepository().then(repository => repository.listPersonalCharactersV2()).then(cards => { if (alive.current) setLibrary(cards); }).catch(cause => { if (alive.current) setError(String(cause)); });
    return () => { alive.current = false; clearTimeout(dropFeedbackTimer.current); };
  }, []);
  useEffect(() => { if (selectedId && !world.tableSeats.has(selectedId)) setSelectedId(undefined); }, [selectedId, world]);
  const run = async (id: string, action: () => Promise<unknown>, reportError: (message: string) => void = setError) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(id); setError(undefined); setNotice(undefined);
    try { await action(); } catch (cause) { if (alive.current) reportError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; if (alive.current) setBusy(undefined); }
  };
  const submit = (proposal: RoomEventProposalV2) => session.submitConfirmed(proposal);
  const openBackpack = (seat: TableSeatV2) => {
    setSelectedId(undefined);
    setInventory({ kind: "seat", tableSeatId: seat.tableSeatId });
  };
  const inventorySeat = inventory?.kind === "seat" ? world.tableSeats.get(inventory.tableSeatId) : undefined;
  const reportDropError = onInventoryDropError ?? setError;
  const resetInventoryDrag = (payload?: TableInventoryDrop) => {
    setDraggedItem(payload);
    setDragOverSeatId(undefined);
  };
  const canDropInventory = (seat: TableSeatV2, drop = draggedItem) => {
    if (blocked || seat.gameRole !== "investigator" || !drop) return false;
    if (drop.mode === "kp-publish") return canKeep;
    const from = world.tableSeats.get(drop.fromTableSeatId);
    return Boolean(from && (from.occupantSeatId ?? from.keeperSeatId) === session.localSeat.seatId
      && from.tableSeatId !== seat.tableSeatId && sameInventoryLocation(world, from, seat));
  };
  const receiveDrop = (seat: TableSeatV2, label: string) => {
    if (!alive.current) return;
    clearTimeout(dropFeedbackTimer.current);
    setDropFeedback({ seatId: seat.tableSeatId, label });
    dropFeedbackTimer.current = setTimeout(() => setDropFeedback(undefined), 1200);
  };
  const dropInventory = (event: DragEvent<HTMLLIElement>, seat: TableSeatV2) => {
    if (!event.dataTransfer.types.includes(TABLE_INVENTORY_ITEM_DRAG_MIME)) return;
    event.preventDefault();
    resetInventoryDrag();
    if (blocked || seat.gameRole !== "investigator") return;
    const drop = readTableInventoryDrop(event.dataTransfer);
    if (!drop) { reportDropError("无法读取拖入的道具，请重新拖动。"); return; }
    if (drop.mode === "kp-publish") {
      if (!canKeep) return;
      const { itemId, name, description, sourceItemId, sourceModuleId, sourceRevision } = drop;
      onInventoryDropError?.(undefined);
      void run(seat.tableSeatId, async () => {
        const existing = world.tableInventory.items[itemId]?.holder;
        await submit({
          type: "table.action", audience: { kind: "room" },
          payload: { action: { kind: "inventory.item.publish", itemId, name, description,
            holder: { kind: "seat", tableSeatId: seat.tableSeatId },
            ...(sourceItemId !== undefined ? { sourceItemId } : {}),
            ...(sourceModuleId !== undefined ? { sourceModuleId } : {}),
            ...(sourceRevision !== undefined ? { sourceRevision } : {}) } },
        });
        receiveDrop(seat, existing?.kind === "seat" && existing.tableSeatId === seat.tableSeatId ? "已入包" : "+1 已入包");
      }, reportDropError);
      return;
    }
    const from = world.tableSeats.get(drop.fromTableSeatId);
    if (!from || (from.occupantSeatId ?? from.keeperSeatId) !== session.localSeat.seatId || from.tableSeatId === seat.tableSeatId) return;
    onInventoryDropError?.(undefined);
    void run(seat.tableSeatId, async () => {
      await submit({
        type: "table.action", audience: { kind: "room" },
        payload: { action: { kind: "inventory.handoff.offer", handoffId: crypto.randomUUID(),
          itemId: drop.itemId, fromTableSeatId: from.tableSeatId, toTableSeatId: seat.tableSeatId } },
      });
      receiveDrop(seat, "已递出");
    }, reportDropError);
  };
  const assign = async (seat: TableSeatV2, character: Coc7Character | null, portraitAsset?: AssetDescriptorV1) => {
    const previous = seat.characterId ? latestWorld.current.latestCharacters.get(seat.characterId) : undefined;
    if (previous && previous.id !== character?.id) {
      const repository = await getRepository();
      const records = await repository.listPersonalCharactersV2();
      const existing = records.find(record => record.characterId === previous.id);
      const now = new Date().toISOString();
      await repository.savePersonalCharacterV2({ ...existing, characterId: previous.id, revision: (existing?.revision ?? 0) + 1, character: previous, privateNotes: existing?.privateNotes ?? "", ...(seat.portrait?.assetId ? { avatarAssetId: seat.portrait.assetId } : {}), createdAt: existing?.createdAt ?? now, updatedAt: now });
      if (alive.current) setLibrary(await repository.listPersonalCharactersV2());
    }
    await submit({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId, character, portrait: portraitAsset ?? null } });
    if (previous && previous.id !== character?.id && alive.current) setNotice(`“${previous.name}”已存入你的角色库，可再次放回座位。`);
  };
  const generate = async (seat: TableSeatV2) => {
    if (!requestCharacterDraft || !briefing) return;
    const playerName = participants.find(item => item.seatId === seat.occupantSeatId)?.displayName ?? session.localSeat.displayName;
    const generated = prepareGeneratedCharacter(await requestCharacterDraft(characterPromptWithBriefing(`为${seat.name}创建一名适合本团时代、公开背景和调查动机的调查员。完整填写属性、职业、技能及人物背景，供玩家认领后修改。`, briefing), playerName), briefing);
    const character = cardForTable(generated, seat, latestWorld.current, true);
    const repository = await getRepository();
    const now = new Date().toISOString();
    await repository.savePersonalCharacterV2({ characterId: character.id, revision: 1, character, privateNotes: "", createdAt: now, updatedAt: now });
    if (!alive.current) return;
    setLibrary(await repository.listPersonalCharactersV2());
    const currentSeat = latestWorld.current.tableSeats.get(seat.tableSeatId);
    if (!currentSeat || currentSeat.occupantSeatId !== seat.occupantSeatId || currentSeat.characterId !== seat.characterId || currentSeat.gameRole !== seat.gameRole || currentSeat.aiAssignmentId !== seat.aiAssignmentId) throw new Error("生成期间座位发生了变化。新卡已保存到你的角色库，请重新选择放置位置。");
    await assign(currentSeat, character);
    setNotice(`“${character.name}”已放在${seat.name}，也已存入你的角色库。可打开详细车卡调整点数与背景。`);
  };
  const cards = [...new Map([
    ...[...world.latestCharacters.values()].filter(card => card.ownerPeerId === session.localSeat.seatId && !positions.some(seat => seat.characterId === card.id)).map((character): [string, PersonalCharacterV2] => [character.id, { characterId: character.id, revision: 1, character, privateNotes: "", createdAt: character.updatedAt, updatedAt: character.updatedAt }]),
    ...library.map((record): [string, PersonalCharacterV2] => [record.characterId, record]),
  ]).values()];
  const mine = selected?.occupantSeatId === session.localSeat.seatId;
  const ai = selected?.occupantKind === "ai";
  const empty = selected ? !selected.occupantSeatId : false;
  const canManage = Boolean(selected && (mine || (canManageTable && (ai || empty))));
  const investigator = selected?.gameRole === "investigator";
  const character = selected?.characterId ? world.latestCharacters.get(selected.characterId) : undefined;
  const issues = character && canManage ? auditCharacterCreation(character, briefing).issues : [];
  return <section id="room-table-seats" aria-label="桌上座位与分工" className="min-w-0 border-b border-zinc-800 bg-zinc-950/70 px-3 py-2 sm:px-5">
    <div className="flex min-w-0 items-center justify-center gap-2 sm:gap-3">
      <ul aria-label="桌上座位" className="flex min-w-0 list-none items-center gap-2 overflow-x-auto px-1 py-1.5 sm:gap-3">
        {positions.map(seat => <InteractiveSeatTile key={seat.tableSeatId} seat={seat} session={session} world={world}
          label={label} selected={selectedId === seat.tableSeatId}
          backpackOpen={inventorySeat?.tableSeatId === seat.tableSeatId && inventorySeat?.gameRole === "investigator"}
          resolveAsset={resolveAsset} disabled={blocked} onSelect={() => { setInventory(undefined); setSelectedId(seat.tableSeatId); }}
          onOpenBackpack={() => openBackpack(seat)} onDrop={dropInventory} onJumpToCheck={onJumpToCheck}
          dropEligible={canDropInventory(seat)} dragOver={dragOverSeatId === seat.tableSeatId}
          dropFeedback={dropFeedback?.seatId === seat.tableSeatId ? dropFeedback.label : undefined}
          onDragTarget={over => setDragOverSeatId(current => over ? seat.tableSeatId : current === seat.tableSeatId ? undefined : current)}
          onShowCharacterLocation={onShowCharacterLocation && (characterId => {
            resetInventoryDrag();
            setInventory(undefined);
            onShowCharacterLocation(characterId);
          })} />)}
      </ul>
      {canManageTable && <div className="grid h-[108px] w-10 shrink-0 gap-1.5 sm:h-[116px] sm:w-12">
        <Button type="button" variant="ghost" className="h-full w-full rounded-xl border border-dashed border-zinc-700 bg-zinc-900/40 p-0 text-2xl text-zinc-500" aria-label="添加座位" title="添加座位" disabled={blocked || positions.length >= SHARED_TABLE_SEAT_LIMIT} onClick={() => void run("new", () => session.createEmptyTableSeat(`座位 ${positions.length + 1}`))}>+</Button>
        {canKeep && <Button type="button" variant="secondary" className="h-full w-full whitespace-normal p-1 text-[11px]" aria-label="道具箱 / 派发道具" title="派发道具" aria-haspopup="dialog" aria-expanded={inventory?.kind === "toolbox"} onClick={() => setInventory({ kind: "toolbox" })}>道具箱</Button>}
      </div>}
    </div>
    {(session.gameRole ?? "unassigned") === "unassigned" && <p className="pb-1 text-center text-xs text-brass">点击自己的席位，选择 KP 或调查员。</p>}
    {positions.length === 0 && <p className="py-1 text-xs text-zinc-400">正在安排你的座位，请稍候。</p>}
    {!selected && <SeatMessages busy={busy} stage={aiDraftStage} error={error} notice={notice} />}
    {selected && <RoomTaskDialog key={selected.tableSeatId} title={label(selected)} onClose={() => setSelectedId(undefined)}>
      <p className="text-xs text-zinc-400">{mine ? "我的座位 · " : ai ? "AI · " : empty ? "" : "真人 · "}{empty ? "空位 · 可安排" : roleName(selected)}</p>
      {mine && <div aria-label="选择我的桌上角色" className="mt-4"><p className="text-sm text-zinc-300">{selected.gameRole === "unassigned" ? "你已经入座，选择本团分工" : "选择我在本团的分工"}</p><div className="mt-3 flex flex-wrap gap-2"><Button aria-pressed={selected.gameRole === "keeper"} variant={selected.gameRole === "keeper" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("keeper"))}>我来当 KP</Button><Button aria-pressed={selected.gameRole === "investigator"} variant={selected.gameRole === "investigator" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("investigator"))}>我来当调查员</Button>{selected.gameRole !== "unassigned" && <Button variant="ghost" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("unassigned"))}>暂不分工</Button>}</div></div>}
      {canManageTable && empty && <div className="mt-4 flex flex-wrap gap-2"><Button variant="secondary" aria-pressed={ai && selected.gameRole === "keeper"} disabled={blocked} onClick={() => void run(selected.tableSeatId, () => session.assignAiSeat(selected.tableSeatId, "keeper", ai ? selected.name : "AI KP"))}>设为 AI KP</Button><Button variant="secondary" aria-pressed={ai && selected.gameRole === "investigator"} disabled={blocked} onClick={() => void run(selected.tableSeatId, () => session.assignAiSeat(selected.tableSeatId, "investigator", ai ? selected.name : "AI 调查员"))}>设为 AI 调查员</Button></div>}
      {!mine && !ai && !empty && <p className="mt-4 text-sm text-zinc-300">分工由这位朋友自己选择。</p>}
      {investigator && <p className="mt-4 text-sm text-ink">{character ? `${character.name} · ${character.occupation || "职业待填写"}` : "尚未放置角色卡"}</p>}
      {investigator && <Button type="button" variant="secondary" className="mt-2" onClick={() => openBackpack(selected)}>🎒 打开背包</Button>}
      {selected.gameRole === "keeper" && <p className="mt-4 text-sm text-zinc-300">负责主持与推进剧情。</p>}
      {canManage && (mine || ai) && <SeatAppearanceEditor session={session} seat={selected} disabled={blocked} resolveAsset={resolveAsset} />}
      {canManage && investigator && <>
        {issues.length > 0 && <p className="mt-2 text-xs text-amber-300">车卡待调整：{issues[0]}{issues.length > 1 ? `（共 ${issues.length} 项）` : ""}</p>}
        <div className="mt-3 flex flex-wrap gap-2"><Button variant="secondary" disabled={blocked} onClick={() => useAppStore.getState().openTableCharacter(world.roomId!, selected.tableSeatId)}>{character ? "查看并修改角色卡" : "详细车卡"}</Button>{!character && <Button variant="secondary" disabled={blocked || !requestCharacterDraft || !briefing} onClick={() => void run(selected.tableSeatId, () => generate(selected))}>{busy === selected.tableSeatId ? aiDraftStage || "正在生成…" : "按模组背景 AI 车卡"}</Button>}</div>
        <SharedLibraryPicker cards={cards} seat={selected} disabled={blocked} onPlace={record => void run(selected.tableSeatId, async () => assign(selected, cardForTable(record.character, selected, latestWorld.current, true), await resolveCardPortrait(record.avatarAssetId)))} />
        {!character && !briefing && <p className="mt-2 text-xs text-zinc-500">AI 车卡需要 KP 先确认本团公开背景。</p>}
        {character && <Button variant="ghost" className="mt-2 text-xs" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => assign(selected, null))}>从座位取下角色卡</Button>}
      </>}
      {canManageTable && (mine || ai || empty) && <SharedSeatName seat={selected} disabled={blocked} onSave={name => void run(selected.tableSeatId, () => submit({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId, name } }))} />}
      {canManage && ai && <Button variant="ghost" className="mt-3 text-xs" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => submit({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId } }))}>移除 AI</Button>}
      <SeatMessages busy={busy} stage={aiDraftStage} error={error} notice={notice} />
    </RoomTaskDialog>}
    {inventory?.kind === "toolbox" && canKeep && <SeatInventoryDrawerV2 key="toolbox" session={session} world={world} displayName={label} moduleItems={moduleItems} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
    {inventorySeat?.gameRole === "investigator" && <SeatInventoryDrawerV2 key={`backpack:${inventorySeat.tableSeatId}`} session={session} world={world} seat={inventorySeat} displayName={label} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
  </section>;
}

function InteractiveSeatTile({ seat, session, world, label, selected, backpackOpen, resolveAsset, disabled, onSelect, onOpenBackpack, onDrop, onJumpToCheck, dropEligible, dragOver, dropFeedback, onDragTarget, onShowCharacterLocation }: {
  seat: TableSeatV2; session: RoomSessionV2; world: RoomWorldStateV2; label(seat: TableSeatV2): string;
  selected: boolean; backpackOpen: boolean; resolveAsset?: ResolveRoomAssetV2; disabled?: boolean;
  onSelect(): void; onOpenBackpack(): void; onDrop(event: DragEvent<HTMLLIElement>, seat: TableSeatV2): void;
  onJumpToCheck?(requestId: string): void;
  dropEligible: boolean; dragOver: boolean; dropFeedback?: string;
  onDragTarget(over: boolean): void;
  onShowCharacterLocation?(characterId: string): void;
}) {
  const [anchor, setAnchor] = useState<HTMLLIElement | null>(null);
  const own = seat.occupantSeatId === session.localSeat.seatId;
  const card = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
  const displayName = label(seat);
  const investigator = seat.gameRole === "investigator";
  const items = investigator ? Object.values(world.tableInventory?.items ?? {}).filter(item => item.holder.kind === "seat" && item.holder.tableSeatId === seat.tableSeatId) : [];
  const showBackpack = investigator && (items.length > 0 || own || sessionCanKeep(session));
  const characterId = investigator ? seat.characterId : undefined;
  const locationId = characterId ? world.tableActivities?.characterLocations?.[characterId] : undefined;
  const locationName = (locationId && world.tableActivities?.locations?.[locationId]?.name) || "未入场";
  const highlight = dropEligible && dragOver;
  const trackDrag = (event: DragEvent<HTMLLIElement>) => {
    if (!dropEligible || !event.dataTransfer.types.includes(TABLE_INVENTORY_ITEM_DRAG_MIME)) return;
    event.preventDefault();
    onDragTarget(true);
  };
  return <li ref={setAnchor} className="relative shrink-0" onDragEnter={trackDrag} onDragOver={trackDrag} onDragLeave={event => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX >= rect.left && event.clientX < rect.right && event.clientY >= rect.top && event.clientY < rect.bottom) return;
    onDragTarget(false);
  }} onDrop={investigator ? event => onDrop(event, seat) : undefined}>
    <button id={own ? "room-own-table-seat" : undefined} type="button" aria-label={`${displayName} · ${seat.occupantKind === "ai" ? "AI · " : !seat.occupantSeatId ? "空位" : "真人"}${seat.occupantSeatId ? ` · ${roleName(seat)}` : ""}${own ? " · 我的座位" : ""}`} aria-haspopup="dialog" aria-expanded={selected} onClick={onSelect} className={`group relative block h-[108px] w-[164px] overflow-hidden rounded-xl border text-left transition hover:border-zinc-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brass sm:h-[116px] sm:w-[184px] ${own ? "border-brass/80 ring-1 ring-brass/20" : "border-zinc-700"}`}>
      <SeatTileContents seat={seat} character={card} displayName={displayName} mine={own} resolveAsset={resolveAsset} />
    </button>
    {characterId && onShowCharacterLocation && <button type="button" title={locationName} aria-label={`查看${displayName}的位置：${locationName}`}
      onClick={event => { event.stopPropagation(); onShowCharacterLocation(characterId); }}
      className="absolute left-1.5 top-1.5 z-10 max-w-[calc(100%-3.5rem)] truncate rounded-full border border-zinc-700 bg-zinc-950/90 px-1.5 py-1 text-[10px] text-zinc-200 hover:border-brass focus-visible:outline focus-visible:outline-brass">📍 {locationName}</button>}
    {showBackpack && <button type="button" aria-label={`${displayName}的背包（${items.length}）`} aria-haspopup="dialog" aria-expanded={backpackOpen} onClick={onOpenBackpack}
      className="absolute right-1.5 top-1.5 z-10 min-h-7 rounded-full border border-zinc-700 bg-zinc-950/90 px-2 text-xs text-zinc-100 hover:border-brass focus-visible:outline focus-visible:outline-2 focus-visible:outline-brass">
      🎒{items.length > 0 ? ` ${items.length}` : ""}
    </button>}
    {(highlight || dropFeedback) && <div className={`pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-xl border ring-2 ${highlight ? "border-brass bg-brass/15 ring-brass" : "border-emerald-400 bg-emerald-400/15 ring-emerald-400"}`}>
      <span role={highlight ? undefined : "status"} className={`rounded-full bg-zinc-950/95 px-2 py-1 text-xs font-semibold ${highlight ? "text-brass" : "text-emerald-300"}`}>{highlight ? "松手递入背包" : dropFeedback}</span>
    </div>}
    <SeatActionBubblesV2 session={session} world={world} seat={seat} anchor={anchor} displayName={label} disabled={disabled} onJumpToCheck={onJumpToCheck} />
  </li>;
}

export function SharedTableSeatsReadOnlyV2({ world, participants, resolveAsset, localSeatId }: {
  world: RoomWorldStateV2; participants: readonly SeatV2[]; resolveAsset?: ResolveRoomAssetV2; localSeatId?: string;
}) {
  return <section id="room-table-seats" aria-label="桌上座位与分工" className="min-w-0 border-b border-zinc-800 bg-zinc-950/70 px-3 py-2 sm:px-5">
    <ul aria-label="桌上座位" className="flex min-w-0 list-none items-center gap-2 overflow-x-auto py-1.5 sm:gap-3">
      {[...world.tableSeats.values()].map(seat => {
        const displayName = seat.occupantKind === "human" ? participants.find(item => item.seatId === seat.occupantSeatId)?.displayName ?? world.members.get(seat.occupantSeatId ?? "")?.displayName ?? seat.name : seat.name;
        const character = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
        const mine = Boolean(localSeatId && seat.occupantSeatId === localSeatId);
        return <li key={seat.tableSeatId} className="shrink-0"><article aria-label={displayName} className={`relative block h-[108px] w-[164px] overflow-hidden rounded-xl border text-left sm:h-[116px] sm:w-[184px] ${mine ? "border-brass/80 ring-1 ring-brass/20" : "border-zinc-700"}`}><SeatTileContents seat={seat} character={character} displayName={displayName} mine={mine} resolveAsset={resolveAsset} readOnly /></article></li>;
      })}
    </ul>
  </section>;
}

function SeatTileContents({ seat, character, displayName, mine, resolveAsset, readOnly }: {
  seat: TableSeatV2; character?: Coc7Character; displayName: string; mine?: boolean; resolveAsset?: ResolveRoomAssetV2; readOnly?: boolean;
}) {
  return <><span className="absolute inset-0"><SeatMediaTile seat={seat} character={character} displayName={displayName} mine={mine} resolveAsset={resolveAsset} /></span>
            <span className={`absolute inset-x-0 bottom-0 flex min-w-0 items-end justify-between gap-2 pb-2.5 pr-3 ${seat.occupantSeatId ? "pl-12" : "pl-3"}`}><span className="min-w-0"><span className="block truncate text-xs font-semibold text-zinc-100">{displayName}{mine ? "（我）" : ""}</span><span className="mt-0.5 block truncate text-[10px] text-zinc-300">{!seat.occupantSeatId ? readOnly ? "空位" : "空位 · 可安排" : `${seat.occupantKind === "ai" ? "AI · " : ""}${roleName(seat)}${character && seat.gameRole === "investigator" ? ` · ${character.name}` : ""}`}</span></span><span aria-hidden="true" className={`mb-1 h-1.5 w-1.5 shrink-0 rounded-full ${!seat.occupantSeatId ? "border border-zinc-500" : seat.occupantKind === "ai" ? "bg-violet-300" : "bg-emerald-300"}`} /></span></>;
}

function SeatMessages({ busy, stage, error, notice }: { busy?: string; stage?: string; error?: string; notice?: string }) {
  return <>{busy && <p role="status" className="mt-2 text-xs text-brass">{stage || "正在处理，请稍候…"}</p>}{error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}{notice && <p role="status" className="mt-2 text-sm text-brass">{notice}</p>}</>;
}

function SharedSeatName({ seat, disabled, onSave }: { seat: TableSeatV2; disabled?: boolean; onSave(name: string): void }) {
  const [name, setName] = useState(seat.name);
  useEffect(() => setName(seat.name), [seat.name]);
  return <details className="mt-4 text-xs text-zinc-400"><summary className="cursor-pointer">修改座位名称</summary><div className="mt-2 flex gap-2"><Input aria-label={`${seat.name}的名称`} maxLength={80} value={name} onChange={event => setName(event.target.value)} disabled={disabled} /><Button variant="secondary" disabled={disabled || !name.trim() || name.trim() === seat.name} onClick={() => onSave(name.trim())}>保存名称</Button></div></details>;
}

function SharedLibraryPicker({ cards, seat, disabled, onPlace }: { cards: PersonalCharacterV2[]; seat: TableSeatV2; disabled?: boolean; onPlace(card: PersonalCharacterV2): void }) {
  const [id, setId] = useState("");
  return <div className="mt-3 flex flex-wrap gap-2"><select className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 p-2 text-xs" aria-label={`${seat.name}的角色库`} disabled={disabled} value={id} onChange={event => setId(event.target.value)}><option value="">{cards.length ? "从我的角色库选择…" : "角色库为空，可先详细车卡"}</option>{cards.map(record => <option key={record.characterId} value={record.characterId}>{record.character.name} · {record.character.occupation}</option>)}</select><Button variant="secondary" disabled={disabled || !cards.some(record => record.characterId === id)} onClick={() => { const card = cards.find(record => record.characterId === id); if (card) onPlace(card); }}>{seat.characterId ? "换成这张卡" : "放到座位"}</Button></div>;
}
