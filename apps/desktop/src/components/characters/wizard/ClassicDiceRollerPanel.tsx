import { useEffect, useRef, useState } from "react";
import { readChargenExtension, resolveCharacterBriefingHouseRules, resolveFullSetRerollLimit, writeChargenExtension,
  type CharacterBriefingV1, type CharacteristicKey, type CharacteristicRollRecordV1, type Coc7Character } from "@coc-room/protocol";
import { commitClassicRollSet, readClassicRollSetNumber, recordManualCharacteristic, recordWitnessedCharacteristic, rollClassicCharacteristic, updateBaseCharacteristics } from "../../../lib/rules/chargen-rules-engine";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";

export const characteristicLabels: Record<CharacteristicKey, string> = {
  str: "力量 STR", con: "体质 CON", siz: "体型 SIZ", dex: "敏捷 DEX", app: "外貌 APP", int: "智力 INT", pow: "意志 POW", edu: "教育 EDU", luck: "幸运 LUCK",
};
export type RoomCharacteristicRoller = (key: CharacteristicKey, rollSetNumber?: number) => Promise<{ dice: readonly number[]; eventId: string }>;
export type PendingClassicRollSet = { rollSetNumber: number; records: readonly CharacteristicRollRecordV1[] };
export interface ClassicDiceRollerPanelProps {
  character: Coc7Character; onChange(character: Coc7Character): void;
  briefing?: CharacterBriefingV1; inRoom?: boolean; roomRollCharacteristic?: RoomCharacteristicRoller; disabled?: boolean; manualOnly?: boolean;
  onBusyChange?(busy: boolean): void;
  onPendingRollSetChange?(pending: PendingClassicRollSet | undefined): void;
}
const keys = Object.keys(characteristicLabels) as CharacteristicKey[];
const sources = { local: "场外本机投骰", table_witnessed: "本桌现场见证", manual: "手动修改" };

/** Record only the explicitly edited raw scores, retaining unrelated age checks. */
export function recordManualCharacteristicChanges(character: Coc7Character, changes: Partial<Coc7Character["characteristics"]>, options: { effectiveValues?: boolean } = {}): Coc7Character {
  const additions = (Object.entries(changes) as Array<[CharacteristicKey, number]>).map(([key, value]) => recordManualCharacteristic(key, value));
  if (options.effectiveValues) return writeChargenExtension({ ...character, characteristics: { ...character.characteristics, ...changes } }, extension => ({ ...extension,
    characteristicMethod: "manual", characteristicRolls: [...(extension.characteristicRolls ?? []), ...additions],
  }));
  return commitCharacteristicRecords(character, additions);
}

function commitCharacteristicRecords(character: Coc7Character, additions: CharacteristicRollRecordV1[]): Coc7Character {
  const existing = readChargenExtension(character)?.characteristicRolls ?? [];
  additions = additions.filter(record => !record.roomDiceEventId || !existing.some(old => old.roomDiceEventId === record.roomDiceEventId));
  if (!additions.length) return character;
  const next = updateBaseCharacteristics(character, Object.fromEntries(additions.map(record => [record.characteristic, record.total])));
  return writeChargenExtension(next, extension => ({ ...extension,
    characteristicMethod: additions.every(record => record.source === "manual") ? "manual" : "classic_dice",
    characteristicRolls: [...(extension.characteristicRolls ?? []), ...additions],
  }));
}

