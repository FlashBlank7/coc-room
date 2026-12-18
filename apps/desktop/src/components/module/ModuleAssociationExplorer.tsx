import { useEffect, useMemo, useState } from "react";
import type { ModulePackageV1 } from "@coc-room/protocol";
import { ModuleRichText } from "./ModuleRichText";
import { SourceReferences, useSourceReader, type SourceReader, type SourceReaderOptions } from "./ModuleSourceReaderPane";
import { associationsOf, buildAssociationIndex, kindLabels, limitAssociations, type Association, type Entry, type EntryKind } from "./module-associations";

type StartKind = EntryKind | "skill";
const startKinds: [StartKind, string][] = [["location", "地点"], ["npc", "人物"], ["item", "物品"], ["skill", "检定类型"], ["clue", "线索"], ["handout", "手记"], ["check", "单项检定"], ["scene", "场景"]];
const resultKinds: EntryKind[] = ["location", "npc", "item", "check", "clue", "handout", "scene"];
const selectClass = "mt-1 block w-full min-w-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm text-zinc-100";
const linkClass = "rounded border border-zinc-700 bg-zinc-950/60 px-2 py-1 text-left text-sm text-amber-100 hover:border-brass focus-visible:outline-brass";
type QueryFilters = { locationFilter: string; personFilter: string; textFilter: string; exactOnly: boolean };
type Selection = QueryFilters & { kind: StartKind; id: string };
const emptyFilters: QueryFilters = { locationFilter: "", personFilter: "", textFilter: "", exactOnly: false };

function entryLabel(entry: Entry) {
  if (entry.kind !== "check") return entry.name;
  const purpose = entry.fields.find(([key]) => key === "用途")?.[1];
  return [entry.name, entry.difficulty, purpose].filter(Boolean).join(" · ");
}

