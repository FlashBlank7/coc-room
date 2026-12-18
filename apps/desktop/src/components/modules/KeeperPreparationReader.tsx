import { ModuleRichText } from "../module/ModuleRichText";
import { useEffect, useMemo, useState } from "react";
import { sanitizeKeeperNoteTitle, keeperGuideForDisplay, resolveKeeperGuideText, type KeeperGuideNoteV1, type KeeperGuideV1, type ModulePackageV1 } from "@coc-room/protocol";
import { keeperContentHash, keeperInputHash, unresolvedKeeperFindings } from "../../ai/keeper-workflow";
import { SourceReferences, useSourceReader, type SourceReader, type SourceReaderOptions } from "../module/ModuleSourceReaderPane";
import { Button } from "../ui/Button";
import { LegacyKeeperGuideContent } from "./LegacyKeeperGuideContent";
import { publicClueVariantKey } from "../../lib/clue-discovery";
import { hasCompleteScenePublications, publicEntityVariantKey } from "../../lib/scene-publications";
import { moduleGuideNoteDraftKey, type ModuleGuideNoteDraft } from "../../data/module-draft-storage";
import { moduleEntityDisplayNames } from "../../lib/module-source-slicer";
import { useModuleOriginalPdf } from "./useModuleOriginalPdf";

// 旧参考也只清理展示副本，不覆盖 KP 保存的正文、关联编号或引文。
export function legacyGuideForDisplay(guide: KeeperGuideV1, modulePackage?: ModulePackageV1): KeeperGuideV1 {
  return keeperGuideForDisplay(guide, moduleEntityDisplayNames(modulePackage));
}

export function GuideNote({ note, sourceText, sourceTextBySourceId, onJumpToSource, originalPdf: suppliedPdf, reader, modulePackage, onChange, draft, onDraftChange, disabled = false }: SourceReaderOptions & { note: KeeperGuideNoteV1; reader?: SourceReader; modulePackage?: ModulePackageV1; onChange?: (note: KeeperGuideNoteV1) => void; draft?: ModuleGuideNoteDraft; onDraftChange?: (draft?: ModuleGuideNoteDraft) => void; disabled?: boolean }) {
  const [editing, setEditing] = useState(Boolean(draft));
  const [text, setText] = useState(note.text);
  const [kind, setKind] = useState(note.kind);
  const value = draft?.text ?? text;
  const valueKind = draft?.kind === "source" || draft?.kind === "advice" || draft?.kind === "uncertain" ? draft.kind : kind;
  const updateDraft = (nextText: string, nextKind: KeeperGuideNoteV1["kind"]) => {
    setText(nextText); setKind(nextKind);
    onDraftChange?.({ text: nextText, kind: nextKind, updatedAt: new Date().toISOString() });
  };
  const titleNames = useMemo(() => moduleEntityDisplayNames(modulePackage), [modulePackage]);
  const title = sanitizeKeeperNoteTitle(note.title, note.text, titleNames);
  // 只解释阅读正文；编辑器、草稿与采用回调继续持有原始文字和引文。
  const displayText = resolveKeeperGuideText(note.text, titleNames, "详见原文");
  const storedPdf = useModuleOriginalPdf(reader || suppliedPdf ? undefined : modulePackage);
  const localReader = useSourceReader(reader ? undefined : modulePackage, { sourceText, sourceTextBySourceId, onJumpToSource, originalPdf: suppliedPdf ?? storedPdf });
  const activeReader = reader ?? localReader;
  const quoteMismatch = note.kind === "source" && (!note.sources.length || (activeReader.texts.size > 0
    && note.sources.some(quote => !activeReader.texts.get(quote.sourceId)?.includes(quote.excerpt))));
  const label = quoteMismatch ? "待核对" : note.kind === "source" ? "原文依据" : note.kind === "advice" ? "主持建议" : "待核对";
  return <article className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
    <div className="flex items-center gap-2"><h3 className="font-semibold text-zinc-100">{title}</h3><span className={`shrink-0 rounded px-2 py-0.5 text-[11px] ${note.kind === "uncertain" ? "bg-amber-950 text-amber-200" : "bg-zinc-800 text-zinc-400"}`}>{label}</span></div>
    {editing ? <fieldset disabled={disabled} className="mt-3 grid gap-2"><textarea aria-label={`修改：${title}`} className="min-h-32 rounded border border-zinc-700 bg-zinc-950 p-3 text-sm leading-6" value={value} maxLength={8_000} onChange={(event) => updateDraft(event.target.value, valueKind)} /><label className="text-xs text-zinc-400">内容性质 <select aria-label={`内容性质：${title}`} className="rounded bg-zinc-900 p-2" value={valueKind} onChange={(event) => updateDraft(value, event.target.value as KeeperGuideNoteV1["kind"])}><option value="source" disabled={!note.sources.length}>原文依据</option><option value="advice">主持建议</option><option value="uncertain">待核对</option></select></label><div className="flex gap-2"><Button disabled={disabled || !value.trim()} onClick={() => { if (disabled) return; onChange?.({ ...note, text: value.trim(), kind: valueKind }); onDraftChange?.(); setEditing(false); }}>保留修正</Button><Button variant="ghost" onClick={() => { onDraftChange?.(); setEditing(false); }}>取消</Button></div></fieldset> : <><ModuleRichText className="mt-2 text-sm leading-7 text-zinc-300" text={displayText} />{onChange && <button disabled={disabled} className="mt-2 text-xs text-brass" onClick={() => { updateDraft(note.text, note.kind); setEditing(true); }}>修改这条参考</button>}</>}
    {quoteMismatch && <p className="mt-2 text-xs text-amber-300">这条参考缺少引文，或引文与本机原文不符，请核对后再使用。</p>}
    <SourceReferences reader={activeReader} references={note.sources} variant="guide" />
    {!reader && localReader.drawer}
  </article>;
}

