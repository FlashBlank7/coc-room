import { useEffect, useMemo, useState } from "react";
import type { ParserProgress } from "../../lib/module-parser";

const steps = ["① 切分与视觉识别", "② 场景与人物抽取", "③ 线索与检定抽取", "④ 主持导引与消歧"];

export function ModuleProgressCard({ progress, startedAt, guide = false, complete = false }: {
  progress?: ParserProgress;
  startedAt: number;
  guide?: boolean;
  complete?: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  const heartbeatAt = useMemo(() => Date.now(), [startedAt, progress?.elapsedMs]);
  useEffect(() => {
    setNow(Date.now());
    if (complete) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [startedAt, complete]);
  // 比例只取服务端进度；本地时钟与心跳都不能制造已完成的工作量。
  const fraction = complete ? 1 : Math.max(0, Math.min(1, progress?.fraction ?? progress?.progress ?? 0));
  const percent = Math.round(fraction * 100);
  const elapsed = Math.floor(Math.max(0, now - startedAt, (progress?.elapsedMs ?? 0) + Math.max(0, now - heartbeatAt)) / 1_000);
  const clock = `${Math.floor(elapsed / 60).toString().padStart(2, "0")}:${(elapsed % 60).toString().padStart(2, "0")}`;
  const index = guide ? 4 : Math.max(1, Math.min(4, progress?.stageIndex ?? 1));
  const label = complete ? (guide ? "主持参考已整理完成" : "模组已整理完成")
    : progress?.stageLabel && !/\bwaiting\b/iu.test(progress.stageLabel) ? progress.stageLabel
      : guide ? "正在整理主持参考" : "正在整理模组";
  return <section aria-label={guide ? "主持参考整理进度" : "模组整理进度"} className="grid gap-3 rounded-xl border border-brass/40 bg-brass/5 p-4">
    <div className="flex items-center justify-between gap-3 text-sm"><p role="status" className="min-w-0 text-zinc-200">{label}{!complete && progress?.batchCompleted !== undefined && progress.batchTotal !== undefined && ` · 已完成 ${progress.batchCompleted}/${progress.batchTotal} 批`}</p><span className="shrink-0 tabular-nums text-brass">{percent}%</span></div>
    <div role="progressbar" aria-label="整理进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-2 overflow-hidden rounded-full bg-zinc-800"><div className="h-full rounded-full bg-brass transition-[width] duration-700 ease-out motion-reduce:transition-none" style={{ width: `${fraction * 100}%` }} /></div>
    <ol aria-label="整理步骤" className="flex flex-wrap gap-2">{steps.map((step, position) => <li key={step} aria-current={!complete && position + 1 === index ? "step" : undefined} className={`rounded-full border px-2.5 py-1 text-xs ${complete || position + 1 < index ? "border-emerald-800/60 text-emerald-300" : position + 1 === index ? "border-brass/60 bg-brass/10 text-brass" : "border-zinc-800 text-zinc-500"}`}>{step}</li>)}</ol>
    <p className="text-xs tabular-nums text-zinc-400">已耗时 {clock}</p>
  </section>;
}