export function ModuleAssociationExplorer({ modulePackage, initialId, reader, ...options }: SourceReaderOptions & { modulePackage: ModulePackageV1; initialId?: string; reader?: SourceReader }) {
  const localReader = useSourceReader(modulePackage, options);
  const index = useMemo(() => buildAssociationIndex(modulePackage), [modulePackage]);
  const entries = useMemo(() => [...index.entries.values()], [index]);

  const initial = initialId ? index.entries.get(initialId) : undefined;
  const [trail, setTrail] = useState<Selection[]>(() => [{ ...emptyFilters, kind: initial?.kind ?? "location", id: initial?.id ?? modulePackage.locations[0]?.id ?? "" }]);
  // 查询轨迹只属于当前修订；上游指定条目时直接进入，换模组后不沿用旧筛选和旧原文。
  useEffect(() => {
    const next = initialId ? index.entries.get(initialId) : undefined;
    setTrail([{ ...emptyFilters, kind: next?.kind ?? "location", id: next?.id ?? modulePackage.locations[0]?.id ?? "" }]);
  }, [modulePackage.moduleId, modulePackage.revision, initialId]);
  const selected = trail[trail.length - 1]!;
  const { locationFilter, personFilter, textFilter, exactOnly } = selected;
  const setFilters = (changes: Partial<QueryFilters>) => setTrail([...trail.slice(0, -1), { ...selected, ...changes }]);
  const entry = index.entries.get(selected.id);
  const skills = useMemo(() => [...new Set(entries.flatMap(e => e.skill ? [e.skill] : []))].sort((a, b) => a.localeCompare(b, "zh")), [entries]);
  const related = useMemo(() => {
    let rows: Association[] = selected.kind === "skill"
      ? entries.filter(e => e.skill === selected.id).map(e => ({ entry: e, direct: ["检定类型匹配"], scenes: [] }))
      : associationsOf(index, selected.id);
    if (exactOnly) rows = rows.filter(row => row.direct.length);
    for (const id of [locationFilter, personFilter]) {
      if (!id || id === selected.id) continue;
      rows = limitAssociations(index, rows, id, exactOnly);
    }
    const needle = textFilter.trim().toLocaleLowerCase();
    return needle ? rows.filter(({ entry: e }) => [e.name, ...e.fields.map(([, value]) => value)].some(value => value.toLocaleLowerCase().includes(needle))) : rows;
  }, [entries, index, selected, locationFilter, personFilter, exactOnly, textFilter]);
  const choose = (kind: StartKind, id: string) => {
    setTrail([{ ...emptyFilters, kind, id }]);
  };
  const follow = (next: Entry) => {
    setTrail([...trail, { ...emptyFilters, kind: next.kind, id: next.id }]);
  };

  return <section aria-label="模组关联查询" className="grid gap-3 rounded-xl border border-zinc-700 bg-zinc-900/70 p-4">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-serif text-lg text-ink">关联查询</h3>
      {trail.length > 1 && <button type="button" className={linkClass} onClick={() => setTrail(trail.slice(0, -1))}>返回上一条</button>}
    </div>
    <div className="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
      <label className="text-xs text-zinc-400">查询起点<select className={selectClass} value={selected.kind} onChange={e => {
        const kind = e.target.value as StartKind;
        choose(kind, kind === "skill" ? skills[0] ?? "" : entries.find(row => row.kind === kind)?.id ?? "");
      }}>{startKinds.map(([kind, label]) => <option value={kind} key={kind}>{label}</option>)}</select></label>
      <label className="text-xs text-zinc-400">选择条目<select className={selectClass} value={selected.id} onChange={e => choose(selected.kind, e.target.value)}>
        {selected.kind === "skill" ? skills.map(skill => <option key={skill}>{skill}</option>)
          : entries.filter(e => e.kind === selected.kind).map(e => <option key={e.id} value={e.id}>{entryLabel(e)}</option>)}
      </select></label>
    </div>
    <details><summary className="cursor-pointer text-xs text-brass">组合筛选</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-zinc-400">限定地点<select className={selectClass} value={locationFilter} onChange={e => setFilters({ locationFilter: e.target.value })}><option value="">全部地点</option>{entries.filter(p => p.kind === "location").map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className="text-xs text-zinc-400">限定人物<select className={selectClass} value={personFilter} onChange={e => setFilters({ personFilter: e.target.value })}><option value="">全部人物</option>{entries.filter(p => p.kind === "npc").map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      </div>
      <label className="mt-2 flex items-center gap-2 text-xs text-zinc-300"><input type="checkbox" checked={exactOnly} onChange={e => setFilters({ exactOnly: e.target.checked })} />仅列直接关联</label>
    </details>
    {entry && <article aria-label="所选条目详情" className="grid gap-2 rounded-lg border border-brass/35 bg-black/20 p-3">
      <h4 className="font-semibold text-ink">{entry.name}</h4>
      {entry.legacy && <p className="text-xs text-brass">旧包物品索引 · 由检定原句与资料标题交叉定位</p>}
      {entry.fields.filter(([, value]) => value.trim()).map(([title, value]) => <div key={title} className="min-w-0">
        <div className="text-xs text-zinc-400">{title}</div>
        <ModuleRichText className="text-sm text-zinc-200" text={value} />
      </div>)}
      <SourceReferences reader={reader ?? localReader} references={entry.sourceRefs} variant="association" />
    </article>}
    {selected.kind === "item" && modulePackage.items === undefined && <p className="text-xs text-zinc-400">旧包没有独立物品表。这里只收录能从检定和资料标题相互印证的物品，其他内容仍可从线索和手记查找。</p>}
    <input type="search" aria-label="搜索关联结果" placeholder="在关联结果中搜索名称或正文" className={selectClass} value={textFilter} onChange={event => setFilters({ textFilter: event.target.value })} />
    {!related.length && <p role="status" className="py-2 text-sm text-zinc-400">当前模组没有记录符合条件的关联。</p>}
    {resultKinds.map(kind => {
      const group = related.filter(row => row.entry.kind === kind);
      if (!group.length) return null;
      return <div key={kind} role="group" aria-label={kindLabels[kind] + "查询结果"}>
        <h4 className="mb-2 text-sm font-semibold text-ink">{kindLabels[kind]} <span className="text-xs font-normal text-zinc-400">{group.length}</span></h4>
        <ul className="grid gap-1.5">{group.map(row => <li key={row.entry.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <button type="button" className={linkClass} onClick={() => follow(row.entry)}>{entryLabel(row.entry)}</button>
          <span className="text-xs text-zinc-400">{row.direct.length ? "直接关联 · " + row.direct.join(" / ") : ""}{(!row.direct.length || locationFilter || personFilter) && row.scenes.length > 0 ? (row.direct.length ? "；" : "") + "同场景 · " + row.scenes.map(id => index.entries.get(id)?.name).join("、") : ""}</span>
        </li>)}</ul>
      </div>;
    })}
    {!reader && localReader.drawer}
  </section>;
}
