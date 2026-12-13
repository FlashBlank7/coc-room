import { PregenClaimDeck, PregenSecretCard } from "./PregenClaimDeck";
import { sessionCanKeep } from "./table-authority-ui";
import { useEffect, useRef, useState } from "react";
import { LEGACY_TABLE_SEAT_LIMIT, SHARED_TABLE_SEAT_LIMIT, moduleSwitchedEventV2Schema } from "@coc-room/protocol";
import type { AssetDescriptorV1, Coc7Character, RoomEventProposalV2, RoomWorldStateV2, SeatV2, TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import { auditCharacterCreation, characterPromptWithBriefing, currentCharacterBriefing } from "../../../lib/character-creation-guidance";
import { assertTableSeatUnchanged, cardForTable, characterAssignmentConditions, libraryCardForTable, prepareGeneratedCharacter } from "../../../lib/table-seating";
import { cloneAsFreshInvestigator } from "../../../lib/rules/chargen-rules-engine";
import { resolveCardPortrait } from "../../../lib/seat-media";
import { LiveChargenSpectatorModal } from "../../characters/wizard/LiveChargenSpectatorModal";
import { TitleBadgesBar } from "../../characters/badges/TitleBadgesBar";
import type { ModulePackageV1 } from "@coc-room/protocol";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { livePreviewForSeat, SharedLibraryPicker, SharedTableSeatsV2, useChargenPreviews, useSeatAssignmentSubmission, type TableSeatingPropsV2 } from "./SharedTableSeatsV2";

export { SharedTableSeatsV2, SharedTableSeatsReadOnlyV2 } from "./SharedTableSeatsV2";
export type { TableSeatingPropsV2 } from "./SharedTableSeatsV2";

export function TableSeatingV2(props: TableSeatingPropsV2) {
  return props.world.sharedTable ? <SharedTableSeatsV2 {...props} /> : <LegacyTableSeatingV2 {...props} />;
}

function LegacyTableSeatingV2({ session, world, participants, disabled, requestCharacterDraft, aiDraftStage }: {
  session: RoomSessionV2; world: RoomWorldStateV2; participants: readonly SeatV2[]; disabled?: boolean;
  requestCharacterDraft?: (prompt: string, playerName: string) => Promise<Coc7Character>; aiDraftStage?: string;
}) {
  const [library, setLibrary] = useState<PersonalCharacterV2[]>([]);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [watchingId, setWatchingId] = useState<string>();
  const previews = useChargenPreviews(session);
  const assignment = useSeatAssignmentSubmission(session);
  const blocked = disabled || Boolean(busy) || Boolean(assignment.pending);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const latestWorld = useRef(world); latestWorld.current = world;
  const positions = [...(world.tableSeats?.values() ?? [])];
  const availableCards = [...new Map([
    ...[...world.latestCharacters.values()].filter((card) => card.ownerPeerId === session.localSeat.seatId && !positions.some((seat) => seat.characterId === card.id)).map((character): [string, PersonalCharacterV2] => [character.id, { characterId: character.id, revision: 1, character, privateNotes: "", createdAt: character.updatedAt, updatedAt: character.updatedAt }]),
    ...library.map((record): [string, PersonalCharacterV2] => [record.characterId, record]),
  ]).values()];
  const myPosition = positions.find((item) => item.occupantSeatId === session.localSeat.seatId);
  const briefing = currentCharacterBriefing(world);
  const shared = Boolean(world.sharedTable);
  const canManageTable = session.isHost || sessionCanKeep(session);
  const myRole = session.gameRole ?? (session.isHost ? "keeper" : "investigator");
  const [expanded, setExpanded] = useState(() => !world.sharedTable || session.gameRole === "unassigned");
  const showDetails = !shared || myRole === "unassigned" || expanded;
  useEffect(() => {
    alive.current = true;
    void getRepository().then((repository) => repository.listPersonalCharactersV2()).then((cards) => { if (alive.current) setLibrary(cards); }).catch((cause) => { if (alive.current) setError(String(cause)); });
    return () => { alive.current = false; };
  }, []);
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(id); setError(undefined); setNotice(undefined);
    try { await action(); } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; if (alive.current) setBusy(undefined); }
  };
  const submit = (proposal: RoomEventProposalV2) => session.submitConfirmed(proposal);
  const assign = async (seat: TableSeatV2, character: Coc7Character | null, portrait?: AssetDescriptorV1) => {
    const conditions = characterAssignmentConditions(latestWorld.current, seat, character?.id);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, character?.id);
    const previous = seat.characterId ? latestWorld.current.latestCharacters.get(seat.characterId) : undefined;
    const archivePrevious = previous && previous.id !== character?.id
      && (seat.occupantSeatId === session.localSeat.seatId || (!seat.occupantSeatId && seat.keeperSeatId === session.localSeat.seatId));
    if (archivePrevious) {
      const repository = await getRepository();
      const records = await repository.listPersonalCharactersV2();
      const existing = records.find((record) => record.characterId === previous.id);
      const now = new Date().toISOString();
      await repository.savePersonalCharacterV2({ ...existing, characterId: previous.id, revision: (existing?.revision ?? 0) + 1, character: previous, privateNotes: existing?.privateNotes ?? "", ...(seat.portrait?.assetId ? { avatarAssetId: seat.portrait.assetId } : {}), createdAt: existing?.createdAt ?? now, updatedAt: now });
      if (alive.current) setLibrary(await repository.listPersonalCharactersV2());
    }
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, character?.id);
    await assignment.submit({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId, character, portrait: portrait ?? null, ...conditions } });
    if (archivePrevious && alive.current) setNotice(`“${previous.name}”已存入我的角色库，可再次放回座位。`);
  };
  const placeLibraryCard = async (seat: TableSeatV2, record: PersonalCharacterV2) => {
    const conditions = characterAssignmentConditions(latestWorld.current, seat, record.characterId);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, record.characterId);
    const portrait = await resolveCardPortrait(record.avatarAssetId);
    assertTableSeatUnchanged(seat, latestWorld.current, conditions, record.characterId);
    // The picker also lists detached room cards. Keep their existing provenance on reseating.
    const card = library.some(item => item.characterId === record.characterId)
      ? libraryCardForTable(record, seat, latestWorld.current)
      : cardForTable(record.character, seat, latestWorld.current, true);
    await assign(seat, card, portrait);
  };
  const cloneLibraryCard = async (record: PersonalCharacterV2) => {
    const character = { ...cloneAsFreshInvestigator(record.character), ownerPeerId: session.localSeat.seatId };
    const now = new Date().toISOString();
    const repository = await getRepository();
    await repository.savePersonalCharacterV2({ characterId: character.id, revision: 1, character, privateNotes: "", ...(record.avatarAssetId ? { avatarAssetId: record.avatarAssetId } : {}), createdAt: now, updatedAt: now });
    if (alive.current) { setLibrary(await repository.listPersonalCharactersV2()); setNotice(`已用“${character.name}”创建新调查员。可以从我的角色库选卡入座。`); }
  };
  const generate = async (seat: TableSeatV2) => {
    if (!requestCharacterDraft || !briefing) return;
    const conditions = characterAssignmentConditions(latestWorld.current, seat);
    const playerName = participants.find((item) => item.seatId === seat.occupantSeatId)?.displayName ?? session.localSeat.displayName;
    const generated = prepareGeneratedCharacter(await requestCharacterDraft(characterPromptWithBriefing(`为${seat.name}创建一名适合本团时代、公开背景和调查动机的调查员。完整填写属性、职业、技能及人物背景，供玩家认领后修改。`, briefing), playerName), briefing);
    const character = cardForTable(generated, seat, latestWorld.current, true);
    const repository = await getRepository();
    const now = new Date().toISOString();
    await repository.savePersonalCharacterV2({ characterId: character.id, revision: 1, character, privateNotes: "", createdAt: now, updatedAt: now });
    if (!alive.current) return;
    setLibrary(await repository.listPersonalCharactersV2());
    const currentSeat = latestWorld.current.tableSeats.get(seat.tableSeatId);
    if (!currentSeat || currentSeat.occupantSeatId !== seat.occupantSeatId || currentSeat.characterId !== seat.characterId) throw new Error("生成期间座位发生了变化。新卡已保存到我的角色库，请重新选择放置位置。");
    assertTableSeatUnchanged(seat, latestWorld.current, conditions);
    await assign(currentSeat, character);
    setNotice(`“${character.name}”已放在${seat.name}，也已存入我的角色库。可打开详细车卡调整点数与背景。`);
  };
  return <section id="room-table-seats" aria-label={shared ? "桌上座位与分工" : "调查员座位"} className="mx-auto mb-5 max-w-4xl scroll-mt-4 rounded-xl border border-zinc-700 bg-zinc-950/40 p-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-serif text-lg text-ink">{shared ? "桌上座位与分工" : "调查员座位"}</h2>{shared && !showDetails && <p className="mt-1 text-xs text-zinc-400">{positions.length} 个座位 · {positions.filter(seat => seat.gameRole === "keeper").length} 位 KP · 我的分工：{myRole === "keeper" ? "KP" : "调查员"}</p>}<p hidden={!showDetails} className="mt-1 text-xs leading-5 text-zinc-400">{shared ? "每个人进房后都有自己的座位，在这里选择 KP 或调查员。可以有多位 KP。房主或 KP 可以添加空位或安排 AI。" : session.isHost ? "先添加座位，可以提前放好角色卡。玩家通过邀请进房后，自行选择空位。" : "选一个空位入座。你可以修改座位上的卡，也可以从我的角色库带入。断线会保留你的座位。"}</p></div>
      <div className="flex flex-wrap gap-2">{shared && myRole !== "unassigned" && <Button variant="secondary" aria-expanded={showDetails} onClick={() => setExpanded(value => !value)}>{showDetails ? "收起座位" : "管理座位"}</Button>}
      {showDetails && canManageTable && <Button variant="secondary" disabled={blocked || positions.length >= (shared ? SHARED_TABLE_SEAT_LIMIT : LEGACY_TABLE_SEAT_LIMIT)} onClick={() => void run("new", () => shared ? session.createEmptyTableSeat(`座位 ${positions.length + 1}`) : submit({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: crypto.randomUUID(), name: `座位 ${positions.length + 1}` } }))}>添加座位</Button>}</div>
    </div>
    <div hidden={!showDetails}>
    {shared && <div aria-label="选择我的桌上角色" className={`mt-4 rounded-lg border p-4 ${myRole === "unassigned" ? "border-brass bg-brass/10" : "border-zinc-700"}`}><h3 className="text-base font-semibold">{myRole === "unassigned" ? "你已经入座，选择本团分工" : `我的分工：${myRole === "keeper" ? "KP" : "调查员"}`}</h3><p className="mt-1 text-xs text-zinc-400">KP 查看主持资料并推进剧情；调查员使用自己的角色卡参与调查。</p><div className="mt-3 flex flex-wrap gap-2"><Button aria-pressed={myRole === "keeper"} variant={myRole === "keeper" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("keeper"))}>我来当 KP</Button><Button aria-pressed={myRole === "investigator"} variant={myRole === "investigator" ? "primary" : "secondary"} disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("investigator"))}>我来当调查员</Button>{myRole !== "unassigned" && <Button variant="ghost" disabled={blocked} onClick={() => void run("role", () => session.selectGameRole("unassigned"))}>暂不分工</Button>}</div></div>}

    {shared && session.isHost && <TableModulePicker session={session} world={world} disabled={blocked} run={run} />}
    {!!world.activeModule?.pregenDirectory?.length && <div className="mt-3 grid gap-3">
      <PregenSecretCard session={session} />
      {world.sessionPhase === "pre_game" && <details>
        <summary className="cursor-pointer text-brass">认领本团预设角色</summary>
        <PregenClaimDeck session={session} disabled={blocked} />
      </details>}
    </div>}
    {positions.length === 0 && <p className="mt-3 text-sm text-zinc-400">{session.isHost ? "还没有座位。添加后即可放卡，不用等玩家上线。" : "KP 还没有设置座位。"}</p>}
    <div className="mt-3 grid gap-3 sm:grid-cols-2">{positions.map((seat) => {
      const character = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
      const mine = seat.occupantSeatId === session.localSeat.seatId;
      const canManage = shared ? mine || (canManageTable && seat.occupantKind !== "human") : session.isHost || mine;
      const investigator = !shared || (seat.gameRole ?? "unassigned") === "investigator";
      const empty = !seat.occupantSeatId;
      const ai = seat.occupantKind === "ai";
      const occupant = participants.find((item) => item.seatId === seat.occupantSeatId);
      const issues = character ? auditCharacterCreation(character, briefing).issues : [];
      return <article key={seat.tableSeatId} aria-label={seat.name} className="rounded-lg border border-zinc-800 bg-panel p-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium text-ink">{seat.name}</h3><span className="text-xs text-zinc-400">{mine ? "我的座位" : ai ? seat.name : seat.occupantSeatId ? occupant?.displayName ?? world.members?.get(seat.occupantSeatId)?.displayName ?? "已被认领" : "空位 · 可安排"}{shared && <span className="ml-2 rounded bg-zinc-800 px-2 py-1">{ai ? "AI · " : empty ? "" : "真人 · "}{seat.gameRole === "keeper" ? "KP" : seat.gameRole === "investigator" ? "调查员" : "未分工"}</span>}</span></div>
        {canManageTable && <details className="mt-1 text-xs text-zinc-400"><summary className="cursor-pointer">修改座位名称</summary><SeatName seat={seat} disabled={blocked} onSave={(name) => void run(seat.tableSeatId, () => submit({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId, name } }))} /></details>}
        <p className="mt-3 text-sm">{investigator ? character ? `${character.name} · ${character.occupation || "职业待填写"}` : "尚未放置角色卡" : seat.gameRole === "keeper" ? "负责主持与推进剧情" : "入座后选择本团分工"}</p>
        {character && <TitleBadgesBar character={character} equippedOnly editable={false} />}
        {livePreviewForSeat(previews, seat, world) && <Button variant="secondary" className="mt-2" onClick={() => setWatchingId(seat.tableSeatId)}>{livePreviewForSeat(previews, seat, world)?.mode === "ai" ? "✨ 正在 AI 车卡" : "🎲 正在车卡"} · {livePreviewForSeat(previews, seat, world)?.stepLabel} · 围观</Button>}
        {character?.background.personalDescription && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-zinc-400">{character.background.personalDescription}</p>}
        {issues.length > 0 && <p className="mt-2 text-xs text-amber-300">车卡待调整：{issues[0]}{issues.length > 1 ? `（共 ${issues.length} 项）` : ""}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          {shared && canManageTable && (empty || ai) && <><Button variant="secondary" disabled={blocked} onClick={() => void run(seat.tableSeatId, () => session.assignAiSeat(seat.tableSeatId, "keeper", ai ? seat.name : "AI KP"))}>设为 AI KP</Button><Button variant="secondary" disabled={blocked} onClick={() => void run(seat.tableSeatId, () => session.assignAiSeat(seat.tableSeatId, "investigator", ai ? seat.name : "AI 调查员"))}>设为 AI 调查员</Button></>}

          {!shared && !session.isHost && !seat.occupantSeatId && !myPosition && <Button disabled={blocked} onClick={() => void run(seat.tableSeatId, () => submit({ type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId } }))}>坐在这里</Button>}
          {canManage && investigator && <Button variant="secondary" disabled={blocked} onClick={() => useAppStore.getState().openTableCharacter(world.roomId!, seat.tableSeatId)}>{character ? "查看并修改角色卡" : "🎲 现场车卡"}</Button>}
          {canManage && investigator && !character && <Button variant="secondary" disabled={blocked || !requestCharacterDraft || !briefing} onClick={() => void run(seat.tableSeatId, () => generate(seat))}>{busy === seat.tableSeatId ? aiDraftStage || "正在生成…" : "按模组背景 AI 车卡"}</Button>}
          {canManage && seat.occupantSeatId && (!shared || ai) && <Button variant="ghost" disabled={blocked} onClick={() => void run(seat.tableSeatId, () => submit({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: seat.tableSeatId } }))}>{ai ? "移除 AI" : mine ? "离开座位" : "腾出座位"}</Button>}
        </div>
        {canManage && investigator && <SharedLibraryPicker cards={availableCards} seat={seat} briefing={briefing} disabled={blocked} onPlace={record => void run(seat.tableSeatId, () => placeLibraryCard(seat, record))} onClone={record => void run("clone", () => cloneLibraryCard(record))} />}
        {canManage && investigator && !character && requestCharacterDraft && <p className="mt-2 text-xs text-zinc-500">
          {briefing ? "AI 生成后会保存角色卡，并尝试放到这个座位。" : "KP 发布本团背景后，就能用 AI 车卡。"}
          {!briefing && sessionCanKeep(session) && <a href="#room-character-briefing" className="ml-1 text-brass underline" onClick={() => { const editor = document.getElementById("room-character-briefing"); if (editor instanceof HTMLDetailsElement) editor.open = true; }}>填写或采用模组车卡说明</a>}
        </p>}
        {canManage && investigator && character && <Button variant="ghost" className="mt-2 text-xs" disabled={blocked} onClick={() => void run(seat.tableSeatId, () => assign(seat, null))}>从座位取下角色卡</Button>}
      </article>;
    })}</div>
    {busy && <p role="status" className="mt-3 text-xs text-brass">{aiDraftStage || "正在处理，请稍候…"}</p>}
    {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
    {notice && <p role="status" className="mt-3 text-sm text-brass">{notice}</p>}
    {assignment.pending && <div role="status" className="mt-2 text-xs text-amber-300">还没确认是否入座成功。<Button variant="secondary" disabled={disabled || Boolean(busy)} onClick={() => void run("retry", assignment.retry)}>再次确认入座</Button></div>}
    {watchingId && <LiveChargenSpectatorModal preview={world.tableSeats.has(watchingId) ? livePreviewForSeat(previews, world.tableSeats.get(watchingId)!, world) : undefined} seatLabel={world.tableSeats.get(watchingId)?.name} onClose={() => setWatchingId(undefined)} />}
    </div>
  </section>;
}

