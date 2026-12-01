import { useId, useRef, useState } from "react";
import {
  characterWeaponSnapshotV1Schema, UNARMED_WEAPON_INSTANCE_ID, type CharacterWeaponInstanceV1, type Coc7Skill,
} from "@coc-room/protocol";
import { occupationSkills } from "../../../lib/rules/occupation-catalog";
import { createRulesCatalogs, MAX_COCRULES_BYTES, mergeCocrulesPack, parseCocrulesPack, type RulesCatalogs } from "../../../lib/rules/cocrules-pack";
import {
  createWeaponInstanceFromCatalog, filterWeapons, WEAPON_CATEGORIES, WEAPON_PACK_ID, type WeaponCatalogEntry, type WeaponFilters,
} from "../../../lib/rules/weapon-catalog";
import { Button } from "../../ui/Button";
import { Field, Input, Textarea } from "../../ui/Field";

export const WEAPON_DRAG_MIME = "application/x-coc-weapon";
export const weaponEraLabels = { universal: "通用", "1920s": "1920s", modern: "现代" } as const;
const skillSpecs = new Map<string, (typeof occupationSkills)[keyof typeof occupationSkills]>(
  Object.values(occupationSkills).map(skill => [skill.key, skill]),
);
const selectClass = "min-h-9 rounded-md border border-zinc-700 bg-zinc-950 px-2 text-sm text-zinc-200";

function readRulesFile(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => reader.result instanceof ArrayBuffer
      ? resolve(new Uint8Array(reader.result)) : reject(new Error("无法读取规则包"));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取规则包"));
    reader.readAsArrayBuffer(file);
  });
}

export function weaponSkillLabel(skill: Pick<Coc7Skill, "name" | "specialization">): string {
  return skill.specialization ? `${skill.name}（${skill.specialization}）` : skill.name;
}

export function findWeaponSkill(skills: readonly Coc7Skill[], binding: { skillId?: string; skillKey: string }): Coc7Skill | undefined {
  const direct = skills.find(skill => skill.id === (binding.skillId ?? binding.skillKey));
  if (direct || binding.skillId !== undefined) return direct;
  const spec = skillSpecs.get(binding.skillKey);
  const labels = new Set([binding.skillKey, ...(spec ? [weaponSkillLabel(spec)] : []),
    ...(binding.skillKey === "fighting-brawl" ? ["格斗（斗殴）"] : [])].map(label => label.normalize("NFKC")));
  const matches = skills.filter(skill => labels.has(weaponSkillLabel(skill).normalize("NFKC")));
  return matches.length === 1 ? matches[0] : undefined;
}

export function catalogWeaponForCharacter(entry: WeaponCatalogEntry, skills: readonly Coc7Skill[]): CharacterWeaponInstanceV1 {
  return createWeaponInstanceFromCatalog(entry, findWeaponSkill(skills, entry)?.id);
}

export interface WeaponCatalogPanelProps {
  occupationProfileId?: string;
  skills?: readonly Coc7Skill[];
  /** Share this registry with the carried list to support dragging imported weapons. */
  catalogs?: RulesCatalogs;
  onCatalogsChange?(catalogs: RulesCatalogs): void;
  onAdd(weapon: CharacterWeaponInstanceV1): void;
  disabled?: boolean;
}

