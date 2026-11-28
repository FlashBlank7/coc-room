import { sessionCanKeep } from "./table-authority-ui";
import { moduleLocationReferenceId } from "./TableActivities.helpers";
import { associationsOf, buildAssociationIndex } from "../../module/module-associations";
import { moduleClueArtifactId } from "../../../lib/module-clue-id";
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { createActivityState, evaluateActivityClueCondition, type ActivityAction, type ActivityState, type EntryActivity, type InvestigationActivity, type ModulePackageV1, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Field";

export interface TableActivityProps { session: RoomSessionV2; world: RoomWorldStateV2; modulePackage?: ModulePackageV1; disabled?: boolean }
const fieldClass = "rounded border border-zinc-700 bg-zinc-900 p-2 text-sm text-ink";
function activities(world: RoomWorldStateV2): ActivityState { return world.tableActivities ?? createActivityState(); }
function useActivitySubmit(session: RoomSessionV2, disabled?: boolean) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const inFlight = useRef(false);
  const submit = async (action: ActivityAction) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try { await session.submitConfirmed({ type: "table.action", audience: action.kind === "activity.day.set" ? { kind: "host" } : { kind: "room" }, payload: { action } }); return true; }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return { submit, busy: busy || Boolean(disabled), error, setError };
}

export function TableActivityLauncher(props: TableActivityProps) {
  const { session, world, disabled } = props; const state = activities(world); const { submit, busy, error } = useActivitySubmit(session, disabled);
  const [selected, setSelected] = useState<string[]>([]); const [locationId, setLocationId] = useState(""); const [day, setDay] = useState(String(state.day));
  const seats = [...world.tableSeats.values()].filter((seat) => (!world.sharedTable || seat.gameRole === "investigator") && seat.characterId && world.latestCharacters.has(seat.characterId));
  const actualSelected = selected.filter((seatId) => seats.some((seat) => seat.tableSeatId === seatId));
  if (!sessionCanKeep(session)) return null;
  return <section aria-label="发起桌上活动" className="space-y-3 rounded-lg border border-zinc-800 bg-panel p-3">
    <div><h3 className="font-display text-lg text-brass">入场与调查</h3><p className="mt-1 text-xs text-zinc-400">从聊天中的活动卡准备、选点和确认；由 KP 正式开始。</p></div>
    <div className="flex flex-wrap gap-3">{seats.map((seat) => <label key={seat.tableSeatId} className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={selected.includes(seat.tableSeatId)} onChange={(event) => setSelected(event.target.checked ? [...selected, seat.tableSeatId] : selected.filter((id) => id !== seat.tableSeatId))} />{world.latestCharacters.get(seat.characterId!)?.name}</label>)}</div>
    {seats.length === 0 && <p className="text-xs text-zinc-400">请先在座位放置调查员角色卡。</p>}
    <div className="flex flex-wrap gap-2"><Button disabled={busy || !actualSelected.length} onClick={() => void submit({ kind: "activity.entry.open", activityId: crypto.randomUUID(), tableSeatIds: actualSelected })}>发起入场</Button>
      <select aria-label="调查地点" className={fieldClass} value={locationId} disabled={busy} onChange={(event) => setLocationId(event.target.value)}><option value="">选择已公开地点…</option>{Object.values(state.locations).map((location) => <option key={location.locationId} value={location.locationId}>{location.name}</option>)}</select>
      <Button variant="secondary" disabled={busy || !locationId || !actualSelected.length} onClick={() => void submit({ kind: "activity.investigation.open", activityId: crypto.randomUUID(), locationId, tableSeatIds: actualSelected })}>发起调查</Button></div>
    <details className="text-xs text-zinc-400"><summary className="cursor-pointer">KP 时间条件（仅自己可见）</summary><div className="mt-2 flex items-center gap-2"><label htmlFor="keeper-activity-day">当前天数</label><Input id="keeper-activity-day" className="w-24" type="number" min="1" max="100000" disabled={busy} value={day} onChange={(event) => setDay(event.target.value)} /><Button variant="secondary" disabled={busy || !Number.isInteger(Number(day)) || Number(day) < 1} onClick={() => void submit({ kind: "activity.day.set", day: Number(day) })}>设置天数</Button><span>当前第 {state.day} 天</span></div></details>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </section>;
}