export function ClassicDiceRollerPanel({ character, onChange, briefing, inRoom, roomRollCharacteristic, disabled, manualOnly, onBusyChange, onPendingRollSetChange }: ClassicDiceRollerPanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [swapFrom, setSwapFrom] = useState<CharacteristicKey>("str");
  const [swapTo, setSwapTo] = useState<CharacteristicKey>("con");
  const flight = useRef(false);
  const mounted = useRef(true);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (flight.current) busyCallback.current?.(false); }; }, []);
  const live = useRef(character); live.current = character;
  const records = readChargenExtension(character)?.characteristicRolls ?? [];
  const rules = resolveCharacterBriefingHouseRules(briefing);
  const rollSetNumber = readClassicRollSetNumber(character);
  const [pending, setPending] = useState<number>();
  const fullLimit = inRoom ? resolveFullSetRerollLimit(briefing) : -1;
  const mayRollSet = fullLimit === -1 || rollSetNumber <= fullLimit;
  const count = (key: CharacteristicKey) => records.filter(record => record.characteristic === key && record.source !== "manual").length;
  const mayRoll = (key: CharacteristicKey) => count(key) === 0 || rules.allowAttributeRerolls === -1 || count(key) <= rules.allowAttributeRerolls;
  const commit = (base: Coc7Character, additions: CharacteristicRollRecordV1[]) => {
    onChange(commitCharacteristicRecords(base, additions));
  };
  const roll = async (requested: CharacteristicKey[], freshSet = false) => {
    if (disabled || flight.current) return;
    if (freshSet && !mayRollSet) return;
    const selected = freshSet ? keys : requested.filter(mayRoll);
    if (!selected.length) return;
    flight.current = true; setBusy(true); busyCallback.current?.(true); setError(undefined);
    let baseline = character;
    const setNumber = freshSet ? rollSetNumber + 1 : rollSetNumber;
    const additions: CharacteristicRollRecordV1[] = [];
    try {
      if (inRoom && !roomRollCharacteristic) throw new Error("当前房间无法记录见证骰，请恢复连接后再投骰，或手动填写。");
      // Keep the public preview on the confirmed set until a new die arrives.
      if (freshSet) setPending(setNumber);
      for (const key of selected) {
        if (!mounted.current) return;
        const rerollIndex = count(key);
        let record: CharacteristicRollRecordV1;
        if (inRoom && roomRollCharacteristic) {
          const result = await roomRollCharacteristic(key, setNumber);
          record = recordWitnessedCharacteristic(key, result.dice, { roomDiceEventId: result.eventId, rerollIndex });
        } else record = rollClassicCharacteristic(key, { rerollIndex });
        if (!mounted.current) return;
        if (live.current !== baseline) throw new Error("草稿已发生变化；本次骰点仍保留在房间记录，请核对后再采用。");
        if (freshSet) {
          additions.push(record);
          onPendingRollSetChange?.({ rollSetNumber: setNumber, records: [...additions] });
          continue;
        }
        // Every confirmed event becomes a checkpoint before requesting the next roll.
        const next = commitCharacteristicRecords(baseline, [record]);
        live.current = next; baseline = next; onChange(next);
      }
      if (freshSet) {
        const next = commitClassicRollSet(baseline, additions, setNumber);
        live.current = next;
        onChange(next);
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      flight.current = false;
      if (mounted.current) {
        setBusy(false);
        if (freshSet) { setPending(undefined); onPendingRollSetChange?.(undefined); }
      }
      busyCallback.current?.(false);
    }
  };
  return <section aria-label="经典属性投骰" className="grid gap-3">
    <p className="text-sm text-zinc-400">力量、体质、敏捷、外貌、意志、幸运投 3D6×5；体型、智力、教育投 (2D6+6)×5。幸运独立于八项属性总点。</p>
    <p className="text-xs text-zinc-400">填写与投骰设置年龄调整前的原始属性；已确认且不受本次修改影响的年龄检定会保留。</p>
    <p className="text-xs text-zinc-400">允许重投：{rules.allowAttributeRerolls === -1 ? "不限" : `每项 ${rules.allowAttributeRerolls} 次`} · {inRoom ? "使用房间记录的见证骰" : "使用本机安全随机数"}</p>
    {!manualOnly && <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full border border-brass/40 px-3 py-1 text-xs text-brass">当前：第 {pending ?? rollSetNumber} 组投点</span>
        <Button type="button" disabled={disabled || busy || !keys.some(mayRoll)} onClick={() => void roll(keys)}>{busy ? "正在投骰…" : "一键全投（仅投可用项）"}</Button>
        <Button type="button" variant="secondary" disabled={disabled || busy || !mayRollSet} onClick={() => void roll(keys, true)}>🎲 重新投一组属性</Button>
      </div>
      {pending && <p role="status" className="text-xs text-brass">正在投第 {pending} 组，全部确认前保留上一组属性。</p>}
      {fullLimit === 0 ? <p className="text-xs text-zinc-400">KP 已锁定本桌属性重投（可在房间车卡规则中调整）</p>
        : !mayRollSet && <p className="text-xs text-zinc-400">本桌允许的整组重投次数已用完。</p>}
    </>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{keys.map(key => {
      const history = records.filter(record => record.characteristic === key);
      const last = history.at(-1);
      return <div key={key} className="grid gap-2 rounded border border-zinc-700 p-3">
        <label className="text-sm text-zinc-200">{characteristicLabels[key]}<Input aria-label={characteristicLabels[key]} type="number" min={0} max={100} disabled={disabled || busy} value={readChargenExtension(character)?.baseCharacteristics?.[key] ?? character.characteristics[key]}
          onChange={event => { const value = Math.max(0, Math.min(100, Math.trunc(Number(event.target.value) || 0))); commit(character, [recordManualCharacteristic(key, value)]); }} /></label>
        {last && <p className="text-xs text-zinc-400">{sources[last.source]} · {last.formula} {last.dice.length ? `[${last.dice.join(", ")}] = ` : ""}{last.total}</p>}
        {history.length > 1 && <details className="text-xs text-zinc-400"><summary>查看原骰与修改记录（{history.length}）</summary>{history.map(record => <p key={record.attemptId}>{sources[record.source]} · {record.dice.length ? `[${record.dice.join(", ")}] → ` : ""}{record.total}</p>)}</details>}
        {!manualOnly && <Button type="button" variant="secondary" disabled={disabled || busy || !mayRoll(key)} onClick={() => void roll([key])}>{count(key) ? "重投" : "投骰"}</Button>}
      </div>;
    })}</div>
    {rules.allowAttributeSwap && <div className="flex flex-wrap items-center gap-2"><span className="text-sm text-zinc-300">交换属性</span>{([swapFrom, swapTo] as const).map((value, index) => <select key={index} aria-label={index ? "交换目标属性" : "交换来源属性"} value={value} disabled={disabled || busy}
      className="rounded border border-zinc-700 bg-zinc-950 p-2 text-sm" onChange={event => (index ? setSwapTo : setSwapFrom)(event.target.value as CharacteristicKey)}>{keys.filter(key => key !== "luck").map(key => <option key={key} value={key}>{characteristicLabels[key]}</option>)}</select>)}
      <Button type="button" variant="secondary" disabled={disabled || busy || swapFrom === swapTo} onClick={() => {
        const base = { ...character.characteristics, ...readChargenExtension(character)?.baseCharacteristics };
        commit(character, [recordManualCharacteristic(swapFrom, base[swapTo]), recordManualCharacteristic(swapTo, base[swapFrom])]);
      }}>交换两项</Button></div>}
  </section>;
}