export function WeaponCatalogPanel({ occupationProfileId, skills = [], catalogs, onCatalogsChange, onAdd, disabled }: WeaponCatalogPanelProps) {
  const [localCatalogs, setLocalCatalogs] = useState(createRulesCatalogs);
  const activeCatalogs = catalogs ?? localCatalogs;
  const [category, setCategory] = useState<WeaponFilters["category"]>("all");
  const [era, setEra] = useState<WeaponFilters["era"]>("all");
  const [query, setQuery] = useState("");
  const [customOpen, setCustomOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [importing, setImporting] = useState(false);
  const importFlight = useRef(false);
  const latestCatalogs = useRef(activeCatalogs);
  latestCatalogs.current = activeCatalogs;
  const filePicker = useRef<HTMLInputElement>(null);
  const results = filterWeapons(activeCatalogs.weapons, { category, era, query });
  const resultId = useId();
  const importFile = async (file: File) => {
    if (disabled || importFlight.current) return;
    importFlight.current = true;
    setImporting(true);
    setFeedback(undefined);
    try {
      if (!file.name.toLowerCase().endsWith(".cocrules")) throw new Error("请选择 .cocrules 文件");
      if (file.size > MAX_COCRULES_BYTES) throw new Error("规则包不能超过 4 MiB");
      const pack = parseCocrulesPack(await readRulesFile(file));
      const next = mergeCocrulesPack(pack, latestCatalogs.current);
      if (catalogs === undefined) setLocalCatalogs(next);
      onCatalogsChange?.(next);
      setFeedback({ text: `已导入《${pack.name}》${pack.version} · ${pack.weapons.length} 件武器` });
    } catch (cause) {
      setFeedback({ error: true, text: `规则包导入失败：${cause instanceof Error ? cause.message : String(cause)}` });
    } finally {
      importFlight.current = false;
      setImporting(false);
    }
  };
  return <section aria-label="预设武器库" className="grid min-w-0 gap-3 rounded-lg border border-zinc-700 p-3">
    <div className="flex flex-wrap items-end gap-2">
      <Field label="搜索武器"><Input value={query} onChange={event => setQuery(event.target.value)} placeholder="名称、技能或出处" /></Field>
      <Field label="武器年代"><select className={selectClass} value={era} onChange={event => setEra(event.target.value as WeaponFilters["era"])}>
        <option value="all">全部</option><option value="1920s">1920s</option><option value="modern">现代</option>
      </select></Field>
    </div>
    <div role="group" aria-label="武器分类" className="flex flex-wrap gap-1">
      {[{ id: "all", name: "全部" } as const, ...WEAPON_CATEGORIES].map(item => <Button key={item.id} type="button"
        variant={category === item.id ? "primary" : "secondary"} className="h-8 px-2 text-xs" aria-pressed={category === item.id}
        aria-controls={resultId} onClick={() => setCategory(item.id)}>{item.name}</Button>)}
    </div>
    <ul id={resultId} className="grid max-h-96 gap-2 overflow-y-auto">
      {results.map(entry => {
        const unarmed = entry.id === UNARMED_WEAPON_INSTANCE_ID && entry.packId === WEAPON_PACK_ID;
        return <li key={entry.id} draggable={!disabled && !unarmed} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 bg-zinc-950/60 p-2"
          onDragStart={event => {
            if (disabled || unarmed) { event.preventDefault(); return; }
            event.dataTransfer.setData(WEAPON_DRAG_MIME, entry.id);
            event.dataTransfer.effectAllowed = "copy";
          }}>
          <div className="min-w-0 break-words">
            <p className="text-sm font-semibold text-zinc-100">{entry.name} <span className="text-xs font-normal text-zinc-400">{weaponEraLabels[entry.era]}</span>
              {occupationProfileId && entry.recommendedForOccupations?.includes(occupationProfileId) && <span className="ml-2 rounded bg-brass/10 px-1.5 text-xs text-brass">职业常用</span>}
            </p>
            <p className="text-xs text-zinc-300">{entry.damage} · {weaponSkillLabel(skillSpecs.get(entry.skillKey) ?? { name: entry.skillKey })}</p>
            <p className="text-xs text-zinc-400">{entry.source}</p>
          </div>
          <Button type="button" variant="secondary" className="h-8 px-2 text-xs" disabled={disabled || unarmed}
            aria-label={unarmed ? "徒手格斗默认携带" : `带上${entry.name}`}
            onClick={() => onAdd(catalogWeaponForCharacter(entry, skills))}>{unarmed ? "默认携带" : "+ 带上"}</Button>
        </li>;
      })}
    </ul>
    {results.length === 0 && <p role="status" className="text-xs text-zinc-400">没有符合条件的武器。</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="secondary" disabled={disabled} aria-expanded={customOpen} onClick={() => setCustomOpen(open => !open)}>+ 自定义武器</Button>
      <Button type="button" variant="secondary" disabled={disabled || importing || Boolean(catalogs && !onCatalogsChange)}
        onClick={() => filePicker.current?.click()}>{importing ? "正在导入…" : "导入 .cocrules 规则包"}</Button>
      <input ref={filePicker} hidden type="file" accept=".cocrules" aria-label=".cocrules 规则包文件" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void importFile(file);
      }} />
    </div>
    {feedback && <p role={feedback.error ? "alert" : "status"} className={`max-h-28 overflow-auto break-words text-xs ${feedback.error ? "text-red-300" : "text-emerald-300"}`}>{feedback.text}</p>}
    {customOpen && <CustomWeaponFields skills={skills} disabled={disabled} onSave={onAdd} onCancel={() => setCustomOpen(false)} />}
  </section>;
}

