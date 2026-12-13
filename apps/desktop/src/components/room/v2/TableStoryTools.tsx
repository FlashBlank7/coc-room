import { sessionCanKeep } from "./table-authority-ui";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { BookOpen, GripVertical, Share2 } from "lucide-react";
import { createPublicTextResolver, isInventoryAction, tableActionLabel, type InventoryAction, type InventoryHolder, type ModulePackageV1, type RoomArtifactV2, type RoomEventV2, type RoomWorldStateV2, type StoryAction } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { selectTableStoryCandidates } from "../../../lib/table-story-candidates";
import { SourceReferences, useSourceReader, type SourceReaderOptions } from "../../module/ModuleSourceReaderPane";
import { moduleLocationReferenceId } from "./TableActivities.helpers";
import { displayModuleTitle, moduleEntityDisplayNames } from "../../../lib/module-source-slicer";

const clueDrag = "application/x-coc-module-clue";
const field = "rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-ink";
type Props = { session: RoomSessionV2; world: RoomWorldStateV2; modulePackage?: ModulePackageV1; disabled?: boolean };
type StoryToolsProps = Props & SourceReaderOptions & {
  events?: readonly RoomEventV2[];
  focusCause?: { eventId: string; request: number };
  presentation?: "disclosure" | "embedded";
  onOpenSettlement?(): void;
};
type ClueDraft = { id: string; title: string; body: string; recipients: string[]; sourceClueId?: string };

import { moduleClueArtifactId } from "../../../lib/module-clue-id";

