import { useEffect, useMemo, useState } from "react";
import { Loader2, Map as MapIcon, Sparkles, Square } from "lucide-react";
import { asModulePackageV1View, extractModuleV2Blueprint, type KeeperGuideV1, type ModulePackageV1 } from "@coc-room/protocol";

import {
  isKeeperGuideRunning,
  keeperGuideRunError,
  startKeeperGuideRun,
  stopKeeperGuideRun,
  subscribeKeeperGuideRuns,
} from "../../ai/keeper-guide";
import { useAppStore } from "../../store/app-store";
import { Button } from "../ui/Button";
import { useSourceReader, type SourceReaderOptions } from "../module/ModuleSourceReaderPane";
import { KeeperPreparationReader, legacyGuideForDisplay } from "./KeeperPreparationReader";
import { LegacyKeeperGuideContent } from "./LegacyKeeperGuideContent";
import { getRepository } from "../../data/repository";
import type { ParserProgress } from "../../lib/module-parser";
import { ModuleProgressCard } from "./ModuleProgressCard";
import { useModuleOriginalPdf } from "./useModuleOriginalPdf";

// 页面切换不影响模组任务；重新打开时继续显示同一次任务的进度和秒表。
const guideProgress = new Map<string, { startedAt: number; progress?: ParserProgress }>();
const guideProgressListeners = new Set<() => void>();
function updateGuideProgress(moduleId: string, value: { startedAt: number; progress?: ParserProgress }) {
  guideProgress.set(moduleId, value);
  for (const listener of guideProgressListeners) listener();
}

/**
 * 运行指引: the keeper's runbook for actually running a parsed module —
 * hidden truth, hook, clue trail with backup paths, timeline, endings, and
 * pacing. Parsing yields elements; this panel adds the layer that tells the
 * keeper what to do with them, and stores it on the module package itself so
 * it survives export and travels into the room workbench.
 */
