import { useEffect, useMemo, useState, type DragEvent } from "react";
import {
  STAGE_DESCRIPTION_MAX_LENGTH,
  extractModuleV2Blueprint, stageContentsV2, type StageContentsV2, type ModuleLocationV1, type ModuleNpcV1, type ModuleSceneV1, type RoomEntityV2, type ScenePublicEntityV1,
} from "@coc-room/protocol";
import { sceneOpeningDraftKey, scenePublicationGuideKey, scenePublicationKey, scenePublicationNameKey, storedScenePublications } from "../../../lib/scene-publications";
import { tableCharacters } from "../../../lib/table-seating";
import { Button } from "../../ui/Button";
import { Input, Textarea } from "../../ui/Field";
import { Panel } from "../../ui/Panel";
import { BOARD_EXTERNAL_DROP_MIME } from "./board-constants";
import type { DirectCheckPreset } from "./DirectCheckComposer";
import { ModuleRichText } from "../../module/ModuleRichText";
import { CheckFollowUp, DirectorClueDeck, useClueDeck } from "./human-keeper/DirectorClues";
import { DirectorNotes } from "./human-keeper/DirectorNotes";
import { isCurrentModule, SourceLink, useDirectorTools, type DirectorProps, type DirectorTools } from "./human-keeper/director-tools";
import { npcTiers } from "./human-keeper/sandbox-decks";
import {
  detectSceneEntriesV2, ensureCharacterEntityV2, findCharacterEntity, findModuleEntityV2, moduleSceneSourceId,
  pendingModuleSceneEntriesV2, placeEntityOnBoardV2, placeModuleSceneOnBoardV2,
  type ModuleSceneDropPayloadV1,
} from "./investigation-workspace-helpers";
import { sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { keeperReference, publicStageTitle } from "./room-publication-copy";
import { usePublicationDrafts } from "./use-publication-drafts";
import { useScenePublications } from "./use-scene-publications";

const tabs = ["🎬 舞台与换场", "👥 人物牌堆", "🗂️ 线索与纸条", "⏳ 剧情与检定备忘"] as const;
type Props = DirectorProps & {
  onPrepareCheck?(preset: DirectCheckPreset): void;
  onSpeakAs?(entity: RoomEntityV2): void;
};
type Drafts = ReturnType<typeof usePublicationDrafts>;
type PublicationContext = {
  sceneId: string;
  suggestions: ScenePublicEntityV1[];
  scopedProfiles: ReadonlySet<string>;
  hiddenNames: ReadonlyMap<string, string>;
};
type Stage = ModuleSceneV1 | ModuleLocationV1;

export function SandboxDirectorDrawers(props: Props) {
  const { world, session, modulePackage: pkg } = props;
  if (!sessionCanUseHumanKeeperWorkbench(session, world) || !isCurrentModule(world, pkg)) return null;
  return <Console key={JSON.stringify([world.roomId, pkg.moduleId, pkg.revision, session.localSeat?.seatId])} {...props} />;
}

function Console(props: Props) {
  const tools = useDirectorTools(props);
  const { world, session, pkg, stage, display, reader } = tools;
  const drafts = usePublicationDrafts("room-publication:" + JSON.stringify([world.roomId, pkg.moduleId, pkg.revision]), true);
  const ai = useScenePublications(pkg, drafts.setText, session);
  const [tab, setTab] = useState(0);
  const [selection, select] = useState(stage);
  const [bookmark, setBookmark] = useState("");
  useEffect(() => { select(stage); }, [stage, world.activeSceneEntityId]);
  const selected = pkg.scenes.find(row => row.id === selection) ?? pkg.locations.find(row => row.id === selection)
    ?? pkg.scenes[0] ?? pkg.locations[0];
  const sceneId = selected && "synopsis" in selected ? selected.id : bookmark;
  const suggestions = useMemo(() => storedScenePublications(drafts.values[scenePublicationGuideKey(sceneId)])
    ?? pkg.keeperGuide?.preparation?.scenes.find(row => row.sceneId === sceneId)?.publicEntities ?? [],
    [pkg, sceneId, drafts.values[scenePublicationGuideKey(sceneId)]]);
  // 同一人物或地点可能在多幕中有不同身份或状态。没有选定唯一版本时，不自动带出全局资料。
  const { scoped, byScene, preparedProfiles } = useMemo(() => {
    const seen = new Set<string>();
    const scoped = new Set<string>();
    const byScene = new Map<string, string[]>();
    for (const scene of pkg.scenes) {
      const keys = [...scene.npcIds.map(id => "npc:" + id), ...scene.locationIds.map(id => "location:" + id)];
      byScene.set(scene.id, keys);
      for (const key of keys) {
        if (seen.has(key)) scoped.add(key);
        seen.add(key);
      }
    }
    const preparedProfiles = new Set<string>();
    for (const scene of pkg.keeperGuide?.preparation?.scenes ?? []) {
      for (const entry of scene.publicEntities ?? []) preparedProfiles.add(entry.kind + ":" + entry.entityId);
    }
    return { scoped, byScene, preparedProfiles };
  }, [pkg]);
  // 本机起草的介绍不改写模组，切走书签后也要防止回退到全局原名。
  const scopedProfiles = new Set(preparedProfiles);
  if (sceneId) for (const id of scoped) scopedProfiles.add(id);
  for (const key of Object.keys(drafts.values)) {
    if (!key.startsWith("phase:")) continue;
    for (const id of byScene.get(key.slice("phase:".length)) ?? []) scopedProfiles.add(id);
  }
  const hiddenNames = useMemo(() => {
    const blueprint = extractModuleV2Blueprint(pkg);
    const names = new Map<string, string>();
    for (const npc of blueprint?.npcs ?? []) {
      if (npc.trueName !== npc.safePublicAlias) names.set("npc:" + npc.id, npc.trueName);
    }
    for (const location of blueprint?.locations ?? []) {
      if (location.trueName !== location.safePublicName) names.set("location:" + location.id, location.trueName);
    }
    return names;
  }, [pkg]);
  const context = { sceneId, suggestions, scopedProfiles, hiddenNames };
  const deck = useClueDeck(tools);
  const check = tools.checks[0];
  const matches = useMemo(() => tools.index.matching(check?.skill ?? ""), [tools.index, check?.skill]);
  const current = world.activeSceneEntityId;
  const currentName = current && (world.entities.get(current)?.name ?? world.tableActivities.locations[current]?.name);
  const book = reader.texts.keys().next().value ?? (props.originalPdf && pkg.sourceDocuments[0]?.id);
  return <Panel id="keeper-scene-workbench" aria-label="沙盒导演台" className="mb-4 grid min-w-0 gap-3 p-3">
    <header className="flex min-w-0 items-center gap-2 text-xs">
      <span className="min-w-0 grow truncate font-serif text-sm text-ink">{display(currentName || pkg.metadata.title)}</span>
      {book && <button type="button" className="shrink-0 text-brass hover:underline"
        onClick={() => reader.jump({ sourceId: book, start: 0, end: 0 })}>{props.originalPdf ? "查看原版 PDF" : "查阅原文"}</button>}
      <span className="shrink-0 text-amber-300">仅 KP</span>
    </header>
    <div role="group" aria-label="导演台抽屉" className="grid grid-cols-2 gap-1 rounded-lg bg-zinc-950 p-1">
      {tabs.map((label, i) => <button key={label} type="button" aria-pressed={tab === i} onClick={() => setTab(i)}
        className={"rounded-md px-1 py-2 text-xs font-semibold " + (tab === i ? "bg-brass/15 text-brass" : "text-zinc-400 hover:bg-zinc-800 hover:text-ink")}>{label}</button>)}
    </div>
    {[tools.error, drafts.error, ai.error].map(message => message && <p key={message} role="alert" className="text-xs text-amber-200">{message}</p>)}
    {check && tab !== 2 && <CheckFollowUp key={check.id} tools={tools} deck={deck} check={check} matches={matches} />}
    {tab === 0 && (selected ? <>
      <StageDrawer key={selected.id} tools={tools} drafts={drafts} selected={selected} select={select} context={context} />
      {!("synopsis" in selected) && !!pkg.scenes.length && <label className="grid gap-1 text-xs text-zinc-400">剧情书签 · 仅供查阅
        <select className="min-w-0 rounded border border-zinc-700 bg-zinc-950 p-2" value={bookmark} onChange={event => setBookmark(event.target.value)}>
          <option value="">不选剧情</option>
          {pkg.scenes.map(row => <option key={row.id} value={row.id}>{display(row.name)}</option>)}
        </select>
      </label>}
      {sceneId && <details className="text-xs text-zinc-400">
        <summary className="cursor-pointer">人物和地点介绍</summary>
        {ai.runningSceneId ? <Button variant="ghost" onClick={ai.stop}>停止起草</Button> :
          <Button variant="ghost" className="h-8 px-1 text-xs" disabled={tools.disabled || !drafts.ready} onClick={() => void ai.generate(sceneId)}>让 AI 起草本幕人物和地点介绍</Button>}
        {!!suggestions.length && <p>可在地点或人物卡中选用。</p>}
      </details>}
    </> : <p className="text-sm">这份模组没有预设舞台。仍可查阅人物、发送线索和纸条。</p>)}
    {tab === 1 && <NpcDeck tools={tools} drafts={drafts} context={context} onSpeakAs={props.onSpeakAs} />}
    {tab === 2 && <DirectorClueDeck tools={tools} deck={deck} matches={matches} />}
    {tab === 3 && <DirectorNotes tools={tools} sceneId={stage ?? sceneId} onPrepareCheck={props.onPrepareCheck} />}
    {reader.drawer}
  </Panel>;
}

// 公开介绍跟随人物或地点本身，舞台只决定当下是否在场。旧桌也只读全桌已公开的介绍。
function profileFields(tools: DirectorTools, drafts: Drafts, row: ModuleNpcV1 | ModuleLocationV1, context: PublicationContext) {
  const { pkg, session, world, publicText } = tools;
  const kind = "role" in row ? "npc" : "location";
  const profile = session.getPublicEntityProfile?.(kind, row.id);
  const previous = profile ? world.entities.get(profile.roomEntityId) : findModuleEntityV2(world, pkg, row.id, kind, { kind: "room" });
  const id = profile?.roomEntityId ?? previous?.entityId;
  const { sceneId, suggestions, scopedProfiles } = context;
  const hidden = context.hiddenNames.get(kind + ":" + row.id);
  const safeSuggestion = (value: string) => hidden && value !== row.name ? value.replaceAll(hidden, () => row.name) : value;
  const variants = suggestions.filter(entry => entry.kind === kind && entry.entityId === row.id)
    .map(entry => ({ ...entry, name: safeSuggestion(entry.name ?? ""), text: safeSuggestion(entry.text) }));
  // 公开名片在全桌复用，未发布的手稿则按所选剧情分别保留，包括有意清空的字段。
  const nameKey = sceneId ? scenePublicationNameKey(sceneId, kind, row.id) : "scene-name:" + JSON.stringify([kind, row.id]);
  const textKey = sceneId ? scenePublicationKey(sceneId, kind, row.id) : kind + ":" + row.id;
  const site = kind === "location" ? tools.publishedLocations.get(row.id) : undefined;
  const knownName = profile?.name ?? previous?.name ?? site?.name;
  const knownText = profile?.description ?? previous?.description ?? site?.text;
  const only = variants.length === 1 ? variants[0] : undefined;
  const scoped = variants.length > 0 || scopedProfiles.has(kind + ":" + row.id);
  // V2 兼容视图的 name 和 playerDescription 分别来自公开别名、外观或第一印象。
  // 旧 V1 的全局长介绍可能描述后续剧情。遇到分幕文案时只采用当前幕唯一的版本。
  const safeGlobal = !!extractModuleV2Blueprint(pkg);
  const ambiguous = variants.length > 1 && !safeGlobal;
  const fallbackName = ambiguous ? "" : row.name;
  const needsSceneCopy = !safeGlobal && scoped && (variants.length > 0 || kind === "location");
  const fallbackText = needsSceneCopy ? "" : safeSuggestion(row.playerDescription ?? "");
  const rawName = drafts.values[nameKey] ?? publicText(knownName ?? (only?.name?.trim() || fallbackName));
  const rawText = drafts.values[textKey] ?? publicText(knownText ?? (only?.text?.trim() || fallbackText));
  const name = publicText(rawName);
  const description = publicText(rawText);
  const changed = !id || name !== knownName || description !== knownText;
  const publishNpc = async (presentation: "banner" | "silent" | "profile") => {
    if (kind !== "npc") throw new Error("只有人物可以登场");
    if (presentation !== "profile" && id && !changed) {
      await session.setNpcStagePresence(id, true, presentation, { expectedStageRevision: world.stageRevision });
    } else {
      const profile = { sourceId: row.id, name, description, expectedStageRevision: world.stageRevision };
      await session.publishPublicEntityProfile(presentation === "profile"
        ? { ...profile, kind, presentation }
        : { ...profile, kind, presentation, stagePresence: { inScene: true } });
    }
    drafts.update({ [nameKey]: undefined, [textKey]: undefined });
  };
  return { id, previous, changed, name, description, publishNpc, nameKey, textKey, rawName, rawText, variants, needsSceneCopy };
}

function Introduction({ tools, drafts, label, fields, fixedName = false }: {
  tools: DirectorTools; drafts: Drafts; label: string; fixedName?: boolean; fields: ReturnType<typeof profileFields>;
}) {
  const { variants } = fields;
  const disabled = tools.disabled || !drafts.ready;
  return <>
    <Input className="h-8 text-xs" aria-label={"公开名称：" + label} value={fields.rawName} disabled={disabled || fixedName} maxLength={240}
      onChange={event => drafts.setText(fields.nameKey, event.target.value)} />
    <Textarea className="min-h-20 text-sm" aria-label={"玩家可见介绍：" + label} value={fields.rawText} disabled={disabled} maxLength={STAGE_DESCRIPTION_MAX_LENGTH}
      placeholder="写下玩家能看到的介绍" onChange={event => drafts.setText(fields.textKey, event.target.value)} />
    {variants.length > 0 && <details>
      <summary className="cursor-pointer text-brass">其他介绍与登场时机</summary>
      {variants.map((entry, i) => <div key={i} className="mt-2 grid gap-1">
        <ModuleRichText className="text-amber-200" text={tools.display(entry.when.text)} />
        {entry.name && <b>{tools.publicText(entry.name)}</b>}
        <ModuleRichText text={tools.publicText(entry.text)} />
        <SourceLink tools={tools} refs={entry.when.sources} />
        {entry.text && <Button variant="secondary" disabled={disabled}
          aria-label={entry.name ? "采用这段介绍：" + tools.publicText(entry.name) : undefined} onClick={() => drafts.update({
          [fields.nameKey]: fixedName ? fields.name : tools.publicText(entry.name || fields.name), [fields.textKey]: tools.publicText(entry.text),
        })}>采用这段介绍</Button>}
      </div>)}
    </details>}
  </>;
}

function StageDrawer({ tools, drafts, selected, select, context }: {
  tools: DirectorTools; drafts: Drafts; selected: Stage; select(id: string): void; context: PublicationContext;
}) {
  const { world, session, pkg, publicText, display, board, run } = tools;
  const disabled = tools.disabled || !drafts.ready;
  const scene = "synopsis" in selected ? selected : undefined;
  const active = tools.stage === selected.id && !!world.activeSceneEntityId;
  const site = !scene ? tools.publishedLocations.get(selected.id) : undefined;
  const current = active ? world.entities.get(world.activeSceneEntityId!)
    : scene ? findModuleEntityV2(world, pkg, scene.id, "scene", { kind: "room" })
    : [...world.entities.values()].find(row => row.audience.kind === "room" && moduleSceneSourceId(row, pkg) === selected.id);
  const [confirm, setConfirm] = useState<{ revision: number; keep: StageContentsV2 }>();
  const contents = stageContentsV2(world);
  const occupied = contents.keepNpcIds.length + contents.keepLocationIds.length > 0;
  const outdated = confirm && confirm.revision !== world.stageRevision;
  const prepared = pkg.keeperGuide?.preparation?.scenes.find(row => row.sceneId === scene?.id);
  const fields = "synopsis" in selected ? undefined : profileFields(tools, drafts, selected, context);
  const legacyKey = sceneOpeningDraftKey(selected.id);
  const legacy = drafts.values[legacyKey];
  // 旧版「填入本幕文本」会把主持摘要存为开场。保留手写草稿，跳过旧按钮带入的私密原文。
  const unsafe = scene && legacy && !scene.playerDescription?.trim()
    && [scene.synopsis, scene.description].some(text => text && publicText(text) === legacy.trim());
  const textKey = "scene:" + JSON.stringify([selected.id, "player-opening"]);
  const nameKey = "scene-name:" + JSON.stringify(["scene", selected.id]);
  const defaultTitle = useMemo(() => {
    if (!scene) return "";
    if (current?.name && current.name !== scene.name) return publicText(current.name);
    return publicStageTitle(pkg, scene.name, publicText);
  }, [pkg, scene, current?.name, publicText]);
  const existingLocation = !scene && !current ? site?.locationId ?? fields?.id : undefined;
  const publishedName = current?.name ?? site?.name ?? fields?.previous?.name;
  const publishedText = current?.description ?? site?.text ?? fields?.previous?.description;
  const fixedName = active || !!existingLocation;
  const rawName = (fixedName ? publishedName : undefined)
    ?? (fields && current ? drafts.values[fields.nameKey] ?? current.name : undefined)
    ?? fields?.rawName ?? drafts.values[nameKey] ?? defaultTitle;
  const rawText = (fields && publishedText !== undefined ? drafts.values[fields.textKey] ?? publishedText : undefined)
    ?? fields?.rawText ?? drafts.values[textKey] ?? (unsafe ? undefined : legacy)
    ?? publicText(active ? current?.description ?? "" : current?.description?.trim() || scene?.playerDescription?.trim() || prepared?.openingDraft || "");
  const name = publicText(rawName);
  const description = publicText(rawText);
  const label = display(selected.name);
  const placed = new Set(detectSceneEntriesV2(world, board).map(entry => moduleSceneSourceId(entry.scene, pkg)));
  const pending = pendingModuleSceneEntriesV2(world, pkg, board);
  const center = board && { x: Math.round(board.logicalSize.width / 2), y: Math.round(board.logicalSize.height / 2) };
  const drag = (event: DragEvent<HTMLButtonElement>, row: Stage) => {
    // 未选择公开别名时不能让地图拖放回退到模组里的真实名称。
    const label = row.id === selected.id ? name : "synopsis" in row ? publicStageTitle(pkg, row.name, publicText)
      : profileFields(tools, drafts, row, context).name;
    if (!label || label.length > 240) { event.preventDefault(); return; }
    const payload: ModuleSceneDropPayloadV1 = { kind: "module-scene", moduleId: pkg.moduleId, revision: pkg.revision, sceneId: row.id,
      ...("synopsis" in row ? {} : { sourceKind: "location" }),
      ...(label !== row.name ? { label } : {}) };
    event.dataTransfer.setData(BOARD_EXTERNAL_DROP_MIME, JSON.stringify(payload));
    event.dataTransfer.effectAllowed = "copy";
  };
  const clearDraft = () => drafts.update(fields ? { [fields.nameKey]: undefined, [fields.textKey]: undefined }
    : { [textKey]: undefined, [legacyKey]: undefined, [nameKey]: undefined });
  const present = (keep: StageContentsV2, expectedStageRevision: number) => run(async () => {
    // The protocol accepts only scene entities inline. A new location uses the
    // same location-backed scene instance as a map marker. Reuse existing sites.
    const entityId = existingLocation ?? current?.entityId ?? crypto.randomUUID();
    const sceneEntity: RoomEntityV2 | undefined = existingLocation ? undefined : {
      schemaVersion: 2, kind: "scene", audience: { kind: "room" }, entityId,
      revision: (current?.revision ?? 0) + 1, name, description,
      artifactIds: current?.artifactIds ?? [], extensions: current?.extensions ?? {},
      data: { ...current?.data, ...(!scene && { roomRole: "scene-instance" }),
        sourceRef: { moduleId: pkg.moduleId, revision: pkg.revision, kind: scene ? "scene" : "location", id: selected.id } },
    };
    await session.focusStage(entityId, keep, { sceneEntity, expectedStageRevision, announcement: "🎬 " + name });
    if (!existingLocation) clearDraft();
    setConfirm(undefined);
  }, "切幕未确认，请核对当前舞台和在场名单后重试。");
  const update = (mode: "description" | "state_change") => run(async () => {
    await session.updateStageDescription(mode, description, { expectedStageRevision: world.stageRevision });
    clearDraft();
  }, "场景描述未确认，请核对当前舞台后重试。");
  const invalid = disabled || !name || name.length > 240 || (!description && (!!scene || fields?.needsSceneCopy)) || description.length > STAGE_DESCRIPTION_MAX_LENGTH;
  return <>
    {pending.map(({ entry, sourceId }) => <button type="button" key={entry.sceneItem.itemId} className="text-left text-xs text-amber-200"
      onClick={() => select(sourceId)}>{entry.characters.map(row => row.entity.name).join("、")} 的棋子移到了「{display(entry.scene.name)}」，要切换场景吗？</button>)}
    <div className="grid max-h-44 gap-2 overflow-y-auto text-xs">
      {([["地点舞台", pkg.locations], ["模组场景", pkg.scenes]] as const).map(([title, rows]) => rows.length > 0 &&
        <div key={title} className="flex flex-wrap items-center gap-1.5">
          <b className="text-zinc-400">{title}</b>
          {rows.map(row => <button type="button" key={row.id} aria-label={title + "：" + display(row.name)} aria-pressed={row.id === selected.id}
            onClick={() => select(row.id)} draggable={!!board && !tools.disabled}
            onDragStart={event => drag(event, row)}
            className={"rounded-md border px-2 py-1.5 text-left " + (row.id === selected.id ? "border-brass/60 bg-brass/10 text-brass" : "border-zinc-800 hover:border-zinc-600")}>
            {display(row.name)}{tools.stage === row.id && " · 当前"}
            {board && <span className="ml-1 text-[10px] text-zinc-400">{placed.has(row.id) ? "已放到地图" : "拖到地图"}</span>}
          </button>)}
        </div>)}
    </div>
    <section aria-label="舞台预览" className="grid gap-2 rounded-lg border border-brass/30 bg-brass/5 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <b className="text-ink">{label}</b><SourceLink tools={tools} refs={selected.sourceRefs} />
      </div>
      <p className="text-zinc-400">名称和描述将向全桌公开。</p>
      {fields ? <Introduction tools={tools} drafts={drafts} label={label} fields={{ ...fields, rawName, rawText }} fixedName={fixedName} /> : <>
        <label className="grid gap-1 text-zinc-400">公开幕名
          <Input aria-label="舞台公开名称" value={rawName} disabled={disabled || fixedName} maxLength={240} onChange={event => drafts.setText(nameKey, event.target.value)} />
        </label>
        <Textarea aria-label="玩家可见的开场描述" placeholder="手写玩家开场" value={rawText} disabled={disabled} maxLength={STAGE_DESCRIPTION_MAX_LENGTH} onChange={event => drafts.setText(textKey, event.target.value)} />
      </>}
      {(rawName.trim() !== name || rawText.trim() !== description) && <div className="text-emerald-200">公开预览 · {name}<ModuleRichText text={description} /></div>}
      {fields?.needsSceneCopy && !description && <p className="text-amber-200">请选择下方剧情书签或手写本幕介绍，避免提前透露后续变化。</p>}
      {active ? <>
        <b className="rounded-md bg-emerald-950/50 px-3 py-2 text-emerald-300">● 当前正处于此场景</b>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={invalid || description === publishedText} onClick={() => void update("description")}>更新场景描述</Button>
          <Button disabled={invalid || description === publishedText} onClick={() => void update("state_change")}>广播场景状态变化</Button>
        </div>
      </> : <>
        {existingLocation && description !== publishedText && <p className="text-amber-200">先切到原地点，再更新这份描述草稿。</p>}
        {confirm && !outdated ? <fieldset className="grid gap-2 rounded border border-brass/40 bg-zinc-950 p-3">
          <legend className="text-brass">切换时要带去新场景的人物 / 地点？</legend>
          <p className="text-zinc-400">未勾选的将静默退场。</p>
          <div className="grid max-h-40 gap-1 overflow-y-auto">
            {(["keepNpcIds", "keepLocationIds"] as const).map(kind => contents[kind].map(id => {
              const ids = confirm.keep[kind];
              return <label key={id} className="flex items-center gap-2 py-1">
                <input type="checkbox" disabled={disabled} checked={ids.includes(id)} onChange={event => setConfirm({
                  ...confirm, keep: { ...confirm.keep, [kind]: event.target.checked ? [...ids, id] : ids.filter(value => value !== id) },
                })} />{kind === "keepNpcIds" ? "人物" : "地点"} · {display(world.entities.get(id)!.name)}
              </label>;
            }))}
          </div>
          <Button disabled={invalid} onClick={() => void present(confirm.keep, confirm.revision)}>确认切换</Button>
          <Button variant="ghost" disabled={disabled} onClick={() => setConfirm(undefined)}>取消</Button>
        </fieldset> : <>
          {outdated && <p role="alert">舞台已变更，请重新确认。</p>}
          <Button disabled={invalid} onClick={() => {
            const keep = { keepNpcIds: [], keepLocationIds: [] };
            if (occupied) setConfirm({ revision: world.stageRevision, keep });
            else void present(keep, world.stageRevision);
          }}>切换并呈现新舞台</Button>
        </>}
      </>}
      {board && center && <Button variant="secondary" disabled={tools.disabled || !name || name.length > 240}
        onClick={() => void run(() => placeModuleSceneOnBoardV2(session, pkg, selected, board.boardId, center, name), "请检查地图上的场景标记。")}>放到地图中央</Button>}
      {selected.description && <details><summary className="cursor-pointer text-amber-200">仅 KP 参考</summary>
        <ModuleRichText text={keeperReference([display(selected.description)])} /></details>}
    </section>
    {board && <details className="text-xs">
      <summary className="cursor-pointer text-brass">调查员棋子</summary>
      {tableCharacters(world).map((character, i) => {
        const token = findCharacterEntity(world, character.id);
        const placed = token && board.items.some(item => item.reference.kind === "entity" && item.reference.entityId === token.entityId);
        return <Button key={character.id} variant="ghost" disabled={disabled || placed} onClick={() => void run(async () => {
          const entity = await ensureCharacterEntityV2(session, character);
          await placeEntityOnBoardV2(session, board.boardId, entity, { x: 120 + i * 120, y: board.logicalSize.height - 130 });
        }, "请检查地图和调查员的位置。")}>{character.name} · {placed ? "已在地图" : "放置角色棋子"}</Button>;
      })}
    </details>}
  </>;
}

function NpcDeck({ tools, drafts, context, onSpeakAs }: {
  tools: DirectorTools; drafts: Drafts; context: PublicationContext; onSpeakAs?: Props["onSpeakAs"];
}) {
  const [query, setQuery] = useState("");
  const [speaker, setSpeaker] = useState<string>();
  const [line, setLine] = useState("");
  const { pkg, session, world, display, board, run } = tools;
  const linesByNpc = useMemo(() => {
    const lines = new Map<string, Set<string>>();
    const add = (id: string, raw: string) => {
      const text = tools.publicText(raw);
      if (!text || text.length > 20_000) return;
      const current = lines.get(id) ?? new Set<string>();
      current.add(text);
      lines.set(id, current);
    };
    // 禁止透露和需检定的话题都不能变成公开台词。旧参考只采纳明确标作台词的条目。
    const blueprint = extractModuleV2Blueprint(pkg);
    for (const npc of blueprint?.npcs ?? []) {
      for (const topic of npc.dialogueTopics) if (topic.disclosure === "free") add(npc.id, topic.responseSummary);
    }
    for (const actor of pkg.keeperGuide?.preparation?.cast ?? []) {
      for (const note of actor.notes) if (/^(?:示例|参考|關鍵|关键|预设)?(?:[台臺][词詞]|口头禅)$/u.test(note.title.trim())) add(actor.npcId, note.text);
    }
    if (!blueprint) for (const npc of pkg.npcs) for (const trait of npc.traits) {
      const match = trait.match(/^(?:示例|参考|关键|预设)?(?:[台臺][词詞]|口头禅)[:：](.+)$/u);
      if (match) add(npc.id, match[1]!);
    }
    return lines;
  }, [pkg, tools.publicText]);
  const key = query.trim().toLocaleLowerCase();
  const disabled = tools.disabled || !drafts.ready;
  const stage = world.activeSceneEntityId;
  const matching = pkg.npcs.filter(npc => !key || [
    npc.name, npc.role, npc.description, npc.motivation, npc.playerDescription, ...npc.traits,
    session.getPublicEntityProfile?.("npc", npc.id)?.name,
  ].some(value => value?.toLocaleLowerCase().includes(key)));
  const cards = npcTiers(matching.map(npc => ({ id: npc.id, npc, fields: profileFields(tools, drafts, npc, context) })),
    tools.local, world, card => card.fields.id);
  return <>
    <Input type="search" aria-label="搜索全部人物" placeholder="搜索姓名、身份或特征" value={query} onChange={event => setQuery(event.target.value)} />
    {!stage && <p className="text-xs text-zinc-400">选好舞台后，就能让人物登场。</p>}
    <div aria-label="人物牌堆" className="grid max-h-[60vh] gap-3 overflow-y-auto">
      {cards.map(({ row: { npc, fields }, tier }) => {
        const { previous, name, description, id } = fields;
        const present = tier === 0;
        const invalid = disabled || !name || name.length > 240 || description.length > STAGE_DESCRIPTION_MAX_LENGTH;
        const label = display(npc.name);
        const lines = [...linesByNpc.get(npc.id) ?? []];
        const roleLines = display(npc.role).trim().split(/\r?\n/u);
        const reference = keeperReference([...roleLines, ...[npc.description, npc.motivation, ...npc.traits].map(display)], roleLines[0]);
        const [role, ...notes] = roleLines[0] ? reference.split("\n") : ["", reference];
        const tokens = board?.items.filter(item => item.reference.kind === "entity" && item.reference.entityId === id).length ?? 0;
        return <article key={npc.id} aria-label={"人物：" + label} className="grid min-w-0 gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <b className="mr-auto text-sm text-ink">{label}</b>
            {tier === 2 && <span className="text-zinc-400">🕒 本团已登场过</span>}
            {tier === 1 && <span className="text-[11px] text-brass">📍 当前地点关联</span>}
            {present && <span className="text-emerald-300">在场</span>}
            <SourceLink tools={tools} refs={npc.sourceRefs} />
          </div>
          <details><summary className="cursor-pointer text-amber-200">仅 KP 参考{role && " · " + role}</summary>
            <ModuleRichText text={notes.join("\n")} />
          </details>
          <p className="text-zinc-400">公开名称和介绍 · 全桌可见</p>
          <Introduction tools={tools} drafts={drafts} label={label} fields={fields} />
          {(fields.rawName.trim() !== name || fields.rawText.trim() !== description) && <div className="text-emerald-200">公开预览 · {name}<ModuleRichText text={description} /></div>}
          <div className="flex flex-wrap gap-2">
            <Button className="h-8 px-2 text-xs" disabled={!stage || (present ? disabled : invalid)} onClick={() => void run(async () => {
              if (present && id) await session.setNpcStagePresence(id, false, "silent", { expectedStageRevision: world.stageRevision });
              else await fields.publishNpc("banner");
            }, "登退场还没确认，请核对当前舞台和已公开的介绍。")}>{present ? "暂时退场" : "让 TA 登场"}</Button>
            {!present && <Button variant="secondary" className="h-8 px-2 text-xs" disabled={!stage || invalid}
              onClick={() => void run(() => fields.publishNpc("silent"), "静默入场未确认，请核对当前舞台。")}>静默入场</Button>}
            {id && fields.changed && <Button variant="secondary" className="h-8 px-2 text-xs" disabled={invalid}
              onClick={() => void run(async () => { await fields.publishNpc("profile"); }, "请检查人物介绍是否已更新。")}>更新公开介绍</Button>}
            <Button variant="secondary" className="h-8 px-2 text-xs" disabled={disabled} onClick={() => {
              if (previous && onSpeakAs && !lines.length) { onSpeakAs(previous); return; }
              setSpeaker(npc.id);
              if (speaker !== npc.id) setLine(lines[0] ?? "");
            }}>以 TA 身份发言</Button>
          </div>
          {speaker === npc.id && <div className="grid gap-2">
            {lines.length > 0 && <div className="flex flex-wrap gap-1" aria-label="可选台词">
              {lines.map(text => <button key={text} type="button" title={text} disabled={disabled} onClick={() => setLine(text)}
                className="max-w-full truncate rounded-full border border-brass/30 px-2 py-1 text-brass hover:bg-brass/10">{text}</button>)}
            </div>}
            <Textarea autoFocus className="min-h-16" aria-label={"台词：" + label} value={line} maxLength={20000} disabled={disabled}
              placeholder="输入台词" onChange={event => setLine(event.target.value)} />
            <Button disabled={disabled || !line.trim() || !(previous?.name || name) || (previous?.name || name).length > 160}
              onClick={() => void run(async () => {
                await session.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: {
                  message: line.trim(), format: "plain", persona: { name: previous?.name || name, ...(id && { entityId: id }) },
                } });
                setLine(""); setSpeaker(undefined);
              }, "发言还没确认，请先查看聊天。")}>以「{previous?.name || name}」向全桌发言</Button>
          </div>}
          {board && previous && <Button className="h-7 px-2 text-xs" variant="ghost" disabled={disabled} onClick={() => void run(() =>
            placeEntityOnBoardV2(session, board.boardId, previous, { x: board.logicalSize.width / 2 + tokens * 45,
              y: board.logicalSize.height / 2 + tokens * 35 }, false, true), "请检查地图上的人物棋子。")}>
            {tokens ? "再放一枚棋子" : "放到地图中央"}</Button>}
        </article>;
      })}
      {!cards.length && <p role="status" className="text-xs text-zinc-400">没有找到相符的人物。</p>}
    </div>
  </>;
}
