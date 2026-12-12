import { useEffect, useRef, useState, type DragEvent } from "react";
import { SHARED_TABLE_SEAT_LIMIT, isRetiredCharacter, readChargenExtension, type ChargenPreviewMessage, type CharacterBriefingV1, type PublicChargenPreviewDto, type AssetDescriptorV1, type Coc7Character, type RoomEventProposalV2, type RoomInvitationPayloadV2, type RoomWorldStateV2, type SeatV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { readCharacterDraftCheckpoint, discardCharacterDraftCheckpoint, type CharacterDraftScope } from "../../../data/character-draft-storage";
import type { CharacterAiRequestOptions } from "../../characters/HostCharacterRequests";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import { auditCharacterCreation, currentCharacterBriefing } from "../../../lib/character-creation-guidance";
import { archivePersonalSessionEntry, assertTableSeatUnchanged, libraryCardForTable, characterAssignmentConditions } from "../../../lib/table-seating";
import { cloneAsFreshInvestigator } from "../../../lib/rules/chargen-rules-engine";
import { chargenDiceCallouts, LiveChargenSpectatorModal } from "../../characters/wizard/LiveChargenSpectatorModal";
import { discardTransientCharacterDraft, readTransientCharacterDraft } from "../../characters/wizard/wizard-session";
import { TitleBadgesBar } from "../../characters/badges/TitleBadgesBar";
import { sessionCanKeep } from "./table-authority-ui";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { RoomTaskDialog } from "./RoomTaskDialog";
import { PublicInvestigatorDossier } from "./PublicInvestigatorDossier";
import { AiInvestigatorSeatPanel } from "./AiInvestigatorSeatPanel";
import { encodeInvitationV2 } from "../../../lib/invitation";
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
export function SharedTableSeatsV2({ session, world, participants, disabled, resolveAsset, moduleItems, onJumpToCheck, onInventoryDropError, onShowCharacterLocation, onOpenWorkbench, setup, allowInvitations = true, latestSeatInvitation, onSeatInvitationIssued, onSeatInvitationRevoked }: TableSeatingPropsV2 & {
  moduleItems?: readonly InventoryModuleItemV2[];
  onJumpToCheck?(requestId: string): void;
  onInventoryDropError?(message?: string): void;
  onShowCharacterLocation?(characterId: string): void;
  onOpenWorkbench?(tableSeatId: string): void;
  setup?: boolean;
  allowInvitations?: boolean;
  latestSeatInvitation?: { seatId: string; credentialVersion: number; code: string };
  onSeatInvitationIssued?(invitation: { seatId: string; credentialVersion: number; displayName: string; code: string }): void;
  onSeatInvitationRevoked?(seatId: string): void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [detail, setDetail] = useState<"seat" | "watch" | "ai" | "library" | "invite">("seat");
  const [inventory, setInventory] = useState<{ kind: "toolbox" } | { kind: "seat"; tableSeatId: string }>();
  const [library, setLibrary] = useState<PersonalCharacterV2[]>([]);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [inviteName, setInviteName] = useState("");
  type IssuedInvitation = { credentialVersion: number; code: string };
  const [invitation, setInvitation] = useState<IssuedInvitation>();
  const invitationCodes = useRef(new Map<string, IssuedInvitation>());
  useEffect(() => { invitationCodes.current.clear(); setInvitation(undefined); }, [session]);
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
  const openWorkbench = (seat: TableSeatV2) => {
    setSelectedId(undefined);
    onOpenWorkbench?.(seat.tableSeatId);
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
  const assign = async (seat: TableSeatV2, character: Coc7Character | null, portraitAsset?: AssetDescriptorV1, getWorld = () => latestWorld.current) => {
    const world = getWorld();
    const conditions = characterAssignmentConditions(world, seat, character?.id);
    assertTableSeatUnchanged(seat, world, conditions, character?.id);
    const previous = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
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
    assertTableSeatUnchanged(seat, getWorld(), conditions, character?.id);
    await assignment.submit({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId, character, portrait: portraitAsset ?? null, ...conditions } });
    if (archivePrevious && alive.current) setNotice(`“${previous.name}”已存入你的角色库，可再次放回座位。`);
  };
  const placeLibraryCard = async (seat: TableSeatV2, record: PersonalCharacterV2, fillEmptyWithAi: boolean) => {
    const getWorld = fillEmptyWithAi ? () => session.world : () => latestWorld.current;
    const conditions = characterAssignmentConditions(getWorld(), seat, record.characterId);
    assertTableSeatUnchanged(seat, getWorld(), conditions, record.characterId);
    const repository = await getRepository();
    const currentRecord = (await repository.listPersonalCharactersV2()).find(item => item.characterId === record.characterId) ?? record;
    const portrait = await resolveCardPortrait(currentRecord.avatarAssetId);
    assertTableSeatUnchanged(seat, getWorld(), conditions, record.characterId);
    if (fillEmptyWithAi) {
      if (session.isHost && allowInvitations && session.getSeatInvitationForTableSeat(seat.tableSeatId)) throw new Error("这个座位已预留给朋友，请先撤销邀请。");
      const commandId = await session.submitConfirmed({
        type: "table.seat.ai.assigned", audience: { kind: "room" },
        payload: { tableSeatId: seat.tableSeatId, gameRole: "investigator", displayName: currentRecord.character.name.slice(0, 80) },
      });
      // The ACK and the replicated seat can arrive separately. Match our own
      // event rather than applying the card to whichever investigator is there.
      let confirmed: TableSeatV2 | undefined;
      for (let attempt = 0; !confirmed && alive.current && attempt < 25; attempt++) {
        const projection = session.projectForSeat(session.localSeat.seatId);
        const event = projection.views.find(view => view.view === "full" && view.event.type === "table.seat.ai.assigned" && view.event.causedByCommandId === commandId);
        if (event?.view === "full") {
          const current = projection.world.tableSeats.get(seat.tableSeatId);
          if (!current || current.aiAssignmentId !== event.event.eventId || current.characterId) throw new Error("AI 席位已经变更，未替换现有角色。");
          confirmed = current;
        } else await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!confirmed) throw new Error("尚未看到 AI 席位确认。请查看席位状态后再放入角色卡。");
      seat = confirmed;
    }
    const currentWorld = getWorld();
    const character = libraryCardForTable(currentRecord, seat, currentWorld);
    const sessionId = currentWorld.sessionId ?? currentWorld.roomId!;
    await assign(seat, character, portrait, getWorld);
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
  // New physical chairs may omit occupantKind until someone takes the seat.
  const empty = Boolean(selected && !selected.occupantSeatId);
  const investigator = selected?.gameRole === "investigator";
  const character = investigator && selected?.characterId ? world.latestCharacters.get(selected.characterId) : undefined;
  const close = () => { setSelectedId(undefined); setError(undefined); setNotice(undefined); };
  const credential = selected && session.isHost && allowInvitations && (empty || (!mine && !ai))
    ? session.getSeatInvitationForTableSeat(selected.tableSeatId) : undefined;
  const cachedInvitation = credential && (latestSeatInvitation && latestSeatInvitation.seatId === credential.seat.seatId
    ? latestSeatInvitation : invitationCodes.current.get(credential.seat.seatId));
  const savedInvitation = invitation ?? (cachedInvitation?.credentialVersion === credential?.credentialVersion ? cachedInvitation : undefined);
  const invitationCode = savedInvitation?.code;
  const rememberInvitation = (issued: RoomInvitationPayloadV2, displayName: string) => {
    const cached = { credentialVersion: issued.credentialVersion, code: encodeInvitationV2(issued) };
    invitationCodes.current.set(issued.seatId, cached);
    setInvitation(cached);
    onSeatInvitationIssued?.({ seatId: issued.seatId, displayName, ...cached });
  };
  const rotate = (seatId: string, name: string) => void run("rotate", async () => {
    if (!window.confirm(`为「${name}」换新邀请？旧邀请会立即失效，在线的朋友需要用新邀请重新加入。`)) return;
    rememberInvitation(await session.rotateSeatInvitation(seatId), name);
    setDetail("invite");
  });
  const revoke = (seatId: string, name: string, occupied: boolean) => void run("revoke", async () => {
    if (!window.confirm(occupied ? `请「${name}」离开房间并作废邀请？` : `撤销发给「${name}」的邀请？`)) return;
    await session.disableSeat(seatId);
    invitationCodes.current.delete(seatId);
    onSeatInvitationRevoked?.(seatId);
    setInvitation(undefined);
    if (occupied) close();
    else setNotice("已撤销邀请。");
  });
  const reserve = (seat: TableSeatV2) => {
    const name = inviteName.trim();
    if (!name) return;
    const duplicate = participants.find(person => person.displayName.trim() === name);
    if (duplicate?.role === "player") {
      setError(`「${name}」已有席位或邀请，换新会保留对方原来的席位。若要预留当前空座，请使用不同称呼。`);
      setInvitation(invitationCodes.current.get(duplicate.seatId));
      return;
    }
    if (duplicate) { setError("这个称呼已由房主使用，请换一个称呼。"); return; }
    void run("invite", async () => {
      rememberInvitation(await session.issueSeatInvitation(name, { reservedTableSeatId: seat.tableSeatId }), name);
      setInviteName("");
    });
  };
  const duplicateInvite = participants.find(person => person.role === "player" && person.displayName.trim() === inviteName.trim());
  const occupant = selected && participants.find(person => person.seatId === selected.occupantSeatId && person.role === "player");
  const humanInvitationId = selected && !mine && !empty && !ai && session.isHost && allowInvitations
    ? credential?.seat.seatId ?? occupant?.seatId : undefined;
  const revokedHuman = session.isHost && !mine && !ai && selected?.occupantSeatId
    && !humanInvitationId && session.isSeatCredentialDisabled(selected.occupantSeatId);
  const headerActions = selected && <>
    {humanInvitationId && <>
      <Button type="button" variant="ghost" className="h-8 px-2 text-xs" disabled={blocked} onClick={() => rotate(humanInvitationId, label(selected))}>🔄 换新邀请</Button>
      <Button type="button" variant="ghost" className="h-8 px-2 text-xs text-red-300" disabled={blocked} onClick={() => revoke(humanInvitationId, label(selected), true)}>🚫 请离房间</Button>
    </>}
    {session.isHost && (empty || ai && investigator || revokedHuman) && <Button type="button" variant="ghost" className="h-8 px-2 text-xs text-red-300" disabled={blocked}
      onClick={() => void run("remove", async () => {
        if (empty && credential && !window.confirm("移除此空座并撤销已发邀请？")) return;
        // The authority revokes any reservation atomically with removal.
        await session.removeTableSeat(selected.tableSeatId);
        if (credential) {
          invitationCodes.current.delete(credential.seat.seatId);
          onSeatInvitationRevoked?.(credential.seat.seatId);
        }
        close();
      })}>{empty ? "🗑️ 移除此空座" : "🗑️ 撤下并移除席位"}</Button>}
  </>;
  const select = (seat: TableSeatV2) => {
    setInventory(undefined);
    setError(undefined);
    setNotice(undefined);
    setInvitation(undefined);
    setInviteName("");
    const own = seat.occupantSeatId === session.localSeat.seatId;
    const preview = livePreviewForSeat(previews, seat, world);
    if (own && seat.gameRole === "investigator" && preview && onOpenWorkbench) {
      openWorkbench(seat);
      return;
    }
    setSelectedId(seat.tableSeatId);
    setDetail(preview && !own && seat.occupantKind === "human" ? "watch"
      : seat.occupantKind === "ai" && seat.gameRole === "investigator" && !seat.characterId && canManageTable ? "ai" : "seat");
  };
  const libraryPicker = selected && <SharedLibraryPicker cards={cards} seat={selected} briefing={briefing} disabled={blocked}
    onPlace={record => void run(selected.tableSeatId, async () => {
      await placeLibraryCard(selected, record, detail === "library" && empty);
      if (detail === "library") setDetail("seat");
    })}
    onClone={record => void run("clone", () => cloneLibraryCard(record))} />;
  const ownRoleChoice = mine && selected && <div aria-label="选择我的桌上角色">
    <p className="text-xs text-zinc-300">{selected.gameRole === "unassigned" ? "你已经入座，选择本团分工" : "选择我在本团的分工"}</p>
    <div className="mt-2 flex flex-wrap gap-2">
      <Button aria-pressed={selected.gameRole === "keeper"} variant="secondary" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("keeper"))}>我来当 KP</Button>
      <Button aria-pressed={selected.gameRole === "investigator"} variant="secondary" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("investigator"))}>我来当调查员</Button>
      {selected.gameRole !== "unassigned" && <Button variant="ghost" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("unassigned"))}>暂不分工</Button>}
    </div>
  </div>;
  const appearance = selected && (mine || ai && canManageTable) && <SeatAppearanceEditor session={session} seat={selected} disabled={blocked} resolveAsset={resolveAsset} />;
  const messages = <SeatMessages busy={busy} error={error} notice={notice} />;
  const seatedInvestigators = positions.flatMap(seat => {
    const card = seat.occupantKind === "human" && seat.gameRole === "investigator" && seat.characterId
      ? world.latestCharacters.get(seat.characterId) : undefined;
    return card ? [{ displayName: card.name, occupation: card.occupation, topSkills: [...card.skills].sort((a, b) => b.value - a.value).slice(0, 4).map(skill => skill.name) }] : [];
  });
  return <section id="room-table-seats" aria-label="桌上座位与分工" className={setup ? "min-w-0 px-3 py-2 sm:px-5" : "min-w-0 border-b border-zinc-800 bg-zinc-950/70 px-3 py-2 sm:px-5"}>
    <div className="flex min-w-0 items-center justify-center gap-2 sm:gap-3">
      <ul aria-label="桌上座位" className={setup ? "flex min-w-0 list-none flex-wrap justify-center gap-3 px-1 py-1.5" : "flex min-w-0 list-none items-center gap-2 overflow-x-auto px-1 py-1.5 sm:gap-3"}>
        {positions.map(seat => <InteractiveSeatTile key={seat.tableSeatId} seat={seat} session={session} world={world}
          label={label} selected={selectedId === seat.tableSeatId} setup={setup}
          backpackOpen={inventorySeat?.tableSeatId === seat.tableSeatId && inventorySeat?.gameRole === "investigator"}
          resolveAsset={resolveAsset} disabled={blocked} livePreview={livePreviewForSeat(previews, seat, world)} onSelect={() => select(seat)}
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
        {canKeep && !setup && <Button type="button" variant="secondary" className="h-full w-full whitespace-normal p-1 text-[11px]" aria-label="道具箱 / 派发道具" title="派发道具" aria-haspopup="dialog" aria-expanded={inventory?.kind === "toolbox"} onClick={() => setInventory({ kind: "toolbox" })}>道具箱</Button>}
      </div>}
    </div>
    {(session.gameRole ?? "unassigned") === "unassigned" && <p className="pb-1 text-center text-xs text-brass">点击自己的席位，选择 KP 或调查员。</p>}
    {positions.length === 0 && <p className="py-1 text-xs text-zinc-400">正在安排你的座位，请稍候。</p>}
    {!selected && <SeatMessages busy={busy} error={error} notice={notice} />}
    {assignment.pending && <div role="status" className="mt-2 text-xs text-amber-300">入座结果尚未确认；重试会沿用同一次请求。<Button variant="secondary" disabled={disabled || Boolean(busy)} onClick={() => void run("retry", assignment.retry)}>重试原入座请求</Button></div>}
    {selected && (detail === "watch" && (!character || livePreviewForSeat(previews, selected, world)) ? <LiveChargenSpectatorModal
      preview={livePreviewForSeat(previews, selected, world)} seatLabel={label(selected)} onClose={close} headerActions={headerActions}>{messages}</LiveChargenSpectatorModal>
      : detail === "ai" && canManageTable && (empty || ai && investigator) ? <RoomTaskDialog title="AI 队友一键塑造" zoom onClose={close} headerActions={headerActions}>
        <AiInvestigatorSeatPanel roomSession={session} tableSeat={selected} seatedInvestigators={seatedInvestigators}
          onPickFromLibrary={() => setDetail("library")} onClose={close} onSeated={() => setDetail("seat")} />
      </RoomTaskDialog>
      : detail === "library" && canManageTable && (empty || ai && investigator) ? <RoomTaskDialog title="从角色库指派 AI 调查员" zoom onClose={close} headerActions={headerActions}>
        {empty && <p className="text-sm text-zinc-300">选好角色卡后，这把空椅就会交给这位 AI 调查员。</p>}
        {libraryPicker}
        {messages}
      </RoomTaskDialog>
      : detail === "invite" && session.isHost && allowInvitations ? <RoomTaskDialog title="朋友专属邀请" onClose={close} headerActions={headerActions}>
        {credential && <p className="text-sm text-ink">已为「{credential.seat.displayName}」保留 · 第 {credential.credentialVersion} 版</p>}
        {empty && !credential && !invitation && <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); reserve(selected); }}>
          <Input aria-label="朋友称呼" maxLength={80} value={inviteName} onChange={event => setInviteName(event.target.value)} />
          <Button type="submit" disabled={blocked || !inviteName.trim()}>生成专属邀请</Button>
          {duplicateInvite && <Button variant="secondary" type="button" disabled={blocked} onClick={() => rotate(duplicateInvite.seatId, duplicateInvite.displayName)}>为同名朋友换新邀请（保留原席）</Button>}
        </form>}
        {invitationCode && <>
          <p className="text-xs text-brass">第 {savedInvitation?.credentialVersion} 版邀请</p>
          <p aria-label="本席邀请内容" className="select-all break-all rounded bg-zinc-900 p-2 font-mono text-xs">{invitationCode}</p>
          <Button type="button" variant="secondary" onClick={async () => {
            try { await navigator.clipboard.writeText(invitationCode); setNotice("已复制，请单独发给这位朋友。"); }
            catch { setError("无法自动复制，请手动选中邀请文字。"); }
          }}>复制邀请</Button>
        </>}
        {credential && !invitationCode && <p className="text-xs text-zinc-400">旧邀请不能从凭据还原。如需再次发送，可生成一份新邀请。</p>}
        {empty && credential && <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={blocked} onClick={() => rotate(credential.seat.seatId, credential.seat.displayName)}>🔄 换新邀请</Button>
          <Button variant="ghost" disabled={blocked} onClick={() => revoke(credential.seat.seatId, credential.seat.displayName, false)}>撤销邀请</Button>
        </div>}
        {messages}
      </RoomTaskDialog>
      : character ? <PublicInvestigatorDossier character={character} seat={selected} displayName={label(selected)} resolveAsset={resolveAsset}
        visibleGear={Object.values(world.tableInventory.items).filter(item => item.holder.kind === "seat" && item.holder.tableSeatId === selected.tableSeatId).map(item => item.name)}
        onClose={close} headerActions={headerActions}>
        <TitleBadgesBar character={character} equippedOnly editable={false} />
        <div className="flex flex-wrap gap-2">
          {mine && <Button variant="secondary" disabled={blocked || !onOpenWorkbench} onClick={() => openWorkbench(selected)}>✏️ 修改角色 / 切换角色卡</Button>}
          {ai && canManageTable && <><Button variant="secondary" disabled={blocked} onClick={() => setDetail("ai")}>🎲 重新塑造角色</Button>
            <Button variant="secondary" disabled={blocked} onClick={() => setDetail("library")}>📁 换用角色库卡</Button></>}
          <Button variant="ghost" onClick={() => openBackpack(selected)}>🎒 打开背包</Button>
        </div>
        {mine && <details><summary className="cursor-pointer text-xs text-brass">分工与角色库</summary><div className="mt-2 space-y-3">{ownRoleChoice}{libraryPicker}
          <Button variant="ghost" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => assign(selected, null))}>从座位取下角色卡</Button></div></details>}
        {appearance}
        {messages}
      </PublicInvestigatorDossier>
      : <RoomTaskDialog key={selected.tableSeatId} title={label(selected)} onClose={close} headerActions={headerActions}>
        {ownRoleChoice}
        {empty && <>
          {session.isHost && allowInvitations && <Button variant="secondary" disabled={blocked} onClick={() => setDetail("invite")}>🔗 生成/查看朋友专属邀请</Button>}
          {canManageTable ? <>
            <Button variant="secondary" disabled={blocked || Boolean(credential)} onClick={() => setDetail("ai")}>🤖 唤入 AI 调查员补位</Button>
            <Button variant="ghost" disabled={blocked || Boolean(credential)} onClick={() => void run(selected.tableSeatId, () => session.assignAiSeat(selected.tableSeatId, "keeper", "AI KP"))}>设为 AI KP</Button>
            {credential && <p className="text-xs text-zinc-400">这个空座已有邀请。撤销邀请后可安排 AI。</p>}
          </> : <p className="text-sm text-zinc-300">等待房主邀请朋友或唤入 AI 队友</p>}
        </>}
        {mine && investigator && <>
          <Button disabled={blocked || !onOpenWorkbench} onClick={() => openWorkbench(selected)}>{savedDraft ? "继续车卡" : "🎲 现场车卡"}</Button>
          {savedDraft && draftScope && <Button variant="ghost" disabled={blocked} onClick={() => { if (window.confirm("确定放弃当前这份车卡草稿？")) { if (!discardTransientCharacterDraft(draftScope)) discardCharacterDraftCheckpoint(draftScope); setNotice("已放弃这份草稿。"); } }}>放弃草稿</Button>}
          {libraryPicker}
        </>}
        {!mine && investigator && !ai && <Button variant="secondary" onClick={() => setDetail("watch")}>🎲 围观投点</Button>}
        {investigator && <Button type="button" variant="ghost" onClick={() => openBackpack(selected)}>🎒 打开背包</Button>}
        {selected.gameRole === "keeper" && <p className="text-sm text-zinc-300">负责主持与推进剧情。</p>}
        {appearance}
        {canManageTable && (mine || ai || empty) && <SharedSeatName seat={selected} disabled={blocked} onSave={name => void run(selected.tableSeatId, () => submit({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId, name } }))} />}
        {ai && selected.gameRole === "keeper" && canManageTable && <Button variant="ghost" disabled={blocked} onClick={() => void run(selected.tableSeatId, () => submit({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: selected.tableSeatId } }))}>移除 AI</Button>}
        {messages}
      </RoomTaskDialog>)}
    {inventory?.kind === "toolbox" && canKeep && <SeatInventoryDrawerV2 key="toolbox" session={session} world={world} displayName={label} moduleItems={moduleItems} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
    {inventorySeat?.gameRole === "investigator" && <SeatInventoryDrawerV2 key={`backpack:${inventorySeat.tableSeatId}`} session={session} world={world} seat={inventorySeat} displayName={label} disabled={blocked} onInventoryDrag={resetInventoryDrag} onClose={() => { resetInventoryDrag(); setInventory(undefined); }} />}
  </section>;
}