export function TableStoryTools({ session, world, modulePackage, disabled, events = [], focusCause, presentation = "disclosure", onOpenSettlement, sourceText, sourceTextBySourceId, onJumpToSource, originalPdf }: StoryToolsProps) {
  // 阅读依据只留在 KP 本机，发放线索和结局仍提交公开草稿。
  const reader = useSourceReader(sessionCanKeep(session) ? modulePackage : undefined, sessionCanKeep(session) ? { sourceText, sourceTextBySourceId, onJumpToSource, originalPdf } : {});
  const keeperModule = sessionCanKeep(session) ? modulePackage : undefined;
  const names = useMemo(() => moduleEntityDisplayNames(keeperModule), [keeperModule]);
  // 草稿和发布只使用公开称呼；手动输入仍原样保留到确认发布。
  const publicDraftText = useMemo(() => createPublicTextResolver(keeperModule), [keeperModule]);
  const factLabel = (text: string) => displayModuleTitle(text, names, "已记录事件");
  const [draft, setDraft] = useState<ClueDraft>();
  const [cause, setCause] = useState("");
  const [incident, setIncident] = useState("");
  const [endingTitle, setEndingTitle] = useState("");
  const [ending, setEnding] = useState("");
  const [endingPublished, setEndingPublished] = useState(false);
  const [npc, setNpc] = useState("");
  const [location, setLocation] = useState("");
  const [status, setStatus] = useState("");
  const [nextDay, setNextDay] = useState(String(world.tableActivities.day + 1));
  const [clueArtifactIds, setClueArtifactIds] = useState<ReadonlyMap<string, string>>(new Map());
  const [locationReferenceIds, setLocationReferenceIds] = useState<ReadonlyMap<string, string>>(new Map());
  const tools = useRef<HTMLDetailsElement>(null);
  const eventTools = useRef<HTMLDetailsElement>(null);
  const causeSelect = useRef<HTMLSelectElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDraft(undefined); setCause(""); setEnding(""); setEndingTitle(""); setEndingPublished(false); setStatus(""); }, [world.roomId, world.sessionId, modulePackage?.moduleId, modulePackage?.revision]);
  useEffect(() => setNextDay(String(Math.min(100000, world.tableActivities.day + 1))), [world.tableActivities.day]);
  useEffect(() => {
    let cancelled = false; setClueArtifactIds(new Map()); setLocationReferenceIds(new Map());
    if (modulePackage && sessionCanKeep(session)) void Promise.all([
      Promise.all(modulePackage.clues.map(async clue => [clue.id, await moduleClueArtifactId(modulePackage, clue.id)] as const)),
      Promise.all(modulePackage.locations.map(async location => [await moduleLocationReferenceId(modulePackage, location.id), location.id] as const)),
    ]).then(([clues, locations]) => { if (!cancelled) { setClueArtifactIds(new Map(clues)); setLocationReferenceIds(new Map(locations)); } }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [modulePackage?.moduleId, modulePackage?.revision, sessionCanKeep(session)]);
  useEffect(() => {
    if (!focusCause || !sessionCanKeep(session) || !world.tableStory.facts.has(focusCause.eventId)) return;
    setCause(focusCause.eventId); setEnding(""); setEndingTitle("");
    if (tools.current) tools.current.open = true;
    if (eventTools.current) eventTools.current.open = true;
    const frame = requestAnimationFrame(() => {
      const target = causeSelect.current;
      target?.focus({ preventScroll: true });
      // Only the tool drawer may move; scrollIntoView would also move the chat.
      const drawer = target?.closest<HTMLElement>("[data-room-tools-scroll]");
      if (drawer && target) {
        const offset = target.getBoundingClientRect().top - drawer.getBoundingClientRect().top;
        drawer.scrollTop += offset - 100;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusCause?.eventId, focusCause?.request, sessionCanKeep(session)]);
  const locked = disabled || busy;
  const run = async (doWork: () => Promise<void>) => {
    if (pending.current || disabled) return;
    pending.current = true; setBusy(true); setStatus("");
    try { await doWork(); } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
    finally { pending.current = false; setBusy(false); }
  };
  const send = (action: StoryAction) => session.submitConfirmed({ type: "table.action", audience: action.kind === "story.npc.place" ? { kind: "host" } : { kind: "room" }, payload: { action } });
  const characters = [...world.latestCharacters.values()];
  const chooseClue = async (id: string) => {
    const clue = modulePackage?.clues.find(item => item.id === id);
    if (!modulePackage || !clue) return;
    const existing = [...world.artifacts.values()].find(item => {
      if (item.kind !== "clue" || item.archived || item.audience.kind !== "room") return false;
      const ref = item.extensions.sourceRef as {moduleId?: string; revision?: number; id?: string} | undefined;
      if (ref) return ref.moduleId === modulePackage.moduleId && ref.revision === modulePackage.revision && ref.id === clue.id;
      // 私发与公开是独立发行实例，只复用当前模组已经公开的卡片。
      return world.activeModule?.moduleId === modulePackage.moduleId && world.activeModule.revision === modulePackage.revision && item.sourceEntityId === clue.id;
    });
    const sourceId = await moduleClueArtifactId(modulePackage, clue.id);
    const prior = world.artifacts.get(sourceId);
    const artifactId = existing?.artifactId ?? (prior && (prior.kind !== "clue" || prior.audience.kind !== "room" || prior.archived) ? crypto.randomUUID() : sourceId);
    const published = world.artifacts.get(artifactId);
    setDraft({ id: artifactId, title: publicDraftText(published?.title ?? clue.name), body: publicDraftText(published?.body ?? clue.revealText), recipients: [], sourceClueId: clue.id });
  };
  const dropClue = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes(clueDrag)) return;
    event.preventDefault();
    const id = event.dataTransfer.getData(clueDrag);
    void run(() => chooseClue(id));
  };
  if (!sessionCanKeep(session)) return null;
  const source = modulePackage?.clues.find(clue => clue.id === draft?.sourceClueId);
  const published = draft && world.artifacts.get(draft.id);
  const existing = draft && published && published.kind === "clue" && !published.archived && published.audience.kind === "room"
    && publicDraftText(draft.title) === publicDraftText(published.title) && publicDraftText(draft.body) === publicDraftText(published.body);
  const rawFact = world.tableStory.facts.get(cause);
  const fact = rawFact ? factLabel(rawFact) : undefined;
  const selectedEvent = events.find(event => event.eventId === cause);
  const selection = selectTableStoryCandidates({ event: selectedEvent, modulePackage, world, isHost: sessionCanKeep(session), clueArtifactIds, locationReferenceIds, sourceTextBySourceId: reader.texts });
  const requestedDay = Number(nextDay);
  const dayValid = Number.isInteger(requestedDay) && requestedDay >= 1 && requestedDay <= 100000 && requestedDay !== world.tableActivities.day;
  const contents = <div className="grid gap-4 text-sm">
      {reader.drawer}
      {onOpenSettlement && <Button variant={endingPublished ? undefined : "secondary"} disabled={locked} onClick={onOpenSettlement}>
        {endingPublished ? "🏅 进入结团清算" : "🏅 结团清算"}
      </Button>}
      <section className="grid gap-2" aria-label="发放线索">
        <div className="flex flex-wrap items-center gap-2"><b>线索栏</b><Button variant="secondary" disabled={locked} onClick={() => setDraft({ id: crypto.randomUUID(), title: "", body: "", recipients: [] })}>新建线索</Button></div>
        <div className="flex flex-wrap gap-2">{modulePackage?.clues.map(clue => <button key={clue.id} type="button" disabled={locked} draggable={!locked} onDragStart={event => event.dataTransfer.setData(clueDrag, clue.id)} onClick={() => void run(() => chooseClue(clue.id))} className="inline-flex items-center gap-1 rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300"><GripVertical size={13}/>{displayModuleTitle(clue.name, names, "线索")}</button>)}</div>
        {modulePackage?.clues.length ? <div className="rounded border border-dashed border-zinc-700 px-3 py-2 text-xs text-zinc-400">把线索拖到这里，预览玩家会看到的卡片。</div> : null}
        {draft && <div className="grid gap-2 rounded border border-brass/50 bg-zinc-950 p-3">
          <label>线索名<input maxLength={240} className={field+" block w-full"} disabled={locked} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })}/></label>
          <label>玩家可见描述（可空）<textarea maxLength={50000} className={field+" block w-full"} disabled={locked} value={draft.body} onChange={e => setDraft({ ...draft, body: e.target.value })}/></label>
          {source?.sourceRefs.length ? <details className="text-xs text-zinc-400"><summary>模组原文 · 仅 KP 可见</summary><SourceReferences reader={reader} references={source.sourceRefs} variant="inline" /></details>:null}
          <p className="text-xs text-amber-200">{existing ? "这条线索已向全桌公开。改字后可以另发一份。" : published
            ? "修改后的线索将另发给全桌，原来的线索会保留。" : "这条线索将向全桌公开。勾选实际获得线索的调查员。"}</p>
          <fieldset className="flex flex-wrap gap-3"><legend className="text-xs text-zinc-400">实际获得线索的调查员</legend>{characters.map(c=><label key={c.id}><input type="checkbox" checked={draft.recipients.includes(c.id)} onChange={e=>setDraft({...draft,recipients:e.target.checked?[...draft.recipients,c.id]:draft.recipients.filter(id=>id!==c.id)})}/> {c.name}</label>)}</fieldset>
          <div className="flex gap-2"><Button disabled={locked || !publicDraftText(draft.title) || (existing && !draft.recipients.length)} onClick={()=>void run(async()=>{
            await send(existing ? {kind:"story.clue.give", artifactId:draft.id, characterIds:draft.recipients} : {
              kind: "story.clue.publish", artifactId: published ? crypto.randomUUID() : draft.id, characterIds: draft.recipients,
              title: publicDraftText(draft.title), body: publicDraftText(draft.body),
            });
            setDraft(undefined);
          })}>{existing?"标记所选角色已获得":"向全桌公开线索"}</Button><Button variant="ghost" onClick={()=>setDraft(undefined)}>取消</Button></div>
        </div>}
      </section>
      <details><summary className="cursor-pointer">人物现在在哪里</summary><div className="mt-2 flex flex-wrap gap-2">
        <select aria-label="选择人物" value={npc} className={field} onChange={e=>{setNpc(e.target.value);setLocation(world.tableStory.npcLocations.get(e.target.value)??"");}}><option value="">选择已登场人物</option>{[...world.entities.values()].filter(e=>e.kind==="npc" && e.audience.kind==="room").map(e=><option key={e.entityId} value={e.entityId}>{displayModuleTitle(e.name, names, "人物")}</option>)}</select>
        <select aria-label="人物所在地" value={location} className={field} onChange={e=>setLocation(e.target.value)}><option value="">离开地点</option>{Object.values(world.tableActivities.locations).map(l=><option key={l.locationId} value={l.locationId}>{displayModuleTitle(l.name, names, "地点")}</option>)}</select>
        <Button variant="secondary" disabled={!npc || locked} onClick={()=>void run(async()=>{await send({kind:"story.npc.place",npcId:npc,locationId:location||null});setStatus("已记录人物位置");})}>记录位置</Button>
      </div></details>
      <details ref={eventTools}><summary className="cursor-pointer">事件与结局</summary><div className="mt-2 grid gap-2">
        <div className="flex gap-2"><input aria-label="桌上发生的事件" className={field+" min-w-0 flex-1"} placeholder="记录刚发生的事，例如击退了守卫" value={incident} maxLength={4000} onChange={e=>setIncident(e.target.value)}/><Button disabled={locked||!incident.trim()} onClick={()=>void run(async()=>{await send({kind:"story.incident",text:incident});setIncident("");})}>记录事件</Button></div>
        <select ref={causeSelect} className={field} aria-label="根据哪件事推进剧情？" value={cause} onChange={e=>{setCause(e.target.value);setEnding("");setEndingTitle("");}}><option value="">从本团已发生的事件裁定后果…</option>{[...world.tableStory.facts].reverse().map(([id,text])=><option key={id} value={id}>{factLabel(text).slice(0,100)}</option>)}</select>
        {fact && <><p className="text-xs text-zinc-400">第 {world.tableActivities.day} 天 · {fact}</p>
          <div className="flex flex-wrap items-center gap-2 rounded border border-zinc-700 p-2"><label className="text-xs">由这件事推进到第 <input aria-label="事件后天数" type="number" min={1} max={100000} className={field+" w-24"} disabled={locked} value={nextDay} onChange={e=>setNextDay(e.target.value)}/> 天</label><Button variant="secondary" disabled={locked || !dayValid} onClick={()=>void run(async()=>{await session.submitConfirmed({type:"table.action",audience:{kind:"host"},payload:{action:{kind:"activity.day.set",day:requestedDay,causeEventId:cause}}});setStatus(`已因“${fact}”调整到第 ${requestedDay} 天（剧情日期，仅 KP）`);})}>确认调整天数</Button></div>
          <details><summary className="cursor-pointer text-brass">模组依据与可选后果 · 仅 KP 可见</summary>
            <div className="mt-2 space-y-2 text-xs leading-5 text-zinc-400">{selection.limitations.map(text=><p key={text}>{text}</p>)}<p>找到 {selection.candidates.length} 条相关参考，也可以自行决定后续发展。</p></div>
            {!selection.candidates.length && <p className="my-2 text-xs text-zinc-500">模组里没有找到对应安排，可按现场情况裁定。</p>}
            {selection.candidates.map(candidate=><article key={candidate.id} aria-label={`剧情参考：${candidate.title}`} className="my-2 space-y-2 rounded border border-zinc-700 p-3 text-xs leading-5">
              <h4 className="font-medium text-brass">{candidate.kind==="ending"?"可选结局":"模组依据"} · {candidate.title}</h4>
              {candidate.condition && <p className="text-zinc-300">原条件：{candidate.condition}</p>}<p className="whitespace-pre-wrap text-zinc-300">{candidate.text}</p>
              <ul className="list-inside list-disc text-zinc-400">{candidate.reasons.map(reason=><li key={reason}>{reason}</li>)}</ul>
              {candidate.sources.length>0 && <details><summary className="cursor-pointer text-brass">原文引用 · 仅 KP 可见</summary><SourceReferences reader={reader} references={candidate.sources} variant="inline" /></details>}
              {candidate.unmetConditions.map(text=><p key={text} className="text-amber-300">尚未满足：{text}</p>)}
              {candidate.uncertainConditions.map(text=><p key={text} className="text-zinc-500">需 KP 核对：{text}</p>)}
              {candidate.kind==="ending" && <button type="button" disabled={locked} className="rounded border border-brass/40 px-2 py-1 text-brass disabled:opacity-40" onClick={()=>{setEndingTitle(candidate.title);setEnding(candidate.outcome??candidate.text);}}>用这段内容起草结局</button>}
            </article>)}
          </details>
          <label>结局标题<input className={field+" block w-full"} maxLength={240} value={endingTitle} onChange={e=>setEndingTitle(e.target.value)}/></label>
          <label>给玩家的结局<textarea className={field+" block w-full"} maxLength={8000} value={ending} onChange={e=>setEnding(e.target.value)}/></label>
          <Button disabled={locked || !ending.trim() || !endingTitle.trim() || world.tableStory.endings.has(cause)} onClick={()=>void run(async()=>{await send({kind:"story.ending",causeEventId:cause,title:endingTitle,text:ending});setEndingPublished(true);setCause("");setEndingTitle("");setEnding("");})}>确认公布结局</Button></>}
      </div></details>
      {status && <p role="status" className="text-sm text-brass">{status}</p>}
    </div>;
  const onDragOver = (event: DragEvent) => { if (event.dataTransfer.types.includes(clueDrag)) event.preventDefault(); };
  return presentation === "embedded" ? <section aria-label="线索与剧情裁定" onDragOver={onDragOver} onDrop={dropClue}>{contents}</section> : <details ref={tools} className="rounded-xl border border-zinc-800 bg-panel px-3 py-2" onDragOver={onDragOver} onDrop={dropClue}><summary className="mb-3 cursor-pointer text-sm text-brass">线索与剧情裁定</summary>{contents}</details>;
}