export function CustomWeaponFields({ weapon, skills, disabled, onSave, onCancel }: {
  weapon?: CharacterWeaponInstanceV1; skills: readonly Coc7Skill[]; disabled?: boolean;
  onSave(weapon: CharacterWeaponInstanceV1): void; onCancel(): void;
}) {
  const [error, setError] = useState<string>();
  const fieldsRef = useRef<HTMLFieldSetElement>(null);
  const snapshot = weapon?.snapshot;
  const originalSkill = snapshot && findWeaponSkill(skills, snapshot);
  const missingSkillId = originalSkill ? undefined : snapshot?.skillId;
  const save = () => {
    const fields = fieldsRef.current?.elements;
    if (disabled || !fields) return;
    const value = (name: string) => {
      const field = fields.namedItem(name) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      return field?.value.trim() ?? "";
    };
    const optionalNumber = (name: string) => value(name) ? Number(value(name)) : null;
    const capacity = optionalNumber("capacity");
    const skillId = value("skill");
    const damage = value("damage");
    const result = characterWeaponSnapshotV1Schema.safeParse({
      name: value("name"), era: value("era"), category: value("category"), damage,
      skillKey: skillId || snapshot?.skillKey || "custom",
      ...(skillId ? { skillId } : {}),
      ...(/\+(?:halfDB|半DB)/i.test(damage.replace(/\s/g, "")) ? { halfDb: true } : {}),
      range: value("range"), attacksPerRound: value("attacks"),
      capacity, ammo: capacity === null ? null : Math.min(snapshot?.ammo ?? capacity, capacity),
      malfunction: optionalNumber("malfunction"), source: snapshot?.source ?? "自定义武器", notes: value("notes"),
    });
    if (!result.success || capacity === 0) { setError("请填写名称、伤害和每轮攻击次数，并检查容量与故障值。"); return; }
    onSave({ instanceId: weapon?.instanceId ?? `weapon-${crypto.randomUUID()}`, snapshot: result.data });
    onCancel();
  };
  return <fieldset ref={fieldsRef} aria-label={weapon ? "编辑自定义武器" : "添加自定义武器"} disabled={disabled}
    className="grid min-w-0 gap-2 rounded-lg border border-zinc-700 p-3 sm:grid-cols-2">
      <Field label="武器名称"><Input name="name" defaultValue={snapshot?.name} maxLength={160} required /></Field>
      <Field label="绑定技能"><select name="skill" className={selectClass} defaultValue={originalSkill?.id ?? missingSkillId ?? ""}>
        <option value="">稍后关联</option>
        {missingSkillId && <option value={missingSkillId}>原技能已删除</option>}
        {skills.map(skill => <option key={skill.id} value={skill.id}>{weaponSkillLabel(skill)}</option>)}
      </select></Field>
      <Field label="分类"><select name="category" className={selectClass} defaultValue={snapshot?.category ?? "melee"}>
        {snapshot && !WEAPON_CATEGORIES.some(item => item.id === snapshot.category) && <option value={snapshot.category}>{snapshot.category}</option>}
        {WEAPON_CATEGORIES.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      <Field label="年代"><select name="era" className={selectClass} defaultValue={snapshot?.era ?? "universal"}>
        {Object.entries(weaponEraLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></Field>
      <Field label="伤害"><Input name="damage" defaultValue={snapshot?.damage} placeholder="1D4+DB、1D3+半DB 或描述" maxLength={160} required /></Field>
      <Field label="射程"><Input name="range" defaultValue={snapshot?.range} maxLength={160} /></Field>
      <Field label="每轮攻击"><Input name="attacks" defaultValue={snapshot?.attacksPerRound ?? "1"} maxLength={120} required /></Field>
      <Field label="弹药容量（可空）"><Input name="capacity" type="number" min={1} max={100000} defaultValue={snapshot?.capacity ?? ""} /></Field>
      <Field label="故障值（可空）"><Input name="malfunction" type="number" min={1} max={100} defaultValue={snapshot?.malfunction ?? ""} /></Field>
      <Field label="备注"><Textarea name="notes" maxLength={4000} defaultValue={snapshot?.notes} /></Field>
      <div className="flex gap-2 sm:col-span-2">
        <Button type="button" onClick={save}>{weapon ? "保存改动" : "带上自定义武器"}</Button>
        <Button type="button" variant="ghost" onClick={onCancel}>取消</Button>
      </div>
    {error && <p className="text-xs text-red-300 sm:col-span-2" role="alert">{error}</p>}
  </fieldset>;
}
