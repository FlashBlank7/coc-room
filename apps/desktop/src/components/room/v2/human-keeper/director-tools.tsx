import { useEffect, useMemo, useRef, useState } from "react";
import {
  createPublicTextResolver, moduleEntityDisplayNames, sanitizeModuleDisplayText,
  type BoardV1, type ModulePackageV1, type RoomEventViewV2, type RoomWorldStateV2,
} from "@coc-room/protocol";
import { coalesceSourceReferences } from "../../../../lib/module-source-slicer";
import type { RoomSessionV2 } from "../../../../network/RoomSessionV2";
import { useSourceReader, type SourceReaderOptions } from "../../../module/ModuleSourceReaderPane";
import { indexModuleLocationReferences, resolvePublishedModuleLocationId } from "../TableActivities.helpers";
import { sessionCanUseHumanKeeperWorkbench } from "../table-authority-ui";
import { activeStageSource, directorChecks, directorIndex } from "./sandbox-decks";

export interface DirectorProps extends SourceReaderOptions {
  modulePackage: ModulePackageV1;
  world: RoomWorldStateV2;
  eventViews?: readonly RoomEventViewV2[];
  session: RoomSessionV2;
  board?: BoardV1;
  readOnly?: boolean;
  onError?(message?: string): void;
}

export function isCurrentModule(world: RoomWorldStateV2, pkg: ModulePackageV1) {
  return !world.activeModule || (world.activeModule.moduleId === pkg.moduleId && world.activeModule.revision === pkg.revision);
}

export function useDirectorTools(props: DirectorProps) {
  const { modulePackage: pkg, world, session, readOnly, onError } = props;
  const reader = useSourceReader(pkg, props);
  const names = useMemo(() => moduleEntityDisplayNames(pkg), [pkg]);
  const display = (text: string) => sanitizeModuleDisplayText(text, names, "");
  const publicText = useMemo(() => createPublicTextResolver(pkg), [pkg]);
  const index = useMemo(() => directorIndex(pkg), [pkg]);
  const [canvasIds, setCanvasIds] = useState<ReadonlyMap<string, string>>(new Map());
  const sites = useMemo(() => Object.values(world.tableActivities.locations).filter(site => site.sourceLocationId
    && site.sourceModuleId === pkg.moduleId && (site.sourceRevision === undefined || site.sourceRevision <= pkg.revision)), [world.tableActivities.locations, pkg]);
  const hasCanvasSources = sites.length > 0;
  useEffect(() => {
    if (!hasCanvasSources) return;
    let live = true;
    void indexModuleLocationReferences(pkg, sites).then(ids => { if (live) setCanvasIds(ids); }, () => undefined);
    return () => { live = false; };
  }, [pkg, sites, hasCanvasSources]);
  const publishedLocations = useMemo(() => {
    const locations = new Map<string, typeof sites[number]>();
    // 只复用同一模组可唯一接回的公开文字；修订升级不重置玩家已经见过的地点。
    for (const site of sites) {
      if (!site.sourceLocationId) continue;
      const id = resolvePublishedModuleLocationId(pkg, site, canvasIds);
      if (!id) continue;
      const previous = locations.get(id);
      if (!previous || (previous.locationId !== world.activeSceneEntityId && site.text.trim())) locations.set(id, site);
    }
    return locations;
  }, [sites, canvasIds, pkg, world.activeSceneEntityId]);
  const stage = activeStageSource(world, pkg, canvasIds);
  const local = useMemo(() => index.local(stage), [index, stage]);
  const checks = useMemo(() => directorChecks(world, props.eventViews), [world, props.eventViews]);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (operation: () => Promise<void>, failure: string) => {
    if (lock.current || readOnly) return;
    lock.current = true;
    setBusy(true);
    setError("");
    onError?.(undefined);
    try {
      const latest = session.world;
      if (!sessionCanUseHumanKeeperWorkbench(session, latest) || !isCurrentModule(latest, pkg)
        || (world.activeModule && !latest.activeModule) || latest.roomId !== world.roomId) {
        setError("房间、模组或席位已变更，请重新打开导演台。");
        return;
      }
      await operation();
    } catch (error) {
      if (error instanceof Error && error.message.includes("版本不支持新版舞台操作")) {
        failure = "有成员的客户端不支持新版舞台操作，请更新后重试。";
      }
      setError(failure);
      onError?.(failure);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return { ...props, pkg, reader, display, publicText, names, stage, local, checks, index, publishedLocations,
    disabled: !!readOnly || busy, run, error };
}

export type DirectorTools = ReturnType<typeof useDirectorTools>;

export function SourceLink({ tools, refs }: {
  tools: DirectorTools;
  refs: Parameters<typeof coalesceSourceReferences>[0];
}) {
  const { reader, onJumpToSource, originalPdf } = tools;
  const sources = useMemo(() => coalesceSourceReferences(refs, reader.texts), [refs, reader.texts]);
  // 已核对的精确位置优先。只有引文、没有唯一位置时，保留原文摘录供 KP 核对。
  const target = sources.find(row => row.canLocate)
    ?? sources.find(row => row.end > row.start && (onJumpToSource || originalPdf) && !reader.texts.has(row.sourceId));
  if (!target) {
    const excerpt = sources.find(row => row.excerpt)?.excerpt;
    return excerpt ? <details className="text-xs text-brass"><summary className="cursor-pointer">核对原文</summary>
      <blockquote className="whitespace-pre-wrap text-zinc-300">{excerpt}</blockquote></details> : null;
  }
  return <button type="button" className="shrink-0 text-xs text-brass hover:underline" onClick={() => reader.jump({
    sourceId: target.sourceId, start: target.start, end: target.end, pageNumber: target.pageNumber, excerpt: target.excerpt,
  })}>📖 在原文中定位{target.pageLabel && " · " + target.pageLabel}</button>;
}