/** Render the original opening event once; later state transitions update that card. */
export function TableActivityCard(props: TableActivityProps & { event: RoomEventV2 }) {
  const event = props.event;
  if (event.type !== "table.action" || !event.payload.action.kind.startsWith("activity.")) return null;
  const action = event.payload.action;
  const state = activities(props.world);
  if (action.kind === "activity.entry.open") { const entry = state.entries[action.activityId]; return entry ? <EntryCard {...props} entry={entry} /> : null; }
  if (action.kind === "activity.investigation.open") { const investigation = state.investigations[action.activityId]; return investigation ? <InvestigationCard {...props} investigation={investigation} /> : null; }
  if (action.kind === "activity.location.publish") return <article aria-label="地点已公开" className="rounded-lg border border-brass/30 bg-panel p-3"><p className="text-xs text-brass">地点已公开</p><h3 className="mt-1 font-medium">{action.name}</h3>{action.text && <p className="mt-2 whitespace-pre-wrap text-sm text-zinc-300">{action.text}</p>}</article>;
  if (action.kind === "activity.investigation.reveal") return <article aria-label="调查揭示" className="rounded-lg border border-brass/30 bg-panel p-3"><h3 className="text-brass">{state.investigations[action.activityId]?.locationName ?? "地点"} · 调查揭示</h3><p className="mt-2 whitespace-pre-wrap text-sm">{action.text}</p></article>;
  if (action.kind === "activity.entry.start") { const entry = state.entries[action.activityId]; return <p className="text-sm text-brass">正式入场：{entry?.participants.map((item) => `${item.name} → ${state.locations[entry.choices[item.tableSeatId]!]?.name ?? "已公开地点"}`).join("；")}</p>; }
  if (action.kind === "activity.investigation.start") return <p className="text-sm text-brass">KP 正式开始调查：{state.investigations[action.activityId]?.locationName}</p>;
  if (action.kind.endsWith(".cancel")) return <p className="text-sm text-zinc-400">KP 已取消本次{action.kind.startsWith("activity.entry.") ? "入场" : "调查"}。</p>;
  return null;
}

