import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { characteristicBandSuffix } from "../../../lib/characteristic-bands";
import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  extractModuleV2Blueprint,
  moduleEntityDisplayNames,
  createPublicTextResolver,
  resolveModuleDisplayText,
  resolveKeeperGuideText,
  isAudienceSubsetV2,
  type BoardItemV1,
  type BoardPointV1,
  type BoardV1,
  type CheckDifficulty,
  type CheckRequestV2,
  type Coc7Character,
  type ModuleClueV1,
  type ModuleLocationV1,
  type ModuleNpcV1,
  type ModulePackageV1,
  type ModuleSceneV1,
  type RoomArtifactV2,
  type RoomEntityV2,
  type RoomWorldStateV2,
} from "@coc-room/protocol";
import { BookOpen, Check, Dices, Eye, MapPin, PackagePlus, UserRound } from "lucide-react";

import { RoomCommandRejectedError, type RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Field, Input, Textarea } from "../../ui/Field";
import { Panel } from "../../ui/Panel";
import type { SourceReaderOptions } from "../../module/ModuleSourceReaderPane";
import { ModuleAssociationExplorer } from "../../module/ModuleAssociationExplorer";
import { KeeperSceneReconstructionV2 } from "./KeeperSceneReconstructionV2";
import { GuideNote } from "../../modules/KeeperPreparationReader";
import { ClueDiscoveryGuidance } from "../../modules/ClueDiscoveryGuidance";
import { SceneEntityGuidance } from "../../modules/SceneEntityGuidance";
import { moduleClueArtifactId } from "../../../lib/module-clue-id";
import { sceneOpeningDraftKey, scenePublicationGuideKey, scenePublicationKey, scenePublicationNameKey, storedScenePublications } from "../../../lib/scene-publications";
import { useScenePublications } from "./use-scene-publications";
import { usePublicationDrafts } from "./use-publication-drafts";
import { tableCharacters } from "../../../lib/table-seating";
import type { DirectCheckPreset } from "./DirectCheckComposer";
import { hasConcreteSkill } from "./TableCheckComposer";
import { BOARD_EXTERNAL_DROP_MIME } from "./board-constants";
import {
  ArtifactAttachmentViewerV2,
  type ResolveRoomAssetV2,
} from "./ArtifactAttachmentViewerV2";
import {
  clampBoardPoint,
  detectSceneEntriesV2,
  ensureModuleEntityV2,
  findModuleEntityV2,
  pendingModuleSceneEntriesV2,
  placeEntityOnBoardV2,
  placeModuleSceneOnBoardV2,
  presentModuleSceneV2,
} from "./investigation-workspace-helpers";

export {
  detectSceneEntriesV2,
  handleModuleSceneDropV2,
  pendingModuleSceneEntriesV2,
  presentModuleSceneV2,
} from "./investigation-workspace-helpers";
export type { PendingModuleSceneEntryV2, SceneEntryV2 } from "./investigation-workspace-helpers";

interface ModuleSceneDropPayloadV1 {
  readonly kind: "module-scene";
  readonly moduleId: string;
  readonly revision: number;
  readonly sceneId: string;
}

/**
 * How long a submitted roll keeps its button locked while waiting for the
 * host's dice.result to come back through the relay. After this window the
 * command is treated as lost and the player may try again — the reducer
 * rejects a duplicate roll, so retrying can never double-spend the check.
 */
const ROLL_SETTLE_GRACE_MS = 15_000;

