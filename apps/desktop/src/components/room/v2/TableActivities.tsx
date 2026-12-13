import { SourceReferences, useSourceReader, type SourceReaderOptions } from "../../module/ModuleSourceReaderPane";
import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { indexModuleLocationReferences, MAX_LOCATION_CONNECTIONS, moduleLocationReferenceId, resolvePublishedModuleLocationId, suggestConnectedCanvasLocationIds } from "./TableActivities.helpers";
import { resolveModuleRowId } from "./module-source-continuity";
import { associationsOf, buildAssociationIndex } from "../../module/module-associations";
import { moduleClueArtifactId } from "../../../lib/module-clue-id";
import { pinFirst } from "./human-keeper/sandbox-decks";
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { createActivityState, createPublicTextResolver, deriveRoomWorldStateFromViewsV2, evaluateActivityClueCondition, investigationRevealAudience, type ActivityAction, type ActivityState, type AudienceV2, type EntryActivity, type InvestigationActivity, type ModulePackageV1, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Field";
import { displayModuleTitle, moduleEntityDisplayNames } from "../../../lib/module-source-slicer";

export interface TableActivityProps extends SourceReaderOptions {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  modulePackage?: ModulePackageV1;
  disabled?: boolean;
  focusCharacterRequest?: { characterId: string; nonce: number };
}
const fieldClass = "rounded border border-zinc-700 bg-zinc-900 p-2 text-sm text-ink";
type RevealAudience = NonNullable<Extract<ActivityAction, { kind: "activity.investigation.reveal" }>["audience"]>;
const revealAudienceLabel = { present_only: "仅在场者", all: "全桌" };
// 公开画布只清理已公开文字，不能用 KP 模组名称反解公开引用。
const publicDisplayNames: ReadonlyMap<string, string> = new Map();
const publicText = (text: string, fallback = "相关资料") => displayModuleTitle(text, publicDisplayNames, fallback);
// 仅在真人 KP 展开私密依据后读取本桌修订。原文不进入活动事件、公开草稿或持久化状态。
function useActivityReader({ session, world, modulePackage, sourceText, sourceTextBySourceId, originalPdf, onJumpToSource }: TableActivityProps) {
  const [expanded, setExpanded] = useState(false);
  const [stored, setStored] = useState<{ session: RoomSessionV2; roomId?: string; modulePackage: ModulePackageV1; text: string }>();
  const allowed = sessionCanUseHumanKeeperWorkbench(session, world);
  useEffect(() => {
    if (!allowed || !modulePackage || sourceText !== undefined || sourceTextBySourceId) {
      setStored(undefined);
      return;
    }
    if (!expanded || !session.getKeeperModule) return;
    let active = true;
    void session.getKeeperModule().then(result => {
      if (active && result?.package.moduleId === modulePackage.moduleId && result.package.revision === modulePackage.revision) {
        setStored({ session, roomId: world.roomId, modulePackage, text: result.sourceText });
      }
    }).catch(() => { /* 无法取回原文时仍可查阅随包引文。 */ });
    return () => { active = false; };
  }, [allowed, expanded, modulePackage, session, sourceText, sourceTextBySourceId, world.roomId]);
  const text = sourceText ?? (stored?.session === session && stored.roomId === world.roomId && stored.modulePackage === modulePackage ? stored.text : undefined);
  const reader = useSourceReader(allowed ? modulePackage : undefined, allowed ? { sourceText: text, sourceTextBySourceId, originalPdf, onJumpToSource } : {});
  const names = useMemo(() => moduleEntityDisplayNames(allowed ? modulePackage : undefined), [allowed, modulePackage]);
  const display = (text: string, fallback = "相关资料") => displayModuleTitle(text, names, fallback);
  // 公开草稿仅解析可公开称呼，不借 KP 资料补入人物真名。
  const publicDraftText = useMemo(() => createPublicTextResolver(allowed ? modulePackage : undefined), [allowed, modulePackage]);
  return { reader, allowed, setExpanded, display, publicDraftText };
}

function activities(world: RoomWorldStateV2): ActivityState { return world.tableActivities ?? createActivityState(); }
function seatedInvestigators(world: RoomWorldStateV2) {
  return [...world.tableSeats.values()].filter((seat) =>
    (!world.sharedTable || (seat.gameRole === "investigator" && seat.occupantSeatId))
      && seat.characterId && world.latestCharacters.has(seat.characterId));
}
function useActivitySubmit(session: RoomSessionV2, world: RoomWorldStateV2, disabled?: boolean) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState(""); const inFlight = useRef(false);
  const submit = async (action: ActivityAction) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      let audience: AudienceV2 = { kind: "room" };
      if (action.kind === "activity.day.set") audience = { kind: "host" };
      if (action.kind === "activity.investigation.reveal" && action.audience === "present_only") {
        audience = investigationRevealAudience(world, action.activityId);
      }
      await session.submitConfirmed({ type: "table.action", audience, payload: { action } });
      return true;
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  return { submit, busy: busy || Boolean(disabled), error, setError };
}

export function TableActivityLauncher(props: TableActivityProps) {
  const { session, world, disabled } = props; const state = activities(world); const { submit, busy, error } = useActivitySubmit(session, world, disabled);
  const [selected, setSelected] = useState<string[]>([]); const [locationId, setLocationId] = useState(""); const [day, setDay] = useState(String(state.day));
  const seats = seatedInvestigators(world);
  const actualSelected = selected.filter((seatId) => seats.some((seat) => seat.tableSeatId === seatId));
  if (!sessionCanKeep(session)) return null;
  return <section aria-label="发起桌上活动" className="space-y-3 rounded-lg border border-zinc-800 bg-panel p-3">
    <div><h3 className="font-display text-lg text-brass">入场与调查</h3><p className="mt-1 text-xs text-zinc-400">发起后，调查员可以在聊天中准备并选择地点。由 KP 决定何时开始。</p></div>
    <div className="flex flex-wrap gap-3">{seats.map((seat) => <label key={seat.tableSeatId} className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={selected.includes(seat.tableSeatId)} onChange={(event) => setSelected(event.target.checked ? [...selected, seat.tableSeatId] : selected.filter((id) => id !== seat.tableSeatId))} />{world.latestCharacters.get(seat.characterId!)?.name}</label>)}</div>
    {seats.length === 0 && <p className="text-xs text-zinc-400">请先在座位放置调查员角色卡。</p>}
    <div className="flex flex-wrap gap-2"><Button disabled={busy || !actualSelected.length} onClick={() => void submit({ kind: "activity.entry.open", activityId: crypto.randomUUID(), tableSeatIds: actualSelected })}>发起入场</Button>
      <select aria-label="调查地点" className={fieldClass} value={locationId} disabled={busy} onChange={(event) => {
        const next = event.target.value;
        setLocationId(next);
        if (next) setSelected(seats.filter((seat) => state.characterLocations[seat.characterId!] === next).map((seat) => seat.tableSeatId));
      }}><option value="">选择已公开地点…</option>{Object.values(state.locations).map((location) => <option key={location.locationId} value={location.locationId}>{publicText(location.name, "已公开地点")}</option>)}</select>
      <Button variant="secondary" disabled={busy || !locationId || !actualSelected.length} onClick={() => void submit({ kind: "activity.investigation.open", activityId: crypto.randomUUID(), locationId, tableSeatIds: actualSelected })}>发起调查</Button></div>
    <details className="text-xs text-zinc-400"><summary className="cursor-pointer">剧情日期（仅 KP）</summary><div className="mt-2 flex items-center gap-2"><label htmlFor="keeper-activity-day">当前天数</label><Input id="keeper-activity-day" className="w-24" type="number" min="1" max="100000" disabled={busy} value={day} onChange={(event) => setDay(event.target.value)} /><Button variant="secondary" disabled={busy || !Number.isInteger(Number(day)) || Number(day) < 1} onClick={() => void submit({ kind: "activity.day.set", day: Number(day) })}>设置天数</Button><span>当前第 {state.day} 天</span></div></details>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </section>;
}

