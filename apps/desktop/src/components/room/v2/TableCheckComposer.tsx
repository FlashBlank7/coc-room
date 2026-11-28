import { sessionCanKeep } from "./table-authority-ui";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { tableCheckTarget, type CheckDifficulty, type CheckTableAction, type RoomWorldStateV2, type TableCheckParticipant } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { createPortal } from "react-dom";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { tableCharacters } from "../../../lib/table-seating";

export interface TableCheckComposerHandle { submitAttached(): Promise<boolean>; attach(): void }
export interface TableCheckPreset { skill: string; difficulty: CheckDifficulty }
interface CheckDraft { skill: string; difficulty: CheckDifficulty; message: string }
export const TABLE_SKILL_DRAG_MIME = "application/x-coc-room-table-check";
export function parseTableCheckDrop(transfer: Pick<DataTransfer, "getData">): TableCheckPreset | undefined {
  try { const value: unknown = JSON.parse(transfer.getData(TABLE_SKILL_DRAG_MIME));
    if (value && typeof value === "object" && "skill" in value && typeof value.skill === "string" && value.skill.trim().length > 0 && value.skill.length <= 160 && "difficulty" in value && ["regular", "hard", "extreme"].includes(String(value.difficulty))) return value as TableCheckPreset;
  } catch { /* Not a check drag. */ }
}
export interface TableCheckComposerProps {
  session: RoomSessionV2; world: RoomWorldStateV2; disabled?: boolean; preset?: TableCheckPreset;
  compact?: boolean;
  message: string; setMessage?(text: string): void; onConsumed?(): void; onAttachmentChange?(attached: boolean): void; onDetach?(): void; onError?(message?: string): void;
}
export const TableCheckComposer = forwardRef<TableCheckComposerHandle, TableCheckComposerProps>(function TableCheckComposer({ session, world, disabled, preset, compact, message, onConsumed, onAttachmentChange, onDetach, onError }, ref) {
  const [attached, setAttached] = useState(false);
  const [skill, setSkill] = useState("");
  const [difficulty, setDifficulty] = useState<CheckDifficulty>("regular");
  const [selected, setSelected] = useState<string[]>([]);
  const [overrides, setOverrides] = useState<Record<string, { target?: number; difficulty?: CheckDifficulty }>>({});
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<CheckDraft>();
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const skillInputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const inFlight = useRef(false);
  const allowed = true;
  const characters = tableCharacters(world).filter((character) => sessionCanKeep(session) || character.ownerPeerId === session.localSeat.seatId);
  useEffect(() => { onAttachmentChange?.(attached); }, [attached, onAttachmentChange]);
  useEffect(() => { if (compact && attached) skillInputRef.current?.focus({ preventScroll: true }); }, [compact, attached]);
  useEffect(() => { if (preset) { setAttached(true); setSkill(preset.skill); setDifficulty(preset.difficulty); } }, [preset]);
  const participantsFor = (draft: Pick<CheckDraft, "skill" | "difficulty">): TableCheckParticipant[] => characters.filter((character) => selected.includes(character.id) || (!sessionCanKeep(session) && characters.length === 1 && selected.length === 0)).map((character) => {
    const seat = [...world.tableSeats.values()].find((entry) => entry.characterId === character.id);
    return { seatId: seat ? seat.occupantSeatId ?? seat.keeperSeatId : character.ownerPeerId, characterId: character.id, characterName: character.name,
      target: overrides[character.id]?.target ?? tableCheckTarget(world, character.id, draft.skill) ?? 0,
      difficulty: overrides[character.id]?.difficulty ?? draft.difficulty, bonusDice: 0, penaltyDice: 0 };
  });
  const participants = participantsFor({ skill, difficulty });
  useEffect(() => { if (pending) dialogRef.current?.querySelector<HTMLInputElement>("input[type=checkbox]")?.focus(); }, [Boolean(pending)]);
  const reportError = (cause: unknown) => { const value = cause instanceof Error ? cause.message : String(cause); setError(value); onError?.(value); };
  const closeSelection = () => { if (inFlight.current) return; setPending(undefined); setSelected([]); setError(undefined); returnFocus.current?.focus(); };
  const commit = async (draft: CheckDraft): Promise<boolean> => {
    if (disabled || busy || inFlight.current || !allowed) throw new Error("当前不能发送检定");
    try {
      const entries = participantsFor(draft);
      if (!draft.skill.trim() || draft.skill.trim().length > 160 || !entries.length) throw new Error("请选择调查员与检定项目");
      if ((sessionCanKeep(session) || world.tableChecks.autonomousChecks) && entries.some(entry => !Number.isInteger(entry.target) || entry.target < 1 || entry.target > 100)) throw new Error("每人检定值必须是 1 至 100 的整数");
      if (entries.some(entry => !["regular", "hard", "extreme"].includes(entry.difficulty))) throw new Error("请选择有效的检定难度");
      if (new Set(entries.map(entry => entry.seatId)).size !== entries.length) throw new Error("每位参与者一次只能选择一名调查员");
      if ((sessionCanKeep(session) || world.tableChecks.autonomousChecks) && draft.message.trim().length > 1000) throw new Error("检定说明最多 1000 字，请调整后发送");
      inFlight.current = true; setBusy(true); setError(undefined); onError?.(undefined);
      if (!sessionCanKeep(session) && !world.tableChecks.autonomousChecks) {
        const participant = entries[0]!;
        await session.submitConfirmed({ type: "check.requested", audience: { kind: "room" }, payload: { requestId: crypto.randomUUID(), characterId: participant.characterId, characterName: participant.characterName, skillName: draft.skill.trim(), suggestedSkillName: draft.skill.trim(), suggestedDifficulty: draft.difficulty, ...(participant.target ? { proposedTarget: participant.target } : {}), reason: draft.message.trim() || `申请${{ regular: "常规", hard: "困难", extreme: "极难" }[draft.difficulty]}${draft.skill.trim()}检定` } });
      } else {
        const action: CheckTableAction = { kind: "checkTable.create", id: crypto.randomUUID(), skill: draft.skill.trim(), reason: draft.message.trim(), participants: entries };
        await session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action } });
      }
      onConsumed?.(); setPending(undefined); setSelected([]); setAttached(false); return true;
    } catch (cause) { reportError(cause); throw cause; }
    finally { inFlight.current = false; setBusy(false); }
  };
  const submit = async (): Promise<boolean> => {
    if (!attached) return false;
    if (pending) return true;
    if (disabled || busy || inFlight.current) throw new Error("当前不能发送检定");
    if (!skill.trim()) { const cause = new Error("请先选择检定项目"); reportError(cause); throw cause; }
    if (sessionCanKeep(session) && !participants.length) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setError(undefined); onError?.(undefined); setPending({ message, skill, difficulty }); return true;
    }
    return commit({ message, skill, difficulty });
  };
  const participantFields = (draft: Pick<CheckDraft, "skill" | "difficulty">) => {
    const entries = participantsFor(draft);
    return <div className="space-y-2">{characters.length === 0 && <p className="text-xs text-amber-300">请先在桌上放置调查员角色卡。</p>}{characters.map(character => {
      const entry = entries.find(item => item.characterId === character.id);
      return <div key={character.id} className="flex flex-wrap items-center gap-2 text-xs">
        <label><input type="checkbox" checked={Boolean(entry)} disabled={disabled || busy || !sessionCanKeep(session) && characters.length === 1} onChange={event => setSelected(event.target.checked ? sessionCanKeep(session) ? [...new Set([...selected, character.id])] : [character.id] : selected.filter(value => value !== character.id))} /> {character.name}</label>
        {entry && <><label>检定值 <input aria-label={`${character.name}检定值`} className="w-16 rounded bg-zinc-900 p-1" type="number" min={1} max={100} disabled={disabled || busy || !sessionCanKeep(session)} value={Number.isFinite(entry.target) && entry.target !== 0 ? entry.target : ""} onChange={event => setOverrides({ ...overrides, [character.id]: { ...overrides[character.id], target: event.target.value === "" ? NaN : Number(event.target.value) } })} /></label>{sessionCanKeep(session) && <select aria-label={`${character.name}检定难度`} className="rounded bg-zinc-900 p-1" disabled={disabled || busy} value={entry.difficulty} onChange={event => setOverrides({ ...overrides, [character.id]: { ...overrides[character.id], difficulty: event.target.value as CheckDifficulty } })}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select>}</>}
      </div>;
    })}</div>;
  };
  useImperativeHandle(ref, () => ({ submitAttached: submit, attach: () => setAttached(true) }));
  if (!allowed || compact && !attached) return null;
  return <section aria-label="聊天附加检定" className="rounded-lg border border-zinc-700 p-2">
    <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="secondary" className={compact ? "h-7 px-2 text-xs" : undefined} disabled={disabled || busy} aria-label={attached ? "取消附加检定" : "加号展开检定栏目"} aria-expanded={attached} onClick={() => {setAttached(!attached);if(attached) onDetach?.();}}>{attached ? "− 取消附加检定" : "+ 检定"}</Button>{!compact && <span className="text-xs text-zinc-400">{attached ? "发送聊天时一并发起；说明对全员可见。" : "可从技能卡或这里发起检定。"}</span>}</div>
    {attached && !pending && <div className="mt-2 grid gap-2">
      <Input ref={skillInputRef} aria-label="附加检定项目" list="table-check-skills" disabled={disabled || busy} value={skill} maxLength={160} onChange={(event) => { setSkill(event.target.value); setOverrides({}); }} placeholder="技能或属性" />
      <datalist id="table-check-skills">{[...new Set(characters.flatMap((character) => character.skills.map((entry) => entry.name)))].map((name) => <option key={name} value={name} />)}</datalist>
      <label className="text-xs">{sessionCanKeep(session) ? "统一难度" : "申请难度"} <select aria-label="附加检定难度" className="rounded bg-zinc-900 p-1" disabled={disabled || busy} value={difficulty} onChange={(event) => setDifficulty(event.target.value as CheckDifficulty)}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select></label>
      {!compact && <div aria-label="可拖动检定技能" className="flex flex-wrap gap-1">{[...new Set(characters.flatMap((character) => character.skills.map((entry) => entry.name)))].map((name) => <button type="button" draggable key={name} className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300" onDragStart={(event) => { event.dataTransfer.setData(TABLE_SKILL_DRAG_MIME, JSON.stringify({ skill: name, difficulty })); event.dataTransfer.effectAllowed = "copy"; }} onClick={() => { setSkill(name); setOverrides({}); }}>{name}</button>)}</div>}
      {participantFields({ skill, difficulty })}
    </div>}
    {error && !pending && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
    {pending && createPortal(<div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeSelection(); }
      if (event.key === "Tab") {
        const fields = [...dialogRef.current?.querySelectorAll<HTMLElement>('input:not(:disabled),select:not(:disabled),button:not(:disabled)') ?? []];
        const first = fields[0]; const last = fields.at(-1);
        if (!first) event.preventDefault();
        else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="选择检定调查员" aria-describedby="pending-check-description" className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-xl border border-brass/40 bg-zinc-950 p-5 shadow-2xl">
        <h3 className="font-display text-xl text-brass">选择本次检定的调查员</h3><p className="mt-2 text-sm text-zinc-300">{pending.skill} · {{ regular: "常规", hard: "困难", extreme: "极难" }[pending.difficulty]}</p>
        <p id="pending-check-description" className="my-3 whitespace-pre-wrap rounded border border-zinc-800 bg-zinc-900 p-3 text-sm">{pending.message.trim() || "本次没有附加说明。"}</p>
        {participantFields(pending)}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={busy} onClick={closeSelection}>取消，继续编辑</Button><Button disabled={disabled || busy || !participantsFor(pending).length} onClick={() => void commit(pending).catch(() => undefined)}>{busy ? "正在发送…" : "确认目标并发送检定"}</Button></div>
      </div>
    </div>, document.body)}
  </section>;
});