export function KeeperModuleWorkbenchV2({
  modulePackage,
  world,
  board,
  session,
  readOnly = false,
  onError,
  onPrepareCheck,
  sourceTextBySourceId,
  onJumpToSource,
}: SourceReaderOptions & {
  readonly modulePackage: ModulePackageV1;
  readonly world: RoomWorldStateV2;
  readonly board?: BoardV1;
  readonly session: RoomSessionV2;
  readonly readOnly?: boolean;
  readonly onError?: (message?: string) => void;
  readonly onPrepareCheck?: (preset: DirectCheckPreset) => void;
}) {
  // 原文只在 KP 本机阅读链路传递，公开动作仍只使用选定的公开正文。
  const sourceReaderOptions = { sourceTextBySourceId, onJumpToSource };
  const names = useMemo(() => moduleEntityDisplayNames(modulePackage), [modulePackage]);
  const publicText = useMemo(() => createPublicTextResolver(modulePackage), [modulePackage]);
  const display = (text: string) => resolveKeeperGuideText(text, names, "");
  // 搜索、跨场景和成组发布共用同一份线索副本，原包仍用于来源定位和权限判断。
  const clues = useMemo(() => modulePackage.clues.map(clue => ({
    ...clue,
    name: publicText(clue.name),
    description: resolveModuleDisplayText(clue.description, names),
    revealText: publicText(clue.revealText),
  })), [modulePackage, names, publicText]);
  const activeModuleSceneId = activeModuleSceneSourceId(world, modulePackage);
  const moduleSceneIds = modulePackage.scenes.map(({ id }) => id).join("\u0000");
  const [selectedSceneId, setSelectedSceneId] = useState(() => activeModuleSceneId ?? modulePackage.scenes[0]?.id ?? "");
  const [presentationSelection, setPresentationSelection] = useState<string[]>([]);
  const [presentationPreview, setPresentationPreview] = useState(false);
  const operationRef = useRef(false);
  const [clueQuery, setClueQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const publicationDrafts = usePublicationDrafts(`room-publication:${JSON.stringify([world.roomId, modulePackage.moduleId, modulePackage.revision])}`, sessionCanUseHumanKeeperWorkbench(session, world));
  const scenePublications = useScenePublications(modulePackage, publicationDrafts.setText, session);
  const entries = useMemo(() => detectSceneEntriesV2(world, board), [board, world]);
  const pendingSceneEntries = useMemo(
    () => pendingModuleSceneEntriesV2(world, modulePackage, board),
    [board, modulePackage, world],
  );
  const sceneSource = modulePackage.scenes.find(({ id }) => id === selectedSceneId)
    ?? modulePackage.scenes[0];
  const selectedScene = sceneSource && { ...sceneSource, name: publicText(sceneSource.name) || "场景" };
  const preparedScene = modulePackage.keeperGuide?.preparation?.scenes.find((scene) => scene.sceneId === selectedScene?.id);
  const phaseEntries = (storedScenePublications(publicationDrafts.values[scenePublicationGuideKey(selectedScene?.id ?? "")])
    ?? preparedScene?.publicEntities ?? []).map(entry => ({
      ...entry, name: entry.name && publicText(entry.name), text: publicText(entry.text),
    }));
  const entriesFor = (kind: "npc" | "location", entityId: string) => phaseEntries.filter((entry) => entry.kind === kind && entry.entityId === entityId);
  const legacyEntityText = (kind: "npc" | "location", entityId: string) => publicText(publicationDrafts.values[`${kind}:${entityId}`]
    ?? findModuleEntityV2(world, modulePackage, entityId, kind, { kind: "room" })?.description
    ?? (kind === "npc" ? modulePackage.npcs : modulePackage.locations).find((item) => item.id === entityId)?.playerDescription ?? "");
  const publicEntityText = (kind: "npc" | "location", entity: ModuleNpcV1 | ModuleLocationV1) => {
    const written = publicationDrafts.values[scenePublicationKey(selectedScene?.id ?? "", kind, entity.id)];
    if (written !== undefined) return written;
    const versions = entriesFor(kind, entity.id);
    if (versions.length) return versions.length === 1 ? versions[0]!.text : "";
    const published = findModuleEntityV2(world, modulePackage, entity.id, kind, { kind: "room" });
    const roomScene = selectedScene ? findModuleEntityV2(world, modulePackage, selectedScene.id, "scene", { kind: "room" }) : undefined;
    const oldScenes = published?.data.presentedInSceneEntityIds;
    const belongsToOnlyThisScene = !published?.data.publicDescriptionSceneEntityId && Array.isArray(oldScenes) && oldScenes.length === 1 && oldScenes[0] === roomScene?.entityId;
    return roomScene && published && (published.data.publicDescriptionSceneEntityId === roomScene.entityId || belongsToOnlyThisScene) ? published.description : "";
  };
  const publicEntityName = (kind: "npc" | "location", entity: ModuleNpcV1 | ModuleLocationV1) => {
    const written = publicationDrafts.values[scenePublicationNameKey(selectedScene?.id ?? "", kind, entity.id)];
    if (written !== undefined) return written;
    const versions = entriesFor(kind, entity.id);
    const text = publicEntityText(kind, entity).trim();
    const matching = versions.filter((entry) => entry.text.trim() === text);
    const names = new Set((matching.length ? matching : versions).map((entry) => entry.name));
    if (versions.length) return names.size === 1 ? [...names][0] ?? "" : "";
    return findModuleEntityV2(world, modulePackage, entity.id, kind, { kind: "room" })?.name ?? entity.name;
  };
  const updatePublicEntity = (kind: "npc" | "location", entityId: string, text: string, name?: string) => {
    publicationDrafts.setText(scenePublicationKey(selectedScene?.id ?? "", kind, entityId), text);
    if (name !== undefined) publicationDrafts.setText(scenePublicationNameKey(selectedScene?.id ?? "", kind, entityId), name);
    setPresentationPreview(false);
  };
  const publishedScene = selectedScene
    ? findModuleEntityV2(world, modulePackage, selectedScene.id, "scene", { kind: "room" })
    : undefined;
  const isPresentedSceneActive = publishedScene !== undefined
    && world.activeSceneEntityId === publishedScene.entityId;
  const activePublishedScene = isPresentedSceneActive ? publishedScene : undefined;
  const openingDraft = publicationDrafts.values[sceneOpeningDraftKey(selectedScene?.id ?? "")]
    ?? publicText(publishedScene?.description ?? selectedScene?.playerDescription ?? preparedScene?.openingDraft ?? "");
  const publicOpening = publicText(openingDraft);
  const openingUnchanged = isPresentedSceneActive && publishedScene.name === selectedScene?.name
    && publishedScene.description === publicOpening.trim();

  useEffect(() => {
    if (activeModuleSceneId) {
      setSelectedSceneId(activeModuleSceneId);
      return;
    }
    setSelectedSceneId((current) => modulePackage.scenes.some(({ id }) => id === current)
      ? current
      : modulePackage.scenes[0]?.id ?? "");
  }, [activeModuleSceneId, modulePackage.moduleId, modulePackage.revision, moduleSceneIds]);

  useEffect(() => {
    setPresentationSelection([]);
    setPresentationPreview(false);
  }, [selectedScene?.id, modulePackage.moduleId, modulePackage.revision]);

  const run = async (operation: () => Promise<void>) => {
    if (operationRef.current || busy || readOnly) return;
    operationRef.current = true;
    setBusy(true);
    onError?.(undefined);
    try {
      await operation();
    } catch (error) {
      onError?.(friendlyInvestigationError(error));
    } finally {
      operationRef.current = false;
      setBusy(false);
    }
  };

  const sceneItem = selectedScene
    ? entries.find(({ scene }) => sourceRefId(scene, modulePackage) === selectedScene.id)?.sceneItem
    : undefined;
  // 编辑时保留输入中的空格和换行。公开预览与提交共用清理后的值。
  const presentationFields = (kind: "location" | "npc", item: ModuleLocationV1 | ModuleNpcV1) => {
    const sceneId = selectedScene?.id ?? "";
    const publicName = publicText(publicEntityName(kind, item));
    const playerDescription = publicText(publicEntityText(kind, item));
    return {
      name: publicText(item.name), publicName, playerDescription,
      draftName: publicationDrafts.values[scenePublicationNameKey(sceneId, kind, item.id)] ?? publicName,
      draftText: publicationDrafts.values[scenePublicationKey(sceneId, kind, item.id)] ?? playerDescription,
    };
  };
  const relatedLocations = selectedScene
    ? selectedScene.locationIds.flatMap((id) => modulePackage.locations.find((item) => item.id === id) ?? []).map(item => ({ ...item, ...presentationFields("location", item) }))
    : [];
  const relatedNpcs = selectedScene
    ? selectedScene.npcIds.flatMap((id) => modulePackage.npcs.find((item) => item.id === id) ?? []).map(item => ({ ...item, ...presentationFields("npc", item) }))
    : [];
  const relatedClues = selectedScene
    ? selectedScene.clueIds.flatMap((id) => clues.find((item) => item.id === id) ?? [])
    : [];
  const relatedClueIds = new Set(relatedClues.map(({ id }) => id));
  const otherClues = clues.filter(({ id }) => !relatedClueIds.has(id));
  const normalizedClueQuery = clueQuery.trim().toLocaleLowerCase();
  const matchingClues = normalizedClueQuery
    ? clues.filter((clue) => moduleClueSearchText(clue).includes(normalizedClueQuery))
    : [];
  const relatedChecks = selectedScene
    ? selectedScene.suggestedCheckIds.flatMap((id) => modulePackage.suggestedChecks.find((item) => item.id === id) ?? [])
    : [];
  const presentationOptions = [
    ...relatedLocations.map((item) => ({ id: `location:${item.id}`, label: item.name, name: item.publicName, text: item.playerDescription ?? "", publish: (sceneId: string) => publishModuleLocationV2(session, modulePackage, { ...item, name: item.publicName }, sceneId) })),
    ...relatedNpcs.map((item) => ({ id: `npc:${item.id}`, label: item.name, name: item.publicName, text: item.playerDescription ?? "", publish: (sceneId: string) => publishModuleNpcV2(session, modulePackage, { ...item, name: item.publicName }, sceneId) })),
    ...relatedClues.map((item) => ({ id: `clue:${item.id}`, label: item.name, name: item.name, text: item.revealText, publish: (_sceneId: string) => publishModuleClueV2(session, modulePackage, item) })),
  ];
  const selectedPresentation = presentationOptions.filter((item) => presentationSelection.includes(item.id) && item.name.trim() && item.text.trim());
  // The keeper guide gives the workbench its sense of PATH: which step this
  // scene is, what must happen here, and where the trail goes next — the
  // difference between a parts list and something a first-time keeper can run.
  const keeperGuide = modulePackage.keeperGuide;
  const guideSteps = keeperGuide?.clueTrail ?? [];
  const guideStepIndex = selectedScene
    ? guideSteps.findIndex((step) => step.sceneId === selectedScene.id)
    : -1;
  const guideStep = guideStepIndex >= 0 ? guideSteps[guideStepIndex] : undefined;
  const nextGuideStep = guideStepIndex >= 0
    ? guideSteps.slice(guideStepIndex + 1).find((step) =>
      step.sceneId !== undefined && modulePackage.scenes.some((scene) => scene.id === step.sceneId))
    : undefined;
  const nextGuideScene = nextGuideStep
    ? modulePackage.scenes.find((scene) => scene.id === nextGuideStep.sceneId)
    : undefined;
  const isLastGuideStep = guideStepIndex >= 0 && guideStepIndex === guideSteps.length - 1;
  // This component receives the complete local module package, including
  // Keeper-only notes. RoomView only mounts it for the host; keep the same
  // boundary here as defence in depth so a future caller cannot expose those
  // notes by accidentally reusing the workbench in a player view.
  if (!sessionCanUseHumanKeeperWorkbench(session, world)) return null;

  return (
    <Panel id="keeper-scene-workbench" className="mb-4 grid gap-3 p-4" aria-label="推进当前场景">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2"><BookOpen className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">推进当前场景</h2></div>
          <p className="mt-1 text-[11px] text-zinc-500">《{display(modulePackage.metadata.title)}》已在本机打开；私密内容不会自动发给玩家。</p>
        </div>
        <span className="rounded bg-amber-950 px-2 py-1 text-[10px] text-amber-300">仅 KP</span>
      </div>
      <details>
        <summary className="cursor-pointer text-sm text-brass">查询模组关联</summary>
        <ModuleAssociationExplorer {...sourceReaderOptions} key={modulePackage.moduleId + ":" + modulePackage.revision} modulePackage={modulePackage} />
      </details>

      <KeeperSceneReconstructionV2 modulePackage={modulePackage} world={world} session={session} selectedSourceId={selectedScene?.id} readOnly={readOnly} />

      <p className="rounded border border-zinc-800 bg-zinc-950 p-2 text-[11px] leading-4 text-zinc-500">
        先向玩家呈现当前情境，再根据行动公开地点、NPC 与线索。地图只是可选的视觉辅助；拖入地图只会建立不含剧情正文的标记。
      </p>
      {publicationDrafts.error && <p role="alert" className="text-xs text-amber-200">{publicationDrafts.error}</p>}
      {scenePublications.error && <p role="alert" className="text-xs text-amber-200">{scenePublications.error}</p>}

      {pendingSceneEntries.length > 0 && <section role="status" aria-label="调查员进入了另一个场景" className="grid gap-3 rounded-lg border border-amber-700/50 bg-amber-950/20 p-3">
        <div>
          <p className="text-sm font-semibold text-amber-100">地图上出现了需要 KP 回应的移动</p>
          <p className="mt-1 text-xs leading-5 text-zinc-400">移动棋子不会自动公开模组内容。若多人进入不同区域，请逐项查看，再决定玩家现在看见什么。</p>
        </div>
        <div className="grid gap-2">
          {pendingSceneEntries.map(({ entry, sourceId }) => <div key={entry.sceneItem.itemId} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-black/20 px-3 py-2">
            <p className="text-xs text-zinc-300"><b>{entry.characters.map(({ entity }) => entity.name).join("、")}</b>进入了“{display(entry.scene.name)}”</p>
            <Button className="h-8 px-2 text-xs" variant="secondary" onClick={() => setSelectedSceneId(sourceId)}>
              查看并准备呈现：{display(entry.scene.name)}
            </Button>
          </div>)}
        </div>
      </section>}

      <div className="grid max-h-48 gap-1 overflow-y-auto">
        {modulePackage.scenes.map((scene) => {
          const placed = entries.some(({ scene: entity }) => sourceRefId(entity, modulePackage) === scene.id);
          const roomScene = findModuleEntityV2(world, modulePackage, scene.id, "scene", { kind: "room" });
          const isCurrent = Boolean(roomScene && roomScene.entityId === world.activeSceneEntityId);
          return <button
            key={scene.id}
            type="button"
            draggable={!readOnly && Boolean(board)}
            aria-label={`模组场景：${display(scene.name)}`}
            aria-pressed={selectedScene?.id === scene.id}
            onClick={() => setSelectedSceneId(scene.id)}
            onDragStart={(event) => beginSceneDrag(event, modulePackage, scene)}
            className={`flex items-center gap-2 rounded border px-2 py-2 text-left text-xs ${selectedScene?.id === scene.id ? "border-brass/60 bg-brass/10" : "border-zinc-800 bg-zinc-950"}`}
          >
            <MapPin className="h-3.5 w-3.5 shrink-0 text-brass" />
            <span className="min-w-0 flex-1 truncate">{display(scene.name)}</span>
            <span className={isCurrent || placed ? "text-emerald-300" : "text-zinc-600"}>{isCurrent ? "当前情境" : placed ? "已放到画面" : board ? "可拖到画面" : "未使用画面"}</span>
          </button>;
        })}
      </div>

      <section className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/35 p-3" aria-label="模组线索速查">
        <div>
          <h3 className="text-xs font-semibold text-zinc-200">全部模组线索</h3>
          <p className="mt-1 text-[11px] leading-4 text-zinc-500">
            调查方向改变或玩家卡住时，可以从整个模组寻找线索。当前场景之外的内容会标为“跨场景”，并在公开前再次请你确认。
          </p>
        </div>
        <Input
          aria-label="搜索全部模组线索"
          value={clueQuery}
          maxLength={120}
          onChange={(event) => setClueQuery(event.target.value)}
          placeholder="按线索名称或内容搜索……"
        />
        {normalizedClueQuery
          ? <div className="grid gap-1" aria-label="模组线索搜索结果">
            {matchingClues.map((clue) => <ModuleCluePublicationRow
              {...sourceReaderOptions}
              key={clue.id}
              clue={clue}
              modulePackage={modulePackage}
              world={world}
              disabled={busy || readOnly}
              crossScene={Boolean(selectedScene) && !relatedClueIds.has(clue.id)}
              sceneGuardAction={relatedClueIds.has(clue.id) ? !publishedScene ? "先呈现这个场景" : !isPresentedSceneActive ? "先切换到此场景" : undefined : undefined}
              currentSceneName={selectedScene ? display(selectedScene.name) : undefined}
              onPublish={() => void run(async () => { await publishModuleClueV2(session, modulePackage, clue); })}
            />)}
            {matchingClues.length === 0 && <p role="status" className="rounded border border-dashed border-zinc-800 p-3 text-[11px] leading-4 text-zinc-500">
              {`没有找到与“${clueQuery.trim()}”相符的线索。换个名称或关键词试试。`}
            </p>}
          </div>
          : selectedScene
            ? otherClues.length > 0
              ? <details className="rounded border border-zinc-800 bg-zinc-950/50">
                <summary className="cursor-pointer px-3 py-2 text-xs text-zinc-300 hover:text-zinc-100">浏览其他模组线索（{otherClues.length}）</summary>
                <div className="grid gap-1 border-t border-zinc-800 p-2">
                  {otherClues.map((clue) => <ModuleCluePublicationRow
                    {...sourceReaderOptions}
                    key={clue.id}
                    clue={clue}
                    modulePackage={modulePackage}
                    world={world}
                    disabled={busy || readOnly}
                    crossScene
                    currentSceneName={display(selectedScene.name)}
                    onPublish={() => void run(async () => { await publishModuleClueV2(session, modulePackage, clue); })}
                  />)}
                </div>
              </details>
              : <p className="text-[11px] leading-4 text-zinc-600">当前场景已经包含模组中的全部线索。</p>
            : clues.length > 0
              ? <div className="grid gap-1">
                {clues.map((clue) => <ModuleCluePublicationRow
            {...sourceReaderOptions}
                  key={clue.id}
                  clue={clue}
                  modulePackage={modulePackage}
                  world={world}
                  disabled={busy || readOnly}
                  onPublish={() => void run(async () => { await publishModuleClueV2(session, modulePackage, clue); })}
                />)}
              </div>
              : <p className="rounded border border-dashed border-zinc-800 p-3 text-[11px] leading-4 text-zinc-500">这个模组还没有可公开的线索。可以继续用聊天推进，或回到模组库补充玩家可见正文。</p>}
      </section>

      {selectedScene && <div className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/45 p-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-200">{display(selectedScene.name)}</h3>
          <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-amber-100/70">{display(selectedScene.synopsis) || display(selectedScene.description) || "无场景摘要"}</p>
          {selectedScene.keeperNotes && <p className="mt-2 whitespace-pre-wrap rounded bg-amber-950/25 p-2 text-[11px] leading-4 text-amber-200/75">{display(selectedScene.keeperNotes)}</p>}
        </div>
        {preparedScene && <section aria-label="这一幕的主持参考" className="grid gap-3">
          <GuideNote {...sourceReaderOptions} note={preparedScene.purpose} modulePackage={modulePackage} />
          <details><summary className="cursor-pointer text-sm text-brass">玩家可能怎么查</summary><div className="mt-2 grid gap-3">{preparedScene.actions.map((action, index) => <section key={index}><p className="mb-2 text-sm text-zinc-300">玩家：{display(action.intent)}</p><GuideNote {...sourceReaderOptions} note={action.response} modulePackage={modulePackage} /></section>)}</div></details>
          <details><summary className="cursor-pointer text-sm text-brass">调查去向与卡关建议</summary><div className="mt-2 grid gap-3">{[...preparedScene.exits, ...preparedScene.pitfalls].map((note, index) => <GuideNote {...sourceReaderOptions} key={index} note={note} modulePackage={modulePackage} />)}</div></details>
        </section>}
        {guideStep && keeperGuide && !preparedScene && <section aria-label="运行指引：本步怎么跑" className="grid gap-2 rounded-lg border border-brass/40 bg-zinc-950/55 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-brass">运行指引 · 第 {guideStepIndex + 1}/{guideSteps.length} 步：{display(guideStep.title)}</h3>
            {nextGuideScene && <Button className="h-7 px-2 text-[11px]" variant="secondary" disabled={busy} onClick={() => setSelectedSceneId(nextGuideScene.id)}>准备下一场：{display(nextGuideScene.name)}</Button>}
          </div>
          {guideStep.goal && <p className="text-xs leading-5 text-zinc-300"><span className="font-semibold text-zinc-200">这一步要达成：</span>{display(guideStep.goal)}</p>}
          {guideStep.leadIn && <p className="text-xs leading-5 text-zinc-500"><span className="font-semibold text-zinc-400">玩家怎么到这里：</span>{display(guideStep.leadIn)}</p>}
          {guideStep.keyClues.length > 0 && <ul className="grid gap-1" aria-label="本步关键线索">
            {guideStep.keyClues.map((keyClue, index) => {
              const artifact = keyClue.clueId ? findModuleClueArtifactV2(world, modulePackage, keyClue.clueId) : undefined;
              const published = Boolean(artifact && !artifact.archived);
              return <li key={index} className="rounded bg-black/25 p-1.5 text-[11px] leading-4">
                {keyClue.clueId && <span className={published ? "mr-1 font-semibold text-emerald-300" : "mr-1 font-semibold text-amber-300"}>{published ? "✓ 已公开" : "○ 待公开"}</span>}
                <span className="text-zinc-300">{display(keyClue.summary)}</span>
                {keyClue.pointsTo && <span className="text-zinc-500"> → {display(keyClue.pointsTo)}</span>}
              </li>;
            })}
          </ul>}
          {guideStep.ifStuck && <p className="rounded bg-amber-950/25 p-2 text-[11px] leading-4 text-amber-200/85"><span className="font-semibold">卡关补救：</span>{display(guideStep.ifStuck)}</p>}
          {isLastGuideStep && keeperGuide.endings.length > 0 && <p className="text-[11px] leading-4 text-zinc-500">已是线索链最后一步 · 可选结局：{keeperGuide.endings.map((ending) => display(ending.title)).join(" / ")}（详见侧栏「运行指引」）</p>}
        </section>}
        <section className="grid gap-2 rounded-lg border border-brass/30 bg-brass/5 p-3" aria-label="向玩家呈现场景">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">玩家现在看见什么？</h3>
              <p className="mt-1 text-xs leading-5 text-zinc-400">直接填写并点下方按钮即可把这一幕呈现给全桌（无需先做 AI 整理）。</p>
            </div>
            {(selectedScene.playerDescription || selectedScene.synopsis || selectedScene.description) && (
              <Button
                type="button"
                variant="ghost"
                className="h-7 px-2 text-xs text-brass"
                disabled={readOnly || busy || !publicationDrafts.ready}
                onClick={() => {
                  const seed = selectedScene.playerDescription || selectedScene.synopsis || selectedScene.description || "";
                  publicationDrafts.setText(sceneOpeningDraftKey(selectedScene.id), publicText(seed));
                  setPresentationPreview(false);
                }}
              >
                填入本幕文本到草稿
              </Button>
            )}
          </div>
          <Textarea
            aria-label="玩家可见的开场描述"
            value={openingDraft}
            maxLength={8_000}
            disabled={readOnly || busy || !publicationDrafts.ready}
            onChange={(event) => {
              publicationDrafts.setText(sceneOpeningDraftKey(selectedScene.id), event.target.value);
              setPresentationPreview(false);
            }}
            placeholder="例如：雨水顺着剧院后门的铁皮棚流下。门缝里透出一线暖黄灯光，唱针摩擦声断断续续……"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={busy || readOnly || !publicationDrafts.ready || !publicOpening.trim() || openingUnchanged} onClick={() => void run(async () => {
              await presentModuleSceneV2(session, modulePackage, selectedScene, publicOpening);
            })}>
              <Eye className="mr-2 h-4 w-4" />
              {openingUnchanged ? "已呈现，修改后可更新" : isPresentedSceneActive ? "更新当前情境" : "向所有人呈现这个场景"}
            </Button>
            {isPresentedSceneActive && <span className="text-xs text-emerald-300">玩家正在经历这里</span>}
          </div>
          <p className="text-[11px] text-zinc-500">开场草稿自动保存在本机，切换场景后仍会保留；点击呈现才会发给玩家。</p>
          <details className="mt-1 border-t border-brass/20 pt-2">
            <summary className="cursor-pointer text-xs text-brass">准备一起登场的内容</summary>
            <p className="my-2 text-xs text-zinc-400">只勾选此刻已经可见的地点、人物和线索。人物和地点的介绍可在下方直接填写。</p>
            {presentationOptions.map((item) => <div key={item.id}><label className="my-1 flex items-center gap-2 text-xs"><input type="checkbox" disabled={busy || readOnly || !item.name.trim() || !item.text.trim()} checked={presentationSelection.includes(item.id)} onChange={(event) => {
              setPresentationSelection((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id));
              setPresentationPreview(false);
            }} />{item.name || item.label}{!item.text.trim() ? "（缺少公开正文）" : !item.name.trim() ? "（缺少玩家可见称呼）" : ""}</label>{item.id.startsWith("clue:") ? <div className="mb-2 ml-5"><ClueDiscoveryGuidance {...sourceReaderOptions} modulePackage={modulePackage} clueId={item.id.slice(5)} publicText={item.text} compact /></div> : <div className="mb-2 ml-5"><SceneEntityGuidance {...sourceReaderOptions} compact name={item.label} entries={item.id.startsWith("npc:") ? entriesFor("npc", item.id.slice(4)) : entriesFor("location", item.id.slice(9))} text={item.text} modulePackage={modulePackage} /></div>}</div>)}
            <Button variant="secondary" className="mt-2" disabled={busy || readOnly || !publicationDrafts.ready || !publicOpening.trim() || !selectedPresentation.length} onClick={() => setPresentationPreview(true)}>预览一起登场</Button>
          </details>
          {presentationPreview && <section aria-label="成组呈现公开预览" className="grid gap-2 rounded border border-brass/50 p-3">
            <p className="text-xs text-brass">以下标题和正文将向所有玩家公开</p>
            <article><b>{selectedScene.name}</b><p className="whitespace-pre-wrap text-xs">{publicOpening}</p></article>
            {selectedPresentation.map((item) => <article key={item.id}><b className="text-sm">{item.name}</b><p className="whitespace-pre-wrap text-xs">{item.text}</p></article>)}
            <Button disabled={busy || readOnly || !publicationDrafts.ready || !publicOpening.trim()} onClick={() => void run(async () => {
              const scene = await presentModuleSceneV2(session, modulePackage, selectedScene, publicOpening);
              for (const item of selectedPresentation) {
                try { await item.publish(scene.entityId); }
                catch { throw new Error(`场景及此前完成的内容已公开；“${item.name}”未完成，请检查登场状态后重试。`); }
              }
              setPresentationPreview(false);
              setPresentationSelection([]);
            })}>确认呈现场景与 {selectedPresentation.length} 项内容</Button>
            <Button variant="ghost" onClick={() => setPresentationPreview(false)}>返回选择</Button>
          </section>}
        </section>
        {(relatedLocations.length > 0 || relatedNpcs.length > 0) && <details open={Boolean(scenePublications.runningSceneId)} className="rounded border border-zinc-800 p-3">
          <summary className="cursor-pointer text-xs font-medium text-zinc-400">可选：AI 整理本幕人物与地点介绍（不整理也能直接呈现场景）</summary>
          <section aria-label="整理本幕登场介绍" className="mt-2 grid gap-2">
            <p className="text-xs leading-5 text-zinc-400">按这一幕让 AI 区分现在可说的内容、需满足的条件与后续剧情；手写草稿会保留。</p>
            <div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={busy || readOnly || !publicationDrafts.ready || Boolean(scenePublications.runningSceneId)} onClick={() => void scenePublications.generate(selectedScene.id)}>{scenePublications.runningSceneId ? "正在整理登场条件与介绍…" : phaseEntries.length ? "重新整理本幕人物与地点介绍" : "整理本幕人物与地点介绍"}</Button>{scenePublications.runningSceneId && <Button variant="ghost" onClick={scenePublications.stop}>停止整理</Button>}</div>
            {scenePublications.runningSceneId && <p role="status" className="text-xs text-brass">整理的是《{modulePackage.scenes.find((scene) => scene.id === scenePublications.runningSceneId)?.name}》；完成后只保存到本机，不会自动公开（超过 90 秒会自动停止）。</p>}
          </section>
        </details>}
        {board && !sceneItem && <Button disabled={busy || readOnly} variant="secondary" onClick={() => void run(async () => {
          await placeModuleSceneOnBoardV2(session, modulePackage, selectedScene, board.boardId, boardCenter(board));
        })}><PackagePlus className="mr-2 h-4 w-4" />放到当前地图中央</Button>}

        <WorkbenchGroup title="相关地点" empty="这个场景没有关联地点。">
          {relatedLocations.map((location) => {
            const roomLocation = findModuleEntityV2(world, modulePackage, location.id, "location", { kind: "room" });
            const alreadyPresented = Boolean(activePublishedScene && roomLocation && entityPresentedInSceneV2(roomLocation, activePublishedScene.entityId));
            const changed = roomLocation?.description !== location.playerDescription.trim() || roomLocation?.name !== location.publicName.trim();
            return <div key={location.id}><ModulePublicationRow
              label={location.name}
              keeperDetail={display(location.description) || "模组没有补充这个地点的 KP 参考。"}
              publicDetail={location.playerDescription || "未填写玩家可见描述"}
              publicNameEditor={{ value: location.draftName, disabled: busy || readOnly || !publicationDrafts.ready, onChange: (name) => { publicationDrafts.setText(scenePublicationNameKey(selectedScene.id, "location", location.id), name); setPresentationPreview(false); } }}
              publicEditor={{ value: location.draftText, disabled: busy || readOnly || !publicationDrafts.ready, onChange: (text) => updatePublicEntity("location", location.id, text) }}
              status={alreadyPresented ? "玩家已看见" : "尚未公开"}
              disabled={busy || readOnly || !location.publicName.trim() || !location.playerDescription?.trim() || !activePublishedScene || (alreadyPresented && !changed)}
              action={alreadyPresented ? changed ? "更新玩家可见介绍" : "已在当前情境公开" : !publishedScene ? "先呈现这个场景" : !isPresentedSceneActive ? "先切换到此场景" : "让地点在当前情境登场"}
              onClick={() => void run(async () => {
                if (!activePublishedScene) throw new Error("请先把这个场景呈现为当前情境，再公开相关地点");
                await publishModuleLocationV2(session, modulePackage, { ...location, name: location.publicName }, activePublishedScene.entityId);
              })}
            /><SceneEntityGuidance {...sourceReaderOptions} name={location.name} entries={entriesFor("location", location.id)} text={location.playerDescription} legacyText={legacyEntityText("location", location.id)} modulePackage={modulePackage} disabled={busy || readOnly || !publicationDrafts.ready} onChoose={(text, name) => updatePublicEntity("location", location.id, text, name)} /></div>;
          })}
        </WorkbenchGroup>

        <WorkbenchGroup title="相关 NPC" empty="这个场景没有关联 NPC。">
          {relatedNpcs.map((npc, index) => {
            const roomNpc = findModuleEntityV2(world, modulePackage, npc.id, "npc", { kind: "room" });
            const alreadyPresented = Boolean(activePublishedScene && roomNpc && entityPresentedInSceneV2(roomNpc, activePublishedScene.entityId));
            const changed = roomNpc?.description !== npc.playerDescription.trim() || roomNpc?.name !== npc.publicName.trim();
            const representationCount = board && roomNpc
              ? board.items.filter((item) => item.reference.kind === "entity" && item.reference.entityId === roomNpc.entityId).length
              : 0;
            return <div key={npc.id} className="grid gap-1">
              <ModulePublicationRow
                label={npc.name}
                keeperDetail={display(npcKeeperReference(npc))}
                publicDetail={npc.playerDescription || "未填写玩家可见摘要"}
                publicNameEditor={{ value: npc.draftName, disabled: busy || readOnly || !publicationDrafts.ready, onChange: (name) => { publicationDrafts.setText(scenePublicationNameKey(selectedScene.id, "npc", npc.id), name); setPresentationPreview(false); } }}
                publicEditor={{ value: npc.draftText, disabled: busy || readOnly || !publicationDrafts.ready, onChange: (text) => updatePublicEntity("npc", npc.id, text) }}
                status={alreadyPresented ? "玩家已看见" : "尚未公开"}
                disabled={busy || readOnly || !npc.publicName.trim() || !npc.playerDescription?.trim() || !activePublishedScene || (alreadyPresented && !changed)}
                action={alreadyPresented ? changed ? "更新玩家可见介绍" : "已在当前情境公开" : !publishedScene ? "先呈现这个场景" : !isPresentedSceneActive ? "先切换到此场景" : "让 NPC 在当前情境登场"}
                onClick={() => void run(async () => {
                  if (!activePublishedScene) throw new Error("请先把这个场景呈现为当前情境，再让相关人物登场");
                  await publishModuleNpcV2(session, modulePackage, { ...npc, name: npc.publicName }, activePublishedScene.entityId);
                })}
              />
              <SceneEntityGuidance {...sourceReaderOptions} name={npc.name} entries={entriesFor("npc", npc.id)} text={npc.playerDescription} legacyText={legacyEntityText("npc", npc.id)} modulePackage={modulePackage} disabled={busy || readOnly || !publicationDrafts.ready} onChoose={(text, name) => updatePublicEntity("npc", npc.id, text, name)} />
              {alreadyPresented && board && roomNpc && <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed border-zinc-800 px-2 py-1.5 text-[11px] text-zinc-500">
                <span>{representationCount > 0 ? `当前画面已有 ${representationCount} 个表现棋子` : "人物已公开，但还没有放到画面上"}</span>
                <Button className="h-8 px-2 text-[11px]" variant="ghost" disabled={busy || readOnly} onClick={() => void run(async () => {
                  const origin = sceneItem?.position ?? boardCenter(board);
                  await placeEntityOnBoardV2(session, board.boardId, roomNpc, {
                    x: origin.x + 150 + (index + representationCount) * 45,
                    y: origin.y + 120 + (index + representationCount) * 35,
                  }, false, true);
                })}>{representationCount > 0 ? "再放一个 NPC 棋子" : "放一个 NPC 棋子到当前画面"}</Button>
              </div>}
            </div>;
          })}
        </WorkbenchGroup>

        <WorkbenchGroup title="建议检定" empty="这个场景没有建议检定。">
          {relatedChecks.map((check) => <div key={check.id} aria-label={`检定参考：${display(check.skill)}`} className="rounded border border-zinc-800 bg-zinc-950 p-2 text-xs">
            <b>{display(check.skill)} · {difficultyLabel(check.difficulty)}</b>
            {onPrepareCheck && <Button variant="secondary" className="ml-2 h-7 text-xs" disabled={readOnly} onClick={() => onPrepareCheck({ skill: check.skill, difficulty: check.difficulty })}>选择调查员发起</Button>}
            <p className="mt-1 text-zinc-500">{display(check.purpose) || "等玩家提交行动后，在现场直接裁定。"}</p>
            {(check.onSuccess || check.onFailure) && <div className="mt-2 grid gap-1 border-t border-zinc-800 pt-2 text-[11px] leading-4">
              <p className="text-emerald-300/80"><span className="font-semibold">成功：</span>{display(check.onSuccess) || "按现场情况推进。"}</p>
              <p className="text-amber-300/80"><span className="font-semibold">失败：</span>{display(check.onFailure) || "说明代价，并让调查继续。"}</p>
            </div>}
          </div>)}
        </WorkbenchGroup>

        <WorkbenchGroup title="与当前场景相关的线索" empty="这个场景没有预设关联线索；你仍可从下方搜索整个模组。">
          {relatedClues.map((clue) => <ModuleCluePublicationRow
            {...sourceReaderOptions}
            key={clue.id}
            clue={clue}
            modulePackage={modulePackage}
            world={world}
            disabled={busy || readOnly}
            sceneGuardAction={!publishedScene ? "先呈现这个场景" : !isPresentedSceneActive ? "先切换到此场景" : undefined}
            onPublish={() => void run(async () => { await publishModuleClueV2(session, modulePackage, clue); })}
          />)}
        </WorkbenchGroup>
      </div>}



      {entries.length > 0 && <div className="grid gap-1 rounded-lg border border-emerald-900/40 bg-emerald-950/10 p-3">
        <h3 className="text-xs font-semibold text-emerald-200">谁进入了场景区域</h3>
        {entries.map((entry) => <p key={entry.sceneItem.itemId} className="text-[11px] text-zinc-400">
          {display(entry.scene.name)}：{entry.characters.length > 0 ? entry.characters.map(({ entity }) => entity.name).join("、") : "暂无调查员进入"}
        </p>)}
      </div>}

      {board && tableCharacters(world).length > 0 && <WorkbenchGroup title="调查员棋子" empty="房间中还没有角色卡。">
        {tableCharacters(world).map((character, index) => {
          const entity = findCharacterEntity(world, character.id);
          const placed = entity && board.items.some((item) => item.reference.kind === "entity" && item.reference.entityId === entity.entityId);
          return <ModulePublicationRow
            key={character.id}
            label={character.name}
            detail={`${character.playerName} · ${character.occupation || "调查员"}`}
            disabled={busy || readOnly || Boolean(placed)}
            action={placed ? "已在画面" : "放置角色棋子"}
            onClick={() => void run(async () => {
              const nextEntity = await ensureCharacterEntityV2(session, character);
              await placeEntityOnBoardV2(session, board.boardId, nextEntity, {
                x: 120 + index * 120,
                y: Math.max(100, board.logicalSize.height - 130),
              });
            })}
          />;
        })}
      </WorkbenchGroup>}
    </Panel>
  );
}

export function CheckNegotiationV2({
  world,
  session,
  readOnly = false,
  waitingForKeeperOutcome = false,
  onError,
}: {
  readonly world: RoomWorldStateV2;
  readonly session?: RoomSessionV2;
  readonly readOnly?: boolean;
  /** The player's latest completed roll still needs a narrated consequence from KP. */
  readonly waitingForKeeperOutcome?: boolean;
  readonly onError?: (message?: string) => void;
}) {
  const ownCharacters = session
    ? tableCharacters(world).filter(({ ownerPeerId }) => ownerPeerId === session.localSeat.seatId)
    : [];
  const [characterId, setCharacterId] = useState(ownCharacters[0]?.id ?? "");
  const character = ownCharacters.find(({ id }) => id === characterId) ?? ownCharacters[0];
  const checkOptions = character ? characterCheckOptions(character) : [];
  const [checkOptionId, setCheckOptionId] = useState("");
  const selectedCheck = checkOptions.find(({ id }) => id === checkOptionId);
  const [goal, setGoal] = useState("");
  const [approach, setApproach] = useState("");
  const [pushReason, setPushReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (character && character.id !== characterId) setCharacterId(character.id);
  }, [character, characterId]);

  useEffect(() => {
    if (checkOptionId && !selectedCheck) setCheckOptionId("");
  }, [checkOptionId, selectedCheck]);

  const run = async (operation: () => Promise<unknown>) => {
    if (!session || busy || readOnly) return;
    setBusy(true);
    onError?.(undefined);
    try { await operation(); }
    catch (error) { onError?.(friendlyInvestigationError(error)); }
    finally { setBusy(false); }
  };

  // For a non-host, session.rollDice resolves as soon as the command reaches
  // the transport — long before the host's dice.result comes back. A busy flag
  // cleared in `finally` would therefore re-enable the roll button within
  // microseconds, and a second click on a laggy relay produces a confusing
  // "someone just modified this" rejection. Instead the in-flight request ID
  // is held (via a ref, so a same-tick double click cannot slip past React's
  // batched state) until the world state shows the roll resolved or closed,
  // the submit fails locally, or a grace window elapses (a genuinely lost
  // command should become retryable).
  const [rollingRequestId, setRollingRequestId] = useState<string>();
  const rollingRef = useRef<string>();
  const clearRolling = (requestId: string) => {
    if (rollingRef.current !== requestId) return;
    rollingRef.current = undefined;
    setRollingRequestId((current) => (current === requestId ? undefined : current));
  };
  const beginAuthorizedRoll = (
    requestId: string,
    payload: Parameters<RoomSessionV2["rollDice"]>[0],
  ) => {
    if (!session || busy || readOnly || rollingRef.current !== undefined) return;
    rollingRef.current = requestId;
    setRollingRequestId(requestId);
    onError?.(undefined);
    void session.rollDice(payload).catch((error: unknown) => {
      onError?.(friendlyInvestigationError(error));
      clearRolling(requestId);
    });
  };
  useEffect(() => {
    if (rollingRequestId === undefined) return;
    const timer = globalThis.setTimeout(() => clearRolling(rollingRequestId), ROLL_SETTLE_GRACE_MS);
    return () => globalThis.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one grace window per in-flight roll
  }, [rollingRequestId]);
  useEffect(() => {
    if (rollingRequestId === undefined) return;
    if (
      world.checkAuthorizations.get(rollingRequestId)?.resolvedByEventId !== undefined
      || world.checkClosures.has(rollingRequestId)
    ) clearRolling(rollingRequestId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to world updates settling the roll
  }, [rollingRequestId, world]);

  const pending = [...world.checkRequests.values()].filter(({ requestId }) => !world.checkAuthorizations.has(requestId) && !world.checkClosures.has(requestId));
  const ownPending = pending.filter(({ requesterSeatId }) => requesterSeatId === session?.localSeat.seatId);
  const ready = [...world.checkAuthorizations.values()].filter(({ requestId, requesterSeatId, resolvedByEventId }) =>
    requesterSeatId === session?.localSeat.seatId
      && resolvedByEventId === undefined
      && !world.checkClosures.has(requestId),
  );
  const latestOwnCompletedAuthorization = [...world.checkAuthorizations.values()].filter(({ requestId, requesterSeatId, resolvedByEventId }) =>
    requesterSeatId === session?.localSeat.seatId
      && resolvedByEventId !== undefined
      && !world.checkClosures.has(requestId),
  ).at(-1);
  const latestOwnCompletedRequest = latestOwnCompletedAuthorization
    ? world.checkRequests.get(latestOwnCompletedAuthorization.requestId)
    : undefined;
  const pushCandidate = latestOwnCompletedAuthorization?.resolvedSuccess === false
    && latestOwnCompletedRequest !== undefined
    && latestOwnCompletedRequest.pushOfRequestId === undefined
    && world.checkOutcomes.has(latestOwnCompletedRequest.requestId)
    && !hasLiveOrConsumedPushV2(world, latestOwnCompletedRequest.requestId)
    ? latestOwnCompletedRequest
    : undefined;
  const readyPushCount = ready.filter(({ requestId }) => world.checkRequests.get(requestId)?.pushOfRequestId !== undefined).length;
  const pendingPushCount = pending.filter(({ pushOfRequestId }) => pushOfRequestId !== undefined).length;
  // Host view of every ruling still waiting for its dice. A mis-clicked
  // difficulty would otherwise be a dead end: the protocol forbids
  // re-authorizing, so the way out is an explicit cancellation.
  const authorizedAwaitingRoll = sessionCanKeep(session)
    ? [...world.checkAuthorizations.values()].filter(({ requestId, resolvedByEventId }) =>
        resolvedByEventId === undefined && !world.checkClosures.has(requestId))
    : [];

  useEffect(() => {
    setPushReason("");
  }, [pushCandidate?.requestId]);

  const isPlayerChoosingAction = Boolean(
    session
      && !sessionCanKeep(session)
      && ownPending.length === 0
      && ready.length === 0,
  );
  const heading = sessionCanKeep(session)
    ? pending.length > 0 ? pendingPushCount > 0 ? `需要说明强推代价 · ${pendingPushCount}` : `需要你裁定的行动 · ${pending.length}` : "等待调查员行动"
    : readyPushCount > 0 ? "先决定是否承担强推代价"
      : ready.length > 0 ? "KP 已允许你掷骰"
      : ownPending.length > 0 ? "行动已交给 KP"
        : waitingForKeeperOutcome ? "检定已完成，可以继续行动"
        : pushCandidate ? "第一次检定失败了"
        : "你想怎么做？";

  return <Panel className="mb-4 grid gap-3 border-brass/25 p-4" aria-label={sessionCanKeep(session) ? "KP 裁定行动" : "我的行动"}>
    <div className="flex items-center gap-2"><Dices className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">{heading}</h2></div>
    <p className="text-xs leading-5 text-zinc-500">{sessionCanKeep(session)
      ? pending.length > 0 ? pendingPushCount > 0 ? "调查员换了一种做法。批准强推前，先明确告诉对方这次再失败会发生什么；由调查员听完后决定是否承担。" : "先判断是否真的存在不确定性：可以直接给出结果，也可以决定一次检定。" : "调查员提交需要裁定的行动后，会在这里出现。"
      : readyPushCount > 0 ? "先读清 KP 说明的严重后果。只有你明确接受后才会掷骰；不接受也可以继续调查。"
        : ready.length > 0 ? "这次检定已经确定，只需掷一次；结果会由房主生成并让所有人看见。"
        : ownPending.length > 0 ? "KP 会决定直接给出结果，还是让你掷骰。等待时仍可在现场继续交谈。"
          : waitingForKeeperOutcome ? "骰子结果已经记录。若已通过语音或现场发言说明结果，可直接继续下一项行动；无需等待补写记录。强推仍需先明确失败结果和代价。"
          : pushCandidate ? "你可以说明一种真正不同的做法申请强推。KP 会先告诉你再次失败的严重后果，看到后仍可放弃。"
          : "交谈或查看眼前明显信息时，直接用下方现场发言；结果可能有风险或不确定时，在这里提交行动让 KP 裁定。"}</p>

    {!readOnly && session && !sessionCanKeep(session) && (isPlayerChoosingAction || ownPending.length > 0) && <div className="grid gap-2 rounded border border-zinc-800 bg-zinc-950/50 p-3">
      {isPlayerChoosingAction && pushCandidate && <section aria-label="失败后可以申请强推" className="grid gap-2 rounded-lg border border-amber-800/60 bg-amber-950/15 p-3">
        <div>
          <h3 className="text-sm font-semibold text-amber-100">要换一种做法再试一次吗？</h3>
          <p className="mt-1 text-xs leading-5 text-zinc-400">刚才的 {latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName} 检定没有成功。强推不是原样重掷，请说清这次换了什么做法。</p>
        </div>
        <Textarea aria-label="强推的新做法" value={pushReason} maxLength={1_000} onChange={(event) => setPushReason(event.target.value)} placeholder="例如：不再撬锁；我卸下铰链销，从门背面拨开锁舌。" />
        <Button disabled={busy || !pushReason.trim()} onClick={() => void run(async () => {
          await session.submitConfirmed({
            type: "check.requested",
            audience: pushCandidate.audience,
            payload: {
              requestId: crypto.randomUUID(),
              characterId: pushCandidate.characterId,
              characterName: pushCandidate.characterName,
              skillName: latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName,
              proposedTarget: latestOwnCompletedAuthorization?.target ?? pushCandidate.proposedTarget,
              goal: pushCandidate.goal ?? pushCandidate.reason,
              approach: pushReason.trim(),
              suggestedSkillName: latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName,
              reason: pushReason.trim(),
              pushOfRequestId: pushCandidate.requestId,
            },
          });
          setPushReason("");
        })}>换一种做法申请强推</Button>
      </section>}
      {isPlayerChoosingAction && (character ? <>
        {pushCandidate && <p className="pt-1 text-xs text-zinc-500">不想强推也没关系，可以直接在下面开始另一项行动。</p>}
        <Field label="想达到什么？" hint="先说目的，KP 才能判断是否需要检定。"><Input aria-label="行动目标" value={goal} maxLength={1_000} onChange={(event) => setGoal(event.target.value)} placeholder="例如：确认唱片机最近是否被人动过。" /></Field>
        <Field label="准备怎么做？"><Textarea aria-label="你想怎么做" value={approach} maxLength={1_000} onChange={(event) => setApproach(event.target.value)} placeholder="例如：我贴近唱片机，检查螺丝和外壳有没有新留下的拆卸痕迹。" /></Field>
        {ownCharacters.length > 1 && <Field label="由哪位调查员行动"><select aria-label="行动角色" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={character.id} onChange={(event) => {
          const nextCharacter = ownCharacters.find(({ id }) => id === event.target.value);
          setCharacterId(event.target.value);
          setCheckOptionId("");
        }}>{ownCharacters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
        <Field label="我猜可能用到（可不选）"><select aria-label="使用技能或属性" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={selectedCheck?.id ?? ""} onChange={(event) => setCheckOptionId(event.target.value)}><option value="">不确定，让 KP 决定</option>{checkOptions.map((option) => <option key={option.id} value={option.id}>{option.name} · {option.value}{characteristicBandSuffix(option.name, option.value)}</option>)}</select></Field>
        <p className="text-xs leading-5 text-zinc-500">技能只是建议；KP 会根据你的目标和做法，决定直接给出结果或采用哪项检定。</p>
        <Button disabled={busy || !goal.trim() || !approach.trim()} onClick={() => void run(async () => {
          const skillName = selectedCheck?.name.trim() ?? "";
          await session.submitConfirmed({
            type: "check.requested",
            audience: { kind: "room" },
            payload: {
              requestId: crypto.randomUUID(),
              characterId: character.id,
              characterName: character.name,
              skillName,
              ...(skillName && selectedCheck ? { proposedTarget: selectedCheck.value, suggestedSkillName: skillName } : {}),
              goal: goal.trim(),
              approach: approach.trim(),
              reason: approach.trim(),
            },
          });
          setGoal("");
          setApproach("");
          setCheckOptionId("");
        })}>提交行动，请 KP 裁定</Button>
      </> : <p className="text-xs text-amber-300">先保存并带入一名调查员，才能申请角色检定。</p>)}
      {ownPending.length > 0 && <section className="grid gap-2" aria-label="等待 KP 裁定的行动">{ownPending.map((request) => <article key={request.requestId} className="rounded bg-zinc-900/70 p-3">{request.pushOfRequestId && <span className="mb-2 inline-flex rounded bg-amber-950 px-2 py-1 text-[10px] font-semibold text-amber-200">强推申请</span>}<p className="text-[11px] font-semibold text-zinc-500">目标</p><p className="mt-1 text-xs leading-5 text-zinc-200">{request.goal ?? request.reason}</p><p className="mt-2 text-[11px] font-semibold text-zinc-500">做法</p><p className="mt-1 text-xs leading-5 text-zinc-300">{request.approach ?? request.reason}</p><p className="mt-2 text-[11px] text-zinc-500">{request.suggestedSkillName ? `你建议使用 ${request.suggestedSkillName}${request.proposedTarget ? `（${request.proposedTarget}）` : ""}` : "由 KP 决定是否检定及采用的技能"}{request.pushOfRequestId ? "；KP 正在确定再次失败的代价" : ""}</p><button type="button" disabled={busy} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId: request.requestId, outcome: "cancelled", note: request.pushOfRequestId ? "调查员在得知失败代价前撤回了强推申请。" : "调查员撤回了行动申请。" } }))} className="mt-2 text-xs text-zinc-500 hover:text-zinc-200">{request.pushOfRequestId ? "撤回强推申请" : "撤回这个行动"}</button></article>)}</section>}
    </div>}

    {sessionCanKeep(session) && pending.length > 0 && <div className="grid gap-2">
      <h3 className="text-xs font-semibold text-amber-200">待 KP 处理</h3>
      {pending.map((request) => <CheckRequestCard key={request.requestId} request={request} character={world.latestCharacters.get(request.characterId)} originalRequest={request.pushOfRequestId ? world.checkRequests.get(request.pushOfRequestId) : undefined} busy={busy || readOnly} onAuthorize={(decision) => void run(async () => {
        await session.submitConfirmed({
          type: "check.authorized",
          audience: request.audience,
          payload: { requestId: request.requestId, ...decision },
        });
      })} onClose={(outcome, note) => void run(() => session.submitConfirmed({
        type: "check.closed",
        audience: request.audience,
        payload: { requestId: request.requestId, outcome, note },
      }))} />)}
    </div>}

    {sessionCanKeep(session) && authorizedAwaitingRoll.length > 0 && <div className="grid gap-2">
      <h3 className="text-xs font-semibold text-zinc-400">已裁定，等待调查员掷骰</h3>
      {authorizedAwaitingRoll.map((authorization) => {
        const request = world.checkRequests.get(authorization.requestId);
        if (!request) return null;
        const modifierLabel = bonusPenaltyLabelV2(authorization);
        const isPush = request.pushOfRequestId !== undefined;
        return <div key={authorization.requestId} className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-800 bg-zinc-950/50 p-3 text-xs" aria-label={`等待掷骰：${request.characterName}`}>
          <p className="text-zinc-300">
            {request.characterName} · {isPush ? "强推 " : ""}{authorization.skillName ?? request.skillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}
          </p>
          <Button className="h-8 px-2 text-[11px]" variant="ghost" disabled={busy || readOnly} onClick={() => void run(() => session.submitConfirmed({
            type: "check.closed",
            audience: request.audience,
            payload: { requestId: request.requestId, outcome: "cancelled", note: "KP 撤回了这次裁定；请重新提交行动，再由 KP 重新裁定。" },
          }))}>撤回裁定</Button>
        </div>;
      })}
    </div>}

    {ready.map((authorization) => {
      const request = world.checkRequests.get(authorization.requestId);
      if (!request) return null;
      const authorizedSkillName = authorization.skillName ?? request.skillName;
      const modifierLabel = bonusPenaltyLabelV2(authorization);
      const isRolling = rollingRequestId === request.requestId;
      const cardBusy = busy || readOnly || rollingRequestId !== undefined;
      if (request.pushOfRequestId !== undefined) {
        return <div key={authorization.requestId} className="grid gap-3 rounded border border-amber-700/60 bg-amber-950/20 p-3 text-xs" aria-label="决定是否进行强推">
          <div>
            <span className="inline-flex rounded bg-amber-900/60 px-2 py-1 text-[10px] font-semibold text-amber-100">强推 · 最后一次机会</span>
            <p className="mt-2 font-semibold text-zinc-200">你的新做法：{request.approach ?? request.reason}</p>
            <p className="mt-1 text-zinc-500">检定 {authorizedSkillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}</p>
          </div>
          <div className="rounded-lg border border-red-800/60 bg-red-950/25 p-3">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-red-300">如果再次失败</p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-red-100">{authorization.failureConsequence}</p>
          </div>
          {authorization.note && <p className="text-zinc-400">KP 补充：{authorization.note}</p>}
          <div className="flex flex-wrap gap-2">
            <Button disabled={cardBusy || !authorization.failureConsequence?.trim()} onClick={() => beginAuthorizedRoll(request.requestId, {
              expression: "1d100",
              reason: `强推 ${authorizedSkillName}：${request.approach ?? request.reason}`,
              bonusDice: authorization.bonusDice,
              penaltyDice: authorization.penaltyDice,
              target: authorization.target,
              requiredDifficulty: authorization.requiredDifficulty,
              checkRequestId: request.requestId,
            })}><Dices className="mr-2 h-4 w-4" />{isRolling ? "正在掷骰…" : "接受代价并强推"}</Button>
            <Button variant="secondary" disabled={cardBusy} onClick={() => void run(() => session!.submitConfirmed({
              type: "check.closed",
              audience: request.audience,
              payload: { requestId: request.requestId, outcome: "cancelled", note: "调查员知晓再次失败的代价后，决定不进行强推。" },
            }))}>不强推</Button>
          </div>
        </div>;
      }
      return <div key={authorization.requestId} className="grid gap-2 rounded border border-emerald-800/60 bg-emerald-950/15 p-3 text-xs" aria-label="KP 已允许的检定">
        <p className="font-semibold text-emerald-200">KP 已允许：{authorizedSkillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}</p>
        <p className="text-zinc-400">目标：{request.goal ?? request.reason}</p>
        <p className="text-zinc-400">做法：{request.approach ?? request.reason}</p>
        {authorization.note && <p className="text-zinc-400">KP 补充：{authorization.note}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={cardBusy} onClick={() => beginAuthorizedRoll(request.requestId, {
            expression: "1d100",
            reason: `${authorizedSkillName}：${request.approach ?? request.reason}`,
            bonusDice: authorization.bonusDice,
            penaltyDice: authorization.penaltyDice,
            target: authorization.target,
            requiredDifficulty: authorization.requiredDifficulty,
            checkRequestId: request.requestId,
          })}><Dices className="mr-2 h-4 w-4" />{isRolling ? "正在掷骰…" : `掷骰：${authorizedSkillName}（${authorization.target}）`}</Button>
          <Button variant="secondary" disabled={cardBusy} onClick={() => void run(() => session!.submitConfirmed({
            type: "check.closed",
            audience: request.audience,
            payload: { requestId: request.requestId, outcome: "cancelled", note: "调查员在掷骰前放弃了这次检定，换一种做法继续调查。" },
          }))}>放弃这次检定</Button>
        </div>
      </div>;
    })}
  </Panel>;
}

