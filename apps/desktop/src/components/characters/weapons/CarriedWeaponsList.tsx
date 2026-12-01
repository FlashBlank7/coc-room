import { useRef, useState, type DragEvent } from "react";
import {
  readChargenExtension, resolveWeaponDamageExpression, UNARMED_WEAPON_INSTANCE_ID, writeChargenExtension,
  type CharacterWeaponInstanceV1, type Coc7Character,
} from "@coc-room/protocol";
import { calculateBuild } from "../../../lib/character-derivation";
import { findBrawlingSkill, isBrawlingSkill } from "../../../lib/rules/chargen-rules-engine";
import { ensureUnarmedWeapon, WEAPON_PACK_ID, weaponCatalog, type WeaponCatalogEntry } from "../../../lib/rules/weapon-catalog";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import type { WeaponAttackCheckPreset } from "../../room/v2/TableCheckComposer";
import { Button } from "../../ui/Button";
import {
  catalogWeaponForCharacter, CustomWeaponFields, findWeaponSkill, WEAPON_DRAG_MIME, weaponEraLabels, weaponSkillLabel,
} from "./WeaponCatalogPanel";

type WeaponAction<T> = (value: T) => void | Promise<unknown>;

export interface CarriedWeaponsListProps {
  character: Coc7Character;
  mode: "edit" | "table";
  /** Defaults to the character's weapon snapshots. */
  weapons?: readonly CharacterWeaponInstanceV1[];
  catalog?: readonly WeaponCatalogEntry[];
  disabled?: boolean;
  onChange?(weapons: CharacterWeaponInstanceV1[]): void;
  onAttack?: WeaponAction<WeaponAttackCheckPreset>;
  onDamage?(weapon: CharacterWeaponInstanceV1, expression: string): void | Promise<unknown>;
  onReload?: WeaponAction<CharacterWeaponInstanceV1>;
  /** Provides room rolls and revision-checked reloads when custom handlers are absent. */
  session?: RoomSessionV2;
}

function isUnarmed(weapon: CharacterWeaponInstanceV1): boolean {
  return weapon.instanceId === UNARMED_WEAPON_INSTANCE_ID
    || (weapon.ref?.packId === WEAPON_PACK_ID && ["unarmed", UNARMED_WEAPON_INSTANCE_ID].includes(weapon.ref.entryId));
}

/** Persist the same unique, skill-bound loadout that is shown by the editor. */
export function finalizeCharacterWeapons(character: Coc7Character): Coc7Character {
  const weapons = ensureUnarmedWeapon(readChargenExtension(character)?.weapons);
  const unarmed = weapons[0]!;
  let brawl = findBrawlingSkill(character.skills, unarmed.snapshot.skillId);
  if (!brawl) {
    brawl = { id: "fighting-brawl", name: "格斗（斗殴）", baseValue: 25, value: 25, checked: false };
    character = { ...character, skills: [...character.skills, brawl] };
  }
  return writeChargenExtension(character, extension => ({ ...extension,
    weapons: weapons.map(weapon => {
      const skill = isUnarmed(weapon) ? brawl : findWeaponSkill(character.skills, weapon.snapshot);
      return skill ? { ...weapon, snapshot: { ...weapon.snapshot, skillId: skill.id } } : weapon;
    }),
  }));
}

export function weaponAttackPreset(character: Coc7Character, weapon: CharacterWeaponInstanceV1): WeaponAttackCheckPreset | undefined {
  const { snapshot, instanceId } = weapon;
  const skill = findWeaponSkill(character.skills, snapshot);
  if (!skill || skill.value < 1) return;
  return {
    characterId: character.id, difficulty: "regular", skill: skill.name, skillId: skill.id,
    weaponInstanceId: instanceId, weaponName: snapshot.name, malfunctionThreshold: snapshot.malfunction,
  };
}