export function KeeperGuidePanelV2({
  modulePackage,
  onSaved,
  ...options
}: SourceReaderOptions & {
  readonly modulePackage: ModulePackageV1;
  readonly onSaved?: () => Promise<unknown> | void;
}) {
  // 生成任务由模组级管理器持有，页面订阅只同步状态；卸载不会取消任务或丢失保存结果。
  const [runTick, setRunTick] = useState(0);
  const [mountedAt] = useState(Date.now);
  useEffect(() => {
    const listener = () => setRunTick(tick => tick + 1);
    guideProgressListeners.add(listener);
    return () => { guideProgressListeners.delete(listener); };
  }, []);
  useEffect(() => subscribeKeeperGuideRuns(() => {
    setRunTick((tick) => tick + 1);
    void onSaved?.();
  }), [onSaved]);
  void runTick;
  const busy = isKeeperGuideRunning(modulePackage.moduleId);
  const error = keeperGuideRunError(modulePackage.moduleId);
  const guide = modulePackage.keeperGuide;
  const runProgress = guideProgress.get(modulePackage.moduleId);

  const generate = () => {
    const state = useAppStore.getState();
    const startedAt = Date.now();
    updateGuideProgress(modulePackage.moduleId, { startedAt });
    void startKeeperGuideRun({
      modulePackage,
      provider: state.parserProvider,
      model: state.parserProvider === "codex" ? state.codexModel : state.deepseekModel,
      onProgress: progress => updateGuideProgress(modulePackage.moduleId, { startedAt, progress: {
        type: "progress", stage: "keeper-guide", message: progress.stageLabel, ...progress,
      } }),
    });
  };

  const stop = () => stopKeeperGuideRun(modulePackage.moduleId);

  return (
    <details aria-label={`主持参考：${modulePackage.metadata.title}`} className="mt-3 border-t border-zinc-800 pt-2">
      <summary className="flex cursor-pointer items-center gap-1.5 text-xs text-zinc-500 hover:text-zinc-300">
        <MapIcon className="h-3.5 w-3.5" />主持参考 · 仅 KP{guide ? <span className="rounded bg-emerald-950 px-1.5 py-0.5 text-[10px] text-emerald-300">已生成</span> : <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-500">未生成</span>}
      </summary>
      <div className="mt-2 grid gap-2">
        {!busy && <p className="text-xs leading-5 text-zinc-400">AI 会帮你串起案件真相、开场带入话术与人物扮演要点。</p>}
        {busy && <ModuleProgressCard guide startedAt={runProgress?.startedAt ?? mountedAt} progress={runProgress?.progress} />}
        {guide && <KeeperGuideContentV2 {...options} guide={guide} modulePackage={modulePackage} />}
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" className="h-8 text-xs" disabled={busy} onClick={generate}>
            {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Sparkles className="mr-1.5 h-3.5 w-3.5" />}
            {busy ? "正在整理主持参考…" : guide ? "重新整理主持参考" : "生成主持导引"}
          </Button>
          {busy && <Button variant="ghost" className="h-8 text-xs" onClick={stop}><Square className="mr-1.5 h-3 w-3" />停止</Button>}
        </div>
        {error && <p role="alert" className="rounded border border-amber-900/60 bg-amber-950/20 p-2 text-xs leading-5 text-amber-200">
          {/MODULE_REVISION_CONFLICT|已有新修改|最新版本/u.test(error)
            ? "书架已有新版，之前的修改没有被覆盖。请打开最新版核对主持参考。"
            : "主持参考尚未完成。可以先查阅场景、人物和线索，照常开团。"}
        </p>}
      </div>
    </details>
  );
}

/** The live desk and library read the same preparation, including its evidence. */
export function KeeperGuideContentV2({ guide, modulePackage, sourceText: suppliedText, sourceTextBySourceId, onJumpToSource, originalPdf: suppliedPdf }: SourceReaderOptions & {
  readonly guide: KeeperGuideV1;
  readonly modulePackage?: ModulePackageV1;
}) {
  const [source, setSource] = useState<{ moduleId: string; revision: number; text: string }>();
  const storedPdf = useModuleOriginalPdf(suppliedPdf ? undefined : modulePackage);
  const originalPdf = suppliedPdf ?? storedPdf;
  useEffect(() => {
    // 只回填当前模组修订的本机原文；父级已提供核对映射时不再发起重复读取。
    if (!guide.preparation || !modulePackage || suppliedText !== undefined || sourceTextBySourceId !== undefined) return;
    let active = true;
    void getRepository().then((repository) => repository.getModule(modulePackage.moduleId, modulePackage.revision))
      .then((stored) => { if (active) setSource({ moduleId: modulePackage.moduleId, revision: modulePackage.revision, text: stored?.sourceText ?? "" }); })
      .catch(() => { if (active) setSource(undefined); });
    return () => { active = false; };
  }, [modulePackage?.moduleId, modulePackage?.revision, Boolean(guide.preparation), suppliedText, sourceTextBySourceId]);
  const sourceText = suppliedText ?? (source && source.moduleId === modulePackage?.moduleId && source.revision === modulePackage.revision ? source.text : "");
  const reader = useSourceReader(modulePackage, { sourceText, sourceTextBySourceId, onJumpToSource, originalPdf });
  const prepared = useMemo(() => !modulePackage || modulePackage.keeperGuide === guide ? modulePackage
    : asModulePackageV1View({ ...(extractModuleV2Blueprint(modulePackage) ?? modulePackage), keeperGuide: guide }), [modulePackage, guide]);
  if (!guide.preparation || !prepared) return <LegacyKeeperGuideContent guide={legacyGuideForDisplay(guide, modulePackage)} modulePackage={modulePackage} />;
  const hasLegacySupplement = guide.clueTrail.length || guide.timeline.length || guide.endings.length || guide.pacing
    || (guide.truth && guide.truth !== guide.preparation.truth.text) || (guide.hook && guide.hook !== guide.preparation.hook.text);
  return <>
    <KeeperPreparationReader key={`${prepared.moduleId}:${prepared.revision}`} modulePackage={prepared} sourceText={sourceText} reader={reader} />
    {reader.drawer}
    {Boolean(hasLegacySupplement) && <details aria-label="旧版补充参考" className="mt-3 border-t border-zinc-800 pt-3"><summary className="cursor-pointer text-xs text-zinc-400">旧版补充参考</summary><div className="mt-3"><LegacyKeeperGuideContent guide={legacyGuideForDisplay(guide, modulePackage)} modulePackage={modulePackage} /></div></details>}
  </>;
}