/** Activity openings track live state; announcements and map edits keep their own cards. */
export function TableActivityCard(props: TableActivityProps & { event: RoomEventV2 }) {
  const event = props.event;
  if (event.type !== "table.action" || !event.payload.action.kind.startsWith("activity.")) return null;
  const action = event.payload.action;
  const state = activities(props.world);
  if (action.kind === "activity.entry.open") { const entry = state.entries[action.activityId]; return entry ? <EntryCard {...props} entry={entry} /> : null; }
  if (action.kind === "activity.investigation.open") { const investigation = state.investigations[action.activityId]; return investigation ? <InvestigationCard {...props} investigation={investigation} /> : null; }
  if (action.kind === "activity.location.publish") return <article aria-label="地点已公开" className="rounded-lg border border-brass/30 bg-panel p-3"><p className="text-xs text-brass">地点已公开</p><h3 className="mt-1 font-medium">{publicText(action.name, "已公开地点")}</h3>{action.text && <p className="mt-2 whitespace-pre-wrap text-sm text-zinc-300">{publicText(action.text)}</p>}</article>;
  if (action.kind === "activity.location.edge.add") return <LocationEdgeCard title="地点连线已建立" state={state} edge={action} />;
  if (action.kind === "activity.location.edge.remove") return <LocationEdgeRemovalCard session={props.session} state={state} sequence={event.sequence} edgeId={action.edgeId} />;
  if (action.kind === "activity.investigation.reveal") return <article aria-label="调查揭示" className="rounded-lg border border-brass/30 bg-panel p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-brass">{publicText(state.investigations[action.activityId]?.locationName ?? "", "已公开地点")} · 调查揭示</h3><RevealAudienceBadge audience={action.audience ?? "all"} /></div><p className="mt-2 whitespace-pre-wrap text-sm">{publicText(action.text)}</p></article>;
  if (action.kind === "activity.entry.start") { const entry = state.entries[action.activityId]; return <p className="text-sm text-brass">正式入场：{entry?.participants.map((item) => `${item.name} → ${publicText(state.locations[entry.choices[item.tableSeatId]!]?.name ?? "", "已公开地点")}`).join("；")}</p>; }
  if (action.kind === "activity.investigation.start") return <p className="text-sm text-brass">KP 正式开始调查：{publicText(state.investigations[action.activityId]?.locationName ?? "", "已公开地点")}</p>;
  if (action.kind.endsWith(".cancel")) return <p className="text-sm text-zinc-400">KP 已取消本次{action.kind.startsWith("activity.entry.") ? "入场" : "调查"}。</p>;
  return null;
}

function LocationEdgeCard({ title, state, edge }: { title: string; state: ActivityState; edge?: Pick<ActivityState["edges"][string], "fromLocationId" | "toLocationId" | "label"> }) {
  return <article aria-label={title} className="rounded-lg border border-brass/30 bg-panel p-3 text-sm">
    <p><span className="text-brass">{title}</span>{edge && <>：{publicText(state.locations[edge.fromLocationId]?.name ?? "未知地点", "已公开地点")} ↔ {publicText(state.locations[edge.toLocationId]?.name ?? "未知地点", "已公开地点")}</>}</p>
    {edge?.label && <p className="mt-1 text-xs text-zinc-400">{publicText(edge.label)}</p>}
  </article>;
}

function LocationEdgeRemovalCard({ session, state, sequence, edgeId }: { session: RoomSessionV2; state: ActivityState; sequence: number; edgeId: string }) {
  const historical = useMemo(() => {
    const views = session.projectForSeat?.(session.localSeat.seatId).views;
    if (!views) return;
    return deriveRoomWorldStateFromViewsV2(views.filter((view) => (view.view === "full" ? view.event.sequence : view.sequence) < sequence)).tableActivities;
  }, [session, sequence]);
  const snapshot = historical ?? state;
  return <LocationEdgeCard title="地点连线已移除" state={snapshot} edge={snapshot.edges?.[edgeId]} />;
}

function RevealAudienceBadge({ audience }: { audience: RevealAudience }) {
  return <span className="rounded border border-brass/30 px-1.5 py-0.5 text-xs text-brass">{revealAudienceLabel[audience]}</span>;
}

