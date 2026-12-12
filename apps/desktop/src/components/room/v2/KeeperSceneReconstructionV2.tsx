import { useEffect, useMemo, useState } from "react";
import type { ModulePackageV1, RoomEventV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { buildKeeperSceneReconstruction } from "./human-keeper/keeper-scene-reconstruction";
import { createSceneJudgmentArtifact, judgmentLabels, type SceneJudgment } from "./human-keeper/keeper-scene-judgment";
import { getRepository } from "../../../data/repository";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { buildAssociationIndex, kindLabels } from "../../module/module-associations";
import { ModuleAssociationExplorer } from "../../module/ModuleAssociationExplorer";
import { ModuleSourceReaderPane, useSourceReader, type SourceReaderOptions } from "../../module/ModuleSourceReaderPane";
import { ModuleEntityBrowser } from "../../module/ModuleEntityBrowser";
import { KeeperPreparationReader } from "../../modules/KeeperPreparationReader";
import { Button } from "../../ui/Button";
import { sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { cleanSourceMarkersForDisplay, displayModuleTitle, moduleEntityDisplayNames } from "../../../lib/module-source-slicer";

/** Human-only reference. Opening helpers is read-only; judgments are persisted
 * as private human-Keeper notes, never an AI input or public table fact. */
export function KeeperSceneReconstructionV2({ modulePackage, world, session, selectedSourceId, readOnly = false, sourceText, onJumpToSource }: SourceReaderOptions & {
  modulePackage: ModulePackageV1; world: RoomWorldStateV2; session: RoomSessionV2; selectedSourceId?: string; readOnly?: boolean;
}) {
  const allowed = sessionCanUseHumanKeeperWorkbench(session, world);
  const [refresh, setRefresh] = useState(0);
  const [history, setHistory] = useState<{ roomId?: string; events: RoomEventV2[] }>({ events: [] });
  const [historyError, setHistoryError] = useState("");
  const [completeOpen, setCompleteOpen] = useState(false);
  const [sceneOpen, setSceneOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ session: RoomSessionV2; roomId?: string; moduleId: string; revision: number; text: string }>();
  const [fullTextOpen, setFullTextOpen] = useState(false);
  const helpersOpen = allowed && (completeOpen || sceneOpen);
  const source = helpersOpen ? sourceText ?? (loaded?.session === session && loaded.roomId === world.roomId &&
    loaded.moduleId === modulePackage.moduleId && loaded.revision === modulePackage.revision ? loaded.text : "") : "";
  const reader = useSourceReader(modulePackage, { sourceText: source, onJumpToSource });
  const verified = reader.texts.size > 0;
  const sourceName = reader.names.get(reader.texts.keys().next().value ?? "");
  const [sourceStatus, setSourceStatus] = useState("");
  const [subject, setSubject] = useState("");
  const [judgmentStatus, setJudgmentStatus] = useState<SceneJudgment["status"]>("uncertain");
  const [judgmentNote, setJudgmentNote] = useState("");
  const [basisEventId, setBasisEventId] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [referenceLocationId, setReferenceLocationId] = useState("");
  useEffect(() => {
    if (!allowed || !world.roomId) return;
    let cancelled = false;
    void (async () => {
      try {
        const repository = await getRepository();
        const events = session.isHost ? await repository.listAuthorityEventsV2(world.roomId!)
          : (await repository.listEventViewsV2(world.roomId!)).flatMap(view => view.view === "full" ? [view.event] : []);
        if (!cancelled) { setHistory({ roomId: world.roomId, events }); setHistoryError(""); }
      } catch { if (!cancelled) setHistoryError("未能读取本机叙述记录；下方仍保留当前房间的已确认事实，缺少的历史不能当作没有发生。"); }
    })();
    return () => { cancelled = true; };
  }, [allowed, world.roomId, world.lastSequence, refresh, session.isHost]);
  useEffect(() => {
    setFullTextOpen(false);
    setLoaded(undefined);
    setSourceStatus("");
    if (!helpersOpen || sourceText !== undefined) return;
    let cancelled = false;
    setSourceStatus("正在打开本桌原模组…");
    void (async () => {
      try {
        const stored = typeof session.getKeeperModule === "function" ? await session.getKeeperModule() : await (await getRepository()).getModule(modulePackage.moduleId, modulePackage.revision);
        if (!cancelled) {
          // 异步返回时核对桌上修订，不能将切桌前的原文绑定到新卡片。
          const text = stored?.package.moduleId === modulePackage.moduleId && stored.package.revision === modulePackage.revision ? stored.sourceText : "";
          setLoaded({ session, roomId: world.roomId, moduleId: modulePackage.moduleId, revision: modulePackage.revision, text });
          setSourceStatus(text ? "" : "这份保存包未附完整原文；下方可独立查阅全部已提取资料及主持参考。");
        }
      } catch { if (!cancelled) setSourceStatus("完整原文暂未读到；全部已提取资料仍可在下方查阅。"); }
    })();
    return () => { cancelled = true; };
  }, [helpersOpen, sourceText, modulePackage.moduleId, modulePackage.revision, session, world.roomId]);
  useEffect(() => { setSubject(""); setJudgmentNote(""); setBasisEventId(""); setSaveError(""); setReferenceLocationId(""); }, [selectedSourceId, world.roomId, modulePackage.moduleId, modulePackage.revision]);
  const card = useMemo(() => allowed ? buildKeeperSceneReconstruction(modulePackage, world, history.roomId === world.roomId ? history.events : [], selectedSourceId) : undefined,
    [allowed, modulePackage, world, history, selectedSourceId, refresh]);
  const index = useMemo(() => buildAssociationIndex(modulePackage), [modulePackage]);
  const referenceCard = useMemo(() => allowed && referenceLocationId ? buildKeeperSceneReconstruction(modulePackage, world, history.roomId === world.roomId ? history.events : [], referenceLocationId) : card,
    [allowed, referenceLocationId, modulePackage, world, history, card]);
  const referenceModule = useMemo(() => {
    const reference = referenceCard ?? card;
    const locationScope = reference?.sourceId && index.entries.get(reference.sourceId)?.kind === "location" ? reference.sourceId : undefined;
    const ids = new Set(reference?.original.filter(entry => entry.kind !== "location" || !locationScope || entry.id === locationScope).map(entry => entry.id));
    const take = <T extends { id: string }>(entries: readonly T[]) => entries.filter(entry => ids.has(entry.id));
    const list = (values: string[]) => values.filter(id => ids.has(id));
    return { ...modulePackage, overview: "", chapters: [], keeperGuide: undefined, keeperNotes: [], extensions: {},
      scenes: take(modulePackage.scenes).map(scene => ({ ...scene, ...(locationScope ? { description: "", synopsis: "", keeperNotes: "", playerDescription: "", sourceRefs: [] } : {}), locationIds: list(scene.locationIds), npcIds: list(scene.npcIds), clueIds: list(scene.clueIds), handoutIds: list(scene.handoutIds), suggestedCheckIds: list(scene.suggestedCheckIds), ...(scene.itemIds ? { itemIds: list(scene.itemIds) } : {}) })),
      locations: take(modulePackage.locations), npcs: take(modulePackage.npcs), clues: take(modulePackage.clues), handouts: take(modulePackage.handouts), suggestedChecks: take(modulePackage.suggestedChecks), ...(modulePackage.items ? { items: take(modulePackage.items) } : {}),
      relations: modulePackage.relations.filter(relation => ids.has(relation.fromEntityId) && ids.has(relation.toEntityId)),
    } satisfies ModulePackageV1;
  }, [modulePackage, referenceCard, card, index]);
  if (!allowed || !card) return null;
  const displayNames = new Map(moduleEntityDisplayNames(modulePackage));
  for (const entity of world.entities.values()) displayNames.set(entity.entityId, entity.name);
  for (const location of Object.values(world.tableActivities.locations)) displayNames.set(location.locationId, location.name);
  const display = (text: string, fallback = "相关资料") => displayModuleTitle(text, displayNames, fallback);
  const eventLabel = (id: string) => display(world.tableStory.facts.get(id) ?? "", "已确认事实");
  const reference = referenceCard ?? card;
  const locationChoices = modulePackage.locations.filter(location => card.original.some(entry => entry.id === location.id));
  const selectedName = card.sourceId ? index.entries.get(card.sourceId)?.name : undefined;
  const saveJudgment = async () => {
    if (readOnly || saving || !card.sourceId || !subject.trim() || !judgmentNote.trim()) return;
    setSaving(true); setSaveError("");
    try {
      const locationName = referenceLocationId ? index.entries.get(referenceLocationId)?.name : undefined;
      const note = locationName && !judgmentNote.startsWith(`【${locationName}】`) ? `【${locationName}】${judgmentNote}` : judgmentNote;
      const artifact = createSceneJudgmentArtifact({ version: 1, moduleId: modulePackage.moduleId, revision: modulePackage.revision, sourceId: card.sourceId, subject, status: judgmentStatus, basisEventIds: basisEventId ? [basisEventId] : [] }, note);
      const old = card.judgments.find(mark => mark.origin === "keeper-mark" && mark.subject === subject.trim());
      const existing = old?.artifactId ? world.artifacts.get(old.artifactId) : undefined;
      const updated = existing ? { ...artifact, artifactId: existing.artifactId, revision: existing.revision + 1 } : artifact;
      await session.submitConfirmed({ type: "artifact.upserted", audience: { kind: "host" }, payload: { artifact: updated } });
      setSubject(""); setJudgmentNote(""); setBasisEventId("");
    } catch { setSaveError("现场判断未保存，请重试；尚未当作新事实使用。"); }
    finally { setSaving(false); }
  };
  return <section aria-label="当前现场重建" className="grid gap-3 rounded-lg border border-brass/40 bg-zinc-950/70 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold text-brass">当前现场重建 · 仅 KP</h3><Button variant="secondary" className="h-8 px-2 text-xs" onClick={() => setRefresh(value => value + 1)}>按最新记录重建现场</Button></div>
    <p className="text-xs text-zinc-400">{display(selectedName ?? "", "尚未关联地点")} · 房间记录 #{card.atSequence}。自动随本桌记录更新；重建不会重新让人物登场或公开秘密。</p>
    {locationChoices.length > 0 && <label className="text-xs text-zinc-400">按地点查看参考<select aria-label="按地点查看重建参考" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={referenceLocationId} onChange={event => setReferenceLocationId(event.target.value)}><option value="">本场景全部关联</option>{locationChoices.map(location => <option key={location.id} value={location.id}>{display(location.name, "地点")}</option>)}</select><span className="mt-1 block text-[11px] text-zinc-500">仅筛选这里的原本资料、事实定位与地点辅助器；全团当前场景和 AI 主持范围保持不变。现场判断仍归本场景，并注明所选地点。</span></label>}
    <section aria-label="逐项现场判断" className="grid gap-2"><h4 className="text-xs font-semibold text-emerald-200">现场判断与依据</h4>{card.judgments.length ? card.judgments.map((mark, i) => <article key={mark.artifactId ?? `${mark.subject}:${i}`} className="rounded border border-zinc-800 p-2 text-xs"><p className="font-semibold">{display(mark.subject)} · {judgmentLabels[mark.status]}</p><p className="mt-1 whitespace-pre-wrap leading-5 text-zinc-400">{display(mark.note)}</p><p className="mt-1 text-[11px] text-zinc-500">{mark.origin === "keeper-mark" ? "KP 手动判断" : "明确的位置事件"}{mark.basisEventIds.length ? ` · 依据 ${mark.basisEventIds.map(eventLabel).join("；")}` : " · 未附事实编号，仍须核对说明"}</p>{mark.origin === "keeper-mark" && <Button variant="ghost" className="mt-1 h-7 text-xs" onClick={() => { setSubject(mark.subject); setJudgmentStatus(mark.status); setJudgmentNote(mark.note); setBasisEventId(mark.basisEventIds[0] ?? ""); }}>修改此判断</Button>}</article>) : <p className="text-xs text-zinc-500">没有可由明确事件判定的在场变化。可在下方记录“人物已被带走”“幻境尚未解除”等判断及依据；未记录的状态保持未知。</p>}</section>
    {historyError && <p role="status" className="text-xs text-amber-200">{historyError}</p>}
    <details><summary className="cursor-pointer text-xs text-brass">原本：这个地点关联的资料（{reference.original.length}）</summary><div className="mt-2 grid gap-2">{reference.original.map(ref => {
      const entry = index.entries.get(ref.id);
      return entry ? <article key={ref.id} className="rounded border border-zinc-800 p-2 text-xs"><h4 className="font-semibold">{kindLabels[entry.kind]} · {display(entry.name)}</h4><p className="mt-1 text-zinc-500">{ref.direct.length ? display(ref.direct.join("；")) : `同场景关联：${ref.sharedSceneIds.map(id => display(index.entries.get(id)?.name ?? "相关场景", "相关场景")).join("、")}`}</p>{entry.fields.filter(([, value]) => value).map(([label, value]) => <details key={label} className="mt-2"><summary className="cursor-pointer text-zinc-400">{label}</summary><p className="mt-1 whitespace-pre-wrap leading-5">{display(value)}</p></details>)}</article> : null;
    })}</div></details>
    <details open><summary className="cursor-pointer text-xs text-emerald-200">现场：提及本地点关联条目的事实（{reference.relevantRoomFactEventIds.length}）</summary><p className="mt-2 text-[11px] text-zinc-500">按关联名称定位原话；名称相符仍需核对。未匹配的跨地点条件保留在全桌记录里。</p><div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{reference.relevantRoomFactEventIds.map(eventId => <p key={eventId} className="whitespace-pre-wrap border-l border-emerald-900 pl-2 text-xs leading-5">{eventLabel(eventId)}</p>)}</div></details>
    <details><summary className="cursor-pointer text-xs text-zinc-400">全桌事实备查（{card.roomFactEventIds.length}）</summary><div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{card.roomFactEventIds.map(id => <p key={id} className="whitespace-pre-wrap text-xs leading-5">{eventLabel(id)}</p>)}</div></details>
    <details><summary className="cursor-pointer text-xs text-emerald-200">明确的人物位置记录（{card.npcLocations.length}）</summary><div className="mt-2 grid gap-1">{card.npcLocations.map(record => <p key={record.npcEntityId} className="text-xs">{display(displayNames.get(record.npcEntityId) ?? "相关人物", "相关人物")}：{record.locationId === null ? "已明确离开位置，未记录新去处" : display(displayNames.get(record.locationId) ?? "相关地点", "相关地点")}</p>)}<p className="text-[11px] text-zinc-500">未列出的人物位置未知；普通叙述中的带走等变化见事实与下方 KP 叙述，不能由缺少位置标记推断仍在这里。</p></div></details>
    <details open={card.earlierKeeperNarration.length > 0}><summary className="cursor-pointer text-xs text-zinc-300">相关 KP 叙述证据（{card.earlierKeeperNarration.length}）</summary><p className="mt-2 text-[11px] text-zinc-500">包括本次刚说过的话。已确认的是 KP 实际说过下列原话；人物是否已移出、幻境是否解除等状态解释仍待判断，不能把没拖棋子当作没有变化。</p><div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{card.earlierKeeperNarration.map(event => {
      const names = card.original.flatMap(ref => { const name = index.entries.get(ref.id)?.name; return name && event.text.includes(name) ? [name] : []; });
      return <article key={event.eventId} data-scene-evidence-id={event.eventId} className="rounded border border-zinc-800 p-2 text-xs leading-5"><p className="text-zinc-500">KP 原话 · #{event.sequence} · 状态解释待判断</p><p className="whitespace-pre-wrap">{display(event.text)}</p><p className="mt-1 text-[11px] text-zinc-500">{names.length ? `条目定位：${names.map(name => display(name)).join("、")}` : "尚无充分的条目定位；仅按当前场景定位原话，请结合前后文核对。"}</p></article>;
    })}</div></details>
    <details><summary className="cursor-pointer text-xs text-amber-200">待 KP 判断</summary><ul className="mt-2 grid list-disc gap-2 pl-4 text-xs leading-5 text-zinc-400">{card.pendingJudgments.map(text => <li key={text}>{display(text)}</li>)}</ul></details>
    <details><summary className="cursor-pointer text-xs text-brass">记录或修正现场判断（仅 KP）</summary><div className="mt-2 grid gap-2 text-xs"><label>人物、物品或条件<input aria-label="现场判断对象" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={subject} maxLength={240} onChange={event => setSubject(event.target.value)} placeholder="例如：森下、后台幻境" /></label><label>当前判断<select aria-label="现场判断状态" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={judgmentStatus} onChange={event => setJudgmentStatus(event.target.value as SceneJudgment["status"])}>{Object.entries(judgmentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label><label>依据与待核对处<textarea aria-label="现场判断依据" className="mt-1 block min-h-20 w-full rounded bg-zinc-900 p-2" value={judgmentNote} maxLength={8_000} onChange={event => setJudgmentNote(event.target.value)} placeholder="写出本桌已经发生的事；依据不足时标待定。" /></label><label>关联已确认事实（可选）<select aria-label="现场判断事实编号" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={basisEventId} onChange={event => setBasisEventId(event.target.value)}><option value="">未关联事实编号，以说明为准</option>{card.roomFactEventIds.map(id => <option key={id} value={id}>{eventLabel(id)}</option>)}</select></label><p className="text-[11px] text-zinc-500">保存为 KP 私密参考，仅真人 KP 可读，AI KP 不读取。同一对象再次保存会替换本地点的旧判断；不会改变玩家可见记录或代替真实检定。</p><Button variant="secondary" disabled={readOnly || saving || !card.sourceId || !subject.trim() || !judgmentNote.trim()} onClick={() => void saveJudgment()}>保存 KP 现场判断</Button>{saveError && <p role="alert" className="text-amber-200">{saveError}</p>}</div></details>
    <div className="flex flex-wrap gap-2"><Button variant="secondary" className="h-8 text-xs" aria-expanded={sceneOpen} onClick={() => setSceneOpen(!sceneOpen)}>{sceneOpen ? "收起地点专属辅助器" : "打开地点专属辅助器"}</Button><Button variant="secondary" className="h-8 text-xs" aria-expanded={completeOpen} onClick={() => setCompleteOpen(!completeOpen)}>{completeOpen ? "收起完整原模组辅助器" : "打开完整原模组辅助器"}</Button></div>
    {sceneOpen && <section aria-label="地点专属辅助器"><p className="mb-2 text-[11px] text-zinc-500">导航与检索限定于所选地点的关联条目。查看其他地点请打开完整原模组辅助器。</p><ModuleAssociationExplorer key={`${modulePackage.moduleId}:${modulePackage.revision}:${reference.sourceId}`} modulePackage={referenceModule} reader={reader} initialId={reference.sourceId} /></section>}
    {completeOpen && <section aria-label="独立的完整原模组辅助器" className="grid gap-3 rounded border border-amber-900/60 p-3">
      <h3 className="text-sm font-semibold text-brass">完整原模组辅助器 · 第 {modulePackage.revision} 版</h3>
      <p className="text-xs text-zinc-500">完整资料独立于现场重建，可以随时查询其他地点；这里的原本安排不会覆盖本桌已发生的事。</p>
      {sourceStatus && <p role="status" className="text-xs text-zinc-400">{sourceStatus}</p>}
      {verified && <Button variant="secondary" onClick={() => setFullTextOpen(true)}>完整原文</Button>}
      {source && !verified && (modulePackage.sourceDocuments.length === 0
        ? <details><summary className="cursor-pointer text-xs text-brass">完整原文</summary><pre className="mt-2 max-h-96 overflow-y-auto whitespace-pre-wrap text-xs leading-6">{cleanSourceMarkersForDisplay(source)}</pre></details>
        : <p role="status" className="text-xs text-amber-200">本机原文与模组来源无法核对，已停用定位。</p>)}
      <KeeperPreparationReader modulePackage={modulePackage} reader={reader} sourceText={verified ? source : ""} />
      <ModuleEntityBrowser modulePackage={modulePackage} reader={reader} />
    </section>}
    {completeOpen && verified && fullTextOpen && !reader.drawer &&
      <ModuleSourceReaderPane open mode="drawer" sourceName={sourceName} sourceText={source} onClose={() => setFullTextOpen(false)} />}
    {helpersOpen && reader.drawer}
  </section>;
}