function SeatName({ seat, disabled, onSave }: { seat: TableSeatV2; disabled?: boolean; onSave(name: string): void }) {
  const [name, setName] = useState(seat.name);
  useEffect(() => setName(seat.name), [seat.name]);
  return <div className="mt-2 flex gap-2"><Input aria-label={`${seat.name}的名称`} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} disabled={disabled} /><Button variant="secondary" disabled={disabled || !name.trim() || name.trim() === seat.name} onClick={() => onSave(name.trim())}>保存名称</Button></div>;
}

/** Only metadata is rendered here, including when the room creator plays an investigator. */
export function TableModulePicker({ session, world, disabled, run: externalRun, onApplied }: { session: RoomSessionV2; world: RoomWorldStateV2; disabled?: boolean; onApplied?(): void; run?(id: string, action: () => Promise<unknown>): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (disabled || inFlight.current) return;
    if (externalRun) return externalRun(id, action);
    inFlight.current = true; setBusy(true); setError(undefined);
    try { await action(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  disabled = disabled || busy;
  const [modules, setModules] = useState<ModulePackageV1[]>([]);
  const [selection, setSelection] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  useEffect(() => { let alive = true; void getRepository().then(repository => repository.listModules({ latestOnly: false })).then(stored => { if (alive) setModules(stored.map(item => item.package)); }).catch(cause => { if (alive) setLoadError(String(cause)); }); return () => { alive = false; }; }, []);
  const key = (item: { moduleId: string; revision: number }) => `${item.moduleId}:${item.revision}`;
  // 桌内选择器只反映当前房间，不消费大厅的建房预选。
  const proposed = world.activeModule;
  const selected = selection ?? (proposed && modules.some(item => key(item) === key(proposed)) ? key(proposed) : "");
  const applySelection = async () => {
    const item = modules.find(module => key(module) === selected);
    if (!item) return;
    const { era, publicIntro } = item.extensions;
    const payload = moduleSwitchedEventV2Schema.shape.payload.parse({
      moduleId: item.moduleId, revision: item.revision, title: item.metadata.title,
      ...(era !== undefined && { era }), ...(publicIntro !== undefined && { publicIntro }),
    });
    if (session.isHost) {
      await session.switchModule(payload);
    } else {
      // 远程 KP 读取与交付私密包期间其他 KP 也能切换模组，按点击时的桌面核对。
      const { moduleId: baselineModuleId, revision: baselineRevision } = session.world.activeModule ?? {};
      const stored = await (await getRepository()).getModule(item.moduleId, item.revision);
      if (!stored) throw new Error("本机缺少这版模组，请重新导入后再选择。");
      await session.provideKeeperModule(stored);
      const current = session.world.activeModule;
      if (current?.moduleId !== baselineModuleId || current?.revision !== baselineRevision) {
        throw new Error("本桌模组已变更，请核对后重新选择。");
      }
      if (payload.moduleId === baselineModuleId && baselineRevision !== undefined && payload.revision > baselineRevision) {
        await session.switchModule(payload, baselineRevision);
      } else await session.switchModule(payload);
    }
    onApplied?.();
  };
  return <div aria-label="选择本桌模组" className="mt-4 rounded-lg border border-zinc-700 p-3"><h3 className="text-sm font-semibold">本桌使用的模组</h3><p className="mt-1 text-xs text-zinc-400">{world.activeModule ? `当前：${world.activeModule.title} · 第 ${world.activeModule.revision} 版` : "为真人 KP 或 AI KP 选择已保存的模组。这里仅显示名称，调查员不会看到主持资料。"}</p><div className="mt-3 flex flex-wrap gap-2"><select aria-label="本桌模组" className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-900 p-2 text-sm" value={selected} disabled={disabled} onChange={event => setSelection(event.target.value)}><option value="">选择本机已有模组…</option>{modules.map(item => <option key={key(item)} value={key(item)}>{item.metadata.title} · 第 {item.revision} 版</option>)}</select><Button disabled={disabled || !selected} onClick={() => void run("module", applySelection)}>用于本桌</Button></div>{loadError && <p role="alert" className="mt-2 text-xs text-red-300">暂时无法读取模组列表，请稍后再试。</p>}{error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}{busy && <p role="status" className="mt-2 text-xs text-brass">正在更换本桌模组…</p>}</div>;
}