function canControl(props: TableActivityProps, tableSeatId: string): boolean { const seat = props.world.tableSeats.get(tableSeatId); return Boolean(seat && (seat.occupantSeatId ?? seat.keeperSeatId) === props.session.localSeat.seatId); }
function EntryCard(props: TableActivityProps & { entry: EntryActivity }) {
  const { entry, session, world } = props; const state = activities(world); const { submit, busy, error } = useActivitySubmit(session, world, props.disabled);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const ended = entry.status === "entered" || entry.status === "cancelled";
  return <article aria-label="入场活动" className="rounded-lg border border-brass/30 bg-panel p-3"><div className="flex items-center justify-between"><h3 className="font-medium text-brass">调查员入场</h3><span className="text-xs text-zinc-400">{{ preparing: "等待准备", selecting: "开放选点", entered: "已经入场", cancelled: "已取消" }[entry.status]}</span></div>
    <ul className="mt-3 space-y-3">{entry.participants.map((item) => <li key={item.tableSeatId} className="flex flex-wrap items-center gap-2 text-sm"><span>{item.name}</span><span className="text-xs text-zinc-400">{entry.status === "preparing" ? entry.ready[item.tableSeatId] ? "已准备" : "尚未准备" : publicText(state.locations[entry.choices[item.tableSeatId]!]?.name ?? "尚未确认地点", "已公开地点")}</span>
      {canControl(props, item.tableSeatId) && entry.status === "preparing" && <Button variant="secondary" disabled={busy} onClick={() => void submit({ kind: "activity.entry.ready", activityId: entry.activityId, tableSeatId: item.tableSeatId, ready: !entry.ready[item.tableSeatId] })}>{entry.ready[item.tableSeatId] ? "取消准备" : "准备入场"}</Button>}
      {canControl(props, item.tableSeatId) && entry.status === "selecting" && <><select aria-label={`${item.name}的入场地点`} className={fieldClass} disabled={busy} value={choices[item.tableSeatId] ?? entry.choices[item.tableSeatId] ?? ""} onChange={(event) => setChoices({ ...choices, [item.tableSeatId]: event.target.value })}><option value="">选择地点…</option>{Object.values(state.locations).map((location) => <option key={location.locationId} value={location.locationId}>{publicText(location.name, "已公开地点")}</option>)}</select><Button disabled={busy || !(choices[item.tableSeatId] ?? entry.choices[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.choose", activityId: entry.activityId, tableSeatId: item.tableSeatId, locationId: choices[item.tableSeatId] ?? entry.choices[item.tableSeatId]! })}>确认地点</Button></>}
    </li>)}</ul>
    {sessionCanKeep(session) && !ended && <div className="mt-3 flex gap-2">{entry.status === "preparing" && <Button disabled={busy || !Object.keys(state.locations).length || !entry.participants.every((item) => entry.ready[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.selection.open", activityId: entry.activityId })}>开放选点</Button>}{entry.status === "selecting" && <Button disabled={busy || !entry.participants.every((item) => entry.choices[item.tableSeatId])} onClick={() => void submit({ kind: "activity.entry.start", activityId: entry.activityId })}>正式入场</Button>}<Button variant="ghost" disabled={busy} onClick={() => void submit({ kind: "activity.entry.cancel", activityId: entry.activityId })}>取消入场</Button></div>}
    {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
  </article>;
}

function InvestigationCard(props: TableActivityProps & { investigation: InvestigationActivity }) {
  const { investigation: item, session, world } = props; const { submit, busy, error } = useActivitySubmit(session, world, props.disabled);
  const everyoneReady = item.participants.every((participant) => item.ready[participant.tableSeatId]);
  return <article aria-label="调查活动" className="space-y-3 rounded-lg border border-brass/30 bg-panel p-3"><div className="flex justify-between gap-2"><h3 className="font-medium text-brass">调查 · {publicText(item.locationName, "已公开地点")}</h3><span className="text-xs text-zinc-400">{{ preparing: "等待准备", active: "正在调查", revealed: "已揭示", cancelled: "已取消" }[item.status]}</span></div>
    <ul className="space-y-2">{item.participants.map((participant) => <li key={participant.tableSeatId} className="flex items-center gap-2 text-sm">{participant.name}<span className="text-xs text-zinc-400">{item.ready[participant.tableSeatId] ? "已准备" : "尚未准备"}</span>{item.status === "preparing" && canControl(props, participant.tableSeatId) && <Button variant="secondary" disabled={busy} onClick={() => void submit({ kind: "activity.investigation.ready", activityId: item.activityId, tableSeatId: participant.tableSeatId, ready: !item.ready[participant.tableSeatId] })}>{item.ready[participant.tableSeatId] ? "取消准备" : "准备调查"}</Button>}</li>)}</ul>
    {sessionCanKeep(session) && item.status === "preparing" && (everyoneReady
      ? <Button disabled={busy} onClick={() => void submit({ kind: "activity.investigation.start", activityId: item.activityId, force: true })}>正式开始调查</Button>
      : <Button variant="secondary" disabled={busy} onClick={() => void submit({ kind: "activity.investigation.start", activityId: item.activityId, force: true })}>不等所有人准备，开始调查</Button>)}
    {sessionCanKeep(session) && item.status === "active" && <InvestigationRevealEditor {...props} busy={busy} onReveal={(text, clueIds, audience) => void submit({ kind: "activity.investigation.reveal", activityId: item.activityId, text, clueIds, audience })} />}
    {item.revelation?.audience === "present_only" && <div className="space-y-2 border-t border-brass/30 pt-2"><RevealAudienceBadge audience="present_only" /><p className="whitespace-pre-wrap text-sm">{publicText(item.revelation.text)}</p></div>}
    {sessionCanKeep(session) && (item.status === "preparing" || item.status === "active") && <Button variant="ghost" disabled={busy} onClick={() => void submit({ kind: "activity.investigation.cancel", activityId: item.activityId })}>取消调查</Button>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </article>;
}

function InvestigationRevealEditor(props: TableActivityProps & { investigation: InvestigationActivity; busy: boolean; onReveal(text: string, clueIds: string[], audience: RevealAudience): void }) {
  const { reader, allowed, setExpanded, display, publicDraftText } = useActivityReader(props);
  const { world, modulePackage, investigation, busy } = props; const state = activities(world);
  const [text, setText] = useState(""); const [scope, setScope] = useState<"local" | "all" | "characters">("local"); const [characters, setCharacters] = useState<string[]>([]); const [required, setRequired] = useState<string[]>([]); const [minDay, setMinDay] = useState(""); const [selectedClues, setSelectedClues] = useState<string[]>([]);
  const investigatorLocations = seatedInvestigators(world).map((seat) => state.characterLocations[seat.characterId!]);
  const splitParty = investigatorLocations.some(Boolean) && investigatorLocations.some((id) => id !== investigation.locationId);
  const [chosenAudience, setChosenAudience] = useState<RevealAudience>();
  const audience = chosenAudience ?? (splitParty ? "present_only" : "all");
  const audienceInputName = useId();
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
    const publicClue = modulePackage && world.activeModule?.moduleId === modulePackage.moduleId && world.activeModule.revision === modulePackage.revision
      && artifact?.kind === "clue" && artifact.audience.kind === "room" && !artifact.archived ? artifact.sourceEntityId : undefined;
    const sourceId = source && typeof source === "object" && "id" in source && typeof source.id === "string" && "moduleId" in source && source.moduleId === modulePackage?.moduleId && "revision" in source && source.revision === modulePackage?.revision ? source.id : publicClue ?? parsedSourceIds.get(artifactId) ?? artifactId;
    for (const characterId of characterIds) { (holdings[characterId] ??= []).push(artifactId, sourceId); }
  }
  const condition = evaluateActivityClueCondition({ clueIds: required, scope, characterIds: characters, ...(minDay ? { minDay: Number(minDay) } : {}) }, state, investigation.locationId, holdings);
  const sourceLocation = state.locations[investigation.locationId]?.sourceLocationId;
  const moduleLocation = sourceLocation ? parsedLocationSources.get(sourceLocation) ?? sourceLocation : undefined;
  const publicSelectedClues = selectedClues.map(id => [...parsedSourceIds].find(([, source]) => source === id)?.[0]);
  const localClueIds = new Set(modulePackage?.scenes.filter((scene) => scene.locationIds.includes(moduleLocation ?? "")).flatMap((scene) => scene.clueIds) ?? []);
  const clues = pinFirst(modulePackage?.clues ?? [], localClueIds);
  const revealText = publicDraftText(text);
  return <div className="space-y-3 rounded border border-zinc-700 p-3"><p className="text-xs text-brass">KP 草稿 · 确认后发送</p>
    <details className="text-xs text-zinc-400"><summary className="cursor-pointer">结合持有线索与天数核对条件</summary><div className="mt-2 space-y-2"><select aria-label="线索持有范围" className={fieldClass} value={scope} disabled={busy} onChange={(event) => setScope(event.target.value as typeof scope)}><option value="local">当前地点的角色</option><option value="all">所有角色</option><option value="characters">指定角色</option></select>
      {scope === "characters" && <div className="flex flex-wrap gap-2">{[...world.tableSeats.values()].filter((seat) => (!world.sharedTable || seat.gameRole === "investigator") && seat.characterId).map((seat) => <label key={seat.tableSeatId}><input type="checkbox" disabled={busy} checked={characters.includes(seat.characterId!)} onChange={(event) => setCharacters(event.target.checked ? [...characters, seat.characterId!] : characters.filter((id) => id !== seat.characterId))} /> {world.latestCharacters.get(seat.characterId!)?.name}</label>)}</div>}
      <p>需要集齐以下线索：</p><div className="flex flex-wrap gap-2">{modulePackage?.clues.map((clue) => <label key={clue.id}><input type="checkbox" disabled={busy} checked={required.includes(clue.id)} onChange={(event) => setRequired(event.target.checked ? [...required, clue.id] : required.filter((id) => id !== clue.id))} /> {display(clue.name, "线索")}</label>)}</div>
      <label className="flex items-center gap-2">最早天数<Input aria-label="揭示最早天数" type="number" className="w-24" min="1" disabled={busy} value={minDay} onChange={(event) => setMinDay(event.target.value)} /></label><p className={condition ? "text-green-300" : "text-amber-300"}>第 {state.day} 天 · {condition ? "当前条件已满足，可供 KP 裁定" : "目前还缺少条件，是否揭晓由 KP 决定。"}</p></div></details>
    {allowed && clues.length > 0 && <details onToggle={event => setExpanded(event.currentTarget.open)} className="text-xs text-zinc-400"><summary className="cursor-pointer">模组线索草稿</summary><div className="mt-2 max-h-64 space-y-2 overflow-y-auto">{clues.map((clue) => {
      const body = publicDraftText(clue.revealText);
      return <div key={clue.id}>
        <p>{display(clue.name, "线索")} {localClueIds.has(clue.id) && <span className="text-brass">📍 当前相关</span>}</p><p className="mt-1 whitespace-pre-wrap">{body}</p>
        <SourceReferences reader={reader} references={clue.sourceRefs} variant="inline" />
        <Button variant="secondary" className="mt-1" disabled={busy} onClick={() => {
          setText([text, body].filter(Boolean).join("\n\n"));
          setSelectedClues([...new Set([...selectedClues, clue.id])]);
        }}>加入调查结果</Button>
      </div>;
    })}</div></details>}
    {allowed && reader.drawer}
    <Textarea aria-label="调查员发现了什么？" disabled={busy} value={text} maxLength={16000} rows={5} placeholder="根据调查结果编辑玩家能够看到的文字…" onChange={(event) => {
      setText(event.target.value);
      if (!event.target.value.trim()) setSelectedClues([]);
    }} />
    <fieldset className="flex flex-wrap gap-3 text-sm" disabled={busy}>
      <legend className="mb-1 text-xs text-zinc-400">谁能看到？</legend>
      {(Object.entries(revealAudienceLabel) as [RevealAudience, string][]).map(([option, label]) => <label key={option} className="flex items-center gap-1.5">
        <input type="radio" name={audienceInputName} checked={audience === option} onChange={() => setChosenAudience(option)} />{label}
      </label>)}
    </fieldset>
    <Button disabled={busy || !revealText || publicSelectedClues.some(id => !id)} onClick={() => props.onReveal(revealText, publicSelectedClues.filter((id): id is string => Boolean(id)), audience)}>{audience === "present_only" ? "仅告诉在场者" : "向全桌公开"}</Button>
  </div>;
}

interface LocationDraft {
  source?: { id: string; publicId: string; moduleId: string; revision: number; privateName: string };
  hiddenPinId?: string;
  name: string;
  text: string;
  x: number;
  y: number;
  connectedLocationIds: string[];
}
interface HiddenLocationPin extends LocationDraft { hiddenPinId: string; knownLocationIds: string[] }
const MODULE_LOCATION_MIME = "application/x-coc-room-module-location";
const canvasBounds = { x: 0, y: 0, width: 1000, height: 600 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
// A tab switch unmounts the canvas. Keep its private pins for this local room session.
const hiddenPinsBySession = new WeakMap<RoomSessionV2, HiddenLocationPin[]>();

export function TableActivityCanvas(props: TableActivityProps) {
  const { session, world } = props;
  const canvasKey = JSON.stringify([session.room?.id ?? world.roomId, session.localSeat.seatId]);
  return <RoomActivityCanvas key={canvasKey} {...props} />;
}

function RoomActivityCanvas(props: TableActivityProps) {
  const { session, world, modulePackage, disabled, focusCharacterRequest } = props; const state = activities(world); const { submit, busy, error, setError } = useActivitySubmit(session, world, disabled);
  const canKeep = sessionCanKeep(session);
  const { reader, allowed, setExpanded, display, publicDraftText } = useActivityReader(props);
  const locations = Object.values(state.locations);
  const edges = Object.values(state.edges ?? {});
  const [selectedLocationId, setSelectedLocationId] = useState<string>(); const [confirmLocationId, setConfirmLocationId] = useState<string>();
  const [connectionTarget, setConnectionTarget] = useState("");
  const [focusedCharacter, setFocusedCharacter] = useState<string>();
  const requestedCharacterId = focusCharacterRequest?.characterId;
  const focusNonce = focusCharacterRequest?.nonce;
  const [locationPaletteOpen, setLocationPaletteOpen] = useState(false);
  const paletteId = useId();
  const [sourceIds, setSourceIds] = useState<ReadonlyMap<string, string>>(new Map());
  const sourceIndex = useRef<{ modulePackage: ModulePackageV1; ids: Promise<ReadonlyMap<string, string>> }>();
  const draftRequest = useRef(0);
  useEffect(() => {
    if (!canKeep || !modulePackage) return;
    const indexed = { modulePackage, ids: indexModuleLocationReferences(modulePackage, Object.values(state.locations)) };
    sourceIndex.current = indexed;
    void indexed.ids.then((ids) => { if (sourceIndex.current === indexed) setSourceIds(ids); }, () => undefined);
    return () => { sourceIndex.current = undefined; draftRequest.current++; };
  }, [modulePackage, session, canKeep, state.locations]);
  const [draft, setDraft] = useState<LocationDraft>();
  const [hiddenPins, setHiddenPins] = useState(() => hiddenPinsBySession.get(session) ?? []);
  const [collapsed, setCollapsed] = useState(false); const [drawing, setDrawing] = useState(false); const [color, setColor] = useState("#d6b77b"); const [preview, setPreview] = useState<{ x: number; y: number }[]>([]);
  useEffect(() => {
    if (!requestedCharacterId) return;
    setCollapsed(false);
    setFocusedCharacter(requestedCharacterId);
  }, [requestedCharacterId, focusNonce]);
  const focusedLocationId = focusedCharacter ? state.characterLocations[focusedCharacter] : undefined;
  const focusedLocation = focusedLocationId ? state.locations[focusedLocationId] : undefined;
  const focusedCharacterName = focusedCharacter ? world.latestCharacters.get(focusedCharacter)?.name : undefined;
  const viewBox = focusedLocation ? {
    x: clamp(focusedLocation.position.x - 230, 0, canvasBounds.width - 460),
    y: clamp(focusedLocation.position.y - 138, 0, canvasBounds.height - 276),
    width: 460,
    height: 276,
  } : canvasBounds;
  // Palette clicks start at center and stagger subsequent nodes so cards never stack on top of each other.
  const basePoint = { x: viewBox.x + viewBox.width / 2, y: viewBox.y + viewBox.height / 2 - 50 * viewBox.height / canvasBounds.height };
  const paletteOffsets = [[0, 0], [190, 0], [-190, 0], [0, 120], [190, 120], [-190, 120], [0, -110]] as const;
  const [dx, dy] = paletteOffsets[(locations.length + hiddenPins.length) % paletteOffsets.length]!;
  const palettePoint = {
    x: clamp(basePoint.x + dx * viewBox.width / canvasBounds.width, viewBox.x + 80, viewBox.x + viewBox.width - 80),
    y: clamp(basePoint.y + dy * viewBox.height / canvasBounds.height, viewBox.y + 50, viewBox.y + viewBox.height - 50),
  };
  const prepareLocation = async (location: ModulePackageV1["locations"][number], position = palettePoint) => {
    if (!canKeep || busy || !modulePackage) return;
    const request = ++draftRequest.current;
    try {
      const [opaqueSource, indexedIds] = await Promise.all([
        moduleLocationReferenceId(modulePackage, location.id),
        sourceIndex.current?.modulePackage === modulePackage ? sourceIndex.current.ids : indexModuleLocationReferences(modulePackage, locations),
      ]);
      if (request !== draftRequest.current) return;
      const connectedLocationIds = suggestConnectedCanvasLocationIds(modulePackage, location.id, locations, indexedIds, position);
      // 优先复用本桌已确认的公开资料；描述不能回退到主持原文。
      const profile = session.getPublicEntityProfile?.("location", location.id);
      const text = publicDraftText(profile?.description ?? location.playerDescription ?? "");
      setDraft({
        source: { id: location.id, publicId: opaqueSource, moduleId: modulePackage.moduleId, revision: modulePackage.revision, privateName: location.name },
        name: publicDraftText(profile?.name ?? location.name) || "未命名地点",
        text,
        connectedLocationIds,
        ...position,
      });
    } catch (cause) { if (request === draftRequest.current) setError(cause instanceof Error ? cause.message : "无法准备地点引用"); }
  };
  const selectLocation = (locationId: string) => {
    setSelectedLocationId(locationId); setConfirmLocationId(undefined); setConnectionTarget("");
  };
  const showLocation = (characterId: string) => { setCollapsed(false); setFocusedCharacter(characterId); };
  const closeDraft = () => { draftRequest.current++; setDraft(undefined); };
  const updateHiddenPins = (update: (pins: HiddenLocationPin[]) => HiddenLocationPin[]) => {
    const next = update(hiddenPinsBySession.get(session) ?? hiddenPins);
    hiddenPinsBySession.set(session, next);
    setHiddenPins(next);
  };
  const saveHiddenPin = (value: LocationDraft) => {
    if (!canKeep || busy || (!value.name.trim() && !value.source)) return;
    const pin = {
      ...value,
      hiddenPinId: value.hiddenPinId ?? crypto.randomUUID(),
      knownLocationIds: locations.map(({ locationId }) => locationId),
    };
    updateHiddenPins((pins) => pins.some((item) => item.hiddenPinId === pin.hiddenPinId)
      ? pins.map((item) => item.hiddenPinId === pin.hiddenPinId ? pin : item)
      : [...pins, pin]);
    closeDraft();
  };
  const removeHiddenPin = (id: string) => updateHiddenPins((pins) => pins.filter((pin) => pin.hiddenPinId !== id));
  const reopenHiddenPin = async (pin: HiddenLocationPin) => {
    if (!canKeep || busy || drawing) return;
    const request = ++draftRequest.current;
    const { source } = pin;
    const sourceId = source && modulePackage && source.moduleId === modulePackage.moduleId && source.revision <= modulePackage.revision
      ? resolveModuleRowId(modulePackage.locations, source.id, source.privateName) : undefined;
    if (!source || !modulePackage || !sourceId) {
      setDraft(pin);
      return;
    }
    try {
      const indexedIds = await (sourceIndex.current?.modulePackage === modulePackage ? sourceIndex.current.ids : indexModuleLocationReferences(modulePackage, locations));
      if (request !== draftRequest.current) return;
      const suggestions = suggestConnectedCanvasLocationIds(modulePackage, sourceId, locations, indexedIds, pin);
      const newSuggestions = suggestions.filter((id) => !pin.knownLocationIds.includes(id));
      const connectedLocationIds = [...new Set([...pin.connectedLocationIds, ...newSuggestions])].slice(0, MAX_LOCATION_CONNECTIONS);
      const publicId = await moduleLocationReferenceId(modulePackage, sourceId);
      if (request !== draftRequest.current) return;
      setDraft({ ...pin, connectedLocationIds, source: { ...source, id: sourceId, publicId, revision: modulePackage.revision,
        privateName: modulePackage.locations.find(location => location.id === sourceId)!.name } });
    } catch (cause) { if (request === draftRequest.current) setError(cause instanceof Error ? cause.message : "无法准备地点引用"); }
  };
  const gesture = useRef<{ kind: "stroke"; points: { x: number; y: number }[] } | { kind: "location" | "character"; id: string; origin: { x: number; y: number }; moved?: boolean }>();
  const pointAt = (event: PointerEvent<SVGSVGElement> | React.DragEvent<SVGSVGElement>) => {
    const svg = event.currentTarget;
    const transform = svg.getScreenCTM?.();
    const point = svg.createSVGPoint?.();
    if (transform && point) {
      point.x = event.clientX;
      point.y = event.clientY;
      const position = point.matrixTransform(transform.inverse());
      return { x: clamp(position.x, 0, canvasBounds.width), y: clamp(position.y, 0, canvasBounds.height) };
    }
    const rect = svg.getBoundingClientRect();
    return {
      x: clamp(viewBox.x + (event.clientX - rect.left) / (rect.width || canvasBounds.width) * viewBox.width, 0, canvasBounds.width),
      y: clamp(viewBox.y + (event.clientY - rect.top) / (rect.height || canvasBounds.height) * viewBox.height, 0, canvasBounds.height),
    };
  };
  const start = (event: PointerEvent<SVGSVGElement>) => {
    if (busy || event.button !== 0) return; const point = pointAt(event); const target = (event.target as Element).closest("[data-location-id],[data-character-id]");
    const locationId = target?.getAttribute("data-location-id"); const characterId = target?.getAttribute("data-character-id");
    if (drawing) { gesture.current = { kind: "stroke", points: [point] }; setPreview([point]); }
    else if (locationId && canKeep) { selectLocation(locationId); gesture.current = { kind: "location", id: locationId, origin: point }; }
    else if (characterId && (canKeep || [...world.tableSeats.values()].some((seat) => seat.characterId === characterId && canControl(props, seat.tableSeatId)))) gesture.current = { kind: "character", id: characterId, origin: point };
    else return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const move = (event: PointerEvent<SVGSVGElement>) => { const current = gesture.current; if (!current) return; const point = pointAt(event); if (current.kind === "stroke") { if (current.points.length < 1200) current.points.push(point); setPreview([...current.points]); } else { current.moved = current.moved || Math.hypot(point.x - current.origin.x, point.y - current.origin.y) > 3; } };
  const finish = (event: PointerEvent<SVGSVGElement>) => {
    const current = gesture.current; gesture.current = undefined; setPreview([]); if (!current || busy) return;
    if (current.kind === "stroke") { if (current.points.length >= 2) void submit({ kind: "activity.canvas.stroke.add", strokeId: crypto.randomUUID(), color: color as "#d6b77b", width: 3, points: current.points }); }
    else {
      const position = pointAt(event);
      if (current.moved || Math.hypot(position.x - current.origin.x, position.y - current.origin.y) > 3) {
        void submit(current.kind === "location" ? { kind: "activity.location.move", locationId: current.id, position } : { kind: "activity.character.move", characterId: current.id, position });
      } else if (current.kind === "character") showLocation(current.id);
    }
  };
  const drop = (event: React.DragEvent<SVGSVGElement>) => {
    event.preventDefault(); if (!sessionCanKeep(session) || busy || !modulePackage) return;
    try {
      const payload: unknown = JSON.parse(event.dataTransfer.getData(MODULE_LOCATION_MIME));
      if (!payload || typeof payload !== "object" || !("locationId" in payload) || !("moduleId" in payload) || !("revision" in payload) || payload.moduleId !== modulePackage.moduleId || payload.revision !== modulePackage.revision) throw new Error("请从当前模组的地点列表拖入");
      const location = modulePackage.locations.find((item) => item.id === payload.locationId); if (!location) throw new Error("找不到这个模组地点");
      void prepareLocation(location, pointAt(event));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法识别这个地点"); }
  };
  const selectedLocation = selectedLocationId ? state.locations[selectedLocationId] : undefined;
  const parentId = selectedLocation && modulePackage ? resolvePublishedModuleLocationId(modulePackage, selectedLocation, sourceIds) : undefined;
  const associationIndex = useMemo(() => sessionCanKeep(session) && modulePackage ? buildAssociationIndex(modulePackage) : undefined, [sessionCanKeep(session), modulePackage]);
  const inherited = useMemo(() => associationIndex && parentId
    ? associationsOf(associationIndex, parentId).filter(({ entry }) => entry.kind === "check" || entry.kind === "clue")
    : [], [associationIndex, parentId]);
  const [enterBusy, setEnterBusy] = useState(false); const entryLock = useRef(false);
  const enter = async () => {
    if (!sessionCanKeep(session) || disabled || busy || entryLock.current || !selectedLocation || world.activeSceneEntityId === selectedLocation.locationId) return;
    entryLock.current = true; setEnterBusy(true); setError("");
    try { await session.submitConfirmed({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: selectedLocation.locationId, announcement: `${locationLabel(selectedLocation)}调查` } }); setConfirmLocationId(undefined); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { entryLock.current = false; setEnterBusy(false); }
  };
  const draftSource = draft?.source && modulePackage && draft.source.moduleId === modulePackage.moduleId && draft.source.revision === modulePackage.revision
    ? modulePackage.locations.find((location) => location.id === draft.source?.id) : undefined;
  const draftTargets = canKeep ? draft?.connectedLocationIds.flatMap((id) => state.locations[id] ? [state.locations[id]] : []) ?? [] : [];
  const linked = edges.flatMap((edge) => {
    const otherId = edge.fromLocationId === selectedLocationId ? edge.toLocationId : edge.toLocationId === selectedLocationId ? edge.fromLocationId : undefined;
    const location = otherId ? state.locations[otherId] : undefined;
    return location ? [{ edgeId: edge.edgeId, location }] : [];
  });
  const linkedIds = new Set(linked.map(({ location }) => location.locationId));
  const connectionOptions = locations.filter(({ locationId }) => locationId !== selectedLocationId && !linkedIds.has(locationId));
  const locationNames = new Map<string, string[]>();
  for (const location of locations) {
    const namesakeIds = locationNames.get(location.name) ?? [];
    namesakeIds.push(location.locationId);
    locationNames.set(location.name, namesakeIds);
  }
  const locationLabel = (location: (typeof locations)[number]) => {
    const namesakeIds = locationNames.get(location.name);
    const name = publicText(location.name, "已公开地点");
    const ordinal = (namesakeIds?.indexOf(location.locationId) ?? 0) + 1;
    return namesakeIds && namesakeIds.length > 1 ? `${name}${ordinal <= 20 ? String.fromCodePoint(0x245f + ordinal) : `（${ordinal}）`}` : name;
  };
  const publishLocation = async (value: LocationDraft) => {
    const { source, name, text, x, y } = value;
    const published = await submit({
      kind: "activity.location.publish",
      locationId: crypto.randomUUID(),
      name: publicDraftText(name),
      text: publicDraftText(text),
      position: { x, y },
      connectedLocationIds: draftTargets.map(({ locationId }) => locationId),
      ...(source ? { sourceLocationId: source.publicId, sourceModuleId: source.moduleId, sourceRevision: source.revision } : {}),
    });
    if (published) {
      if (value.hiddenPinId) removeHiddenPin(value.hiddenPinId);
      setDraft((current) => current === value ? undefined : current);
    }
  };
  const strokes = Object.values(state.strokes); const myStroke = strokes.filter((item) => item.authorSeatId === session.localSeat.seatId).at(-1);
  const points = (items: readonly { x: number; y: number }[]) => items.map((item) => `${item.x},${item.y}`).join(" ");
  const seats = [...world.tableSeats.values()].filter((seat) => (!world.sharedTable || seat.gameRole === "investigator") && seat.characterId);
  const coLocated = focusedLocation ? seats.filter((seat) => state.characterLocations[seat.characterId!] === focusedLocation.locationId) : [];
  const coLocatedPositions = new Map<string, { x: number; y: number }>();
  if (focusedLocation && coLocated.length > 0) {
    // Keep the group visible when their freely dragged tokens sit outside the focused view.
    const spacing = 54;
    const rowWidth = (coLocated.length - 1) * spacing;
    const left = clamp(focusedLocation.position.x - rowWidth / 2, viewBox.x + 32, viewBox.x + viewBox.width - rowWidth - 32);
    const below = focusedLocation.position.y + 67;
    const y = below + 43 <= viewBox.y + viewBox.height ? below : focusedLocation.position.y - 77;
    coLocated.forEach((seat, index) => coLocatedPositions.set(seat.tableSeatId, { x: left + index * spacing, y }));
  }
  const locationSources = <>
    <p className="text-xs text-zinc-500">拖到画布选择位置，或点击素材放在画布中央；确认公开前仅 KP 可见。</p>
    <div className="mt-2 flex flex-wrap gap-2">
      {modulePackage?.locations.map((location) => <button type="button" key={location.id} draggable={!busy} disabled={busy} className="rounded border border-zinc-700 px-3 py-2 text-left text-xs" onDragStart={(event) => {
        if (busy) { event.preventDefault(); return; }
        event.dataTransfer.setData(MODULE_LOCATION_MIME, JSON.stringify({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, locationId: location.id }));
        event.dataTransfer.effectAllowed = "copy";
      }} onClick={() => void prepareLocation(location)}>{display(location.name, "地点")}</button>)}
      <Button variant="secondary" disabled={busy} onClick={() => {
        draftRequest.current++;
        setDraft({ name: "", text: "", ...palettePoint, connectedLocationIds: [] });
      }}>手写新地点</Button>
    </div>
  </>;
  return <section aria-label="共享桌面画布" className="space-y-3 rounded-lg border border-zinc-800 bg-panel p-3"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-display text-lg text-brass">共享桌面</h3><Button variant="ghost" onClick={() => setCollapsed(!collapsed)}>{collapsed ? "展开画布" : "收起画布"}</Button><div className="flex flex-wrap gap-2"><Button variant={drawing ? "primary" : "secondary"} aria-pressed={drawing} disabled={busy} onClick={() => setDrawing(!drawing)}>{drawing ? "随手画中" : "随手画"}</Button><select aria-label="画笔颜色" className={fieldClass} disabled={busy} value={color} onChange={(event) => setColor(event.target.value)}><option value="#d6b77b">金色</option><option value="#e5e7eb">白色</option><option value="#ef4444">红色</option><option value="#60a5fa">蓝色</option><option value="#4ade80">绿色</option></select><Button variant="ghost" disabled={busy || !myStroke} onClick={() => myStroke && void submit({ kind: "activity.canvas.stroke.remove", strokeId: myStroke.strokeId })}>撤销我的上一笔</Button>{sessionCanKeep(session) && <Button variant="ghost" disabled={busy || !strokes.length} onClick={() => void submit({ kind: "activity.canvas.clear" })}>清空笔迹</Button>}</div></div>
    <div hidden={collapsed}><p className="text-xs text-zinc-400">人物与地点独立摆放。拖动人物只调整桌面位置，实际入场通过活动卡确认。</p>
    {sessionCanKeep(session) && (world.sharedTable ? <div className="mb-2 space-y-2 text-sm text-zinc-400"><Button variant="secondary" aria-expanded={locationPaletteOpen} aria-controls={paletteId} onClick={() => setLocationPaletteOpen(!locationPaletteOpen)}>地点素材</Button>{locationPaletteOpen && <section id={paletteId} aria-label="地点素材列表" className="rounded border border-zinc-700 bg-zinc-950 p-3">{locationSources}</section>}</div> : <details className="text-sm text-zinc-400"><summary className="cursor-pointer">从模组拖入地点（先私密确认）</summary>{locationSources}</details>)}
    {canKeep && draft && <div aria-label="地点私密确认" className="space-y-2 rounded border border-brass/40 p-3">
      <p className="text-xs text-brass">KP 私密草稿 · 确认后才会出现在共享桌面</p>
      {allowed && draftSource && <details onToggle={event => setExpanded(event.currentTarget.open)} className="text-xs text-zinc-400"><summary className="cursor-pointer">原始地点资料与原文依据（仅 KP）</summary><p className="mt-2 whitespace-pre-wrap">{display(draftSource.description)}</p><SourceReferences reader={reader} references={draftSource.sourceRefs} variant="inline" /></details>}
      {allowed && draftSource && reader.drawer}
      <Input aria-label="公开地点名称" disabled={busy} maxLength={240} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      <Textarea aria-label="公开地点描述" disabled={busy} maxLength={8000} rows={3} value={draft.text} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      {locations.length > 0 && <fieldset className="space-y-2 rounded border border-zinc-800 p-2">
        <legend className="px-1 text-xs text-zinc-400">自动连接已公开地点（{draftTargets.length}/{MAX_LOCATION_CONNECTIONS}）</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-2">{locations.map((location) => {
          const checked = draft.connectedLocationIds.includes(location.locationId);
          return <label key={location.locationId} className="flex items-center gap-1.5 text-xs text-zinc-300">
            <input type="checkbox" checked={checked} disabled={busy || (!checked && draftTargets.length >= MAX_LOCATION_CONNECTIONS)} onChange={(event) => setDraft({
              ...draft,
              connectedLocationIds: event.target.checked ? [...draft.connectedLocationIds, location.locationId] : draft.connectedLocationIds.filter((id) => id !== location.locationId),
            })} />{locationLabel(location)}
          </label>;
        })}</div>
      </fieldset>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !publicDraftText(draft.name)} onClick={() => void publishLocation(draft)}>确认公开地点</Button>
        <Button variant="secondary" disabled={busy || (!draft.name.trim() && !draft.source)} onClick={() => saveHiddenPin(draft)}>仅存为 KP 暗置点</Button>
        {draft.hiddenPinId && <Button variant="ghost" disabled={busy} onClick={() => { removeHiddenPin(draft.hiddenPinId!); closeDraft(); }}>删除暗置点</Button>}
        <Button variant="ghost" disabled={busy} onClick={closeDraft}>关闭草稿</Button>
      </div>
    </div>}
    {focusedLocation && <Button variant="ghost" onClick={() => setFocusedCharacter(undefined)}>重置画布视角</Button>}
    <svg aria-label="无底图共享画布" role="img" viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`} className="aspect-[5/3] w-full touch-none rounded border border-zinc-800 bg-zinc-950" onPointerDown={start} onPointerMove={move} onPointerUp={finish} onPointerCancel={() => { gesture.current = undefined; setPreview([]); }} onDragOver={(event) => { if (sessionCanKeep(session) && !busy) event.preventDefault(); }} onDrop={drop}>
      {strokes.map((stroke) => <polyline key={stroke.strokeId} points={points(stroke.points)} stroke={stroke.color} strokeWidth={stroke.width} strokeLinecap="round" strokeLinejoin="round" fill="none" pointerEvents="none" />)}
      {preview.length > 0 && <polyline points={points(preview)} stroke={color} strokeWidth="3" fill="none" pointerEvents="none" />}
      {edges.map((edge) => {
        const from = state.locations[edge.fromLocationId]?.position;
        const to = state.locations[edge.toLocationId]?.position;
        return from && to && <line key={edge.edgeId} x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="#927d53" strokeWidth="2" pointerEvents="none" />;
      })}
      {canKeep && draft && <g pointerEvents="none" aria-hidden="true">
        {draftTargets.map(({ locationId, position }) => <line key={locationId} x1={draft.x} y1={draft.y} x2={position.x} y2={position.y} stroke="#d6b77b" strokeWidth="2" strokeDasharray="6 5" />)}
        <circle cx={draft.x} cy={draft.y} r="9" fill="#18181b" stroke="#d6b77b" strokeWidth="2" strokeDasharray="6 5" />
      </g>}
      {locations.map((location) => <g key={location.locationId} data-location-id={location.locationId} role="button" tabIndex={drawing ? -1 : 0} aria-label={`地点：${locationLabel(location)}`} aria-pressed={selectedLocationId === location.locationId} aria-disabled={drawing || undefined} onClick={() => { if (!drawing) selectLocation(location.locationId); }} onKeyDown={(event) => { if (!drawing && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); selectLocation(location.locationId); } }} transform={`translate(${location.position.x} ${location.position.y})`} className={drawing ? "" : canKeep ? "cursor-move" : "cursor-pointer"}>
        {focusedLocation?.locationId === location.locationId && <rect x="-98" y="-36" width="196" height="72" rx="14" fill="none" stroke="#fcd34d" strokeWidth="3" className="motion-safe:animate-pulse" pointerEvents="none" />}
        <rect x="-90" y="-28" width="180" height="56" rx="8" fill="#1f2025" stroke="#927d53" />
        <text textAnchor="middle" dominantBaseline="middle" fill="#d6b77b" fontSize="16">{locationLabel(location).length > 11 ? `${locationLabel(location).slice(0, 10)}…` : locationLabel(location)}</text>
        <title>{locationLabel(location)}{location.text ? `：${publicText(location.text)}` : ""}</title>
      </g>)}
      {[...world.tableStory.npcLocations].map(([npcId, locationId], index) => { const npc = world.entities.get(npcId); const place = state.locations[locationId]; return npc && place ? <g key={npcId} transform={`translate(${Math.min(950, place.position.x + 105)} ${Math.min(570, place.position.y + index % 3 * 27)})`}><text fill="#a5b4fc" fontSize="13">{publicText(npc.name, "人物")}</text><title>{publicText(npc.name, "人物")} · {publicText(place.name, "已公开地点")}</title></g> : null; })}
      {seats.map((seat, index) => {
        const character = world.latestCharacters.get(seat.characterId!);
        if (!character) return null;
        const nearbyPosition = coLocatedPositions.get(seat.tableSeatId);
        const savedPosition = state.characterPositions[character.id];
        const positionInView = savedPosition && savedPosition.x >= viewBox.x && savedPosition.x <= viewBox.x + viewBox.width
          && savedPosition.y >= viewBox.y && savedPosition.y <= viewBox.y + viewBox.height;
        const position = nearbyPosition && !positionInView ? nearbyPosition : savedPosition ?? { x: 90 + index * 130, y: 535 };
        const location = state.locations[state.characterLocations[character.id]!];
        return <g key={seat.tableSeatId} data-character-id={character.id} transform={`translate(${position.x} ${position.y})`} role="button" tabIndex={drawing ? -1 : 0} aria-label={`查看场地：${character.name}`} aria-disabled={drawing || undefined} className={drawing ? "" : canKeep || canControl(props, seat.tableSeatId) ? "cursor-move" : "cursor-pointer"}
          onClick={() => { if (!drawing) showLocation(character.id); }}
          onKeyDown={(event) => { if (!drawing && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); showLocation(character.id); } }}>
          {nearbyPosition && <circle r="28" fill="none" stroke="#fcd34d" strokeWidth="3" className="motion-safe:animate-pulse" pointerEvents="none" />}
          <circle r="23" fill="#282b30" stroke="#a1a1aa" />
          <text textAnchor="middle" dominantBaseline="middle" fill="#f4f4f5" fontSize="16">{character.name.slice(0, 1)}</text>
          <text y="40" textAnchor="middle" fill="#e5e7eb" fontSize="14">{character.name}</text>
          <title>{character.name} · {location ? locationLabel(location) : "尚未入场"}</title>
        </g>;
      })}
      {canKeep && hiddenPins.filter((pin) => pin.hiddenPinId !== draft?.hiddenPinId).map((pin) => {
        const label = `🔒 暗置：${display(pin.name.trim() || pin.source?.privateName || "地点", "地点")}`;
        return <g key={pin.hiddenPinId} role="button" tabIndex={drawing || busy ? -1 : 0} aria-label={label} aria-disabled={drawing || busy || undefined} transform={`translate(${pin.x} ${pin.y})`} className={drawing || busy ? "" : "cursor-pointer"}
          onClick={() => void reopenHiddenPin(pin)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void reopenHiddenPin(pin); }
          }}>
          <rect x="-88" y="-21" width="176" height="42" rx="8" fill="#18181b" fillOpacity="0.9" stroke="#a9956c" strokeDasharray="5 4" />
          <text textAnchor="middle" dominantBaseline="middle" fill="#d6b77b" fontSize="14">{label.length > 19 ? label.slice(0, 18) + "…" : label}</text>
          <title>{label}</title>
        </g>;
      })}
    </svg>
    {selectedLocation && <section aria-label="当前选中的地点" className="space-y-2 rounded border border-brass/40 p-3">
      <h4 className="text-sm text-brass">{locationLabel(selectedLocation)}</h4>
      <p className="whitespace-pre-wrap break-words text-sm text-zinc-300">{selectedLocation.text ? publicText(selectedLocation.text) : "暂无公开描述。"}</p>
      <p className="text-xs text-zinc-400">同地角色：{[
        ...seats.filter((seat) => state.characterLocations[seat.characterId!] === selectedLocation.locationId).flatMap((seat) => {
          const character = world.latestCharacters.get(seat.characterId!);
          return character ? [character.name] : [];
        }),
        ...[...world.tableStory.npcLocations].flatMap(([npcId, locationId]) => {
          const npc = world.entities.get(npcId);
          return locationId === selectedLocation.locationId && npc?.audience.kind === "room" ? [publicText(npc.name, "人物")] : [];
        }),
      ].join("、") || "暂无已入场角色"}</p>
      {canKeep && <p className="text-xs text-zinc-500">同一地点可以在画布上放置多次，各自保留位置。</p>}
      {canKeep && locations.length > 1 && <fieldset className="space-y-2 rounded border border-zinc-800 p-2">
        <legend className="px-1 text-xs text-zinc-400">地点连线</legend>
        {linked.length > 0 && <ul className="flex flex-wrap gap-2">{linked.map(({ edgeId, location }) => <li key={edgeId} className="flex items-center gap-2 rounded bg-zinc-900 px-2 text-xs">
          <span>{locationLabel(location)}</span>
          <Button variant="ghost" disabled={busy} aria-label={`移除与${locationLabel(location)}的连线`} onClick={() => void submit({ kind: "activity.location.edge.remove", edgeId })}>移除</Button>
        </li>)}</ul>}
        {connectionOptions.length > 0 && <div className="flex flex-wrap items-center gap-2">
          <select aria-label="选择连线地点" className={fieldClass} value={connectionTarget} disabled={busy} onChange={(event) => setConnectionTarget(event.target.value)}>
            <option value="">选择已公开地点…</option>
            {connectionOptions.map((location) => <option key={location.locationId} value={location.locationId}>{locationLabel(location)}</option>)}
          </select>
          <Button variant="secondary" disabled={busy || !connectionOptions.some(({ locationId }) => locationId === connectionTarget)} onClick={async () => {
            if (await submit({ kind: "activity.location.edge.add", edgeId: crypto.randomUUID(), fromLocationId: selectedLocation.locationId, toLocationId: connectionTarget })) setConnectionTarget("");
          }}>添加连线</Button>
        </div>}
      </fieldset>}
      {canKeep && inherited.length > 0 && <details><summary className="cursor-pointer text-xs text-amber-200">相关检定与线索（仅 KP）</summary><div className="mt-2 space-y-2">{inherited.map(({ entry, direct, scenes }) => <article key={entry.id} className="text-xs text-zinc-400"><b>{entry.kind === "check" ? "检定" : "线索"}：{display(entry.name)}</b><p>{direct.length ? `直接关联：${direct.map(text => display(text)).join("；")}` : `同场景参考：${scenes.map(id => display(modulePackage?.scenes.find(scene => scene.id === id)?.name ?? "相关场景", "相关场景")).join("、")}；来自同一幕，是否适用由 KP 判断。`}</p>{entry.fields.filter(([, text]) => text).map(([label, text]) => <p key={label}>{label}：{display(text)}</p>)}</article>)}</div></details>}
      {world.activeSceneEntityId === selectedLocation.locationId ? <p role="status" className="text-xs text-emerald-300">这里是当前调查场景</p> : canKeep && (confirmLocationId === selectedLocation.locationId ? <div className="space-y-2"><p className="text-xs text-zinc-400">确认进入“{locationLabel(selectedLocation)}”？所有玩家的当前场景将切换，聊天中会显示“{locationLabel(selectedLocation)}调查”。</p><Button disabled={busy || enterBusy} onClick={() => void enter()}>确认进入：{locationLabel(selectedLocation)}</Button><Button variant="ghost" disabled={busy || enterBusy} onClick={() => setConfirmLocationId(undefined)}>取消进入</Button></div> : <Button variant="secondary" disabled={busy || enterBusy} onClick={() => setConfirmLocationId(selectedLocation.locationId)}>进入调查：{locationLabel(selectedLocation)}</Button>)}
    </section>}
    <div className="mt-2 flex flex-wrap gap-2 text-xs text-zinc-400">{seats.map((seat) => {
      const character = world.latestCharacters.get(seat.characterId!);
      if (!character) return null;
      const location = state.locations[state.characterLocations[character.id]!];
      return <button key={seat.tableSeatId} type="button" aria-pressed={focusedCharacter === character.id} className="rounded border border-zinc-700 px-2 py-1 hover:border-brass aria-pressed:border-brass aria-pressed:text-brass" onClick={() => showLocation(character.id)}>
        查看场地 · {character.name} · {location ? locationLabel(location) : "尚未入场"}
      </button>;
    })}</div>
    {focusedCharacter && <p role="status" className="mt-2 text-xs text-brass">{focusedCharacterName && `${focusedCharacterName} · `}{focusedLocation ? `场地：${locationLabel(focusedLocation)}` : "该角色尚未进入具体地点"}</p>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </div>
  </section>;
}
