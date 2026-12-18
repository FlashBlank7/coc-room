import { ModuleRichText } from "../module/ModuleRichText";
import { resolveKeeperGuideText, type ModulePackageV1 } from "@coc-room/protocol";
import { clueDiscoveryForText, publicClueVariantKey } from "../../lib/clue-discovery";
import { GuideNote } from "./KeeperPreparationReader";
import type { SourceReaderOptions } from "../module/ModuleSourceReaderPane";
import { displayModuleTitle, moduleEntityDisplayNames } from "../../lib/module-source-slicer";

/** 仅 KP 核对发现条件；发布动作始终只使用选定的公开正文。 */
export function ClueDiscoveryGuidance({ modulePackage, clueId, publicText, compact = false, sourceText, originalPdf, sourceTextBySourceId, onJumpToSource }: SourceReaderOptions & {
  modulePackage: ModulePackageV1; clueId: string; publicText: string; compact?: boolean;
}) {
  const { drafts, needsReview } = clueDiscoveryForText(modulePackage, clueId, publicText);
  if (!drafts.length) return null;
  const names = moduleEntityDisplayNames(modulePackage);
  return <div className="grid gap-2" aria-label={`发现条件：${displayModuleTitle(names.get(clueId) ?? "", names, "线索")}`}>
    <p className="text-[11px] text-amber-200">仅 KP · 先核对发现条件</p>
    {needsReview && <p className="text-xs text-amber-200">当前公开正文与草稿不同，请对照下列版本核对发现条件。</p>}
    {drafts.length > 1 && <p className="text-xs text-zinc-400">以下是不同的发现途径，按玩家实际经过核对。</p>}
    {drafts.map((draft) => <div key={publicClueVariantKey(draft)} className="grid gap-1">
      {compact ? <div className="text-xs leading-5 text-amber-200/80">{resolveKeeperGuideText(draft.when.title, names, "发现条件")}：<ModuleRichText text={resolveKeeperGuideText(draft.when.text, names, "详见原文")} /></div> : <GuideNote note={draft.when} modulePackage={modulePackage} sourceText={sourceText} originalPdf={originalPdf} sourceTextBySourceId={sourceTextBySourceId} onJumpToSource={onJumpToSource} />}
      {needsReview && <div className="text-xs leading-5 text-zinc-400">对应公开草稿：<ModuleRichText text={displayModuleTitle(draft.text, names)} /></div>}
    </div>)}
  </div>;
}