function canControl(props: TableActivityProps, tableSeatId: string): boolean { const seat = props.world.tableSeats.get(tableSeatId); return Boolean(seat && (seat.occupantSeatId ?? seat.keeperSeatId) === props.session.localSeat.seatId); }
function EntryCard(props: TableActivityProps & { entry: EntryActivity }) {
  const { entry, session, world } = props; const state = activities(world); const { submit, busy, error } = useActivitySubmit(session, props.disabled);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const ended = entry.status === "entered" || entry.status === "cancelled";
  return <article aria-label="入场活动" className="rounded-lg border border-brass/30 bg-panel p-3"><div className="flex items-center justify-between"><h3 className="font-medium text-brass">调查员入场</h3><span className="text-xs text-zinc-400">{{ preparing: "等待准备", selecting: "开放选点", entered: "已经入场", cancelled: "已取消" }[entry.status]}</span></div>
    <ul className="mt-3 space-y-3">{entry.participants.map((item) => <li key={item.tableSeatId} className="flex flex-wrap items-center gap-2 text-sm"><span>{item.name}</span><span className="text-xs text-zinc-400">{entry.status === "preparing" ? entry.ready[item.tableSeatId] ? "已准备" : "尚未准备" : state.locations[entry.choices[item.tableSeatId]!]?.name ?? "尚未确认地点"}</span>
      {canControl(props, item.tableSeatId) && entry.status === "preparing" && <Button variant="secondary" disabled={busy} onClick={() => void submit({ kind: "activity.entry.ready", activityId: entry.activityId, tableSeatId: item.tableSeatId, ready: !entry.ready[item.tableSeatId] })}>{entry.ready[item.tableSeatId] ? "取消准备" : "准备入场"}</Button>}
      {canControl(props, item.tableSeatId) && entry.status === "selecting" && <><select aria-label={`${item.name}的入场地点`} className={fieldClass} disabled={busy} value={choices[item.tableSeatId] ?? entry.choices[item.tableSeatId] ?? ""} onChange={(event) => setChoices({ ...choices, [item.tableSeatId]: event.target.value })}><option value="">选择地点…</option>{Object.values(state.locations).map((location) => <option key={location.locationId} value={location.locationId}>{location.name}</option>)}</select><Button disabled={busy || !(choices[item.tableSeatId] ?? entry.choices[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.choose", activityId: entry.activityId, tableSeatId: item.tableSeatId, locationId: choices[item.tableSeatId] ?? entry.choices[item.tableSeatId]! })}>确认地点</Button></>}
    </li>)}</ul>
    {sessionCanKeep(session) && !ended && <div className="mt-3 flex gap-2">{entry.status === "preparing" && <Button disabled={busy || !Object.keys(state.locations).length || !entry.participants.every((item) => entry.ready[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.selection.open", activityId: entry.activityId })}>开放选点</Button>}{entry.status === "selecting" && <Button disabled={busy || !entry.participants.every((item) => entry.choices[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.start", activityId: entry.activityId })}>正式入场</Button>}<Button variant="ghost" disabled={busy} onClick={() => void submit({ kind: "activity.entry.cancel", activityId: entry.activityId })}>取消入场</Button></div>}
    {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
  </article>;
}

function InvestigationCard(props: TableActivityProps & { investigation: InvestigationActivity }) {
  const { investigation: item, session } = props; const { submit, busy, error } = useActivitySubmit(session, props.disabled);
  return <article aria-label="调查活动" className="space-y-3 rounded-lg border border-brass/30 bg-panel p-3"><div className="flex justify-between gap-2"><h3 className="font-medium text-brass">调查 · {item.locationName}</h3><span className="text-xs text-zinc-400">{{ preparing: "等待准备", active: "正在调查", revealed: "已揭示", cancelled: "已取消" }[item.status]}</span></div>
    <ul className="space-y-2">{item.participants.map((participant) => <li key={participant.tableSeatId} className="flex items-center gap-2 text-sm">{participant.name}<span className="text-xs text-zinc-400">{item.ready[participant.tableSeatId] ? "已准备" : "尚未准备"}</span>{item.status === "preparing" && canControl(props, participant.tableSeatId) && <Button variant="secondary" disabled={busy} onClick={() => void submit({ kind: "activity.investigation.ready", activityId: item.activityId, tableSeatId: participant.tableSeatId, ready: !item.ready[participant.tableSeatId] })}>{item.ready[participant.tableSeatId] ? "取消准备" : "准备调查"}</Button>}</li>)}</ul>
    {sessionCanKeep(session) && item.status === "preparing" && <Button disabled={busy || !item.participants.every((participant) => item.ready[participant.tableSeatId])} onClick={() => void submit({ kind: "activity.investigation.start", activityId: item.activityId })}>正式开始调查</Button>}
    {sessionCanKeep(session) && item.status === "active" && <InvestigationRevealEditor {...props} busy={busy} onReveal={(text, clueIds) => void submit({ kind: "activity.investigation.reveal", activityId: item.activityId, text, clueIds })} />}
    {sessionCanKeep(session) && (item.status === "preparing" || item.status === "active") && <Button variant="ghost" disabled={busy} onClick={() => void submit({ kind: "activity.investigation.cancel", activityId: item.activityId })}>取消调查</Button>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </article>;
}

function InvestigationRevealEditor(props: TableActivityProps & { investigation: InvestigationActivity; busy: boolean; onReveal(text: string, clueIds: string[]): void }) {
  const { world, modulePackage, investigation, busy } = props; const state = activities(world);
  const [text, setText] = useState(""); const [scope, setScope] = useState<"local" | "all" | "characters">("local"); const [characters, setCharacters] = useState<string[]>([]); const [required, setRequired] = useState<string[]>([]); const [minDay, setMinDay] = useState(""); const [selectedClues, setSelectedClues] = useState<string[]>([]);
  const [parsedLocationSources, setParsedLocationSources] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => { let active = true; if (!modulePackage) return; void Promise.all(modulePackage.locations.map(async location => [await moduleLocationReferenceId(modulePackage, location.id), location.id] as const)).then(entries => { if (active) setParsedLocationSources(new Map(entries)); }); return () => { active = false; }; }, [modulePackage]);
  const [parsedSourceIds, setParsedSourceIds] = useState<ReadonlyMap<string,string>>(new Map());
  useEffect(() => {
    let active = true;
    if (!modulePackage) { setParsedSourceIds(new Map()); return; }
    void Promise.all(modulePackage.clues.map(async clue => [await moduleClueArtifactId(modulePackage, clue.id), clue.id] as const)).then(entries => { if (active) setParsedSourceIds(new Map(entries)); });
    return () => { active = false; };
  }, [modulePackage]);
  const holdings: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const [artifactId, characterIds] of world.tableStory?.holders ?? []) {
    const artifact = world.artifacts.get(artifactId); const source = artifact?.extensions.sourceRef;
    const sourceId = source && typeof source === "object" && "id" in source && typeof source.id === "string" && "moduleId" in source && source.moduleId === modulePackage?.moduleId && "revision" in source && source.revision === modulePackage?.revision ? source.id : parsedSourceIds.get(artifactId) ?? artifactId;
    for (const characterId of characterIds) { (holdings[characterId] ??= []).push(artifactId, sourceId); }
  }
  const condition = evaluateActivityClueCondition({ clueIds: required, scope, characterIds: characters, ...(minDay ? { minDay: Number(minDay) } : {}) }, state, investigation.locationId, holdings);
  const sourceLocation = state.locations[investigation.locationId]?.sourceLocationId;
  const moduleLocation = sourceLocation ? parsedLocationSources.get(sourceLocation) ?? sourceLocation : undefined;
  const publicSelectedClues = selectedClues.map(id => [...parsedSourceIds].find(([, source]) => source === id)?.[0]);
  const localClueIds = new Set(modulePackage?.scenes.filter((scene) => scene.locationIds.includes(moduleLocation ?? "")).flatMap((scene) => scene.clueIds) ?? []);
  const clues = modulePackage?.clues.filter((clue) => localClueIds.has(clue.id)) ?? [];
  return <div className="space-y-3 rounded border border-zinc-700 p-3"><p className="text-xs text-brass">KP 私密编辑 · 只发布确认后的揭示文字</p>
    <details className="text-xs text-zinc-400"><summary className="cursor-pointer">结合持有线索与天数核对条件</summary><div className="mt-2 space-y-2"><select aria-label="线索持有范围" className={fieldClass} value={scope} disabled={busy} onChange={(event) => setScope(event.target.value as typeof scope)}><option value="local">当前地点的角色</option><option value="all">所有角色</option><option value="characters">指定角色</option></select>
      {scope === "characters" && <div className="flex flex-wrap gap-2">{[...world.tableSeats.values()].filter((seat) => (!world.sharedTable || seat.gameRole === "investigator") && seat.characterId).map((seat) => <label key={seat.tableSeatId}><input type="checkbox" disabled={busy} checked={characters.includes(seat.characterId!)} onChange={(event) => setCharacters(event.target.checked ? [...characters, seat.characterId!] : characters.filter((id) => id !== seat.characterId))} /> {world.latestCharacters.get(seat.characterId!)?.name}</label>)}</div>}
      <p>要求持有以下全部线索（按同一线索 ID 合并核对）：</p><div className="flex flex-wrap gap-2">{modulePackage?.clues.map((clue) => <label key={clue.id}><input type="checkbox" disabled={busy} checked={required.includes(clue.id)} onChange={(event) => setRequired(event.target.checked ? [...required, clue.id] : required.filter((id) => id !== clue.id))} /> {clue.name}</label>)}</div>
      <label className="flex items-center gap-2">最早天数<Input aria-label="揭示最早天数" type="number" className="w-24" min="1" disabled={busy} value={minDay} onChange={(event) => setMinDay(event.target.value)} /></label><p className={condition ? "text-green-300" : "text-amber-300"}>第 {state.day} 天 · {condition ? "当前条件已满足，可供 KP 裁定" : "当前条件尚未满足，KP 可编辑后人工裁定"}</p></div></details>
    {clues.length > 0 && <details className="text-xs text-zinc-400"><summary className="cursor-pointer">此地点关联的模组线索草稿</summary><div className="mt-2 space-y-2">{clues.map((clue) => <div key={clue.id}><p>{clue.name}</p><p className="mt-1 whitespace-pre-wrap">{clue.revealText}</p>{clue.sourceRefs.map((source, index) => <blockquote key={index} className="mt-1 border-l border-zinc-600 pl-2"><p>{source.excerpt || "原文摘录未提供"}</p><cite>{source.sourceId} · {source.start}–{source.end}</cite></blockquote>)}<Button variant="secondary" className="mt-1" disabled={busy} onClick={() => { setText([text, clue.revealText].filter(Boolean).join("\n\n")); setSelectedClues([...new Set([...selectedClues, clue.id])]); }}>加入揭示草稿</Button></div>)}</div></details>}
    <Textarea aria-label="调查公开揭示" disabled={busy} value={text} maxLength={16000} rows={5} placeholder="根据调查结果编辑玩家能够看到的文字…" onChange={(event) => setText(event.target.value)} />
    <Button disabled={busy || !text.trim() || publicSelectedClues.some(id => !id)} onClick={() => props.onReveal(text.trim(), publicSelectedClues.filter((id): id is string => Boolean(id)))}>确认并公开揭示</Button>
  </div>;
}

interface LocationDraft { locationId?: string; sourceId?: string; publicSourceId?: string; name: string; text: string; x: number; y: number }
const MODULE_LOCATION_MIME = "application/x-coc-room-module-location";
export function TableActivityCanvas(props: TableActivityProps) {
  const { session, world, modulePackage, disabled } = props; const state = activities(world); const { submit, busy, error, setError } = useActivitySubmit(session, disabled);
  const [selectedLocationId, setSelectedLocationId] = useState<string>(); const [confirmLocationId, setConfirmLocationId] = useState<string>();
  const [locationPaletteOpen, setLocationPaletteOpen] = useState(false);
  const paletteId = useId();
  const [sourceIds, setSourceIds] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => { let alive = true; if (!sessionCanKeep(session) || !modulePackage) return; void Promise.all(modulePackage.locations.map(async location => [await moduleLocationReferenceId(modulePackage, location.id), location.id] as const)).then(entries => { if (alive) setSourceIds(new Map(entries)); }); return () => { alive = false; }; }, [modulePackage, sessionCanKeep(session)]);
  const [draft, setDraft] = useState<LocationDraft>(); const [collapsed, setCollapsed] = useState(false); const [drawing, setDrawing] = useState(false); const [color, setColor] = useState("#d6b77b"); const [preview, setPreview] = useState<{ x: number; y: number }[]>([]);
  const prepareLocation = async (location: ModulePackageV1["locations"][number], position = { x: 500, y: 250 }) => {
    if (!sessionCanKeep(session) || busy || !modulePackage) return;
    try {
      const opaqueSource = await moduleLocationReferenceId(modulePackage, location.id);
      setDraft({ sourceId: location.id, publicSourceId: opaqueSource, name: location.playerDescription?.trim() ? location.name : "", text: location.playerDescription ?? "", ...position });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法准备地点引用"); }
  };
  const gesture = useRef<{ kind: "stroke"; points: { x: number; y: number }[] } | { kind: "location" | "character"; id: string; point: { x: number; y: number }; moved?: boolean }>();
  const pointAt = (event: PointerEvent<SVGSVGElement>) => { const rect = event.currentTarget.getBoundingClientRect(); return { x: Math.max(0, Math.min(1000, (event.clientX - rect.left) / (rect.width || 1000) * 1000)), y: Math.max(0, Math.min(600, (event.clientY - rect.top) / (rect.height || 600) * 600)) }; };
  const start = (event: PointerEvent<SVGSVGElement>) => {
    if (busy || event.button !== 0) return; const point = pointAt(event); const target = (event.target as Element).closest("[data-location-id],[data-character-id]");
    const locationId = target?.getAttribute("data-location-id"); const characterId = target?.getAttribute("data-character-id");
    if (drawing) { gesture.current = { kind: "stroke", points: [point] }; setPreview([point]); }
    else if (locationId && sessionCanKeep(session)) { setSelectedLocationId(locationId); setConfirmLocationId(undefined); gesture.current = { kind: "location", id: locationId, point }; }
    else if (characterId && (sessionCanKeep(session) || [...world.tableSeats.values()].some((seat) => seat.characterId === characterId && canControl(props, seat.tableSeatId)))) gesture.current = { kind: "character", id: characterId, point };
    else return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const move = (event: PointerEvent<SVGSVGElement>) => { const current = gesture.current; if (!current) return; const point = pointAt(event); if (current.kind === "stroke") { if (current.points.length < 1200) current.points.push(point); setPreview([...current.points]); } else { current.moved = current.moved || Math.hypot(point.x - current.point.x, point.y - current.point.y) > 3; current.point = point; } };
  const finish = (event: PointerEvent<SVGSVGElement>) => {
    const current = gesture.current; gesture.current = undefined; setPreview([]); if (!current || busy) return;
    if (current.kind === "stroke") { if (current.points.length >= 2) void submit({ kind: "activity.canvas.stroke.add", strokeId: crypto.randomUUID(), color: color as "#d6b77b", width: 3, points: current.points }); }
    else if (current.moved) void submit(current.kind === "location" ? { kind: "activity.location.move", locationId: current.id, position: pointAt(event) } : { kind: "activity.character.move", characterId: current.id, position: pointAt(event) });
  };
  const drop = (event: React.DragEvent<SVGSVGElement>) => {
    event.preventDefault(); if (!sessionCanKeep(session) || busy || !modulePackage) return;
    try {
      const payload: unknown = JSON.parse(event.dataTransfer.getData(MODULE_LOCATION_MIME));
      if (!payload || typeof payload !== "object" || !("locationId" in payload) || !("moduleId" in payload) || !("revision" in payload) || payload.moduleId !== modulePackage.moduleId || payload.revision !== modulePackage.revision) throw new Error("请从当前模组的地点列表拖入");
      const location = modulePackage.locations.find((item) => item.id === payload.locationId); if (!location) throw new Error("找不到这个模组地点");
      const rect = event.currentTarget.getBoundingClientRect(); prepareLocation(location, { x: Math.max(0, Math.min(1000, (event.clientX - rect.left) / (rect.width || 1000) * 1000)), y: Math.max(0, Math.min(600, (event.clientY - rect.top) / (rect.height || 600) * 600)) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法识别这个地点"); }
  };
  const selectedLocation = selectedLocationId ? state.locations[selectedLocationId] : undefined;
  const parentId = selectedLocation?.sourceLocationId ? sourceIds.get(selectedLocation.sourceLocationId) ?? selectedLocation.sourceLocationId : undefined;
  const associationIndex = useMemo(() => sessionCanKeep(session) && modulePackage ? buildAssociationIndex(modulePackage) : undefined, [sessionCanKeep(session), modulePackage]);
  const inherited = useMemo(() => associationIndex && modulePackage && parentId && selectedLocation?.sourceModuleId === modulePackage.moduleId && selectedLocation.sourceRevision === modulePackage.revision
    ? associationsOf(associationIndex, parentId).filter(({ entry }) => entry.kind === "check" || entry.kind === "clue")
    : [], [associationIndex, modulePackage, parentId, selectedLocation?.sourceModuleId, selectedLocation?.sourceRevision]);
  const [enterBusy, setEnterBusy] = useState(false); const entryLock = useRef(false);
  const enter = async () => {
    if (!sessionCanKeep(session) || disabled || busy || entryLock.current || !selectedLocation || world.activeSceneEntityId === selectedLocation.locationId) return;
    entryLock.current = true; setEnterBusy(true); setError("");
    try { await session.submitConfirmed({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: selectedLocation.locationId, announcement: `${selectedLocation.name}调查` } }); setConfirmLocationId(undefined); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { entryLock.current = false; setEnterBusy(false); }
  };
  const draftSource = draft?.sourceId ? modulePackage?.locations.find((location) => location.id === draft.sourceId) : undefined;
  const strokes = Object.values(state.strokes); const myStroke = strokes.filter((item) => item.authorSeatId === session.localSeat.seatId).at(-1);
  const points = (items: readonly { x: number; y: number }[]) => items.map((item) => `${item.x},${item.y}`).join(" ");
  const seats = [...world.tableSeats.values()].filter((seat) => (!world.sharedTable || seat.gameRole === "investigator") && seat.characterId);
  const locationSources = <><p className="text-xs text-zinc-500">拖到画布选择位置，或点击素材放在画布中央；确认公开前仅 KP 可见。</p><div className="mt-2 flex flex-wrap gap-2">{modulePackage?.locations.map((location) => <button type="button" key={location.id} draggable={!busy} disabled={busy} className="rounded border border-zinc-700 px-3 py-2 text-left text-xs" onDragStart={(event) => { if (busy) { event.preventDefault(); return; } event.dataTransfer.setData(MODULE_LOCATION_MIME, JSON.stringify({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, locationId: location.id })); event.dataTransfer.effectAllowed = "copy"; }} onClick={() => void prepareLocation(location)}>{location.name}</button>)}<Button variant="secondary" disabled={busy} onClick={() => setDraft({ name: "", text: "", x: 500, y: 250 })}>手写新地点</Button></div></>;
  return <section aria-label="共享桌面画布" className="space-y-3 rounded-lg border border-zinc-800 bg-panel p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-display text-lg text-brass">共享桌面</h3><Button variant="ghost" onClick={() => setCollapsed(!collapsed)}>{collapsed ? "展开画布" : "收起画布"}</Button><div className="flex flex-wrap gap-2"><Button variant={drawing ? "primary" : "secondary"} aria-pressed={drawing} disabled={busy} onClick={() => setDrawing(!drawing)}>{drawing ? "随手画中" : "随手画"}</Button><select aria-label="画笔颜色" className={fieldClass} disabled={busy} value={color} onChange={(event) => setColor(event.target.value)}><option value="#d6b77b">金色</option><option value="#e5e7eb">白色</option><option value="#ef4444">红色</option><option value="#60a5fa">蓝色</option><option value="#4ade80">绿色</option></select><Button variant="ghost" disabled={busy || !myStroke} onClick={() => myStroke && void submit({ kind: "activity.canvas.stroke.remove", strokeId: myStroke.strokeId })}>撤销我的上一笔</Button>{sessionCanKeep(session) && <Button variant="ghost" disabled={busy || !strokes.length} onClick={() => void submit({ kind: "activity.canvas.clear" })}>清空笔迹</Button>}</div></div>
    <div hidden={collapsed}><p className="text-xs text-zinc-400">人物与地点独立摆放。拖动人物只调整桌面位置，实际入场通过活动卡确认。</p>
    {sessionCanKeep(session) && (world.sharedTable ? <div className="mb-2 space-y-2 text-sm text-zinc-400"><Button variant="secondary" aria-expanded={locationPaletteOpen} aria-controls={paletteId} onClick={() => setLocationPaletteOpen(!locationPaletteOpen)}>地点素材</Button>{locationPaletteOpen && <section id={paletteId} aria-label="地点素材列表" className="rounded border border-zinc-700 bg-zinc-950 p-3">{locationSources}</section>}</div> : <details className="text-sm text-zinc-400"><summary className="cursor-pointer">从模组拖入地点（先私密确认）</summary>{locationSources}</details>)}
    {sessionCanKeep(session) && draft && <div aria-label="地点私密确认" className="space-y-2 rounded border border-brass/40 p-3"><p className="text-xs text-brass">KP 私密草稿 · 确认后才会出现在共享桌面</p>{draftSource && <details className="text-xs text-zinc-400"><summary className="cursor-pointer">原始地点资料与原文依据（仅 KP）</summary><p className="mt-2 whitespace-pre-wrap">{draftSource.description}</p>{draftSource.sourceRefs.map((source, index) => <blockquote key={index} className="mt-2 border-l border-zinc-600 pl-2"><p>{source.excerpt || "原文摘录未提供"}</p><cite>{source.sourceId} · {source.start}–{source.end}</cite></blockquote>)}</details>}<Input aria-label="公开地点名称" disabled={busy} maxLength={240} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /><Textarea aria-label="公开地点描述" disabled={busy} maxLength={8000} rows={3} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} /><div className="flex gap-2"><Button disabled={busy || !draft.name.trim()} onClick={async () => { if (await submit({ kind: "activity.location.publish", locationId: draft.locationId ?? crypto.randomUUID(), name: draft.name.trim(), text: draft.text, position: { x: draft.x, y: draft.y }, ...(draft.sourceId && modulePackage ? { sourceLocationId: draft.publicSourceId, sourceModuleId: modulePackage.moduleId, sourceRevision: modulePackage.revision } : {}) })) setDraft(undefined); }}>确认公开地点</Button><Button variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>关闭草稿</Button></div></div>}
    <svg aria-label="无底图共享画布" role="img" viewBox="0 0 1000 600" className="aspect-[5/3] w-full touch-none rounded border border-zinc-800 bg-zinc-950" onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={() => { gesture.current = undefined; setPreview([]); }} onDragOver={(event) => { if (sessionCanKeep(session) && !busy) event.preventDefault(); }} onDrop={drop}>
      {strokes.map((stroke) => <polyline key={stroke.strokeId} points={points(stroke.points)} stroke={stroke.color} strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round" fill="none" pointerEvents="none" />)}
      {preview.length > 0 && <polyline points={points(preview)} stroke={color} strokeWidth="3" fill="none" pointerEvents="none" />}
      {Object.values(state.locations).map((location) => <g key={location.locationId} data-location-id={location.locationId} role="button" tabIndex={0} aria-label={`地点：${location.name}`} onClick={() => { if (sessionCanKeep(session) && !drawing) { setSelectedLocationId(location.locationId); setConfirmLocationId(undefined); } }} onKeyDown={(event) => { if (sessionCanKeep(session) && !busy && !drawing && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); setSelectedLocationId(location.locationId); setConfirmLocationId(undefined); } }} transform={`translate(${location.position.x} ${location.position.y})`} className={sessionCanKeep(session) && !drawing ? "cursor-move" : ""}><rect x="-90" y="-28" width="180" height="56" rx="8" fill="#1f2025" stroke="#927d53" /><text textAnchor="middle" dominantBaseline="middle" fill="#d6b77b" fontSize="16">{location.name.length > 11 ? `${location.name.slice(0, 10)}…` : location.name}</text><title>{location.name}{location.text ? `：${location.text}` : ""}</title></g>)}
      {[...world.tableStory.npcLocations].map(([npcId, locationId], index) => { const npc = world.entities.get(npcId); const place = state.locations[locationId]; return npc && place ? <g key={npcId} transform={`translate(${Math.min(950, place.position.x + 105)} ${Math.min(570, place.position.y + index % 3 * 27)})`}><text fill="#a5b4fc" fontSize="13">{npc.name}</text><title>{npc.name} · {place.name}</title></g> : null; })}
      {seats.map((seat, index) => { const character = world.latestCharacters.get(seat.characterId!); if (!character) return null; const position = state.characterPositions[character.id] ?? { x: 90 + index * 130, y: 535 }; const location = state.locations[state.characterLocations[character.id]!]; return <g key={seat.tableSeatId} data-character-id={character.id} transform={`translate(${position.x} ${position.y})`} className={!drawing && (sessionCanKeep(session) || canControl(props, seat.tableSeatId)) ? "cursor-move" : ""}><circle r="23" fill="#282b30" stroke="#a1a1aa" /><text textAnchor="middle" dominantBaseline="middle" fill="#f4f4f5" fontSize="16">{character.name.slice(0, 1)}</text><text y="40" textAnchor="middle" fill="#e5e7eb" fontSize="14">{character.name}</text><title>{character.name} · {location?.name ?? "尚未入场"}</title></g>; })}
    </svg>
    {sessionCanKeep(session) && selectedLocation && <section aria-label="选中的地点实例" className="space-y-2 rounded border border-brass/40 p-3">
      <p className="text-sm text-brass">{selectedLocation.name}</p><p className="text-xs text-zinc-500">独立地点实例 · 重复拖入同一模组地点会保留各自位置与当前场景。</p>
      {inherited.length > 0 && <details><summary className="cursor-pointer text-xs text-amber-200">继承的检定与线索（仅 KP）</summary><div className="mt-2 space-y-2">{inherited.map(({ entry, direct, scenes }) => <article key={entry.id} className="text-xs text-zinc-400"><b>{entry.kind === "check" ? "检定" : "线索"}：{entry.name}</b><p>{direct.length ? `直接关联：${direct.join("；")}` : `同场景参考：${scenes.map(id => modulePackage?.scenes.find(scene => scene.id === id)?.name ?? id).join("、")}；不视为地点专属`}</p>{entry.fields.filter(([, text]) => text).map(([label, text]) => <p key={label}>{label}：{text}</p>)}</article>)}</div></details>}
      {world.activeSceneEntityId === selectedLocation.locationId ? <p role="status" className="text-xs text-emerald-300">这里是当前调查场景</p> : confirmLocationId === selectedLocation.locationId ? <div className="space-y-2"><p className="text-xs text-zinc-400">确认进入“{selectedLocation.name}”？所有玩家的当前场景将切换，聊天中会显示“{selectedLocation.name}调查”。</p><Button disabled={busy || enterBusy} onClick={() => void enter()}>确认进入：{selectedLocation.name}</Button><Button variant="ghost" disabled={busy || enterBusy} onClick={() => setConfirmLocationId(undefined)}>取消进入</Button></div> : <Button variant="secondary" disabled={busy || enterBusy} onClick={() => setConfirmLocationId(selectedLocation.locationId)}>进入调查：{selectedLocation.name}</Button>}
    </section>}
    <div className="flex flex-wrap gap-3 text-xs text-zinc-400">{seats.map((seat) => { const character = world.latestCharacters.get(seat.characterId!); return character ? <span key={seat.tableSeatId}>{character.name} · {state.locations[state.characterLocations[character.id]!]?.name ?? "尚未入场"}</span> : null; })}</div>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </div>
  </section>;
}