export function TableClueSharing({session,world,artifact,disabled}: Props & {artifact:RoomArtifactV2}) {
  const [recipient,setRecipient]=useState("");
  const [status,setStatus]=useState("");
  const [busy,setBusy]=useState(false);
  const holders=world.tableStory.holders.get(artifact.artifactId)??new Set<string>();
  const characters=[...world.latestCharacters.values()];
  const from=characters.find(c=>holders.has(c.id) && c.ownerPeerId===session.localSeat.seatId);
  if (artifact.archived || artifact.kind!=="clue" || artifact.audience.kind!=="room") return null;
  const candidates=characters.filter(c=>!holders.has(c.id));
  return <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400"><span>线索内容全桌可见。</span><span>已获得线索 · {characters.filter(c=>holders.has(c.id)).map(c=>c.name).join("、") || "尚未标记调查员"}</span>
    {(sessionCanKeep(session) || from) && candidates.length>0 && <><select aria-label="告知的调查员" className={field} value={recipient} onChange={e=>setRecipient(e.target.value)}><option value="">选择告知的调查员</option>{candidates.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select>
    <button type="button" className="inline-flex items-center gap-1 text-brass disabled:opacity-40" disabled={disabled||busy||!candidates.some(c=>c.id===recipient)} onClick={async()=>{
      setBusy(true);setStatus("");try{await session.submitConfirmed({type:"table.action",audience:{kind:"room"},payload:{action:{kind:"story.clue.give",artifactId:artifact.artifactId,characterIds:[recipient],...(!sessionCanKeep(session)&&from?{fromCharacterId:from.id}:{})}}});setRecipient("");}catch(e){setStatus(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
    }}><Share2 size={14}/>记录线索分享</button></>}{status&&<span role="alert">{status}</span>}</div>;
}

// 已公开事件不读取私密模组，兼容清理旧事件中残留的内部引用。
const publicText = createPublicTextResolver();

export function StoryEventCard({session,world,event,disabled,onOpenSettlement}:Props&{event:Extract<RoomEventV2,{type:"table.action"}>;onOpenSettlement?():void}) {
  const a=event.payload.action;
  if (isInventoryAction(a)) return <InventoryEventCard world={world} event={event} action={a}/>;
  const artifact=a.kind==="story.clue.publish"||a.kind==="story.clue.give"?world.artifacts.get(a.artifactId):undefined;
  return <article className="rounded-xl border border-brass/30 bg-panel px-4 py-3"><p className="text-xs text-zinc-400">{event.sender.displayName}</p>
    <h3 className="my-1 inline-flex items-center gap-2 text-sm text-brass"><BookOpen size={15}/>{publicText(tableActionLabel(a))}{a.kind==="story.clue.give" && artifact ? " · "+publicText(artifact.title):""}</h3>
    {a.kind==="story.clue.publish" && <p className="whitespace-pre-wrap text-sm">{publicText(a.body)}</p>}
    {a.kind==="story.ending" && <div className="grid justify-items-start gap-3">
      <p className="whitespace-pre-wrap text-sm">{publicText(a.text)}</p>
      {onOpenSettlement && <Button disabled={disabled} onClick={onOpenSettlement}>🏅 进入结团清算</Button>}
    </div>}
    {artifact && <TableClueSharing session={session} world={world} artifact={artifact} disabled={disabled}/>}
  </article>;
}

function InventoryEventCard({world,event,action}: {world:RoomWorldStateV2;event:Extract<RoomEventV2,{type:"table.action"}>;action:InventoryAction}) {
  const handoff = "handoffId" in action ? world.tableInventory.handoffs[action.handoffId] : undefined;
  const itemId = "itemId" in action ? action.itemId : handoff?.itemId;
  const item = itemId ? world.tableInventory.items[itemId] : undefined;
  const name = publicText(item?.name ?? (action.kind === "inventory.item.publish" ? action.name : "")) || "物品资料暂不可用";
  const description = publicText(item?.description ?? (action.kind === "inventory.item.publish" ? action.description ?? "" : ""));
  const seatName = (id: string) => {
    const seat = world.tableSeats.get(id);
    return publicText((seat?.characterId ? world.latestCharacters.get(seat.characterId)?.name : undefined) ?? seat?.name ?? "") || "未知调查员";
  };
  const locationName = (id: string) => publicText(world.tableActivities.locations[id]?.name ?? "") || "未知地点";
  const holderName = (holder: InventoryHolder) => holder.kind === "location" ? locationName(holder.locationId) : seatName(holder.tableSeatId);
  const status = handoff ? { pending:"等待接收", accepted:"已接收", declined:"已拒绝", intercepted:"KP 已拦截" }[handoff.status]
    : action.kind === "inventory.item.publish" ? "已公开"
    : action.kind === "inventory.item.pickup" ? "已拾取"
    : action.kind === "inventory.handoff.respond" ? action.accept ? "已接收" : "已拒绝"
    : action.kind === "inventory.handoff.intercept" ? "KP 已拦截" : "等待接收";
  const related = handoff ? `${seatName(handoff.fromTableSeatId)} → ${seatName(handoff.toTableSeatId)}`
    : action.kind === "inventory.handoff.offer" ? `${seatName(action.fromTableSeatId)} → ${seatName(action.toTableSeatId)}`
    : action.kind === "inventory.item.publish" ? `公开至：${holderName(action.holder)}`
    : action.kind === "inventory.item.pickup" ? `拾取者：${seatName(action.tableSeatId)}` : undefined;
  const heldSeat = item?.holder.kind === "seat" ? world.tableSeats.get(item.holder.tableSeatId) : undefined;
  const heldLocationId = heldSeat?.characterId ? world.tableActivities.characterLocations[heldSeat.characterId] : undefined;
  const note = publicText((handoff?.status === "intercepted" ? handoff.note : action.kind === "inventory.handoff.intercept" ? action.note : undefined) ?? "");
  const title = action.kind === "inventory.item.publish" ? "公开物品" : tableActionLabel(action);
  return <article aria-label={`物品事件：${name}`} className="rounded-xl border border-brass/30 bg-panel px-4 py-3">
    <p className="text-xs text-zinc-400">{publicText(event.sender.displayName)}</p>
    <details className="mt-1">
      <summary className="cursor-pointer text-sm text-brass"><span className="inline-flex flex-wrap items-center gap-2"><BookOpen size={15}/>{title} · {name}<span className="rounded border border-brass/30 px-1.5 py-0.5 text-xs">{status}</span><span className="text-xs text-zinc-400">查看物品详情</span></span></summary>
      <div className="mt-3 space-y-2 rounded border border-zinc-800 bg-zinc-950/50 p-3 text-sm">
        <p className="font-medium">{name}</p>
        <p className="whitespace-pre-wrap break-words text-zinc-300">{description || "暂无公开外观描述。"}</p>
        {item && <p className="text-xs text-zinc-400">当前{item.holder.kind === "location" ? "放置地点" : "持有人"}：{holderName(item.holder)}{heldLocationId && ` · 当前所在地：${locationName(heldLocationId)}`}</p>}
        {note && <p className="whitespace-pre-wrap break-words text-xs text-zinc-400">KP 说明：{note}</p>}
      </div>
    </details>
    {related && <p className="mt-2 text-xs text-zinc-400">{related}</p>}
  </article>;
}
