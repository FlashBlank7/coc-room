import { sessionCanKeep } from "./table-authority-ui";
import { useEffect, useRef, useState } from "react";
import { readChargenExtension, tableCheckTarget, validateCharacterCheckBinding, type CheckDifficulty, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { tableCharacters } from "../../../lib/table-seating";
import { weaponAttackPreset } from "../../characters/weapons/CarriedWeaponsList";
import { weaponSkillLabel } from "../../characters/weapons/WeaponCatalogPanel";
import { currentWeaponCheck, weaponCheckReason, type TableCheckPreset, type WeaponAttackCheckPreset } from "./TableCheckComposer";

export type DirectCheckPreset = TableCheckPreset & {
  sourceAction?: { sourceMessageId: string; text: string };
};

export function DirectCheckComposer({ session, world, preset, disabled, onError, onSent, presentation = "disclosure" }: {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  preset?: DirectCheckPreset;
  disabled?: boolean;
  onError?(message?: string): void;
  onSent?(): void;
  presentation?: "disclosure" | "embedded";
}) {
  // 从聊天发起时只允许为原发言者的在桌角色裁定，不能改绑给另一位调查员。
  const source = preset?.sourceAction;
  const author = source && world.publicActionAuthors.get(source.sourceMessageId);
  const characters = tableCharacters(world).filter(card => !source || card.ownerPeerId === author);
  const [notice, setNotice] = useState<string>();
  const [result, setResult] = useState("");
  const [sentSource, setSentSource] = useState<string>();
  const handled = source && (world.checkRequestIdsByAction.has(source.sourceMessageId) || sentSource === source.sourceMessageId);
  const [characterId, setCharacterId] = useState(preset?.characterId ?? "");
  const [attack, setAttack] = useState<WeaponAttackCheckPreset | undefined>(() => preset?.weaponInstanceId === undefined ? undefined : preset);
  const character = attack ? characters.find(item => item.id === attack.characterId)
    : characters.find(item => item.id === characterId) ?? (characters.length === 1 ? characters[0] : undefined);
  const characterSelect = useRef<HTMLSelectElement>(null);
  const [skill, setSkill] = useState(preset?.skill ?? "");
  const [skillBinding, setSkillBinding] = useState<{ skillId: string; characterId?: string } | undefined>(() =>
    preset?.weaponInstanceId === undefined && preset?.skillId ? { skillId: preset.skillId, characterId: preset.characterId } : undefined);
  const skillId = attack?.skillId ?? (!skillBinding?.characterId || skillBinding.characterId === character?.id ? skillBinding?.skillId : undefined);
  const [difficulty, setDifficulty] = useState<CheckDifficulty>(preset?.difficulty ?? "regular");
  const [target, setTarget] = useState<number>();
  const [reason, setReason] = useState(source?.text ?? "");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const weapons = character?.extensions ? readChargenExtension(character)?.weapons ?? [] : [];
  const boundWeapon = attack && weapons.find(weapon => weapon.instanceId === attack.weaponInstanceId);
  const attackUnavailable = Boolean(attack && (!boundWeapon || boundWeapon.snapshot.ammo === 0));
  useEffect(() => {
    if (!preset) return;
    setAttack(preset.weaponInstanceId === undefined ? undefined : preset);
    if (preset.characterId) setCharacterId(preset.characterId);
    setSkill(preset.skill);
    setSkillBinding(preset.weaponInstanceId === undefined && preset.skillId ? { skillId: preset.skillId, characterId: preset.characterId } : undefined);
    setDifficulty(preset.difficulty);
    setReason(source?.text ?? "");
    setResult("");
    setNotice(undefined);
  }, [preset]);
  useEffect(() => { if (preset) characterSelect.current?.focus({ preventScroll: true }); }, [preset]);
  useEffect(() => {
    const value = character && tableCheckTarget(world, character.id, skill, skillId);
    setTarget(value !== undefined && value > 0 ? value : undefined);
  }, [character, skill, skillId, world.latestCharacters]);
  if (!sessionCanKeep(session)) return null;
  const send = async (noRoll = false) => {
    if (!character || disabled || handled || inFlight.current) return;
    if (noRoll ? !source || !result.trim() : !target || !skill.trim() || attackUnavailable) return;
    inFlight.current = true; setBusy(true); setNotice(undefined); onError?.(undefined);
    let submitting = false;
    try {
      const current = session.world ?? world;
      const latest = current.latestCharacters.get(character.id);
      if (source) {
        // 第二位 KP 可能已处理同一条发言。最终去重仍由房主按原消息编号裁定。
        if (current.checkRequestIdsByAction.has(source.sourceMessageId)) throw new Error("这条行动已有裁定或申请，请查看「当前行动」。");
        if (!latest || current.publicActionAuthors.get(source.sourceMessageId) !== latest.ownerPeerId
          || !tableCharacters(current).some(card => card.id === character.id)) throw new Error("发言者的角色卡已变更，请核对座位。");
      }
      const requestId = crypto.randomUUID();
      if (noRoll && source) {
        submitting = true;
        await session.submitConfirmed({ type: "check.requested", audience: { kind: "room" }, payload: {
          requestId, characterId: character.id, characterName: latest?.name ?? character.name, skillName: "",
          reason: reason.trim() || source.text, sourceMessageId: source.sourceMessageId,
        } });
        await session.submitConfirmed({ type: "check.closed", audience: { kind: "room" }, payload: {
          requestId, outcome: "no-roll", note: result.trim(), onlyIfPending: true,
        } });
        setSentSource(source.sourceMessageId);
        onSent?.();
        return;
      }
      if (!target) return;
      if (attack && !latest) throw new Error("本次攻击的调查员已离桌");
      const attackCheck = attack && latest ? currentWeaponCheck(latest, attack) : undefined;
      const bound = !attack && latest ? validateCharacterCheckBinding(latest, { characterId: character.id, skillName: skill.trim(), skillId }).skill : undefined;
      if (!attack && !bound && latest && latest.skills.filter(entry => entry.name.normalize("NFKC").trim() === skill.normalize("NFKC").trim()).length > 1) {
        throw new Error("此技能有多个专攻，请选择完整的技能名称。");
      }
      const binding = attackCheck?.binding ?? (bound ? { skillId: bound.id } : {});
      const resolvedTarget = attackCheck?.skill.value ?? target;
      const description = attackCheck ? weaponCheckReason(attackCheck.weapon.snapshot.name, reason) : reason.trim() || `进行${skill.trim()}检定`;
      if (resolvedTarget < 1) throw new Error("武器技能值必须至少为 1");
      if (description.length > 1000) throw new Error("检定说明最多 1000 字，请调整后发送");
      submitting = true;
      await session.submitConfirmed({ type: "check.requested", audience: { kind: "room" }, payload: {
        requestId, characterId: character.id, characterName: latest?.name ?? character.name, skillName: skill.trim(), proposedTarget: resolvedTarget,
        ...binding, reason: description, ...(source && { sourceMessageId: source.sourceMessageId }),
      } });
      await session.submitConfirmed({ type: "check.authorized", audience: { kind: "room" }, payload: {
        requestId, skillName: skill.trim(), ...binding, target: resolvedTarget, requiredDifficulty: difficulty, bonusDice: 0, penaltyDice: 0, note: "KP 发起检定",
      } });
      setReason("");
      if (source) setSentSource(source.sourceMessageId);
      onSent?.();
    } catch (error) {
      const message = submitting || !(error instanceof Error)
        ? "检定还没确认完成。请先查看「当前行动」，避免重复发起。"
        : error.message;
      setNotice(message);
      onError?.(message);
    }
    finally { inFlight.current = false; setBusy(false); }
  };
  const content = <div className="grid gap-2">
      <p className="text-xs text-zinc-400">选择调查员和检定项目。行动已经交代清楚时，可以省略说明。检定将向全桌公开。</p>
      {notice && <p role="alert" className="text-sm text-amber-200">{notice}</p>}
      {handled ? <p role="status" className="text-sm text-brass">这条行动已有申请或裁定，请查看「当前行动」。</p> : characters.length === 0 ? <div className="rounded border border-amber-800/50 p-3"><p className="text-sm text-amber-200">先让调查员带卡入座，就能发起检定。</p><a href="#room-table-seats" className="mt-2 inline-block text-sm text-brass underline">去设置座位和角色卡</a></div> : <>
      <label className="text-xs">调查员<select ref={characterSelect} aria-label="直接检定角色" className="ml-2 rounded border border-zinc-700 bg-zinc-900 p-2" value={character?.id ?? ""} disabled={!!attack} onChange={(event) => { setCharacterId(event.target.value); setSkillBinding(undefined); }}><option value="" disabled>选择要掷骰的调查员…</option>{characters.map((item) => { const seat = [...(world.tableSeats?.values() ?? [])].find((entry) => entry.characterId === item.id); return <option key={item.id} value={item.id}>{seat ? `${seat.name} · ` : ""}{item.name}</option>; })}</select></label>
      {(weapons.length > 0 || attack) && <label className="text-xs">武器攻击
        <select className="ml-2 rounded border border-zinc-700 bg-zinc-900 p-2" value={attack?.weaponInstanceId ?? ""}
          disabled={disabled || busy} onChange={event => {
            const weapon = weapons.find(item => item.instanceId === event.target.value);
            if (!character) return;
            setCharacterId(character.id);
            const next = weapon && weapon.snapshot.ammo !== 0 ? weaponAttackPreset(character, weapon) : undefined;
            setAttack(next);
            setSkillBinding(undefined);
            if (next) setSkill(next.skill);
          }}>
          <option value="">普通检定</option>
          {attack && !boundWeapon && <option disabled value={attack.weaponInstanceId}>{attack.weaponName} · 已不在卡上</option>}
          {weapons.map(item => <option key={item.instanceId} value={item.instanceId} disabled={item.snapshot.ammo === 0 || !character || !weaponAttackPreset(character, item)}>
            {item.snapshot.name}{item.snapshot.ammo === 0 ? " · 需要装弹" : ""}
          </option>)}
        </select>
      </label>}
      {attack && <p className="break-words text-xs text-brass">攻击 · {attack.weaponName}{attack.malfunctionThreshold !== null && ` · 故障值 ≥ ${attack.malfunctionThreshold}`}{boundWeapon?.snapshot.ammo === 0 && " · 需要装弹"}</p>}
      <label className="text-xs">检定项目<Input aria-label="直接检定技能" maxLength={160} value={skill} readOnly={!!attack} onChange={(event) => {
        const value = event.target.value;
        setSkill(value);
        const matches = character?.skills.filter(entry => entry.id === value || weaponSkillLabel(entry) === value) ?? [];
        setSkillBinding(matches.length === 1 ? { skillId: matches[0]!.id, characterId: character!.id } : undefined);
      }} placeholder="技能或属性名称" list="direct-check-skills" /></label>
      <datalist id="direct-check-skills">{character?.skills.map((entry) => { const label = weaponSkillLabel(entry); return <option key={entry.id} value={label.length <= 160 ? label : entry.id} />; })}</datalist>
      <label className="text-xs">检定值<Input aria-label="直接检定数值" disabled={!character} readOnly={!!attack} type="number" min={1} max={100} value={target ?? ""} onChange={(event) => setTarget(event.target.value === "" ? undefined : Math.min(100, Math.max(1, Math.trunc(Number(event.target.value) || 1))))} /></label>
      {character && target === undefined && <p className="text-xs text-amber-300">{attack ? "角色卡中未找到该武器的可用技能。" : "卡上没有这项数值，可以直接填写检定值。"}</p>}
      <select aria-label="直接检定难度" value={difficulty} className="h-9 rounded bg-zinc-900 px-2 text-sm" onChange={(event) => setDifficulty(event.target.value as CheckDifficulty)}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select>
      <Input aria-label="直接检定公开说明" maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="行动说明（选填，全桌可见）" />
      <Button disabled={disabled || busy || attackUnavailable || !character || !target || !skill.trim()} onClick={() => void send()}>请调查员掷骰</Button>
      {source && <details className="grid gap-2 text-sm">
        <summary className="cursor-pointer text-brass">免骰直接给结果</summary>
        <Input aria-label="免骰结果（全桌可见）" maxLength={4000} value={result} onChange={event => setResult(event.target.value)} placeholder="说明行动结果（全桌可见）" />
        <Button disabled={disabled || busy || !character || !result.trim()} onClick={() => void send(true)}>发送免骰结果</Button>
      </details>}
      </>}
    </div>;
  return presentation === "embedded" ? content : <details id="keeper-direct-check" open={preset ? true : undefined} className="mb-4 rounded-lg border border-zinc-700 p-3">
    <summary className="cursor-pointer text-sm text-brass">KP 直接发起检定</summary>
    <div className="mt-3">{content}</div>
  </details>;
}
