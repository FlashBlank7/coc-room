import type { ReactNode } from "react";
import { createPublicChargenPreviewDto, type PublicChargenPreviewDto } from "@coc-room/protocol";
import { RoomTaskDialog } from "../../room/v2/RoomTaskDialog";

export const CHARGEN_STAT_LABELS = [
  ["str", "力量"], ["con", "体质"], ["siz", "体型"], ["dex", "敏捷"], ["app", "外貌"],
  ["int", "智力"], ["pow", "意志"], ["edu", "教育"], ["luck", "幸运"],
] as const;

export function chargenDiceCallouts(stats: PublicChargenPreviewDto["characteristics"] = {}): string[] {
  const { str, siz, luck, app, int, con } = stats;
  return [
    str !== undefined && str >= 80 && siz !== undefined && siz <= 45 && `💪 力量 ${str} / 体型 ${siz} · 袖珍猛男！`,
    luck !== undefined && luck >= 80 && "🍀 欧皇附体",
    luck !== undefined && luck <= 30 && "💀 幸运堪忧",
    app !== undefined && app >= 80 && "✨ 颜值担当",
    int !== undefined && int >= 80 && "🧠 智商碾压",
    con !== undefined && con <= 35 && "🩺 脆皮警告",
  ].filter((label): label is string => typeof label === "string");
}

export interface LiveChargenSpectatorModalProps {
  preview?: PublicChargenPreviewDto;
  onClose(): void;
  seatLabel?: string;
  headerActions?: ReactNode;
  children?: ReactNode;
}

/** Only public dice data crosses the render boundary. */
export function LiveChargenSpectatorModal({ preview, onClose, seatLabel, headerActions, children }: LiveChargenSpectatorModalProps) {
  let current: ReturnType<typeof createPublicChargenPreviewDto> | undefined;
  try { current = preview && createPublicChargenPreviewDto(preview); } catch { current = undefined; }
  const latest = current?.recentRoll;
  const callouts = chargenDiceCallouts(current?.characteristics);
  return <RoomTaskDialog title="🎲 天命投点围观小剧场" zoom onClose={onClose} headerActions={headerActions}>
    <div aria-live="polite" className="grid gap-3">
      <p className="text-sm text-zinc-300">{seatLabel || current?.displayName || "调查员"}{current && <span className="ml-2 text-brass">第 {current.rollSetNumber} 组投点</span>}</p>
      <dl aria-label="九维投点" className="grid grid-cols-3 gap-2">
        {CHARGEN_STAT_LABELS.map(([key, label]) => <div key={key} className={`rounded-lg border p-2 ${latest?.characteristic === key ? "border-brass bg-brass/10" : "border-zinc-800 bg-zinc-900/70"}`}>
          <dt className="text-xs text-zinc-400">{label}</dt>
          <dd className="text-lg tabular-nums text-brass">{current?.characteristics?.[key] ?? "—"}</dd>
        </div>)}
      </dl>
      {latest && <p className="rounded-lg border border-brass/30 p-3 text-sm">刚投出 {CHARGEN_STAT_LABELS.find(([key]) => key === latest.characteristic)?.[1]}：{latest.formula} · 骰点 {latest.dice.join("、")} → <b>{latest.total}</b>（{latest.source === "table_witnessed" ? "本桌现场见证" : "场外本机投骰"}）</p>}
      {callouts.length > 0 && <ul className="flex flex-wrap gap-2">{callouts.map(chip => <li key={chip} className="rounded-full border border-brass/25 px-2 py-1 text-xs text-brass">{chip}</li>)}</ul>}
      <p className="text-xs text-zinc-400">{current ? "只公开已投出的骰点。" : "尚无公开骰点。若对方继续投点，这里会自动更新。"}</p>
    </div>
    {children}
  </RoomTaskDialog>;
}
