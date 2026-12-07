import { useEffect, useRef, useState, type DragEvent } from "react";
import { SHARED_TABLE_SEAT_LIMIT, isRetiredCharacter, readChargenExtension, type ChargenPreviewMessage, type CharacterBriefingV1, type PublicChargenPreviewDto, type AssetDescriptorV1, type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2, type SeatV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { readCharacterDraftCheckpoint, discardCharacterDraftCheckpoint, type CharacterDraftScope } from "../../../data/character-draft-storage";
import type { CharacterAiRequestOptions } from "../../characters/HostCharacterRequests";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import { auditCharacterCreation, currentCharacterBriefing } from "../../../lib/character-creation-guidance";
import { archivePersonalSessionEntry, assertTableSeatUnchanged, libraryCardForTable, characterAssignmentConditions } from "../../../lib/table-seating";
import { cloneAsFreshInvestigator } from "../../../lib/rules/chargen-rules-engine";
import { LiveChargenSpectatorModal } from "../../characters/wizard/LiveChargenSpectatorModal";
import { discardTransientCharacterDraft, readTransientCharacterDraft } from "../../characters/wizard/wizard-session";
import { TitleBadgesBar } from "../../characters/badges/TitleBadgesBar";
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
  requestCharacterDraft?: (prompt: string, playerName: string, options?: CharacterAiRequestOptions) => Promise<Coc7Character>;
  aiDraftStage?: string;
  resolveAsset?: ResolveRoomAssetV2;
}

const roleName = (seat: TableSeatV2) => seat.gameRole === "keeper" ? "KP" : seat.gameRole === "investigator" ? "调查员" : "待选分工";