function WorkflowStatus({ modulePackage, sourceText, busy, reader }: { reader: SourceReader; modulePackage: ModulePackageV1; sourceText: string; busy: boolean }) {
  const guide = modulePackage.keeperGuide!;
  const workflow = guide.workflow!;
  const [current, setCurrent] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setCurrent(false);
    const { workflow: _workflow, ...content } = guide;
    void Promise.all([
      keeperContentHash(content),
      keeperInputHash(modulePackage, sourceText, workflow.provider, workflow.model),
    ]).then(([contentHash, inputHash]) => { if (!cancelled) setCurrent(contentHash === workflow.contentHash && inputHash === workflow.inputHash); }).catch(() => {});
    return () => { cancelled = true; };
  }, [guide, modulePackage, sourceText, workflow]);
  const labels = { extract: "梳理故事与条件", plan: "整理每幕及调查路线", draft: "编写主持参考与公开稿", review: "核对原文", repair: "修正遗漏", audit: "整理最后的内容", complete: workflow.audit ? "自动核对完成" : "主持参考已生成", "needs-review": "主持参考已生成 · 原文有待核对处" };
  const findings = unresolvedKeeperFindings(workflow);
  const uncertain = workflow.evidence?.facts.filter((fact) => fact.note.kind === "uncertain") ?? [];
  return <section aria-label="主持参考核对进度" className="grid gap-2 rounded border border-brass/30 p-3 text-sm">
    <p role="status">{busy ? `正在${labels[workflow.stage]}` : !current ? "资料已有变化，请重新核对相关内容。" : labels[workflow.stage]}</p>
    <p className="text-xs text-zinc-400">供 KP 查阅和调整；原文依据、主持建议和不确定处分别标注。已完成的参考会保留，可以接着整理。</p>
    {(!reader.texts.size) && <p className="text-xs text-amber-200">当前未附可定位的完整原文，只能依据已有摘录核对。</p>}
    {(findings.length > 0 || uncertain.length > 0) && <details open={workflow.stage === "needs-review"}><summary className="cursor-pointer text-amber-200">查看待核对事项（{findings.length + uncertain.length}）</summary><div className="mt-3 grid gap-2">{uncertain.map((fact) => <GuideNote reader={reader} key={fact.id} note={fact.note} modulePackage={modulePackage} sourceText={sourceText} />)}{findings.map((finding, index) => <GuideNote reader={reader} key={index} note={finding.note} modulePackage={modulePackage} sourceText={sourceText} />)}</div></details>}
    {workflow.evidence && <details onToggle={(event) => setShowEvidence(event.currentTarget.open)}><summary className="cursor-pointer text-zinc-400">查看剧情条件和原文</summary>{showEvidence && <div className="mt-3 grid gap-2">{workflow.evidence.facts.map((fact) => <GuideNote reader={reader} key={fact.id} note={fact.note} modulePackage={modulePackage} sourceText={sourceText} />)}</div>}</details>}
  </section>;
}

