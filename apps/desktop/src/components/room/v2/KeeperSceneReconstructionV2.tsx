import { useEffect, useMemo, useState } from "react";
import type { ModulePackageV1, RoomEventV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { buildKeeperSceneReconstruction } from "./human-keeper/keeper-scene-reconstruction";
import { createSceneJudgmentArtifact, judgmentLabels, type SceneJudgment } from "./human-keeper/keeper-scene-judgment";
import { getRepository } from "../../../data/repository";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { buildAssociationIndex } from "../../module/module-associations";
import { ModuleAssociationExplorer } from "../../module/ModuleAssociationExplorer";
import { ModuleSourceReaderPane, useSourceReader, type SourceReaderOptions } from "../../module/ModuleSourceReaderPane";
import { ModuleEntityBrowser } from "../../module/ModuleEntityBrowser";
import { KeeperPreparationReader } from "../../modules/KeeperPreparationReader";
import { Button } from "../../ui/Button";
import { sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { cleanSourceMarkersForDisplay, displayModuleTitle, moduleEntityDisplayNames } from "../../../lib/module-source-slicer";

/** Human-only reference. Opening helpers is read-only; judgments are persisted
 * as private human-Keeper notes, never an AI input or public table fact. */
export function KeeperSceneReconstructionV2({ modulePackage, world, session, selectedSourceId, readOnly = false, sourceText, sourceTextBySourceId, originalPdf, onJumpToSource }: SourceReaderOptions & {
  modulePackage: ModulePackageV1; world: RoomWorldStateV2; session: RoomSessionV2; selectedSourceId?: string; readOnly?: boolean;
}) {
  const allowed = sessionCanUseHumanKeeperWorkbench(session, world);
  const [refresh, setRefresh] = useState(0);
  const [history, setHistory] = useState<{ roomId?: string; events: RoomEventV2[] }>({ events: [] });
  const [historyError, setHistoryError] = useState("");
  const [recapOpen, setRecapOpen] = useState(false);
  const [judgmentOpen, setJudgmentOpen] = useState(false);
  const [completeOpen, setCompleteOpen] = useState(false);
  const [sceneOpen, setSceneOpen] = useState(false);
  const [loaded, setLoaded] = useState<{ session: RoomSessionV2; roomId?: string; moduleId: string; revision: number; text: string }>();
  const [fullTextOpen, setFullTextOpen] = useState(false);
  const helpersOpen = allowed && recapOpen && (completeOpen || sceneOpen);
  const source = helpersOpen ? sourceText ?? (loaded?.session === session && loaded.roomId === world.roomId &&
    loaded.moduleId === modulePackage.moduleId && loaded.revision === modulePackage.revision ? loaded.text : "") : "";
  // 每次打开资料使用独立映射，收起回顾后不恢复上次的原文抽屉。
  const readerTexts = useMemo(() => helpersOpen && sourceTextBySourceId ? new Map(sourceTextBySourceId) : undefined,
    [helpersOpen, sourceTextBySourceId, modulePackage.moduleId, modulePackage.revision, session, world.roomId]);
  const reader = useSourceReader(modulePackage, { sourceText: source, sourceTextBySourceId: readerTexts, originalPdf, onJumpToSource });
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
    if (!allowed || !recapOpen || !world.roomId) return;
    let cancelled = false;
    void (async () => {
      try {
        const repository = await getRepository();
        const events = session.isHost ? await repository.listAuthorityEventsV2(world.roomId!)
          : (await repository.listEventViewsV2(world.roomId!)).flatMap(view => view.view === "full" ? [view.event] : []);
        if (!cancelled) { setHistory({ roomId: world.roomId, events }); setHistoryError(""); }
      } catch { if (!cancelled) setHistoryError("部分旧记录暂时打不开，请结合已有记录判断现场情况。"); }
    })();
    return () => { cancelled = true; };
  }, [allowed, recapOpen, world.roomId, world.lastSequence, refresh, session]);
  useEffect(() => {
    setFullTextOpen(false);
    setLoaded(undefined);
    setSourceStatus("");
    if (!helpersOpen || sourceText !== undefined || sourceTextBySourceId !== undefined) return;
    let cancelled = false;
    setSourceStatus("正在读取模组原文…");
    void (async () => {
      try {
        const stored = typeof session.getKeeperModule === "function" ? await session.getKeeperModule() : await (await getRepository()).getModule(modulePackage.moduleId, modulePackage.revision);
        if (!cancelled) {
          // 异步返回时核对桌上修订，不能将切桌前的原文绑定到新卡片。
          const text = stored?.package.moduleId === modulePackage.moduleId && stored.package.revision === modulePackage.revision ? stored.sourceText : "";
          setLoaded({ session, roomId: world.roomId, moduleId: modulePackage.moduleId, revision: modulePackage.revision, text });
          setSourceStatus(text ? "" : "这份模组没有附带完整原文，仍可查阅已整理的资料。");
        }
      } catch { if (!cancelled) setSourceStatus("原文暂时打不开，已整理的资料仍可查阅。"); }
    })();
    return () => { cancelled = true; };
  }, [helpersOpen, sourceText, sourceTextBySourceId, modulePackage.moduleId, modulePackage.revision, session, world.roomId]);
  useEffect(() => { setSubject(""); setJudgmentNote(""); setBasisEventId(""); setSaveError(""); setReferenceLocationId(""); setJudgmentOpen(false); setSceneOpen(false); setCompleteOpen(false); setRecapOpen(false); }, [selectedSourceId, world.roomId, modulePackage.moduleId, modulePackage.revision]);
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
  const eventLabel = (id: string) => display(world.tableStory.facts.get(id) ?? "", "剧情记录");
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
    } catch { setSaveError("判断没有保存，请重试。"); }
    finally { setSaving(false); }
  };
  // 回顾默认收起，查阅资料和私密判断由 KP 自行打开。
  return <details aria-label="现场回顾" open={recapOpen} onToggle={event => setRecapOpen(event.currentTarget.open)} className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
    <summary className="cursor-pointer text-sm text-zinc-300">现场回顾 <span className="text-xs text-zinc-500">· 仅 KP{selectedName ? ` · ${display(selectedName)}` : ""}</span></summary>
    {recapOpen && <div className="mt-3 grid gap-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2"><p className="text-zinc-500">随跑团记录更新，仅供主持参考。</p><Button variant="ghost" className="h-7 px-2 text-xs" onClick={() => setRefresh(value => value + 1)}>刷新回顾</Button></div>
      {historyError && <p role="status" className="text-amber-200">{historyError}</p>}
      {locationChoices.length > 1 && <label className="text-zinc-400">按地点查阅
        <select aria-label="按地点查阅" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={referenceLocationId} onChange={event => setReferenceLocationId(event.target.value)}>
          <option value="">本幕全部资料</option>{locationChoices.map(location => <option key={location.id} value={location.id}>{display(location.name, "地点")}</option>)}
        </select><span className="mt-1 block text-zinc-500">切换地点只影响这里的参考资料，不会改变大家所在的场景。</span>
      </label>}
      <details><summary className="cursor-pointer text-zinc-300">本桌发生过什么（{reference.relevantRoomFactEventIds.length}）</summary>
        <div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{reference.relevantRoomFactEventIds.length ? reference.relevantRoomFactEventIds.map(id =>
          <p key={id} className="whitespace-pre-wrap leading-5">{eventLabel(id)}</p>) : <p className="text-zinc-500">还没有找到与这里有关的剧情记录。</p>}</div>
        <details className="mt-2"><summary className="cursor-pointer text-zinc-400">查看全团记录（{card.roomFactEventIds.length}）</summary><div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{card.roomFactEventIds.map(id =>
          <p key={id} className="whitespace-pre-wrap leading-5">{eventLabel(id)}</p>)}</div></details>
      </details>
      {card.npcLocations.length > 0 && <details><summary className="cursor-pointer text-zinc-300">人物去向</summary><div className="mt-2 grid gap-1">{card.npcLocations.map(record =>
        <p key={record.npcEntityId}>{display(displayNames.get(record.npcEntityId) ?? "", "相关人物")}：{record.locationId === null ? "已离开，去向未知" : display(displayNames.get(record.locationId) ?? "", "相关地点")}</p>)}</div></details>}
      {card.earlierKeeperNarration.length > 0 && <details><summary className="cursor-pointer text-zinc-300">KP 之前的描述（{card.earlierKeeperNarration.length}）</summary><div className="mt-2 grid max-h-60 gap-2 overflow-y-auto">{card.earlierKeeperNarration.map(event =>
        <p key={event.eventId} className="whitespace-pre-wrap leading-5">{display(event.text)}</p>)}</div></details>}
      <details><summary className="cursor-pointer text-zinc-300">我的现场判断（{card.judgments.length}）</summary>
        <div className="mt-2 grid gap-2">{card.judgments.length ? card.judgments.map((mark, i) => <article key={mark.artifactId ?? `${mark.subject}:${i}`} className="rounded border border-zinc-800 p-2">
          <p className="font-medium">{display(mark.subject)} · {judgmentLabels[mark.status]}</p><p className="mt-1 whitespace-pre-wrap leading-5 text-zinc-400">{display(mark.note)}</p>
          {mark.basisEventIds.length > 0 && <p className="mt-1 text-zinc-500">依据：{mark.basisEventIds.map(eventLabel).join("；")}</p>}
          {mark.origin === "keeper-mark" && <Button variant="ghost" className="mt-1 h-7 text-xs" disabled={readOnly}
            onClick={() => { setSubject(mark.subject); setJudgmentStatus(mark.status); setJudgmentNote(mark.note); setBasisEventId(mark.basisEventIds[0] ?? ""); setJudgmentOpen(true); }}>修改判断</Button>}
        </article>) : <p className="text-zinc-500">还没有记录现场变化。</p>}</div>
      </details>
      <details open={judgmentOpen} onToggle={event => setJudgmentOpen(event.currentTarget.open)}><summary className="cursor-pointer text-brass">记录现场变化</summary>
        <div className="mt-2 grid gap-2">
          <label>关于谁或什么<input aria-label="关于谁或什么" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={subject} maxLength={240} onChange={event => setSubject(event.target.value)} placeholder="例如：森下、后台幻境" /></label>
          <label>目前情况<select aria-label="目前情况" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={judgmentStatus} onChange={event => setJudgmentStatus(event.target.value as SceneJudgment["status"])}>{Object.entries(judgmentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label>判断依据<textarea aria-label="判断依据" className="mt-1 block min-h-20 w-full rounded bg-zinc-900 p-2" value={judgmentNote} maxLength={8_000} onChange={event => setJudgmentNote(event.target.value)} placeholder="写下已经发生的事；还不确定时可选「待确认」。" /></label>
          <label>引用跑团记录（选填）<select aria-label="引用跑团记录（选填）" className="mt-1 block w-full rounded bg-zinc-900 p-2" value={basisEventId} onChange={event => setBasisEventId(event.target.value)}>
            <option value="">不引用，以判断依据为准</option>{card.roomFactEventIds.map(id => <option key={id} value={id}>{eventLabel(id)}</option>)}
          </select></label>
          <p className="text-zinc-500">仅真人 KP 可见，AI KP 不会读取，也不会改变玩家看到的剧情。</p>
          <p className="text-zinc-500">同一幕中，再次保存同名对象会替换原判断。所选地点会写入备注。</p>
          <Button variant="secondary" disabled={readOnly || saving || !card.sourceId || !subject.trim() || !judgmentNote.trim()} onClick={() => void saveJudgment()}>{saving ? "正在保存…" : "保存判断"}</Button>
          {saveError && <p role="alert" className="text-amber-200">{saveError}</p>}
        </div>
      </details>
      <div className="flex flex-wrap gap-2"><Button variant="secondary" className="h-8 text-xs" aria-expanded={sceneOpen} onClick={() => setSceneOpen(!sceneOpen)}>{sceneOpen ? "收起本地点资料" : "查阅本地点资料"}</Button><Button variant="secondary" className="h-8 text-xs" aria-expanded={completeOpen} onClick={() => setCompleteOpen(!completeOpen)}>{completeOpen ? "收起完整模组" : "查阅完整模组"}</Button></div>
      {sceneOpen && <section aria-label="本地点资料">
        {sourceStatus && !completeOpen && <p role="status" className="mb-2 text-zinc-400">{sourceStatus}</p>}
        <ModuleAssociationExplorer key={`${modulePackage.moduleId}:${modulePackage.revision}:${reference.sourceId}`} modulePackage={referenceModule} reader={reader} initialId={reference.sourceId} />
      </section>}
      {completeOpen && <section aria-label="完整模组" className="grid gap-3 rounded border border-zinc-800 p-3">
        <h3 className="text-sm font-medium text-brass">完整模组 · 第 {modulePackage.revision} 版</h3>
        {sourceStatus && <p role="status" className="text-zinc-400">{sourceStatus}</p>}
        {verified && <Button variant="secondary" onClick={() => setFullTextOpen(true)}>完整原文</Button>}
        {source && !verified && (modulePackage.sourceDocuments.length === 0
          ? <details><summary className="cursor-pointer text-brass">完整原文</summary><pre className="mt-2 max-h-96 overflow-y-auto whitespace-pre-wrap leading-6">{cleanSourceMarkersForDisplay(source)}</pre></details>
          : <p role="status" className="text-amber-200">暂时无法跳转到原文，请直接查阅模组资料。</p>)}
        <KeeperPreparationReader modulePackage={modulePackage} reader={reader} sourceText={verified ? source : ""} />
        <ModuleEntityBrowser modulePackage={modulePackage} reader={reader} />
      </section>}
      <details><summary className="cursor-pointer text-zinc-500">主持提示</summary><p className="mt-2 leading-5 text-zinc-500">{card.pendingJudgments.map(text => display(text)).join(" ")}</p></details>
    </div>}
    {helpersOpen && completeOpen && verified && fullTextOpen && !reader.drawer &&
      <ModuleSourceReaderPane open mode="drawer" sourceName={sourceName} sourceText={reader.texts.values().next().value} originalPdf={originalPdf} onClose={() => setFullTextOpen(false)} />}
    {helpersOpen && reader.drawer}
  </details>;
}