/** Shared tables show physical seats once; controls belong to the selected seat. */
export function SharedTableSeatsV2({ session, world, participants, disabled, resolveAsset, moduleItems, onJumpToCheck, onInventoryDropError, onShowCharacterLocation }: TableSeatingPropsV2 & {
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
  const [watchingId, setWatchingId] = useState<string>();
  const previews = useChargenPreviews(session);
  const assignment = useSeatAssignmentSubmission(session);
  const [draggedItem, setDraggedItem] = useState<TableInventoryDrop>();
  const [dragOverSeatId, setDragOverSeatId] = useState<string>();
  const [dropFeedback, setDropFeedback] = useState<{ seatId: string; label: string }>();
  const dropFeedbackTimer = useRef<ReturnType<typeof setTimeout>>();
  const inFlight = useRef(false);
  const alive = useRef(true);
  const latestWorld = useRef(world); latestWorld.current = world;
  const positions = [...world.tableSeats.values()];
  const selected = selectedId ? world.tableSeats.get(selectedId) : undefined;
  const draftScope: CharacterDraftScope | undefined = selected && world.roomId ? { kind: "room", roomId: world.roomId, seatId: session.localSeat.seatId, tableSeatId: selected.tableSeatId, seatEpoch: world.seatEpochs?.get(selected.tableSeatId) ?? 0 } : undefined;
  const recovered = draftScope ? readCharacterDraftCheckpoint(draftScope) : undefined;
  const savedDraft = (draftScope && readTransientCharacterDraft(draftScope)) ?? (recovered?.status === "ok" ? recovered.draft : undefined);
  const canKeep = sessionCanKeep(session);
  const canManageTable = session.isHost || canKeep;
  const briefing = currentCharacterBriefing(world);
  const blocked = disabled || Boolean(busy) || Boolean(assignment.pending);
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
    const conditions = characterAssignmentConditions(latestWorld.current, seat, character?.id);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, character?.id);
    const previous = seat.characterId ? latestWorld.current.latestCharacters.get(seat.characterId) : undefined;
    const archivePrevious = previous && previous.id !== character?.id
      && (seat.occupantSeatId === session.localSeat.seatId || (!seat.occupantSeatId && seat.keeperSeatId === session.localSeat.seatId));
    if (archivePrevious) {
      const repository = await getRepository();
      const records = await repository.listPersonalCharactersV2();
      const libraryCardId = readChargenExtension(previous)?.sourceCardRef?.libraryCardId ?? previous.id;
      const existing = records.find(record => record.characterId === libraryCardId);
      const now = new Date().toISOString();
      await repository.savePersonalCharacterV2({ ...existing, characterId: libraryCardId, revision: (existing?.revision ?? 0) + 1, character: { ...previous, id: libraryCardId }, privateNotes: existing?.privateNotes ?? "", ...(seat.portrait?.assetId ? { avatarAssetId: seat.portrait.assetId } : {}), createdAt: existing?.createdAt ?? now, updatedAt: now });
      if (alive.current) setLibrary(await repository.listPersonalCharactersV2());
    }
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, character?.id);
    await assignment.submit({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId, character, portrait: portraitAsset ?? null, ...conditions } });
    if (archivePrevious && alive.current) setNotice(`“${previous.name}”已存入你的角色库，可再次放回座位。`);
  };
  const placeLibraryCard = async (seat: TableSeatV2, record: PersonalCharacterV2) => {
    const conditions = characterAssignmentConditions(latestWorld.current, seat, record.characterId);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, record.characterId);
    const repository = await getRepository();
    const currentRecord = (await repository.listPersonalCharactersV2()).find(item => item.characterId === record.characterId) ?? record;
    const portrait = await resolveCardPortrait(currentRecord.avatarAssetId);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, record.characterId);
    const character = libraryCardForTable(currentRecord, seat, latestWorld.current);
    const sessionId = latestWorld.current.sessionId ?? latestWorld.current.roomId!;
    await assign(seat, character, portrait);
    await archivePersonalSessionEntry(repository, currentRecord, character, sessionId);
    if (alive.current) setLibrary(await repository.listPersonalCharactersV2());
  };
  const cloneLibraryCard = async (record: PersonalCharacterV2) => {
    const character = { ...cloneAsFreshInvestigator(record.character), ownerPeerId: session.localSeat.seatId };
    const now = new Date().toISOString();
    const repository = await getRepository();
    await repository.savePersonalCharacterV2({ characterId: character.id, revision: 1, character, privateNotes: "", ...(record.avatarAssetId ? { avatarAssetId: record.avatarAssetId } : {}), createdAt: now, updatedAt: now });
    if (alive.current) { setLibrary(await repository.listPersonalCharactersV2()); setNotice(`已以“${character.name}”为模板保存全新调查员，可在角色库中选择后入座。`); }
  };
  const cards = [...new Map([
    ...[...world.latestCharacters.values()].filter(card => card.ownerPeerId === session.localSeat.seatId && !positions.some(seat => seat.characterId === card.id)).map((character): [string, PersonalCharacterV2] => {
      const characterId = readChargenExtension(character)?.sourceCardRef?.libraryCardId ?? character.id;
      return [characterId, { characterId, revision: 1, character: { ...character, id: characterId }, privateNotes: "", createdAt: character.updatedAt, updatedAt: character.updatedAt }];
    }),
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
          label={label} selected={selectedId === seat.tableSeatId || watchingId === seat.tableSeatId}
          backpackOpen={inventorySeat?.tableSeatId === seat.tableSeatId && inventorySeat?.gameRole === "investigator"}
          resolveAsset={resolveAsset} disabled={blocked} livePreview={livePreviewForSeat(previews, seat, world)} onSelect={() => { setInventory(undefined); if (livePreviewForSeat(previews, seat, world) && seat.occupantSeatId !== session.localSeat.seatId) { setSelectedId(undefined); setWatchingId(seat.tableSeatId); } else setSelectedId(seat.tableSeatId); }}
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
    {!selected && <SeatMessages busy={busy} error={error} notice={notice} />}
    {assignment.pending && <div role="status" className="mt-2 text-xs text-amber-300">入座结果尚未确认；重试会沿用同一次请求。<Button variant="secondary" disabled={disabled || Boolean(busy)} onClick={() => void run("retry", assignment.retry)}>重试原入座请求</Button></div>}
    {selected && <RoomTaskDialog key={selected.tableSeatId} title={label(selected)} onClose={() => setSelectedId(undefined)}>
      <p className="text-xs text-zinc-400">{mine ? "我的座位 · " : ai ? "AI · " : empty ? "" : "真人 · "}{empty ? "空位 · 可安排" : roleName(selected)}</p>
      {mine && <div aria-label="选择我的桌上角色" className="mt-4"><p className="text-sm text-zinc-300">{selected.gameRole === "unassigned" ? "你已经入座，选择本团分工" : "选择我在本团的分工"}</p><div className="mt-3 flex flex-wrap gap-2"><Button aria-pressed={selected.gameRole === "keeper"} variant={selected.gameRole === "keeper" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("keeper"))}>我来当 KP</Button><Button aria-pressed={selected.gameRole === "investigator"} variant={selected.gameRole === "investigator" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("investigator"))}>我来当调查员</Button>{selected.gameRole !== "unassigned" && <Button variant="ghost" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("unassigned"))}>暂不分工</Button>}</div></div>}
      {canManageTable && empty && <div className="mt-4 flex flex-wrap gap-2"><Button variant="secondary" aria-pressed={ai && selected.gameRole === "keeper"} disabled={blocked} onClick={() => void run(selected.tableSeatId, () => session.assignAiSeat(selected.tableSeatId, "keeper", ai ? selected.name : "AI KP"))}>设为 AI KP</Button><Button variant="secondary" aria-pressed={ai && selected.gameRole === "investigator"} disabled={blocked} onClick={() => void run(selected.tableSeatId, () => session.assignAiSeat(selected.tableSeatId, "investigator", ai ? selected.name : "AI 调查员"))}>设为 AI 调查员</Button></div>}
      {!mine && !ai && !empty && <p className="mt-4 text-sm text-zinc-300">分工由这位朋友自己选择。</p>}
      {investigator && <p className="mt-4 text-sm text-ink">{character ? `${character.name} · ${character.occupation || "职业待填写"}` : "尚未放置角色卡"}</p>}
      {investigator && character && <TitleBadgesBar character={character} equippedOnly editable={false} />}
      {livePreviewForSeat(previews, selected, world) && <Button variant="secondary" className="mt-2" onClick={() => { setWatchingId(selected.tableSeatId); setSelectedId(undefined); }}>围观现场车卡</Button>}
      {investigator && <Button type="button" variant="secondary" className="mt-2" onClick={() => openBackpack(selected)}>🎒 打开背包</Button>}
      {selected.gameRole === "keeper" && <p className="mt-4 text-sm text-zinc-300">负责主持与推进剧情。</p>}
      {canManage && (mine || ai) && <SeatAppearanceEditor session={session} seat={selected} disabled={blocked} resolveAsset={resolveAsset} />}
      {canManage && investigator && <>
        {issues.length > 0 && <p className="mt-2 text-xs text-amber-300">车卡待调整：{issues[0]}{issues.length > 1 ? `（共 ${issues.length} 项）` : ""}</p>}
        <div className="mt-3 flex flex-wrap gap-2"><Button variant={character ? "secondary" : "primary"} disabled={blocked} onClick={() => useAppStore.getState().openTableCharacter(world.roomId!, selected.tableSeatId)}>{savedDraft ? savedDraft.wizardSession?.entry !== "full" && savedDraft.wizardSession ? `继续车卡（第 ${Math.min(8, savedDraft.wizardSession.step + 1)} 步）` : "继续编辑草稿" : character ? "查看并修改角色卡" : ai ? "详细车卡" : "🎲 现场车卡"}</Button></div>
        {savedDraft && draftScope && <Button variant="ghost" disabled={blocked} onClick={() => { if (window.confirm("确定放弃当前这份车卡草稿？")) { if (!discardTransientCharacterDraft(draftScope)) discardCharacterDraftCheckpoint(draftScope); setNotice("已放弃这份草稿。"); } }}>放弃草稿</Button>}
        <SharedLibraryPicker cards={cards} seat={selected} briefing={briefing} disabled={blocked} onPlace={record => void run(selected.tableSeatId, () => placeLibraryCard(selected, record))} onClone={record => void run("clone", () => cloneLibraryCard(record))} />
        {character && <Button variant="ghost" className="mt-2 text-xs" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => assign(selected, null))}>从座位取下角色卡</Button>}
      </>}
      {canManageTable && (mine || ai || empty) && <SharedSeatName seat={selected} disabled={blocked} onSave={name => void run(selected.tableSeatId, () => submit({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId, name } }))} />}
      {canManage && ai && <Button variant="ghost" className="mt-3 text-xs" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => submit({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId } }))}>移除 AI</Button>}
      <SeatMessages busy={busy} error={error} notice={notice} />
    </RoomTaskDialog>}
    {watchingId && <LiveChargenSpectatorModal preview={world.tableSeats.has(watchingId) ? livePreviewForSeat(previews, world.tableSeats.get(watchingId)!, world) : undefined} seatLabel={world.tableSeats.has(watchingId) ? label(world.tableSeats.get(watchingId)!) : undefined} onClose={() => setWatchingId(undefined)} />}
    {inventory?.kind === "toolbox" && canKeep && <SeatInventoryDrawerV2 key="toolbox" session={session} world={world} displayName={label} moduleItems={moduleItems} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
    {inventorySeat?.gameRole === "investigator" && <SeatInventoryDrawerV2 key={`backpack:${inventorySeat.tableSeatId}`} session={session} world={world} seat={inventorySeat} displayName={label} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
  </section>;
}

function InteractiveSeatTile({ seat, session, world, label, selected, backpackOpen, resolveAsset, disabled, livePreview, onSelect, onOpenBackpack, onDrop, onJumpToCheck, dropEligible, dragOver, dropFeedback, onDragTarget, onShowCharacterLocation }: {
  seat: TableSeatV2; session: RoomSessionV2; world: RoomWorldStateV2; label(seat: TableSeatV2): string;
  selected: boolean; backpackOpen: boolean; resolveAsset?: ResolveRoomAssetV2; disabled?: boolean;
  livePreview?: PublicChargenPreviewDto;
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
  const previewLabel = livePreview
    ? `${livePreview.mode === "ai" ? "✨ 正在 AI 车卡" : "🎲 正在车卡"}（${livePreview.stepLabel}）` : undefined;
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
    <button id={own ? "room-own-table-seat" : undefined} type="button" aria-label={`${displayName} · ${seat.occupantKind === "ai" ? "AI · " : !seat.occupantSeatId ? "空位" : "真人"}${seat.occupantSeatId ? ` · ${roleName(seat)}` : ""}${own ? " · 我的座位" : ""}${previewLabel ? ` · ${previewLabel}` : ""}`} aria-haspopup="dialog" aria-expanded={selected} onClick={onSelect} className={`group relative block h-[108px] w-[164px] overflow-hidden rounded-xl border text-left transition hover:border-zinc-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brass sm:h-[116px] sm:w-[184px] ${own ? "border-brass/80 ring-1 ring-brass/20" : "border-zinc-700"}`}>
      <SeatTileContents seat={seat} character={card} displayName={displayName} mine={own} resolveAsset={resolveAsset} />
      {previewLabel && <span title={previewLabel} role="status" className="absolute inset-x-1 top-9 truncate rounded border border-brass/50 bg-zinc-950/95 px-1.5 py-1 text-[10px] text-brass">{previewLabel}</span>}
    </button>
    {card && <div className="mt-1 max-w-[164px] sm:max-w-[184px]"><TitleBadgesBar character={card} equippedOnly editable={false} /></div>}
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

function SeatMessages({ busy, error, notice }: { busy?: string; error?: string; notice?: string }) {
  return <>{busy && <p role="status" className="mt-2 text-xs text-brass">正在处理，请稍候…</p>}{error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}{notice && <p role="status" className="mt-2 text-sm text-brass">{notice}</p>}</>;
}

function SharedSeatName({ seat, disabled, onSave }: { seat: TableSeatV2; disabled?: boolean; onSave(name: string): void }) {
  const [name, setName] = useState(seat.name);
  useEffect(() => setName(seat.name), [seat.name]);
  return <details className="mt-4 text-xs text-zinc-400"><summary className="cursor-pointer">修改座位名称</summary><div className="mt-2 flex gap-2"><Input aria-label={`${seat.name}的名称`} maxLength={80} value={name} onChange={event => setName(event.target.value)} disabled={disabled} /><Button variant="secondary" disabled={disabled || !name.trim() || name.trim() === seat.name} onClick={() => onSave(name.trim())}>保存名称</Button></div></details>;
}

export function SharedLibraryPicker({ cards, seat, briefing, disabled, onPlace, onClone }: {
  cards: PersonalCharacterV2[]; seat: TableSeatV2; briefing?: CharacterBriefingV1; disabled?: boolean;
  onPlace(card: PersonalCharacterV2): void; onClone(card: PersonalCharacterV2): void;
}) {
  const [id, setId] = useState("");
  const [replacement, setReplacement] = useState<string>();
  const card = cards.find(record => record.characterId === id);
  const retired = Boolean(card && isRetiredCharacter(card.character));
  const audit = card ? auditCharacterCreation(card.character, briefing) : undefined;
  const warnings = [...(audit?.issues ?? []), ...(audit?.missingRecommended ?? []).map(name => `本桌推荐技能：${name}`)];
  useEffect(() => setReplacement(undefined), [id, seat.characterId, seat.occupantSeatId, seat.aiAssignmentId]);
  return <div className="mt-3">
    <p className="mb-2 text-xs text-zinc-300">📂 带卡入座</p>
    <div className="flex flex-wrap gap-2"><select className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 p-2 text-xs" aria-label={`${seat.name}的角色库`} disabled={disabled} value={id} onChange={event => { setId(event.target.value); setReplacement(undefined); }}><option value="">{cards.length ? "从我的角色库选择…" : "角色库为空，可先现场车卡"}</option>{cards.map(record => <option key={record.characterId} value={record.characterId}>{isRetiredCharacter(record.character) ? "[已退场 · 仅可新建] " : ""}{record.character.name} · {record.character.occupation}</option>)}</select>
      <Button variant="secondary" disabled={disabled || !card || retired} onClick={() => { if (!card || retired) return; if (seat.characterId && seat.characterId !== card.characterId) setReplacement(card.characterId); else onPlace(card); }}>{seat.characterId ? "换成这张卡" : "放到座位"}</Button>
      {retired && card && <Button variant="secondary" disabled={disabled} onClick={() => onClone(card)}>以此卡为模板新建角色</Button>}
    </div>
    {retired && <p className="mt-2 text-xs text-zinc-400">退场角色原身不能入座。新建角色会使用全新身份，去除退场状态与旧伤。</p>}
    {warnings.length > 0 && <div role="status" className="mt-2 text-xs text-amber-300"><p>与本桌房规有出入，可先带入后与 KP 商量调整：</p><ul className="ml-4 list-disc">{warnings.map((warning, index) => <li key={`${index}:${warning}`}>{warning}</li>)}</ul></div>}
    {replacement === card?.characterId && card && !retired && <div className="mt-2 rounded border border-amber-700 p-2 text-xs"><p>确认更换座位上的角色？该座位将改用所选角色卡。</p><div className="mt-2 flex gap-2"><Button disabled={disabled} onClick={() => { setReplacement(undefined); onPlace(card); }}>确认更换角色卡</Button><Button variant="ghost" disabled={disabled} onClick={() => setReplacement(undefined)}>取消更换</Button></div></div>}
  </div>;
}

/** Preserve other session listeners and remove only the listener installed by this component. */
export function useChargenPreviews(session: RoomSessionV2) {
  const [previews, setPreviews] = useState<ReadonlyMap<string, ChargenPreviewMessage>>(() => session.chargenPreviews ?? new Map());
  useEffect(() => {
    let alive = true;
    const previous = session.onChargenPreviews;
    const listener: NonNullable<RoomSessionV2["onChargenPreviews"]> = next => {
      previous?.(next);
      if (alive) setPreviews(new Map(next));
    };
    session.onChargenPreviews = listener;
    setPreviews(session.chargenPreviews ?? new Map());
    return () => { alive = false; if (session.onChargenPreviews === listener) session.onChargenPreviews = previous; };
  }, [session]);
  return previews;
}

export function livePreviewForSeat(previews: ReadonlyMap<string, ChargenPreviewMessage>, seat: TableSeatV2, world: RoomWorldStateV2): PublicChargenPreviewDto | undefined {
  const message = seat.occupantSeatId ? previews.get(seat.occupantSeatId) : undefined;
  return message?.tableSeatId === seat.tableSeatId && message.seatEpoch === (world.seatEpochs?.get(seat.tableSeatId) ?? 0)
    && message.preview?.seatId === seat.occupantSeatId ? message.preview : undefined;
}

/** An ACK timeout must retry the identical command, never generate another character or replacement. */
export function useSeatAssignmentSubmission(session: RoomSessionV2) {
  type Assignment = Extract<RoomEventProposalV2, { type: "table.seat.character.assigned" }>;
  const [pending, setPending] = useState<{ commandId: ReturnType<typeof crypto.randomUUID>; proposal: Assignment }>();
  const send = async (request: { commandId: ReturnType<typeof crypto.randomUUID>; proposal: Assignment }) => {
    const authoritative = request.proposal.payload.expectedSeatEpoch !== undefined;
    try {
      if (authoritative) await session.submitConfirmed(request.proposal, request.commandId);
      else await session.submitConfirmed(request.proposal);
      setPending(undefined);
    }
    catch (cause) {
      const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
      setPending(authoritative && code === "PAUSED" ? request : undefined);
      throw cause;
    }
  };
  useEffect(() => setPending(undefined), [session]);
  return { pending, submit: (proposal: Assignment) => send({ commandId: crypto.randomUUID(), proposal: structuredClone(proposal) }),
    retry: async () => { if (pending) await send(pending); } };
}