export function KeeperPreparationReader({ modulePackage, sourceText = "", sourceTextBySourceId, onJumpToSource, originalPdf: suppliedPdf, reader: sharedReader, busy = false, disabled = false, error, onGenerate, onStop, onApplyOpening, onApplyClue, onChangeNote, noteDrafts, onNoteDraftChange }: SourceReaderOptions & {
  modulePackage: ModulePackageV1;
  reader?: SourceReader;
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  onGenerate?: () => void;
  onStop?: () => void;
  onApplyOpening?: (sceneId: string, text: string) => void;
  onApplyClue?: (clueId: string, text: string) => void;
  onChangeNote?: (original: KeeperGuideNoteV1, next: KeeperGuideNoteV1) => void;
  noteDrafts?: Record<string, ModuleGuideNoteDraft>;
  onNoteDraftChange?: (key: string, draft?: ModuleGuideNoteDraft) => void;
}) {
  // 阅读状态属于当前修订；来源抽屉可由父级共享，草稿和采用动作仍交回原来的保存流程。
  const storedPdf = useModuleOriginalPdf(sharedReader || suppliedPdf ? undefined : modulePackage);
  const localReader = useSourceReader(sharedReader ? undefined : modulePackage, { sourceText, sourceTextBySourceId, onJumpToSource, originalPdf: suppliedPdf ?? storedPdf });
  const reader = sharedReader ?? localReader;
  // 旧工作流只记录一份原文的哈希；多来源时不拼接缓冲区冒充同一输入。
  const workflowSourceText = sourceText || (reader.texts.size === 1 ? reader.texts.values().next().value ?? "" : "");
  const [section, setSection] = useState<"start" | "cast" | "scenes" | "trail">("start");
  const [sceneId, setSceneId] = useState(modulePackage.scenes[0]?.id ?? "");
  useEffect(() => { setSection("start"); setSceneId(modulePackage.scenes[0]?.id ?? ""); }, [modulePackage.moduleId, modulePackage.revision]);
  const guide = modulePackage.keeperGuide;
  const names = useMemo(() => moduleEntityDisplayNames(modulePackage), [modulePackage]);
  const display = (text: string, fallback = "") => resolveKeeperGuideText(text, names, fallback);
  const preparation = guide?.preparation;
  const remainingScenes = modulePackage.scenes.filter((scene) => !preparation?.scenes.some((item) => item.sceneId === scene.id)).length;
  const remainingCast = modulePackage.npcs.filter((npc) => !preparation?.cast.some((item) => item.npcId === npc.id)).length;
  const remainingPublications = preparation?.scenes.filter((scene) => !hasCompleteScenePublications(modulePackage, scene.sceneId, scene.publicEntities)).length ?? 0;
  const selected = preparation?.scenes.find((scene) => scene.sceneId === sceneId) ?? preparation?.scenes[0];
  const selectedModuleScene = modulePackage.scenes.find((scene) => scene.id === selected?.sceneId);
  const publicClues = preparation?.publicClues?.filter((clue) => selectedModuleScene?.clueIds.includes(clue.clueId)) ?? [];
  const renderNote = (note: KeeperGuideNoteV1, noteId: string | number, scope = "global") => {
    const key = moduleGuideNoteDraftKey(modulePackage.moduleId, modulePackage.revision, scope, String(noteId));
    return <GuideNote reader={reader} key={key} note={note} modulePackage={modulePackage} sourceText={sourceText} draft={noteDrafts?.[key]} disabled={busy || disabled}
      onDraftChange={onNoteDraftChange ? (draft) => onNoteDraftChange(key, draft) : undefined}
      onChange={onChangeNote ? (next) => { if (!busy && !disabled) onChangeNote(note, next); } : undefined} />;
  };
  return <section aria-label="第一次带这个模组" className="mb-6 grid gap-4 rounded-xl border border-brass/40 bg-brass/5 p-5">
    <header><p className="text-xs text-brass">主持参考 · 仅 KP</p><h2 className="mt-2 font-serif text-2xl">第一次带《{display(modulePackage.metadata.title, "模组")}》，从这里开始</h2><p className="mt-2 text-sm leading-6 text-zinc-400">先理解真相和调查途径，再准备人物与第一幕。每条建议都标明依据；需要时就地展开原文。</p></header>
    {guide?.workflow && <WorkflowStatus reader={reader} modulePackage={modulePackage} sourceText={workflowSourceText} busy={busy} />}
    {busy && <p role="status" className="text-sm text-amber-200">先整理故事概况与开场，再补后续场景和人物。已经完成的参考可以先读。</p>}
    {preparation && (remainingScenes > 0 || remainingCast > 0) && <p role="status" className="text-sm text-amber-200">已保留 {preparation.scenes.length} / {modulePackage.scenes.length} 幕、{preparation.cast.length} / {modulePackage.npcs.length} 位人物参考，可以先读。{busy ? "正在继续补全。" : "可以从已完成处继续整理。"}</p>}
    {remainingPublications > 0 && <p role="status" className="text-sm text-amber-200">还有 {remainingPublications} 幕缺少完整的人物与地点登场介绍。{busy ? "将继续补全；已有主持参考可以先读。" : "可以只补缺项，保留已有主持笔记和完整介绍；也可在现场手写。"}</p>}
    {error && <p role="alert" className="text-sm text-amber-200">{/容量|超大证据|按章节|GUIDE_INPUT_LIMIT/u.test(error) ? "主持参考尚未完成。可以先查阅场景、人物和线索，照常开团。" : error}</p>}
    {!preparation && !busy && <div className="grid gap-3 text-sm leading-6 text-zinc-300">
      <p>{guide ? "已有简版主持参考，可以继续补充人物、场景和原文出处。" : "AI 会帮你串起案件真相、开场带入话术与人物扮演要点。"}</p>
      {!reader.texts.size && <p className="text-xs text-amber-200">这份成品没有保留完整原文。补全时只使用已有资料与引文，无法确认的内容会标成“待核对”。</p>}
    </div>}
    {onGenerate && <Button variant="secondary" disabled={busy || disabled} onClick={onGenerate}>{busy ? "正在整理主持参考…" : preparation ? remainingScenes > 0 ? `继续整理余下 ${remainingScenes} 幕` : remainingCast > 0 ? `继续整理余下 ${remainingCast} 位人物` : remainingPublications > 0 ? `补全 ${remainingPublications} 幕登场资料` : "重新整理主持参考" : "生成主持导引"}</Button>}
    {busy && onStop && <Button variant="ghost" onClick={onStop}>停止整理，保留已有资料</Button>}
    {preparation ? <>
      <nav aria-label="主持引导章节" className="flex flex-wrap gap-2">{([ ["start", "先读这页"], ["cast", "人物怎么演"], ["scenes", "每一幕怎么带"], ["trail", "调查途径与结局"] ] as const).map(([id, label]) => <Button key={id} variant={section === id ? "primary" : "ghost"} aria-pressed={section === id} onClick={() => setSection(id)}>{label}</Button>)}</nav>
      {section === "start" && <div className="grid gap-3">{renderNote(preparation.truth, "truth")}{renderNote(preparation.hook, "hook")}<h3 className="mt-2 font-semibold">开场前的关键要点</h3>{preparation.essentials.map((note, index) => renderNote(note, `essential:${index}`))}<h3 className="mt-2 font-semibold">玩家车卡前需要知道什么</h3>{renderNote(preparation.playerBriefing, "brief")}<p className="text-xs text-zinc-400">这是给你的备团参考，尚未发给玩家。</p></div>}
      {section === "cast" && <div className="grid gap-5">{preparation.cast.length ? preparation.cast.map((npc) => <section key={npc.npcId} className="grid gap-2"><h3 className="font-serif text-xl text-brass">{display(modulePackage.npcs.find((item) => item.id === npc.npcId)?.name ?? "人物", "人物")}</h3>{npc.notes.map((note, index) => renderNote(note, `note:${index}`, `cast:${npc.npcId}`))}</section>) : <p className="text-sm text-zinc-400">这份引导没有单列关键人物。可在下方人物资料中查看，或补充原文后重新整理。</p>}</div>}
      {section === "scenes" && <div className="grid gap-3">
        <label className="grid gap-2 text-sm">准备哪一幕<select aria-label="主持引导场景" className="rounded border border-zinc-700 bg-zinc-950 p-2" value={selected?.sceneId ?? ""} onChange={(event) => setSceneId(event.target.value)}>{preparation.scenes.map((scene) => <option key={scene.sceneId} value={scene.sceneId}>{display(modulePackage.scenes.find((item) => item.id === scene.sceneId)?.name ?? "场景资料待核对", "场景资料待核对")}</option>)}</select></label>
        {selected ? <>{renderNote(selected.purpose, "purpose", selected.sceneId)}
          {selected.openingDraft && <section className="rounded-lg border border-emerald-900/50 bg-emerald-950/15 p-4"><h3 className="font-semibold text-emerald-200">开场怎么说 · 待确认草稿</h3><ModuleRichText className="mt-2 text-sm leading-7 text-zinc-200" text={display(selected.openingDraft)} />{onApplyOpening && <Button className="mt-3" variant="secondary" disabled={busy || disabled} onClick={() => onApplyOpening(selected.sceneId, selected.openingDraft)}>采用为这一幕的玩家开场</Button>}<p className="mt-2 text-xs text-zinc-400">采用只修改备团资料；进入房间后再确认公开。</p></section>}
          {selected.publicEntities?.length ? <section aria-label="本幕人物与地点介绍" className="grid gap-3"><h3 className="font-semibold">人物与地点此时怎么介绍</h3>{selected.publicEntities.map((entry) => <article key={publicEntityVariantKey(entry)} className="grid gap-2 rounded border border-emerald-900/50 p-3"><h4 className="text-emerald-200">{display((entry.kind === "npc" ? modulePackage.npcs : modulePackage.locations).find((entity) => entity.id === entry.entityId)?.name ?? "", "人物或地点")}</h4>{renderNote(entry.when, `entity:${publicEntityVariantKey(entry)}`, selected.sceneId)}{entry.name && <p className="text-sm">玩家此时知道的称呼：{display(entry.name)}</p>}<ModuleRichText className="text-sm leading-7" text={display(entry.text) || "此时暂不向玩家介绍。"} /><p className="text-xs text-zinc-400">仅供本幕使用；现场可修改后公开，登场条件不会发给玩家。</p></article>)}</section> : null}
          <h3 className="mt-2 font-semibold">玩家可能怎么查</h3>{selected.actions.map((action, index) => <section key={index} className="grid gap-2"><p className="text-sm text-brass">玩家：{display(action.intent)}</p>{renderNote(action.response, `action:${index}`, selected.sceneId)}</section>)}
          <h3 className="mt-2 font-semibold">信息会把调查带向哪里</h3>{selected.exits.map((note, index) => renderNote(note, `exit:${index}`, selected.sceneId))}
          {publicClues.length > 0 && <section className="grid gap-3" aria-label="本场发现的公开草稿"><h3 className="font-semibold">发现后怎么告诉玩家</h3>{publicClues.map((clue) => <section key={publicClueVariantKey(clue)} className="grid gap-2 rounded-lg border border-emerald-900/50 p-3"><h4 className="text-emerald-200">{display(modulePackage.clues.find((item) => item.id === clue.clueId)?.name ?? "", "线索")}</h4>{renderNote(clue.when, `clue:${publicClueVariantKey(clue)}`, selected.sceneId)}<ModuleRichText className="text-sm leading-7" text={display(clue.text)} /><p className="text-xs text-zinc-400">以上为公开文案草稿。只在满足发现条件后交给玩家；采用不会立即公开。</p>{publicClues.filter((item) => item.clueId === clue.clueId).length > 1 && <p className="text-xs text-amber-200">根据调查员实际的发现方式，选择合适的公开描述。</p>}{onApplyClue && <Button variant="secondary" disabled={busy || disabled} onClick={() => onApplyClue(clue.clueId, clue.text)}>采用这条线索的公开文案</Button>}</section>)}</section>}
          <h3 className="mt-2 font-semibold">容易卡住或误读的地方</h3>{selected.pitfalls.map((note, index) => renderNote(note, `pitfall:${index}`, selected.sceneId))}
        </> : <p className="text-sm text-zinc-400">这份引导没有逐场建议，可从下方场景资料开始。</p>}
      </div>}
      {section === "trail" && <div className="grid gap-3"><h3 className="font-semibold">调查的各条途径</h3>{preparation.scenes.map((scene) => <section key={scene.sceneId} className="grid gap-2"><h4 className="text-brass">{display(modulePackage.scenes.find((item) => item.id === scene.sceneId)?.name ?? "", "场景资料待核对")}</h4>{scene.exits.map((note, index) => renderNote(note, `exit:${index}`, scene.sceneId))}</section>)}<h3 className="mt-2 font-semibold">时间和条件如何推动事件</h3>{preparation.timeline.map((note, index) => renderNote(note, `timeline:${index}`))}<h3 className="mt-2 font-semibold">结局由哪些条件决定</h3>{preparation.endings.map((note, index) => renderNote(note, `ending:${index}`))}</div>}
    </> : guide ? <LegacyKeeperGuideContent guide={guide} modulePackage={modulePackage} /> : <div className="grid gap-2"><h3 className="font-semibold">目前已知的故事概况</h3><ModuleRichText className="text-sm leading-7 text-zinc-300" text={display(modulePackage.overview) || display(modulePackage.metadata.summary) || "原资料尚未提供概况，需要补全主持引导。"} /></div>}
    {!sharedReader && localReader.drawer}
  </section>;
}