function damageExpression(character: Coc7Character, weapon: CharacterWeaponInstanceV1): string | undefined {
  const { str, siz } = character.characteristics;
  const { damageBonus } = calculateBuild(str + siz);
  const { damage, halfDb } = weapon.snapshot;
  const template = halfDb ? damage.replace(/\+\s*DB\b/gi, "+halfDB") : damage;
  try {
    const resolved = resolveWeaponDamageExpression(template, damageBonus);
    return resolved.length <= 64 ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function reloadRoomWeapon(session: RoomSessionV2, characterId: string, instanceId: string) {
  const world = session.world;
  const card = world.latestCharacters.get(characterId);
  const weapon = card && readChargenExtension(card)?.weapons?.find(item => item.instanceId === instanceId);
  if (!card || !weapon || weapon.snapshot.capacity === null) throw new Error("当前席位已没有可装弹的这件武器");
  if (weapon.snapshot.ammo === weapon.snapshot.capacity) return;
  const seat = [...world.tableSeats.values()].find(item => item.characterId === characterId);
  const next = writeChargenExtension(card, extension => ({
    ...extension,
    weapons: extension.weapons?.map(item => item.instanceId === instanceId
      ? { ...item, snapshot: { ...item.snapshot, ammo: item.snapshot.capacity } }
      : item),
  }));
  await session.submitConfirmed({
    type: "character.updated", audience: { kind: "room" },
    payload: {
      character: { ...next, updatedAt: new Date().toISOString() },
      expectedCharacterRevision: world.characterRevisions.get(characterId) ?? 0,
      ...(seat ? { expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0 } : {}),
    },
  });
}

export function CarriedWeaponsList({
  character, mode, weapons, catalog = weaponCatalog, disabled, onChange, onAttack, onDamage, onReload, session,
}: CarriedWeaponsListProps) {
  const [dragging, setDragging] = useState(false);
  const [editingId, setEditingId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const extension = readChargenExtension(character);
  const storedWeapons = weapons ?? extension?.weapons ?? [];
  const storedUnarmed = storedWeapons.find(item => item.instanceId === UNARMED_WEAPON_INSTANCE_ID) ?? storedWeapons.find(isUnarmed);
  const unarmed = storedUnarmed?.instanceId === UNARMED_WEAPON_INSTANCE_ID
    ? storedUnarmed : ensureUnarmedWeapon(storedUnarmed ? [storedUnarmed] : [])[0]!;
  const unarmedSkill = findBrawlingSkill(character.skills, unarmed.snapshot.skillId);
  const carried = [{ ...unarmed, snapshot: { ...unarmed.snapshot, skillId: unarmedSkill?.id } }, ...storedWeapons.filter(weapon => !isUnarmed(weapon))];
  const editable = mode === "edit" && !disabled && Boolean(extension) && Boolean(onChange);
  const replace = (next: CharacterWeaponInstanceV1) => onChange?.(carried.map(item => item.instanceId === next.instanceId ? next : item));
  const run = async (action: () => unknown) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { inFlight.current = false; setPending(false); }
  };
  const hasWeaponDrag = (event: DragEvent<HTMLElement>) => editable && Array.from(event.dataTransfer.types ?? []).includes(WEAPON_DRAG_MIME);
  return <section aria-label="随身武器" className={`grid min-w-0 gap-3 rounded-lg border p-3 ${dragging && editable ? "border-brass bg-brass/10" : "border-zinc-700"}`}
    onDragOver={event => {
      if (!hasWeaponDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setDragging(true);
    }}
    onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    }}
    onDrop={event => {
      setDragging(false);
      if (!editable) return;
      const entryId = event.dataTransfer.getData(WEAPON_DRAG_MIME);
      if (!entryId) return;
      event.preventDefault();
      const entry = catalog.find(item => item.id === entryId);
      if (!entry) return;
      const weapon = catalogWeaponForCharacter(entry, character.skills);
      if (!isUnarmed(weapon)) onChange?.([...carried, weapon]);
    }}>
    <div className="flex flex-wrap items-baseline justify-between gap-1">
      <h3 className="text-sm font-semibold text-brass">随身武器</h3>
      {editable && <p className="text-xs text-zinc-400">从武器库拖入，或点「带上」</p>}
    </div>
    {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
    {carried.map(weapon => {
      const { snapshot, instanceId } = weapon;
      const skill = findWeaponSkill(character.skills, snapshot);
      const expression = damageExpression(character, weapon);
      const empty = snapshot.capacity !== null && snapshot.ammo === 0;
      const needsUnarmedBinding = instanceId === UNARMED_WEAPON_INSTANCE_ID
        && (!skill || storedUnarmed?.instanceId !== instanceId || storedUnarmed.snapshot.skillId !== skill.id);
      const attack = weaponAttackPreset(character, weapon);
      const canAttack = Boolean(attack || (needsUnarmedBinding && session && !skill));
      const reload = snapshot.capacity !== null && (
        mode === "edit" ? editable ? () => replace({ ...weapon, snapshot: { ...snapshot, ammo: snapshot.capacity } }) : undefined
          : onReload ? () => onReload(weapon) : session ? () => reloadRoomWeapon(session, character.id, instanceId) : undefined
      );
      return <article key={instanceId} aria-label={snapshot.name} className="grid gap-2 rounded-md border border-zinc-800 bg-zinc-950/60 p-2">
        <h4 className="break-words text-sm font-semibold text-zinc-100">{snapshot.name} <span className="text-xs font-normal text-zinc-400">{weaponEraLabels[snapshot.era]}</span></h4>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-300">
          {skill ? <span>{weaponSkillLabel(skill)} {skill.value}%</span> : <span className="text-amber-300">技能缺失 · 请关联角色技能</span>}
          <span>伤害 {expression?.toUpperCase() ?? snapshot.damage}</span>
          {snapshot.range && <span>射程 {snapshot.range}</span>}
          <span>每轮攻击 {snapshot.attacksPerRound}</span>
          {snapshot.malfunction !== null && <span>故障值 ≥ {snapshot.malfunction}</span>}
          {snapshot.capacity !== null && <span className={empty ? "font-semibold text-amber-300" : ""}>弹药 {snapshot.ammo} / {snapshot.capacity}</span>}
        </div>
        {skill && skill.value === skill.baseValue && mode === "edit" && <p className="text-xs text-zinc-400">当前为技能基础值，可在技能分配中加点。</p>}
        {mode === "table" && skill && !attack && <p className="text-xs text-amber-300">请在角色卡中确认武器及技能绑定。</p>}
        {snapshot.notes && <p className="whitespace-pre-wrap break-words text-xs text-zinc-400">{snapshot.notes}</p>}
        {empty && <p className="text-xs text-amber-300">需要装弹</p>}
        <div className="flex flex-wrap items-center gap-2">
          {mode === "table" && <>
            <Button type="button" className="h-8 px-2 text-xs" disabled={disabled || pending || empty || !canAttack || !onAttack}
              onClick={() => {
                if (onAttack && !empty && canAttack) void run(async () => {
                  if (needsUnarmedBinding && session) {
                    const world = session.world;
                    const current = world.latestCharacters.get(character.id);
                    if (!current) throw new Error("当前席位已没有这张角色卡");
                    const next = finalizeCharacterWeapons(current);
                    const bound = readChargenExtension(next)?.weapons?.find(item => item.instanceId === UNARMED_WEAPON_INSTANCE_ID);
                    const confirmedAttack = bound && weaponAttackPreset(next, bound);
                    if (!confirmedAttack) throw new Error("请先为徒手格斗关联角色技能");
                    const seat = [...world.tableSeats.values()].find(item => item.characterId === character.id);
                    await session.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: {
                      character: { ...next, updatedAt: new Date().toISOString() },
                      expectedCharacterRevision: world.characterRevisions.get(character.id) ?? 0,
                      ...(seat ? { expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0 } : {}),
                    } });
                    return onAttack(confirmedAttack);
                  }
                  if (attack) return onAttack(attack);
                });
              }}>攻击</Button>
            {expression && <Button type="button" variant="secondary" className="h-8 px-2 text-xs"
              disabled={disabled || pending || (!onDamage && !session)} onClick={() => void run(() => onDamage
                ? onDamage(weapon, expression)
                : session?.rollDiceConfirmed({ expression, reason: `${snapshot.name} · 伤害`, bonusDice: 0, penaltyDice: 0 }))}>伤害</Button>}
          </>}
          {snapshot.capacity !== null && <Button type="button" variant="secondary" className="h-8 px-2 text-xs"
            disabled={disabled || pending || !reload || snapshot.ammo === snapshot.capacity}
            onClick={() => { if (reload) void run(reload); }}>装弹</Button>}
          {editable && <>
            <label className="text-xs text-zinc-300">绑定技能 <select aria-label={`${snapshot.name}绑定技能`}
              className="rounded border border-zinc-700 bg-zinc-950 p-1"
              value={skill?.id ?? ""} onChange={event => {
                const skillId = event.target.value;
                replace({ ...weapon, snapshot: { ...snapshot, skillId: skillId || undefined } });
              }}>
              <option value="" disabled>选择技能</option>
              {character.skills.filter(item => instanceId !== UNARMED_WEAPON_INSTANCE_ID || isBrawlingSkill(item))
                .map(item => <option key={item.id} value={item.id}>{weaponSkillLabel(item)}</option>)}
            </select></label>
            {instanceId !== UNARMED_WEAPON_INSTANCE_ID && <>
              {!weapon.ref && <Button type="button" variant="secondary" className="h-8 px-2 text-xs"
                aria-expanded={editingId === instanceId} onClick={() => setEditingId(editingId === instanceId ? undefined : instanceId)}>编辑武器</Button>}
              <Button type="button" variant="ghost" className="h-8 px-2 text-xs" aria-label={`移除${snapshot.name}`}
                onClick={() => onChange?.(carried.filter(item => item.instanceId !== instanceId))}>移除</Button>
            </>}
          </>}
        </div>
        {editable && editingId === instanceId && !weapon.ref && <CustomWeaponFields weapon={weapon} skills={character.skills}
          onSave={replace} onCancel={() => setEditingId(undefined)} />}
      </article>;
    })}
  </section>;
}