function InteractiveSeatTile({ seat, session, world, label, selected, backpackOpen, resolveAsset, disabled, livePreview, onSelect, onOpenBackpack, onDrop, onJumpToCheck, dropEligible, dragOver, dropFeedback, onDragTarget, onShowCharacterLocation, setup }: {
  seat: TableSeatV2; session: RoomSessionV2; world: RoomWorldStateV2; label(seat: TableSeatV2): string;
  selected: boolean; backpackOpen: boolean; resolveAsset?: ResolveRoomAssetV2; disabled?: boolean;
  livePreview?: PublicChargenPreviewDto;
  setup?: boolean;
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
  const previewLabel = livePreview ? "🎲 正在锚定身份" : undefined;
  const callout = livePreview && chargenDiceCallouts(livePreview.characteristics)[0];
  const investigator = seat.gameRole === "investigator";
  const items = investigator ? Object.values(world.tableInventory?.items ?? {}).filter(item => item.holder.kind === "seat" && item.holder.tableSeatId === seat.tableSeatId) : [];
  const showBackpack = !setup && investigator && (items.length > 0 || own || sessionCanKeep(session));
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
    <button id={own ? "room-own-table-seat" : undefined} type="button" aria-label={`${displayName} · ${seat.occupantKind === "ai" ? "AI · " : !seat.occupantSeatId ? "空位" : "真人"}${seat.occupantSeatId ? ` · ${roleName(seat)}` : ""}${previewLabel ? ` · ${previewLabel}` : ""}${own ? " · 我的座位" : ""}`} aria-haspopup="dialog" aria-expanded={selected} onClick={onSelect} className={`group relative block h-[108px] w-[164px] overflow-hidden rounded-xl border text-left transition hover:border-zinc-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brass sm:h-[116px] sm:w-[184px] ${!seat.occupantSeatId ? "border-dashed border-brass/45" : own ? "border-brass/80 ring-1 ring-brass/20" : "border-zinc-700"}`}>
      <SeatTileContents seat={seat} character={card} displayName={displayName} mine={own} resolveAsset={resolveAsset} rolling={Boolean(livePreview)} />
      {livePreview && <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-xl border border-brass/70 motion-safe:animate-pulse" />}
      {callout && <span aria-hidden="true" title={callout} className="absolute inset-x-1 top-1 truncate rounded bg-zinc-950/95 px-1.5 py-1 text-[10px] text-brass">{callout}</span>}
    </button>
    {!setup && card && <div className="mt-1 max-w-[164px] sm:max-w-[184px]"><TitleBadgesBar character={card} equippedOnly editable={false} /></div>}
    {!setup && characterId && onShowCharacterLocation && <button type="button" title={locationName} aria-label={`查看${displayName}的位置：${locationName}`}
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

function SeatTileContents({ seat, character, displayName, mine, resolveAsset, readOnly, rolling }: {
  seat: TableSeatV2; character?: Coc7Character; displayName: string; mine?: boolean; resolveAsset?: ResolveRoomAssetV2; readOnly?: boolean; rolling?: boolean;
}) {
  const ready = character && seat.gameRole === "investigator";
  const status = !seat.occupantSeatId ? readOnly ? "空位" : "等待旅者入座"
    : rolling ? "🎲 正在锚定身份"
    : seat.gameRole === "keeper" ? "守秘人 (KP)"
    : ready ? `${character.occupation || "调查员"} · 就绪 ✓`
    : seat.occupantKind === "ai" ? "AI 调查员 · 待塑造"
    : seat.gameRole === "investigator" ? "调查员 · 待车卡" : roleName(seat);
  return <><span className="absolute inset-0"><SeatMediaTile seat={seat} character={character} displayName={displayName} mine={mine} resolveAsset={resolveAsset} /></span>
    <span className={`absolute inset-x-0 bottom-0 flex min-w-0 items-end justify-between gap-2 pb-2.5 pr-3 ${seat.occupantSeatId ? "pl-12" : "pl-3"}`}>
      <span className="min-w-0"><span className="block truncate text-xs font-semibold text-zinc-100">{ready ? character.name : displayName}{seat.occupantKind === "ai" ? "（AI）" : mine ? "（我）" : ""}</span><span className="mt-0.5 block truncate text-[10px] text-zinc-300">{status}</span></span>
      <span aria-hidden="true" className={`mb-1 h-1.5 w-1.5 shrink-0 rounded-full ${!seat.occupantSeatId ? "border border-zinc-500" : seat.occupantKind === "ai" ? "bg-violet-300" : "bg-emerald-300"}`} />
    </span></>;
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