// 历史公开卡片只能清除残留引用，不从当前 KP 模组补入未公开的名称。
const publicCardText = createPublicTextResolver();

export function PublicClueBoardV2({
  world,
  session,
  board,
  readOnly = false,
  onError,
  resolveAsset,
}: {
  readonly world: RoomWorldStateV2;
  readonly session?: RoomSessionV2;
  readonly board?: BoardV1;
  readonly readOnly?: boolean;
  readonly onError?: (message?: string) => void;
  readonly resolveAsset?: ResolveRoomAssetV2;
}) {
  const clues = [...world.artifacts.values()].filter((artifact) => artifact.kind === "clue" && !artifact.archived && artifact.audience.kind === "room");
  const ownCharacters = session
    ? tableCharacters(world).filter(({ ownerPeerId }) => ownerPeerId === session.localSeat.seatId)
    : [];
  const [characterId, setCharacterId] = useState(ownCharacters[0]?.id ?? "");
  const character = ownCharacters.find(({ id }) => id === characterId) ?? ownCharacters[0];
  const [caseFileView, setCaseFileView] = useState<"all" | "personal">("all");
  const [busy, setBusy] = useState(false);
  const personal = character
    ? clues.filter((artifact) => (world.clueClaims.get(artifact.artifactId) ?? []).some(({ seatId, characterId: claimedCharacterId }) =>
        seatId === session?.localSeat.seatId && claimedCharacterId === character.id,
      ))
    : [];
  const showingPersonal = caseFileView === "personal" && Boolean(session && !sessionCanKeep(session));
  const displayedClues = showingPersonal ? personal : clues;

  const run = async (operation: () => Promise<unknown>) => {
    if (!session || busy || readOnly) return;
    setBusy(true);
    onError?.(undefined);
    try { await operation(); }
    catch (error) { onError?.(friendlyInvestigationError(error)); }
    finally { setBusy(false); }
  };

  return <Panel className="grid gap-3 p-4" aria-label="调查案卷">
    <div className="flex items-start justify-between gap-2"><div><h2 className="font-serif text-lg">调查案卷</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-500">这里是所有人都能看到的事实与线索。把重要内容加入自己的线索栏只是个人重点标记，不会拿走线索，也不会影响其他玩家。</p></div><span aria-label={`共 ${clues.length} 条公开线索`} className="shrink-0 rounded bg-zinc-900 px-2 py-1 text-xs text-brass">{clues.length} 条</span></div>
    {session && !sessionCanKeep(session) && <div role="group" aria-label="调查案卷视图" className="grid grid-cols-2 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
      <button type="button" aria-pressed={!showingPersonal} onClick={() => setCaseFileView("all")} className={`rounded-md px-3 py-2 text-xs font-medium transition ${!showingPersonal ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>全部线索 <span aria-hidden="true">· {clues.length}</span></button>
      <button type="button" aria-pressed={showingPersonal} onClick={() => setCaseFileView("personal")} className={`rounded-md px-3 py-2 text-xs font-medium transition ${showingPersonal ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>我的重点 <span aria-hidden="true">· {personal.length}</span></button>
    </div>}
    {ownCharacters.length > 1 && <label className="grid max-w-sm gap-1 text-xs text-zinc-500">整理哪位调查员的线索栏？<select aria-label="整理哪位调查员的线索栏" className="h-9 rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-200" value={character?.id ?? ""} onChange={(event) => setCharacterId(event.target.value)}>{ownCharacters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    {session && !sessionCanKeep(session) && ownCharacters.length === 0 && !showingPersonal && <div role="status" className="rounded-lg border border-amber-900/50 bg-amber-950/10 p-3 text-xs leading-5 text-amber-200">
      你仍然可以阅读共同案卷。想整理“我的线索栏”，请先在“我的调查员”中保存角色并带入房间。
    </div>}
    <div className="grid gap-2 md:grid-cols-2" aria-label={showingPersonal ? "我的重点列表" : "全部线索列表"}>
      {displayedClues.length === 0 && <div className="rounded-lg border border-dashed border-zinc-800 p-4 md:col-span-2">
        {showingPersonal ? <>
          <p className="text-sm text-zinc-400">{!character ? "还不能整理我的重点。" : clues.length === 0 ? "共同案卷还没有公开线索。" : "我的重点还是空的。"}</p>
          <p className="mt-1 text-xs leading-5 text-zinc-600">{!character
            ? "先在“我的调查员”中保存角色并带入房间；你仍然可以切回全部线索阅读共同案卷。"
            : clues.length === 0
              ? "KP 公开新发现后，它会先出现在全部线索中。"
              : "切回全部线索，遇到值得追查的内容时点“加入我的线索栏”。"}</p>
          <Button className="mt-3 h-8 text-xs" variant="secondary" onClick={() => setCaseFileView("all")}>查看全部线索</Button>
        </> : <>
          <p className="text-sm text-zinc-400">共同案卷还是空的。</p>
          <p className="mt-1 text-xs leading-5 text-zinc-600">{sessionCanKeep(session)
            ? "当调查员的行动带来新发现时，从当前场景中选择对应线索并公开到这里。"
            : session
              ? "先从现场开始调查；KP 公开新发现后，线索会自动出现在这里。"
              : "这份记录中没有公开线索。"}</p>
        </>}
      </div>}
      {displayedClues.map((artifact, index) => {
        const claims = world.clueClaims.get(artifact.artifactId) ?? [];
        const claimed = claims.some(({ seatId, characterId: claimedCharacterId }) => seatId === session?.localSeat.seatId && claimedCharacterId === character?.id);
        const placed = board?.kind === "evidence" && board.items.some((item) => item.reference.kind === "artifact" && item.reference.artifactId === artifact.artifactId);
        const claimNames = [...new Set(claims.map(({ characterName }) => characterName))];
        return <article key={artifact.artifactId} className="rounded-lg border border-emerald-900/40 bg-emerald-950/10 p-3">
          <div className="flex items-center gap-2"><Eye className="h-3.5 w-3.5 text-emerald-300" /><h3 className="text-sm font-semibold text-emerald-100">{publicCardText(artifact.title) || "线索"}</h3></div>
          <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-zinc-300">{publicCardText(artifact.body)}</p>
          <ArtifactAttachmentViewerV2 artifact={artifact} resolveAsset={resolveAsset} />
          {claimNames.length > 0 && <p className="mt-2 text-xs text-zinc-500">正在重点追查：{claimNames.join("、")}</p>}
          {!readOnly && session && !sessionCanKeep(session) && <Button
            className="mt-2 h-8 text-xs"
            variant={claimed ? "ghost" : "secondary"}
            disabled={busy || !character}
            onClick={() => void run(() => session.submitConfirmed(claimed ? {
              type: "clue.unclaimed",
              audience: { kind: "room" },
              payload: { artifactId: artifact.artifactId, characterId: character!.id, characterName: character!.name },
            } : {
              type: "clue.claimed",
              audience: { kind: "room" },
              payload: { artifactId: artifact.artifactId, characterId: character!.id, characterName: character!.name },
            }))}
          >{claimed ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <PackagePlus className="mr-1.5 h-3.5 w-3.5" />}{claimed ? "移出我的重点" : "加入我的线索栏"}</Button>}
          {!readOnly && session && board?.kind === "evidence" && <Button className="mt-2 h-8 text-xs" variant="ghost" disabled={busy || placed} onClick={() => void run(() => placeArtifactOnBoardV2(session, board.boardId, artifact, { x: 220 + (index % 3) * 360, y: 180 + Math.floor(index / 3) * 230 }))}>{placed ? "已放到大家的推理板" : "放到大家的推理板"}</Button>}
        </article>;
      })}
    </div>
  </Panel>;
}

async function publishModuleLocationV2(session: RoomSessionV2, modulePackage: ModulePackageV1, location: ModuleLocationV1, sceneEntityId: string) {
  const description = location.playerDescription?.trim();
  if (!description) throw new Error(`地点“${location.name}”没有玩家可见描述`);
  return preparePublicEntity(session, modulePackage, location.id, "location", location.name, description, sceneEntityId);
}

async function publishModuleNpcV2(session: RoomSessionV2, modulePackage: ModulePackageV1, npc: ModuleNpcV1, sceneEntityId: string) {
  const description = npc.playerDescription?.trim();
  if (!description) throw new Error(`人物“${npc.name}”还没有可公开的介绍`);
  return preparePublicEntity(session, modulePackage, npc.id, "npc", npc.name, description, sceneEntityId);
}

async function preparePublicEntity(session: RoomSessionV2, modulePackage: ModulePackageV1, sourceId: string, kind: "npc" | "location", name: string, description: string, sceneEntityId: string) {
  name = name.trim();
  if (!name) throw new Error("请先填写玩家此刻知道的名称或称呼。");
  const entity = findModuleEntityV2(session.world, modulePackage, sourceId, kind, { kind: "room" });
  const previousScenes = Array.isArray(entity?.data.presentedInSceneEntityIds) ? entity.data.presentedInSceneEntityIds.filter((id): id is string => typeof id === "string") : [];
  const data = { ...entity?.data, publicDescriptionSceneEntityId: sceneEntityId, presentedInSceneEntityIds: [...new Set([...previousScenes, sceneEntityId])] };
  if (!entity) return ensureModuleEntityV2(session, modulePackage, { sourceId, kind, name, description, audience: { kind: "room" }, data });
  if (entity.name === name && entity.description === description && entity.data.publicDescriptionSceneEntityId === sceneEntityId && previousScenes.includes(sceneEntityId)) return entity;
  const updated = { ...entity, revision: entity.revision + 1, name, description, data };
  await session.submitConfirmed({ type: "entity.upserted", audience: updated.audience, payload: { entity: updated } });
  return session.world.entities.get(updated.entityId) ?? updated;
}

function isUnwrittenManualV2Clue(modulePackage: ModulePackageV1, clue: ModuleClueV1): boolean {
  return !clue.revealText.trim() && extractModuleV2Blueprint(modulePackage)?.clues
    .find(entry => entry.id === clue.id)?.draftOrigin === "keeper_manual_needed";
}

async function publishModuleClueV2(session: RoomSessionV2, modulePackage: ModulePackageV1, clue: ModuleClueV1) {
  if (isUnwrittenManualV2Clue(modulePackage, clue)) {
    throw new Error("这条线索尚无玩家可见草稿，请先填写公开正文后再发布。");
  }
  const id = await moduleClueArtifactId(modulePackage, clue.id);
  const existing = findModuleClueArtifactV2(session.world, modulePackage, clue.id) ?? session.world.artifacts.get(id);
  if (existing) {
    if (!existing.archived) return existing;
    const restored = { ...existing, revision: existing.revision + 1, archived: false,
      title: publicCardText(existing.title) || "线索", body: publicCardText(existing.body) };
    await session.submitConfirmed({ type: "artifact.upserted", audience: restored.audience, payload: { artifact: restored } });
    return session.world.artifacts.get(restored.artifactId) ?? restored;
  }
  const artifact: RoomArtifactV2 = {
    schemaVersion: 2,
    artifactId: id,
    revision: 1,
    kind: "clue",
    title: clue.name,
    // `description` is the KP-side clue explanation. Only the explicitly
    // player-facing reveal text may cross the room boundary.
    description: "",
    body: clue.revealText,
    attachments: [],
    sourceEntityId: clue.id,
    audience: { kind: "room" },
    locked: true,
    archived: false,
    extensions: { sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "clue", id: clue.id } },
  };
  await session.submitConfirmed({ type: "artifact.upserted", audience: artifact.audience, payload: { artifact } });
  return session.world.artifacts.get(artifact.artifactId) ?? artifact;
}

async function ensureCharacterEntityV2(session: RoomSessionV2, character: Coc7Character): Promise<RoomEntityV2> {
  const existing = findCharacterEntity(session.world, character.id);
  if (existing) return existing;
  const entity: RoomEntityV2 = {
    schemaVersion: 2,
    entityId: crypto.randomUUID(),
    revision: 1,
    kind: "character",
    name: character.name,
    description: character.occupation || "调查员",
    artifactIds: [],
    audience: { kind: "room" },
    data: { characterId: character.id, ownerSeatId: character.ownerPeerId, roomRole: "character-token" },
    extensions: {},
  };
  await session.submitConfirmed({ type: "entity.upserted", audience: entity.audience, payload: { entity } });
  return session.world.entities.get(entity.entityId) ?? entity;
}

export async function attachEntityPresentationV2(
  session: RoomSessionV2,
  entity: RoomEntityV2,
  sceneEntityId: string,
): Promise<RoomEntityV2> {
  const currentIds = Array.isArray(entity.data.presentedInSceneEntityIds)
    ? entity.data.presentedInSceneEntityIds.filter((value): value is string => typeof value === "string")
    : [];
  if (currentIds.includes(sceneEntityId)) return entity;
  const next: RoomEntityV2 = {
    ...entity,
    revision: entity.revision + 1,
    data: {
      ...entity.data,
      // This is a public presentation link, not ownership. An NPC/location
      // remains independent and may appear in several scenes or boards.
      presentedInSceneEntityIds: [...currentIds, sceneEntityId],
    },
  };
  await session.submitConfirmed({ type: "entity.upserted", audience: next.audience, payload: { entity: next } });
  return session.world.entities.get(next.entityId) ?? next;
}

async function placeArtifactOnBoardV2(session: RoomSessionV2, boardId: string, artifact: RoomArtifactV2, point: BoardPointV1) {
  const board = session.world.boards.get(boardId);
  if (!board || board.kind !== "evidence" || board.archived) throw new Error("当前没有可用的推理板，请先打开一个线索画面");
  if (!isAudienceSubsetV2(board.audience, artifact.audience)) throw new Error("这条线索只给部分人看，不能放到所有人可见的推理板上");
  const item: BoardItemV1 = {
    schemaVersion: 1,
    itemId: crypto.randomUUID(),
    reference: { kind: "artifact", artifactId: artifact.artifactId },
    label: artifact.title,
    position: clampBoardPoint(point, board),
    size: { width: 310, height: 180 },
    rotationDegrees: 0,
    scale: 1,
    zIndex: board.items.length,
    locked: false,
    audience: board.audience,
    extensions: { roomRole: "clue-card" },
  };
  await session.submitConfirmed({ type: "board.item.upserted", audience: board.audience, payload: { boardId, boardRevision: board.revision + 1, item } });
}

function CheckRequestCard({ request, character, originalRequest, busy, onAuthorize, onClose }: {
  readonly request: CheckRequestV2;
  readonly character?: Coc7Character;
  readonly originalRequest?: CheckRequestV2;
  readonly busy: boolean;
  readonly onAuthorize: (decision: {
    skillName: string;
    target: number;
    requiredDifficulty: CheckDifficulty;
    bonusDice: number;
    penaltyDice: number;
    note: string;
    failureConsequence?: string;
  }) => void;
  readonly onClose: (outcome: "no-roll" | "declined", note: string) => void;
}) {
  const isPush = request.pushOfRequestId !== undefined;
  const availableChecks = character ? characterCheckOptions(character) : [];
  const suggestedSkillName = [request.suggestedSkillName, request.skillName].find(hasConcreteSkill);
  const suggestedCheck = availableChecks.find(({ name }) => name === suggestedSkillName);
  const [checkOptionId, setCheckOptionId] = useState(suggestedCheck?.id ?? availableChecks[0]?.id ?? "legacy");
  const selectedCheck = availableChecks.find(({ id }) => id === checkOptionId)
    ?? { id: "legacy", name: suggestedSkillName ?? "", value: request.proposedTarget ?? 50 };
  const [target, setTarget] = useState(suggestedCheck?.value ?? request.proposedTarget ?? selectedCheck.value);
  const [modifier, setModifier] = useState(0);
  const [decisionMode, setDecisionMode] = useState<"result" | "roll" | "declined">(isPush ? "roll" : "result");
  const [rulingText, setRulingText] = useState("");
  const [rollNote, setRollNote] = useState("");
  const [failureConsequence, setFailureConsequence] = useState("");
  const authorize = (requiredDifficulty: CheckDifficulty) => onAuthorize({
    skillName: selectedCheck.name,
    target,
    requiredDifficulty,
    bonusDice: Math.max(0, modifier),
    penaltyDice: Math.max(0, -modifier),
    note: rollNote.trim() || (isPush ? "KP 已说明强推再次失败的代价。" : "KP 已允许本次检定。"),
    ...(isPush ? { failureConsequence: failureConsequence.trim() } : {}),
  });
  const approvalDisabled = busy || !hasConcreteSkill(selectedCheck.name) || (isPush && !failureConsequence.trim());
  return <article className={`rounded border p-3 text-xs ${isPush ? "border-amber-700/60 bg-amber-950/25" : "border-amber-900/50 bg-amber-950/15"}`} aria-label={isPush ? `强推申请：${request.characterName}` : `检定申请：${request.characterName}`}>
    <div className="flex flex-wrap items-center gap-2"><UserRound className="h-3.5 w-3.5 text-brass" /><b>{request.characterName} 提交了一项行动</b>{isPush && <span className="rounded bg-amber-900/60 px-2 py-1 text-[10px] font-semibold text-amber-100">强推申请</span>}</div>
    <div className="mt-2 grid gap-2 rounded-lg bg-black/20 p-3">
      <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">想达到</span><p className="mt-1 text-zinc-200">{request.goal ?? originalRequest?.goal ?? request.reason}</p></div>
      {isPush && originalRequest && <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">第一次做法</span><p className="mt-1 text-zinc-500">{originalRequest.approach ?? originalRequest.reason}</p></div>}
      <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">{isPush ? "改用做法" : "准备这样做"}</span><p className="mt-1 text-zinc-300">{request.approach ?? request.reason}</p></div>
      <p className="text-[11px] text-zinc-500">{suggestedSkillName ? `玩家建议：${suggestedSkillName}${request.proposedTarget ? ` ${request.proposedTarget}` : ""}` : "玩家没有指定技能，由 KP 裁定。"}</p>
    </div>
    <div role="group" aria-label={`如何裁定 ${request.characterName} 的行动`} className="mt-3 grid grid-cols-3 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
      <button type="button" aria-pressed={decisionMode === "result"} disabled={busy} onClick={() => setDecisionMode("result")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "result" ? "bg-emerald-950 text-emerald-200" : "text-zinc-500 hover:text-zinc-200"}`}>直接给结果</button>
      <button type="button" aria-pressed={decisionMode === "roll"} disabled={busy} onClick={() => setDecisionMode("roll")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "roll" ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>需要检定</button>
      <button type="button" aria-pressed={decisionMode === "declined"} disabled={busy} onClick={() => setDecisionMode("declined")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "declined" ? "bg-zinc-800 text-zinc-200" : "text-zinc-500 hover:text-zinc-200"}`}>当前不可行</button>
    </div>
    {decisionMode === "result" && <div className="mt-3 grid gap-2 rounded-lg border border-emerald-900/50 bg-emerald-950/10 p-3">
      <Field label="玩家现在直接得到什么结果？" hint="这段话会作为本次行动的正式结算发给对应玩家。"><Textarea aria-label={`直接结果：${request.characterName}`} aria-required="true" value={rulingText} maxLength={4_000} onChange={(event) => setRulingText(event.target.value)} placeholder="例如：信件就摊在桌面上，你不用检定便看见了落款和日期。" /></Field>
      <Button className="justify-self-start" disabled={busy || !rulingText.trim()} onClick={() => onClose("no-roll", rulingText.trim())}>无需掷骰，直接给出结果</Button>
    </div>}
    {decisionMode === "declined" && <div className="mt-3 grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
      <Field label="为什么当前不可行？" hint="指出眼前限制，玩家便能换一种目标或做法。"><Textarea aria-label={`不可行原因：${request.characterName}`} aria-required="true" value={rulingText} maxLength={4_000} onChange={(event) => setRulingText(event.target.value)} placeholder="例如：门从里面焊死，撬锁无法解决；需要寻找另一条进入路线。" /></Field>
      <Button className="justify-self-start" variant="secondary" disabled={busy || !rulingText.trim()} onClick={() => onClose("declined", rulingText.trim())}>说明原因并退回行动</Button>
    </div>}
    {decisionMode === "roll" && <div className="mt-3 grid gap-3 rounded-lg border border-amber-900/40 bg-amber-950/10 p-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <Field label="实际采用的技能"><select aria-label={`实际检定技能：${request.characterName}`} className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={selectedCheck.id} onChange={(event) => {
          const next = availableChecks.find(({ id }) => id === event.target.value);
          setCheckOptionId(event.target.value);
          if (next) setTarget(next.value);
        }}>{availableChecks.length > 0 ? availableChecks.map((option) => <option key={option.id} value={option.id}>{option.name} · {option.value}{characteristicBandSuffix(option.name, option.value)}</option>) : <option value="legacy">{selectedCheck.name} · {selectedCheck.value}</option>}</select></Field>
        <Field label="采用的角色卡数值"><Input aria-label={`检定目标：${request.characterName}`} type="number" min={1} max={100} value={target} onChange={(event) => setTarget(clampTarget(Number(event.target.value)))} /></Field>
        <Field label="奖惩骰"><select aria-label={`奖惩骰：${request.characterName}`} className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={modifier} onChange={(event) => setModifier(Number(event.target.value))}><option value={2}>2 个奖励骰</option><option value={1}>1 个奖励骰</option><option value={0}>无奖惩骰</option><option value={-1}>1 个惩罚骰</option><option value={-2}>2 个惩罚骰</option></select></Field>
      </div>
      <Input aria-label={`KP 裁定说明：${request.characterName}`} value={rollNote} maxLength={4_000} onChange={(event) => setRollNote(event.target.value)} placeholder={isPush ? "可选：补充难度或适用范围" : "可选：说明风险、范围或失败表现"} />
      {isPush && <div className="grid gap-1.5 rounded-lg border border-red-900/60 bg-red-950/20 p-3">
        <label htmlFor={`push-consequence-${request.requestId}`} className="text-xs font-semibold text-red-200">如果强推再次失败，会发生什么？</label>
        <Textarea id={`push-consequence-${request.requestId}`} aria-label={`强推失败代价：${request.characterName}`} aria-required="true" value={failureConsequence} maxLength={4_000} onChange={(event) => setFailureConsequence(event.target.value)} placeholder="写具体且更严重的后果，例如：工具会折断，巨响惊醒地下沉睡的东西。" />
        <p className="text-[11px] leading-4 text-zinc-500">这段话会先完整展示给调查员；对方接受后才掷骰，也可以选择不强推。</p>
      </div>}
      <div className="flex flex-wrap gap-1"><Button className="h-8 text-xs" disabled={approvalDisabled} onClick={() => authorize("regular")}>{isPush ? "允许强推（普通）" : "需要普通检定"}</Button><Button className="h-8 text-xs" variant="secondary" disabled={approvalDisabled} onClick={() => authorize("hard")}>{isPush ? "允许强推（困难）" : "需要困难检定"}</Button><Button className="h-8 text-xs" variant="secondary" disabled={approvalDisabled} onClick={() => authorize("extreme")}>{isPush ? "允许强推（极难）" : "需要极难检定"}</Button></div>
      {isPush && !failureConsequence.trim() && <p className="text-[11px] text-amber-300">先写明再次失败的严重代价，才能把强推交给调查员决定。</p>}
    </div>}
  </article>;
}

function ModuleCluePublicationRow({
  clue,
  modulePackage,
  world,
  disabled,
  sceneGuardAction,
  crossScene = false,
  currentSceneName,
  onPublish,
  sourceTextBySourceId,
  onJumpToSource,
}: SourceReaderOptions & {
  readonly clue: ModuleClueV1;
  readonly modulePackage: ModulePackageV1;
  readonly world: RoomWorldStateV2;
  readonly disabled: boolean;
  readonly sceneGuardAction?: string;
  readonly crossScene?: boolean;
  readonly currentSceneName?: string;
  readonly onPublish: () => void;
}) {
  const sourceReaderOptions = { sourceTextBySourceId, onJumpToSource };
  const [confirmingCrossScene, setConfirmingCrossScene] = useState(false);
  const [sourceCardId, setSourceCardId] = useState<string>();
  useEffect(() => { let active = true; void moduleClueArtifactId(modulePackage, clue.id).then(id=>{if(active)setSourceCardId(id);}); return ()=>{active=false;}; }, [modulePackage, clue.id]);
  const roomClue = findModuleClueArtifactV2(world, modulePackage, clue.id) ?? (sourceCardId ? world.artifacts.get(sourceCardId) : undefined);
  const alreadyPublished = Boolean(roomClue && !roomClue.archived);
  const archived = roomClue?.archived === true;
  const sourceSceneNames = modulePackage.scenes
    .filter((scene) => scene.clueIds.includes(clue.id))
    .map((scene) => publicCardText(scene.name) || "场景");
  const blockedByScene = Boolean(sceneGuardAction) && !alreadyPublished;
  const needsPublicDraft = isUnwrittenManualV2Clue(modulePackage, clue);
  const action = alreadyPublished
    ? "已在调查案卷"
    : sceneGuardAction
      ? sceneGuardAction
      : crossScene
        ? "跨场景发布…"
        : archived
          ? "重新放回调查案卷"
          : "公开到调查案卷";
  return <div className="grid gap-1" aria-label={`模组线索：${clue.name}`}>
    <ClueDiscoveryGuidance {...sourceReaderOptions} modulePackage={modulePackage} clueId={clue.id} publicText={clue.revealText ?? ""} />
    <ModulePublicationRow
      label={`${clue.isCore ? "核心 · " : ""}${clue.name}`}
      keeperDetail={clue.description || "模组没有补充这条线索的真实含义。"}
      publicDetail={needsPublicDraft ? undefined : clue.revealText || "未填写玩家可见正文"}
      status={alreadyPublished ? "已进入共同案卷" : archived ? "已收起" : "尚未公开"}
      warning={needsPublicDraft ? "需先填写玩家可见正文后才能公开" : crossScene ? "跨场景" : undefined}
      disabled={disabled || !clue.name.trim() || alreadyPublished || blockedByScene || needsPublicDraft}
      action={action}
      onClick={crossScene && !alreadyPublished ? () => setConfirmingCrossScene(true) : onPublish}
    />
    {crossScene && !alreadyPublished && !needsPublicDraft && confirmingCrossScene && <div
      role="alert"
      aria-label={`跨场景发布确认：${clue.name}`}
      className="grid gap-2 rounded border border-amber-700/60 bg-amber-950/25 p-2 text-[11px] leading-4 text-amber-100"
    >
      <p>
        这是跨场景内容：线索关联{sourceSceneNames.length > 0 ? `“${sourceSceneNames.join("、")}”` : "其他模组资料"}，
        不是当前查看的“{currentSceneName ?? "未选择场景"}”。请确认调查员确实通过其他途径获得了它。
      </p>
      <div className="flex flex-wrap gap-2">
        <Button className="h-8 px-2 text-[11px]" disabled={disabled} onClick={() => {
          setConfirmingCrossScene(false);
          onPublish();
        }}>确认跨场景公开</Button>
        <Button className="h-8 px-2 text-[11px]" variant="ghost" disabled={disabled} onClick={() => setConfirmingCrossScene(false)}>取消</Button>
      </div>
    </div>}
  </div>;
}

function ModulePublicationRow({ label, detail, keeperDetail, publicDetail, publicNameEditor, publicEditor, status, warning, action, disabled, onClick }: {
  readonly label: string;
  readonly detail?: string;
  readonly keeperDetail?: string;
  readonly publicDetail?: string;
  readonly publicEditor?: { value: string; disabled: boolean; onChange(text: string): void };
  readonly publicNameEditor?: { value: string; disabled: boolean; onChange(text: string): void };
  readonly status?: string;
  readonly warning?: string;
  readonly action: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return <div className="grid min-w-0 gap-2 rounded border border-zinc-800 bg-zinc-950 p-2 text-xs">
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 break-words">
      <b className="min-w-0 text-zinc-200">{label}</b>
      {status && <span className={`rounded px-1.5 py-0.5 text-[9px] ${status.includes("已") || status.includes("看见") ? "bg-emerald-950/60 text-emerald-300" : "bg-zinc-900 text-zinc-600"}`}>{status}</span>}
      {warning && <span className="rounded bg-amber-950/70 px-1.5 py-0.5 text-[9px] text-amber-300">{warning}</span>}
    </div>
    <div className="min-w-0 break-words">
      {keeperDetail && <PublicationReference label={`仅 KP 参考：${label}`} prefix="仅 KP" text={keeperDetail} tone="keeper" />}
      {publicNameEditor && <label className="mt-2 grid min-w-0 gap-1 text-[11px] text-zinc-300">玩家可见名称<Input aria-label={`玩家可见名称：${label}`} value={publicNameEditor.value} disabled={publicNameEditor.disabled} maxLength={240} onChange={(event) => publicNameEditor.onChange(event.target.value)} placeholder="只写此刻已知的称呼或名称" /></label>}
      {publicEditor && <label className="mt-2 grid min-w-0 gap-1 text-[11px] text-zinc-300">玩家可见介绍<Textarea aria-label={`玩家可见介绍：${label}`} value={publicEditor.value} disabled={publicEditor.disabled} maxLength={20_000} onChange={(event) => publicEditor.onChange(event.target.value)} placeholder="在这里写下此刻要介绍给玩家的内容。" /><span className="text-zinc-500">输入只保存到本机的本幕草稿；点击登场或更新后才发给玩家。</span></label>}
      {publicDetail && <PublicationReference label={`公开预览：${label}`} prefix="玩家会看到" text={publicDetail} tone="public" />}
      {publicEditor && !publicEditor.value.trim() && <p className="mt-1 text-[11px] text-amber-200">先在上方填写介绍，就能公开。</p>}
      {publicNameEditor && !publicNameEditor.value.trim() && <p className="mt-1 text-[11px] text-amber-200">先填写玩家此刻知道的名称或称呼。</p>}
      {detail && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[11px] leading-4 text-zinc-500">{detail}</p>}
    </div>
    <Button className="h-auto min-h-8 max-w-full justify-self-end whitespace-normal px-2 py-1.5 text-[11px]" variant="secondary" disabled={disabled} onClick={onClick}>{action}</Button>
  </div>;
}

function PublicationReference({ label, prefix, text, tone }: {
  readonly label: string;
  readonly prefix: string;
  readonly text: string;
  readonly tone: "keeper" | "public";
}) {
  const color = tone === "keeper" ? "text-amber-200/75" : "text-zinc-500";
  const prefixColor = tone === "keeper" ? "text-amber-200/90" : "text-zinc-400";
  if (text.length <= 240) {
    return <p aria-label={label} className={`mt-1 whitespace-pre-wrap text-[11px] leading-4 ${color}`}><span className={`font-semibold ${prefixColor}`}>{prefix}：</span>{text}</p>;
  }
  return <details aria-label={label} className={`mt-1 text-[11px] leading-4 ${color}`}>
    <summary className="cursor-pointer list-none hover:text-zinc-300"><span className={`font-semibold ${prefixColor}`}>{prefix}：</span>{shortReference(text)} <span className="whitespace-nowrap text-zinc-600">展开全文</span></summary>
    <p className="mt-1 whitespace-pre-wrap border-l border-zinc-800 pl-2">{text}</p>
  </details>;
}

function WorkbenchGroup({ title, empty, children }: { readonly title: string; readonly empty: string; readonly children: React.ReactNode }) {
  const values = Array.isArray(children) ? children : children ? [children] : [];
  return <section className="grid gap-1"><h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>{values.length > 0 ? children : <p className="text-[11px] text-zinc-600">{empty}</p>}</section>;
}

function beginSceneDrag(event: DragEvent<HTMLButtonElement>, modulePackage: ModulePackageV1, scene: ModuleSceneV1) {
  const payload: ModuleSceneDropPayloadV1 = { kind: "module-scene", moduleId: modulePackage.moduleId, revision: modulePackage.revision, sceneId: scene.id };
  event.dataTransfer.setData(BOARD_EXTERNAL_DROP_MIME, JSON.stringify(payload));
  event.dataTransfer.effectAllowed = "copy";
}

function findCharacterEntity(world: RoomWorldStateV2, characterId: string) {
  return [...world.entities.values()].find((entity) => entity.kind === "character" && entity.data.characterId === characterId);
}

function sourceRefId(entity: RoomEntityV2, modulePackage: ModulePackageV1): string | undefined {
  const sourceRef = entity.data.sourceRef;
  // 同一场景 ID 可出现在不同模组或修订中，必须核对完整来源身份。
  return isRecord(sourceRef) && sourceRef.moduleId === modulePackage.moduleId
    && sourceRef.revision === modulePackage.revision && sourceRef.kind === "scene"
    && typeof sourceRef.id === "string" ? sourceRef.id : undefined;
}

function entityPresentedInSceneV2(entity: RoomEntityV2, sceneEntityId: string): boolean {
  return Array.isArray(entity.data.presentedInSceneEntityIds)
    && entity.data.presentedInSceneEntityIds.some((value) => value === sceneEntityId);
}

function findModuleClueArtifactV2(
  world: RoomWorldStateV2,
  modulePackage: ModulePackageV1,
  clueId: string,
): RoomArtifactV2 | undefined {
  return [...world.artifacts.values()].find((artifact) => {
    if (artifact.kind !== "clue" || artifact.audience.kind !== "room") return false;
    const sourceRef = artifact.extensions.sourceRef;
    return isRecord(sourceRef)
      && sourceRef.moduleId === modulePackage.moduleId
      && sourceRef.revision === modulePackage.revision
      && sourceRef.kind === "clue"
      && sourceRef.id === clueId;
  });
}

function npcKeeperReference(npc: ModuleNpcV1): string {
  const details = [
    npc.description,
    npc.role ? `身份：${npc.role}` : "",
    npc.motivation ? `动机：${npc.motivation}` : "",
    npc.traits.length > 0 ? `扮演提示：${npc.traits.join("、")}` : "",
  ].filter((value) => value.trim().length > 0);
  return details.join("\n") || "模组没有补充这位人物的 KP 参考。";
}

function shortReference(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= 180 ? compact : `${compact.slice(0, 180).trimEnd()}…`;
}

function moduleClueSearchText(clue: ModuleClueV1): string {
  return [clue.name, clue.description, clue.revealText]
    .join("\n")
    .toLocaleLowerCase();
}

function activeModuleSceneSourceId(
  world: RoomWorldStateV2,
  modulePackage: ModulePackageV1,
): string | undefined {
  const activeScene = world.activeSceneEntityId
    ? world.entities.get(world.activeSceneEntityId)
    : undefined;
  if (!activeScene || activeScene.kind !== "scene") return undefined;
  const sourceRef = activeScene.data.sourceRef;
  if (
    !isRecord(sourceRef)
    || sourceRef.moduleId !== modulePackage.moduleId
    || sourceRef.revision !== modulePackage.revision
    || sourceRef.kind !== "scene"
    || typeof sourceRef.id !== "string"
  ) return undefined;
  return modulePackage.scenes.some(({ id }) => id === sourceRef.id)
    ? sourceRef.id
    : undefined;
}

function boardCenter(board: BoardV1): BoardPointV1 { return { x: Math.round(board.logicalSize.width / 2), y: Math.round(board.logicalSize.height / 2) }; }
function clampTarget(value: number) { return Number.isFinite(value) ? Math.max(1, Math.min(100, Math.round(value))) : 1; }
function difficultyLabel(value: CheckDifficulty) { return value === "regular" ? "普通" : value === "hard" ? "困难" : "极难"; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

function friendlyInvestigationError(error: unknown): string {
  if (error instanceof RoomCommandRejectedError) {
    switch (error.code) {
      case "PAUSED": return "房主暂时离线，房间已经暂停。连接恢复后再试。";
      case "FORBIDDEN": return "你现在不能执行这个操作。内容可能只给部分人看，或已被 KP 设为只读。";
      case "CONFLICT": return "另一位成员刚刚更新了这里。等画面刷新后，再试一次。";
      case "INVALID": return "这次操作没有完成，请检查填写的内容后再试。";
      case "INTERNAL": return "刚才的操作没有完成。你的房间记录没有丢失，请稍后再试。";
    }
  }
  const message = error instanceof Error ? error.message : "";
  if (/audience|受众/i.test(message)) {
    return "这项内容只给部分人看，不能放到可见范围更大的画面上，以免泄露给其他玩家。";
  }
  if (/revision|conflict|版本冲突/i.test(message)) {
    return "另一位成员刚刚更新了这里。等画面刷新后，再试一次。";
  }
  const reducerExplanation = friendlyHostReducerError(message);
  if (reducerExplanation) return reducerExplanation;
  if (/^(请先|当前画面|当前没有|地点“|人物“|线索“|拖入的场景|房主当前离线|席位认证)/.test(message)) {
    return message;
  }
  // The host applies commands to its own authoritative reducer, so its
  // failures surface as raw errors instead of classified rejections. An
  // unrecognized reason must still be shown — hiding it behind a generic
  // apology leaves the Keeper unable to understand what happened.
  if (message.trim()) return `刚才的操作没有完成：${message.trim()}`;
  return "刚才的操作没有完成，请稍后再试。";
}

/**
 * The host commits commands to the local reducer directly, so protocol guard
 * failures reach it as raw English `Error`s (see packages/protocol
 * room-world-v2.ts / event-log-v2.ts) rather than the classified
 * RoomCommandRejectedError players receive. Translate the known guards into
 * the same friendly copy.
 */
function friendlyHostReducerError(message: string): string | undefined {
  if (/^check request .+ does not exist$/i.test(message) || /^check .+ was (already )?closed$/i.test(message)) {
    return "这项行动刚刚被撤回或已经结束，不需要再处理它。";
  }
  if (/^check .+ was already authorized$/i.test(message)) {
    return "这项行动刚刚已经有了裁定，不能重复裁定。";
  }
  if (/^check .+ was already rolled$/i.test(message)) {
    return "这次检定已经掷过骰了，以先掷出的结果为准。";
  }
  if (/^check .+ was not authorized$/i.test(message)) {
    return "这次检定还没有得到 KP 允许，等 KP 裁定后再掷骰。";
  }
  if (/^duplicate check request /i.test(message)) {
    return "这项行动已经提交过了，等待 KP 处理即可。";
  }
  if (/^a failed check may only be pushed once$/i.test(message)) {
    return "失败的检定只能强推一次，这次机会已经用掉了。";
  }
  if (/^check .+ outcome was already described$/i.test(message)) {
    return "这次检定的结果已经描述过了，不能再描述一次。";
  }
  if (/^check .+ outcome requires a completed roll$/i.test(message)) {
    return "调查员还没有掷骰，先等骰子落定再描述结果。";
  }
  if (/(does not match .* authorization|result does not match its authorization)/i.test(message)) {
    return "这次掷骰与 KP 允许的检定参数不一致。等画面刷新后，再试一次。";
  }
  if (/^Board .+ is archived$/i.test(message)) {
    return "这个画面已经被收起了，先重新打开或换一个画面。";
  }
  if (/^Board .+ is not visible/i.test(message)) {
    return "这个画面只给部分人看，你现在不能改动它。";
  }
  if (/^character .+ is already referenced by an unowned token/i.test(message)) {
    return "这张角色卡的棋子还没有确定归属，请让 KP 先确认棋子归属。";
  }
  if (/^(only the host may|players may|a player cannot)/i.test(message)) {
    return "你现在不能执行这个操作。内容可能只给部分人看，或已被 KP 设为只读。";
  }
  return undefined;
}

/** Human label for the authorized bonus/penalty dice, if any apply. */
function bonusPenaltyLabelV2({ bonusDice, penaltyDice }: {
  readonly bonusDice: number;
  readonly penaltyDice: number;
}): string | undefined {
  if (bonusDice > 0) return `${bonusDice} 个奖励骰`;
  if (penaltyDice > 0) return `${penaltyDice} 个惩罚骰`;
  return undefined;
}

function characterCheckOptions(character: Coc7Character): Array<{ id: string; name: string; value: number }> {
  const characteristics: Array<{ key: keyof Coc7Character["characteristics"]; name: string }> = [
    { key: "str", name: "力量" },
    { key: "con", name: "体质" },
    { key: "siz", name: "体型" },
    { key: "dex", name: "敏捷" },
    { key: "app", name: "外貌" },
    { key: "int", name: "智力" },
    { key: "pow", name: "意志" },
    { key: "edu", name: "教育" },
    { key: "luck", name: "幸运" },
  ];
  return [
    ...character.skills.map((skill) => ({ id: `skill:${skill.id}`, name: skill.name, value: skill.value })),
    ...characteristics.map(({ key, name }) => ({ id: `characteristic:${key}`, name, value: character.characteristics[key] })),
  ];
}

function hasLiveOrConsumedPushV2(world: RoomWorldStateV2, originalRequestId: string): boolean {
  return [...world.checkRequests.values()]
    .filter(({ pushOfRequestId }) => pushOfRequestId === originalRequestId)
    .some(({ requestId }) => {
      // Once KP has stated a consequence and authorized the push, the player
      // has received the one informed choice allowed by the rules. Declining
      // that authorized roll still consumes it. A pre-authorization rejection
      // or withdrawal only rejects that proposed method, so another genuinely
      // different approach remains possible.
      if (world.checkAuthorizations.has(requestId)) return true;
      const closure = world.checkClosures.get(requestId);
      return closure === undefined || closure.outcome === "no-roll";
    });
}
