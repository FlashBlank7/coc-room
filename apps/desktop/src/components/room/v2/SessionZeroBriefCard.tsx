import { copyKey } from "./room-publication-copy";
import { useMemo } from "react";
import { getModuleSessionZero, type ModulePackageV1, type SessionZeroBriefV1 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";
import { CHARACTERISTIC_DIFF_LABELS } from "../../../lib/rules/chargen-rules-engine";

const labels = new Map(Object.entries(CHARACTERISTIC_DIFF_LABELS));

// 玩家卷宗只读已公开字段。主持备忘单独读取，绝不作为开场正文。
export function SessionZeroBriefCard({ session, brief = session.world?.activeModule?.sessionZeroBrief, keeperPkg }: {
  session: RoomSessionV2;
  brief?: SessionZeroBriefV1;
  keeperPkg?: ModulePackageV1;
}) {
  const active = session.world?.activeModule;
  const canRead = sessionCanUseHumanKeeperWorkbench(session) && !!active
    && keeperPkg?.moduleId === active.moduleId && keeperPkg.revision === active.revision;
  const notes = useMemo(() => canRead && keeperPkg ? getModuleSessionZero(keeperPkg)?.kpPacingNotes : undefined,
    [canRead, keeperPkg]);
  const hooks = useMemo(() => {
    const rows = brief?.investigatorHooks ?? [];
    const unique = new Map<string, typeof rows[number]>();
    for (const row of rows) {
      const key = copyKey(row.title);
      const previous = unique.get(key);
      if (!previous || row.summary.trim().length > previous.summary.trim().length) unique.set(key, row);
    }
    return [...unique.values()];
  }, [brief?.investigatorHooks]);
  const rules = brief?.charCreationRules;
  const caps = Object.entries(rules?.attributeCaps ?? {}).map(([name, value]) =>
    `${labels.get(name.toLowerCase()) ?? name} ≤ ${value}`);
  const hasBrief = brief?.eraSetting || brief?.publicPitch || rules?.pointBuyBudget || rules?.recommendedSkills?.length
    || caps.length || hooks.length || brief?.contentWarnings?.length;
  if (!hasBrief && !notes?.length) return null;
  return <>
    {!!hasBrief && <article aria-label="本团入场卷宗" className="grid min-w-0 gap-3 break-words rounded-xl border border-brass/35 bg-gradient-to-br from-amber-950/40 via-zinc-950 to-zinc-900 p-4 text-sm leading-relaxed shadow-inner sm:p-5">
      <header className="flex flex-wrap items-center gap-3">
        <h3 className="font-serif text-xl tracking-widest text-brass">本团入场卷宗</h3>
        {brief?.eraSetting && <span className="rounded-lg border border-brass/30 px-2 py-1 text-xs text-amber-100">{brief.eraSetting}</span>}
      </header>
      {brief?.publicPitch && <p className="whitespace-pre-wrap font-serif text-base leading-7 text-ink">{brief.publicPitch}</p>}
      {rules?.pointBuyBudget && <p>建议购点 <strong className="text-brass">{rules.pointBuyBudget} 点</strong></p>}
      {!!caps.length && <p>属性上限　{caps.join("、")}</p>}
      {!!rules?.recommendedSkills?.length && <p>推荐技能　{rules.recommendedSkills.join("、")}</p>}
      {!!hooks.length && <div className="flex flex-wrap items-start gap-2">
        {hooks.map(hook => <details key={hook.id} className="max-w-full rounded-2xl border border-brass/25 bg-brass/5 px-3 py-1 open:w-full">
          <summary className="cursor-pointer text-brass">{hook.title}</summary>
          <p className="whitespace-pre-wrap py-2 text-zinc-300">{hook.summary}</p>
        </details>)}
      </div>}
      {!!brief?.contentWarnings?.length && <p className="border-t border-brass/20 pt-2 text-xs text-amber-200/85">内容提醒　{brief.contentWarnings.join("、")}</p>}
    </article>}
    {!!notes?.length && <details className="min-w-0 rounded-lg border border-zinc-700/70 bg-zinc-950/70 p-3 text-sm">
      <summary className="cursor-pointer text-zinc-300">守秘人开场控场备忘 · 仅 KP</summary>
      <ul className="mt-2 list-inside list-disc space-y-2">{notes.map((note, index) =>
        <li key={index} className="whitespace-pre-wrap break-words leading-6 text-zinc-300">{note}</li>)}</ul>
    </details>}
  </>;
}
