import { ModuleRichText } from "./ModuleRichText";
import { characteristicBandSuffix } from "../../lib/characteristic-bands";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { sanitizeKeeperNoteTitle, sanitizeModuleDisplayText, moduleStatEntries, resolveModuleSourceLabel, type ModulePackageV1 } from "@coc-room/protocol";
import {
  BookOpen,
  Clapperboard,
  Dices,
  Eye,
  FileText,
  Lightbulb,
  MapPin,
  Search,
  ShieldAlert,
  Sparkles,
  UserRound,
  Waypoints,
} from "lucide-react";

import { cn } from "../../lib/cn";
import { getModuleParserProvenance } from "../../lib/module-parser";
import { buildPreparationReview } from "./module-entity-browser-helpers";
import { SourceReferences, useSourceReader, type SourceReader, type SourceReaderOptions } from "./ModuleSourceReaderPane";
import { ModuleAssociationExplorer } from "./ModuleAssociationExplorer";
import { displayModuleTitle, moduleEntityDisplayNames } from "../../lib/module-source-slicer";
import { findLocationMergeCandidates, mergeModuleLocations } from "./module-location-merge";

// 详情卡和嵌套正文共用当前修订的名称表，原始实体仍用于定位和检索。
const EntityNames = createContext<ReadonlyMap<string, string>>(new Map());

export { buildPreparationReview } from "./module-entity-browser-helpers";

type Category =
  | "overview"
  | "lookup"
  | "scenes"
  | "locations"
  | "npcs"
  | "clues"
  | "handouts"
  | "checks"
  | "keeperNotes"
  | "relations";

type ModuleScene = ModulePackageV1["scenes"][number];
type ModuleLocation = ModulePackageV1["locations"][number];
type ModuleNpc = ModulePackageV1["npcs"][number];
type ModuleClue = ModulePackageV1["clues"][number];
type ModuleHandout = ModulePackageV1["handouts"][number];
type ModuleCheck = ModulePackageV1["suggestedChecks"][number];
type ModuleKeeperNote = ModulePackageV1["keeperNotes"][number];
type ModuleRelation = ModulePackageV1["relations"][number];

const categoryDefinitions: ReadonlyArray<{
  id: Category;
  label: string;
  icon: typeof BookOpen;
  count?: keyof Pick<
    ModulePackageV1,
    | "scenes"
    | "locations"
    | "npcs"
    | "clues"
    | "handouts"
    | "suggestedChecks"
    | "keeperNotes"
    | "relations"
  >;
}> = [
  { id: "overview", label: "概览", icon: BookOpen },
  { id: "lookup", label: "关联查询", icon: Waypoints },
  { id: "scenes", label: "场景", icon: Clapperboard, count: "scenes" },
  { id: "locations", label: "地点", icon: MapPin, count: "locations" },
  { id: "npcs", label: "NPC", icon: UserRound, count: "npcs" },
  { id: "clues", label: "线索", icon: Lightbulb, count: "clues" },
  { id: "handouts", label: "文字手记", icon: FileText, count: "handouts" },
  { id: "checks", label: "检定", icon: Dices, count: "suggestedChecks" },
  { id: "keeperNotes", label: "主持人笔记", icon: FileText, count: "keeperNotes" },
  { id: "relations", label: "关系", icon: Waypoints, count: "relations" },
];

export function ModuleEntityBrowser({ modulePackage, initialLookupId, reader: sharedReader, onChange, mergeDisabled, ...options }: SourceReaderOptions & {
  modulePackage: ModulePackageV1;
  initialLookupId?: string;
  reader?: SourceReader;
  onChange?: (next: ModulePackageV1) => void;
  mergeDisabled?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [category, setCategory] = useState<Category>(initialLookupId ? "lookup" : "overview");
  const [query, setQuery] = useState("");
  const [focusEntityId, setFocusEntityId] = useState<string>();
  const [lookupId, setLookupId] = useState<string | undefined>(initialLookupId);
  const [mergeNotice, setMergeNotice] = useState<{ message: string; error?: boolean }>();
  useEffect(() => {
    if (initialLookupId) panelRef.current?.scrollIntoView?.({ block: "start" });
  }, [initialLookupId]);
  const localReader = useSourceReader(sharedReader ? undefined : modulePackage, options);
  const reader = sharedReader ?? localReader;
  const entityNames = useMemo(() => moduleEntityDisplayNames(modulePackage), [modulePackage]);
  const editable = onChange !== undefined;
  const mergeCandidates = useMemo(() => editable ? findLocationMergeCandidates(modulePackage) : [], [modulePackage, editable]);

  const normalizedQuery = query.trim().toLocaleLowerCase();

  const selectCategory = (nextCategory: Category) => {
    setCategory(nextCategory);
    setFocusEntityId(undefined);
  };

  const selectEntity = (nextCategory: Category, entityId: string) => {
    setCategory(nextCategory);
    setFocusEntityId(entityId);
    setLookupId(entityId);
    setQuery("");
  };

  useEffect(() => {
    if (!focusEntityId) return;
    const target = document.getElementById(focusEntityId);
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ behavior: "smooth", block: "center" });
    setFocusEntityId(undefined);
  }, [category, focusEntityId]);

  return (
    <section className="grid min-w-0 grid-cols-1 gap-4" aria-label={`${displayModuleTitle(modulePackage.metadata.title, entityNames, "模组")}模组内容浏览`}>
      <header className="rounded-xl border border-amber-900/50 bg-amber-950/20 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-[.25em] text-brass">KP 备团资料</p>
            <h2 className="mt-1 font-serif text-2xl text-ink">{displayModuleTitle(modulePackage.metadata.title, entityNames, "模组")}</h2>
            <p className="mt-1 text-xs text-zinc-500">先确认开场、关键人物和核心线索，再进入房间开团。</p>
          </div>
          <KeeperBadge label="守秘人视图 · 请勿向玩家共享屏幕" />
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-[1_1_32rem] flex-wrap gap-1.5" role="tablist" aria-label="模组内容分类">
          {categoryDefinitions.map((definition) => {
            const Icon = definition.icon;
            const count = definition.count ? modulePackage[definition.count].length : undefined;
            return (
              <button
                key={definition.id}
                type="button"
                role="tab"
                aria-selected={category === definition.id}
                aria-controls="module-entity-panel"
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition",
                  category === definition.id
                    ? "border-brass/70 bg-brass/15 text-amber-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200",
                )}
                onClick={() => selectCategory(definition.id)}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {definition.label}
                {count !== undefined && (
                  <span className="rounded-full bg-black/30 px-1.5 py-0.5 text-[10px] text-zinc-400">{count}</span>
                )}
              </button>
            );
          })}
        </div>

        {category !== "lookup" && <label className="relative block min-w-0 flex-[1_1_15rem]">
          <span className="sr-only">搜索当前分类</span>
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-zinc-500" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索名称、正文或原文摘要"
            className="h-9 w-full rounded-md border border-zinc-700 bg-zinc-950 pl-9 pr-3 text-sm text-ink outline-none transition placeholder:text-zinc-600 focus:border-brass"
          />
        </label>}
      </div>

      <div id="module-entity-panel" ref={panelRef} role="tabpanel" className="grid min-w-0 grid-cols-1 gap-3">
        {category === "locations" && onChange && <>
          {mergeCandidates.map(pair => <div key={`${pair.keepId}:${pair.removeId}`} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-4 py-3 text-sm">
            <p className="text-zinc-400">「{displayModuleTitle(pair.keepName, entityNames)}」与「{displayModuleTitle(pair.removeName, entityNames)}」有共同名称或别名。合并会保留两处说明并更新引用。</p>
            <button type="button" disabled={mergeDisabled} className="shrink-0 rounded-md border border-zinc-700 px-3 py-2 text-xs text-zinc-300 hover:border-brass/60 hover:text-brass disabled:cursor-not-allowed disabled:opacity-40" onClick={() => {
              try {
                onChange(mergeModuleLocations(modulePackage, pair.keepId, pair.removeId));
                setLookupId(current => current === pair.removeId ? pair.keepId : current);
                setMergeNotice({ message: "地点已合并到当前草稿，两处说明和关联引用均已保留。保存修改后生效。" });
              } catch {
                setMergeNotice({ message: "合并未应用。请先在「检查并修正」中检查两处地点的内容与格式限制。", error: true });
              }
            }}>合并这两处同别名地点</button>
          </div>)}
          {mergeCandidates.length > 0 && mergeDisabled && <p className="text-xs text-zinc-500">请先应用当前小节的修改，或等待正在进行的操作完成，再合并地点。</p>}
          {mergeNotice && <p role={mergeNotice.error ? "alert" : "status"} className={mergeNotice.error ? "text-sm text-amber-300" : "text-sm text-zinc-400"}>{mergeNotice.message}</p>}
        </>}
        {category === "lookup" ? <ModuleAssociationExplorer key={lookupId} modulePackage={modulePackage} initialId={lookupId} reader={reader} /> : <EntityNames.Provider value={entityNames}><CategoryContent
          category={category}
          modulePackage={modulePackage}
          query={normalizedQuery}
          reader={reader}
          entityNames={entityNames}
          onSelectCategory={selectCategory}
          onSelectEntity={selectEntity}
          onLookup={(id) => { setLookupId(id); setCategory("lookup"); }}
        /></EntityNames.Provider>}
      </div>
      {!sharedReader && localReader.drawer}
    </section>
  );
}

function CategoryContent({
  category,
  modulePackage,
  query,
  reader,
  entityNames,
  onSelectCategory,
  onSelectEntity,
  onLookup,
}: {
  category: Category;
  modulePackage: ModulePackageV1;
  query: string;
  reader: SourceReader;
  entityNames: ReadonlyMap<string, string>;
  onSelectCategory: (category: Category) => void;
  onSelectEntity: (category: Category, entityId: string) => void;
  onLookup: (id: string) => void;
}) {
  if (category === "overview") {
    const overviewMatches = matchesQuery(query, [
      modulePackage.metadata,
      modulePackage.overview,
      modulePackage.chapters,
      modulePackage.sourceDocuments,
    ]);
    if (!overviewMatches) return <EmptyResult query={query} />;
    return (
      <OverviewCards
        modulePackage={modulePackage}
        entityNames={entityNames}
        onSelectCategory={onSelectCategory}
        onSelectEntity={onSelectEntity}
      />
    );
  }

  if (category === "scenes") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.scenes, query)}
        query={query}
        render={(scene) => <SceneCard key={scene.id} scene={scene} reader={reader} entityNames={entityNames} />}
      />
    );
  }
  if (category === "locations") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.locations, query)}
        query={query}
        render={(location) => <LocationCard key={location.id} location={location} reader={reader} onLookup={onLookup} />}
      />
    );
  }
  if (category === "npcs") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.npcs, query)}
        query={query}
        render={(npc) => <NpcCard key={npc.id} npc={npc} reader={reader} />}
      />
    );
  }
  if (category === "clues") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.clues, query)}
        query={query}
        render={(clue) => <ClueCard key={clue.id} clue={clue} reader={reader} />}
      />
    );
  }
  if (category === "handouts") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.handouts, query)}
        query={query}
        render={(handout) => <HandoutCard key={handout.id} handout={handout} reader={reader} />}
      />
    );
  }
  if (category === "checks") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.suggestedChecks, query)}
        query={query}
        render={(check) => <CheckCard key={check.id} check={check} reader={reader} />}
      />
    );
  }
  if (category === "keeperNotes") {
    return (
      <EntityGrid
        items={filterItems(modulePackage.keeperNotes, query)}
        query={query}
        render={(note) => <KeeperNoteCard key={note.id} note={note} reader={reader} entityNames={entityNames} />}
      />
    );
  }
  return (
    <EntityGrid
      items={filterItems(modulePackage.relations, query)}
      query={query}
      render={(relation) => <RelationCard key={relation.id} relation={relation} reader={reader} entityNames={entityNames} />}
    />
  );
}

function OverviewCards({
  modulePackage,
  entityNames,
  onSelectCategory,
  onSelectEntity,
}: {
  modulePackage: ModulePackageV1;
  entityNames: ReadonlyMap<string, string>;
  onSelectCategory: (category: Category) => void;
  onSelectEntity: (category: Category, entityId: string) => void;
}) {
  const parserProvenance = getModuleParserProvenance(modulePackage);
  const preparationReview = buildPreparationReview(modulePackage);
  const stats = [
    ["场景", modulePackage.scenes.length],
    ["地点", modulePackage.locations.length],
    ["NPC", modulePackage.npcs.length],
    ["线索", modulePackage.clues.length],
    ["文字手记", modulePackage.handouts.length],
    ["检定", modulePackage.suggestedChecks.length],
    ["关系", modulePackage.relations.length],
  ] as const;
  const directories = [
    {
      category: "locations" as const,
      label: "地点",
      icon: MapPin,
      items: modulePackage.locations.map((location) => ({ id: location.id, name: location.name })),
    },
    {
      category: "npcs" as const,
      label: "NPC",
      icon: UserRound,
      items: modulePackage.npcs.map((npc) => ({ id: npc.id, name: npc.name })),
    },
  ];

  return (
    <>
      <article aria-label="开团前检查" className="rounded-xl border border-brass/40 bg-brass/5 p-5">
        <SectionHeading icon={<ShieldAlert className="h-4 w-4" />} title="开团前检查" />
        <p className="mt-2 text-sm leading-6 text-zinc-400">AI 只负责整理，不知道你准备怎样主持。开团前请快速确认下面三件事；黄色提醒不会阻止保存。</p>
        <div className="mt-4 grid gap-2">
          {preparationReview.map((item) => (
            <div key={item.label} className={cn(
              "flex items-start gap-3 rounded-lg border px-3 py-2.5",
              item.ready ? "border-emerald-900/50 bg-emerald-950/15" : "border-amber-900/60 bg-amber-950/20",
            )}>
              <span className={cn(
                "mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full text-xs font-bold",
                item.ready ? "bg-emerald-900/70 text-emerald-200" : "bg-amber-900/70 text-amber-200",
              )}>{item.ready ? "✓" : "!"}</span>
              <div>
                <p className={cn("text-sm font-medium", item.ready ? "text-emerald-200" : "text-amber-200")}>{item.label}</p>
                <p className="mt-0.5 text-xs leading-5 text-zinc-400">{item.message}</p>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-xs text-zinc-500">发现遗漏时，点击上方“检查并修正”。保存前不必把每一项都补满，只要足够支持你的开场即可。</p>
      </article>

      <article className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
        <div className="flex flex-wrap gap-2">
          {stats.map(([label, value]) => (
            <div key={label} className="min-w-20 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
              <div className="text-xl font-semibold text-ink">{value}</div>
              <div className="text-[11px] text-zinc-500">{label}</div>
            </div>
          ))}
        </div>
        {modulePackage.metadata.summary && (
          <div className="mt-5">
            <SectionLabel>简介</SectionLabel>
            <RichText>{modulePackage.metadata.summary}</RichText>
          </div>
        )}
        {modulePackage.overview && (
          <div className="mt-5 rounded-lg border border-amber-900/40 bg-amber-950/15 p-4">
            <div className="mb-2 flex items-center gap-2">
              <SectionLabel>剧情概览</SectionLabel>
              <KeeperBadge />
            </div>
            <RichText>{modulePackage.overview}</RichText>
          </div>
        )}
        <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-2">
          <MetadataRow label="作者" value={modulePackage.metadata.authors.join("、") || "未注明"} />
          <MetadataRow label="来源" value={modulePackage.metadata.source || modulePackage.sourceDocuments.map((source) => source.name).join("、") || "未注明"} source />
        </dl>
      </article>

      <article aria-label="人物与地点速览" className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
        <SectionHeading icon={<MapPin className="h-4 w-4" />} title="人物与地点速览" />
        <p className="mt-2 text-xs text-zinc-500">导入成功后会直接列在这里；点击名称可进入完整资料卡。</p>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          {directories.map(({ category, label, icon: Icon, items }) => (
            <section key={category} className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-zinc-200">
                  <Icon className="h-4 w-4 text-brass" aria-hidden="true" />
                  {label} <span className="text-xs font-normal text-zinc-500">{items.length}</span>
                </div>
                <button
                  type="button"
                  className="text-xs text-brass hover:text-amber-200"
                  aria-label={`浏览全部${label}`}
                  onClick={() => onSelectCategory(category)}
                >
                  查看全部
                </button>
              </div>
              {items.length === 0 ? (
                <p className="mt-3 text-xs text-zinc-600">尚未抽取到{label}。</p>
              ) : (
                <div className="mt-3 flex max-h-36 flex-wrap content-start gap-1.5 overflow-y-auto pr-1">
                  {items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      title={displayModuleTitle(item.name, entityNames)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-left text-xs text-zinc-300 transition hover:border-brass/50 hover:text-amber-200"
                      aria-controls={item.id}
                      onClick={() => onSelectEntity(category, item.id)}
                    >
                      {displayModuleTitle(item.name, entityNames)}
                    </button>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      </article>

      <details aria-label="整理记录（高级）" className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
        <summary className="flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-500 hover:text-zinc-300">
          <Sparkles className="h-4 w-4" />整理记录与技术信息
        </summary>
        <dl className="mt-4 grid gap-3 border-t border-zinc-800 pt-4 text-sm sm:grid-cols-2 lg:grid-cols-3">
          <MetadataRow label="内部编号" value={modulePackage.moduleId} code />
          <MetadataRow label="历史版本" value={`第 ${modulePackage.revision} 版`} />
          <MetadataRow label="建立时间" value={formatDate(modulePackage.metadata.createdAt)} />
          <MetadataRow label="更新时间" value={formatDate(modulePackage.metadata.updatedAt)} />
          {!parserProvenance ? (
            <MetadataRow label="AI 整理记录" value="旧模组或手工导入，未留下记录" />
          ) : (
            <>
              <MetadataRow label="整理服务" value={formatParserProvider(parserProvenance.provider)} />
              <MetadataRow label="模型" value={parserProvenance.model} code />
              <MetadataRow label="整理时间" value={formatDate(parserProvenance.parsedAt)} />
              <MetadataRow label="检查状态" value={formatParserStatus(parserProvenance.status)} />
              <MetadataRow label="调用次数" value={parserProvenance.usage.calls?.toString() ?? "未记录"} />
              <MetadataRow label="原始来源" value={parserProvenance.sourceName} source />
              <MetadataRow label="待留意事项" value={`${parserProvenance.issues.length} 条`} />
            </>
          )}
        </dl>
      </details>

      {modulePackage.chapters.length > 0 && (
        <article className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
          <SectionHeading icon={<BookOpen className="h-4 w-4" />} title="章节" />
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            {[...modulePackage.chapters]
              .sort((left, right) => left.order - right.order)
              .map((chapter) => (
                <div key={chapter.id} className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
                  <h4 className="font-medium text-ink">{displayModuleTitle(chapter.title, entityNames, "章节")}</h4>
                  {chapter.notes && <RichText className="mt-2 text-xs">{chapter.notes}</RichText>}
                  <RelatedIds label="包含场景" ids={chapter.sceneIds} entityNames={entityNames} />
                </div>
              ))}
          </div>
        </article>
      )}

      <details className="rounded-xl border border-zinc-800 bg-zinc-900/50 px-4 py-3">
        <summary className="cursor-pointer text-xs font-medium text-zinc-500 hover:text-zinc-300">查看原始文件记录</summary>
        <div className="mt-3 grid gap-2 border-t border-zinc-800 pt-3">
          {modulePackage.sourceDocuments.length === 0 && <p className="text-sm text-zinc-500">没有来源文档记录。</p>}
          {modulePackage.sourceDocuments.map((source) => (
            <div key={source.id} className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-sm">
              <div className="font-medium text-zinc-200">{resolveModuleSourceLabel(source.name, entityNames)}</div>
            </div>
          ))}
        </div>
      </details>
    </>
  );
}

function SceneCard({
  scene,
  reader,
  entityNames,
}: {
  scene: ModuleScene;
  reader: SourceReader;
  entityNames: ReadonlyMap<string, string>;
}) {
  return (
    <EntityCard id={scene.id} title={scene.name} keeper>
      <RichText>{scene.description}</RichText>
      {scene.synopsis && <DetailBlock label="场景摘要" text={scene.synopsis} />}
      <div className="grid gap-2 sm:grid-cols-2">
        <RelatedIds label="发生地点" ids={scene.locationIds} entityNames={entityNames} />
        <RelatedIds label="出场人物" ids={scene.npcIds} entityNames={entityNames} />
        <RelatedIds label="可能发现的线索" ids={scene.clueIds} entityNames={entityNames} />
        <RelatedIds label="可能展示的手记" ids={scene.handoutIds} entityNames={entityNames} />
        <RelatedIds label="可能要求的检定" ids={scene.suggestedCheckIds} entityNames={entityNames} />
      </div>
      {scene.keeperNotes && (
        <SecretBlock label="场景主持人笔记">
          <RichText>{scene.keeperNotes}</RichText>
        </SecretBlock>
      )}
      <SourceReferences references={scene.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function LocationCard({
  location,
  reader,
  onLookup,
}: {
  location: ModuleLocation;
  reader: SourceReader;
  onLookup: (id: string) => void;
}) {
  return (
    <EntityCard id={location.id} title={location.name} keeper headerExtra={<button type="button" onClick={() => onLookup(location.id)} className="rounded border border-brass/50 px-2 py-1 text-xs text-brass">查这里的人物、物品和检定</button>}>
      <SecretBlock label="守秘人地点说明">
        <RichText>{location.description}</RichText>
      </SecretBlock>
      <PlayerVisibleBlock text={location.playerDescription} empty="尚未填写地点的玩家可见说明；点击“检查并修正”，补充并保存后才能一键公开。" />
      {location.aliases.length > 0 && <TagList label="别名" values={location.aliases} />}
      <SourceReferences references={location.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function NpcCard({ npc, reader }: { npc: ModuleNpc; reader: SourceReader }) {
  return (
    <EntityCard id={npc.id} title={npc.name} subtitle={npc.role} keeper>
      <SecretBlock label="守秘人 NPC 说明">
        <RichText>{npc.description}</RichText>
      </SecretBlock>
      <PlayerVisibleBlock text={npc.playerDescription} empty="尚未填写人物的玩家可见说明；点击“检查并修正”，补充并保存后才能一键公开。" />
      {npc.motivation && <DetailBlock label="动机" text={npc.motivation} secret />}
      {npc.traits.length > 0 && <TagList label="特征" values={npc.traits} />}
      {npc.character && (
        <div className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 sm:grid-cols-2">
          <StatBlock label="属性" values={npc.character.characteristics} />
          <StatBlock label="技能" values={npc.character.skills} />
          {(npc.character.hitPoints !== undefined || npc.character.sanity !== undefined) && (
            <div className="flex gap-3 text-xs text-zinc-300 sm:col-span-2">
              {npc.character.hitPoints !== undefined && <span>HP {npc.character.hitPoints}</span>}
              {npc.character.sanity !== undefined && <span>SAN {npc.character.sanity}</span>}
            </div>
          )}
        </div>
      )}
      <SourceReferences references={npc.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function PlayerVisibleBlock({ text, empty }: { text?: string; empty: string }) {
  return (
    <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3">
      <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-emerald-300">
        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        玩家会看到
      </div>
      {text?.trim() ? <RichText>{text}</RichText> : <p className="text-xs leading-5 text-zinc-500">{empty}</p>}
    </div>
  );
}

function ClueCard({ clue, reader }: { clue: ModuleClue; reader: SourceReader }) {
  return (
    <EntityCard
      id={clue.id}
      title={clue.name}
      keeper
      headerExtra={clue.isCore ? <span className="rounded bg-red-950 px-2 py-1 text-[10px] text-red-300">核心线索</span> : undefined}
    >
      <SecretBlock label="守秘人线索说明">
        <RichText>{clue.description}</RichText>
      </SecretBlock>
      <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3">
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-emerald-300">
          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
          经确认可向玩家公开
        </div>
        {clue.revealText ? (
          <RichText>{clue.revealText}</RichText>
        ) : (
          <p className="text-xs text-zinc-500">尚无玩家可见文本，不能直接公开。</p>
        )}
      </div>
      <SourceReferences references={clue.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function HandoutCard({
  handout,
  reader,
}: {
  handout: ModuleHandout;
  reader: SourceReader;
}) {
  return (
    <EntityCard id={handout.id} title={handout.title} subtitle={handout.name} keeper>
      {handout.description && (
        <SecretBlock label="守秘人说明">
          <RichText>{handout.description}</RichText>
        </SecretBlock>
      )}
      <div className="rounded-lg border border-emerald-900/60 bg-emerald-950/20 p-3">
        <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-emerald-300">
          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
          经确认可向玩家公开的手记正文
        </div>
        {handout.content ? (
          <RichText>{handout.content}</RichText>
        ) : (
          <p className="text-xs text-zinc-500">手记正文为空，不能直接公开。</p>
        )}
      </div>
      <SourceReferences references={handout.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function CheckCard({ check, reader }: { check: ModuleCheck; reader: SourceReader }) {
  const difficulty = { regular: "普通", hard: "困难", extreme: "极难" }[check.difficulty];
  return (
    <EntityCard id={check.id} title={check.skill} subtitle={`${difficulty}难度`} keeper>
      <DetailBlock label="检定目的" text={check.purpose} />
      <div className="grid gap-3 sm:grid-cols-2">
        <DetailBlock label="成功" text={check.onSuccess} tone="success" />
        <DetailBlock label="失败" text={check.onFailure} tone="danger" />
      </div>
      <SourceReferences references={check.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function KeeperNoteCard({
  note,
  reader,
  entityNames,
}: {
  note: ModuleKeeperNote;
  reader: SourceReader;
  entityNames: ReadonlyMap<string, string>;
}) {
  return (
    <EntityCard id={note.id} title={sanitizeKeeperNoteTitle(note.title, note.content, entityNames)} keeper>
      <SecretBlock label="主持人笔记">
        <RichText>{note.content}</RichText>
      </SecretBlock>
      <RelatedIds label="关联资料" ids={note.relatedEntityIds} entityNames={entityNames} />
      <SourceReferences references={note.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function RelationCard({
  relation,
  reader,
  entityNames,
}: {
  relation: ModuleRelation;
  reader: SourceReader;
  entityNames: ReadonlyMap<string, string>;
}) {
  return (
    <EntityCard id={relation.id} title={relation.kind} keeper>
      <div className="grid gap-2 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
        <RelationEndpoint label="关系起点" id={relation.fromEntityId} entityNames={entityNames} />
        <Waypoints className="hidden h-4 w-4 text-brass sm:block" aria-hidden="true" />
        <RelationEndpoint label="关系终点" id={relation.toEntityId} entityNames={entityNames} />
      </div>
      {relation.description && <DetailBlock label="关系说明" text={relation.description} />}
      <SourceReferences references={relation.sourceRefs} reader={reader} />
    </EntityCard>
  );
}

function EntityGrid<T>({ items, query, render }: { items: readonly T[]; query: string; render: (item: T) => ReactNode }) {
  if (items.length === 0) return <EmptyResult query={query} />;
  // 打开对照栏后，按卡片区实际宽度分列。单张卡片始终占满可用空间。
  return <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,24rem),1fr))] items-start gap-3">{items.map(render)}</div>;
}

function EntityCard({
  id,
  title,
  subtitle,
  keeper,
  headerExtra,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  keeper?: boolean;
  headerExtra?: ReactNode;
  children: ReactNode;
}) {
  const names = useContext(EntityNames);
  return (
    <article id={id} tabIndex={-1} className="grid min-w-0 grid-cols-1 gap-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4 [overflow-wrap:anywhere] focus:outline-none focus:ring-2 focus:ring-brass/60">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-zinc-800 pb-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-serif text-lg text-ink">{displayModuleTitle(title, names)}</h3>
            {headerExtra}
          </div>
          {subtitle && <p className="mt-1 text-xs text-brass">{displayModuleTitle(subtitle, names)}</p>}
        </div>
        {keeper && <KeeperBadge />}
      </header>
      {children}
    </article>
  );
}

function KeeperBadge({ label = "守秘人内容" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-amber-800/70 bg-amber-950/50 px-2 py-1 text-[10px] font-semibold text-amber-300">
      <ShieldAlert className="h-3 w-3" aria-hidden="true" />
      {label}
    </span>
  );
}

function RelatedIds({
  label,
  ids,
  entityNames,
}: {
  label: string;
  ids: readonly string[];
  entityNames: ReadonlyMap<string, string>;
}) {
  if (ids.length === 0) return null;
  return (
    <div className="mt-3">
      <SectionLabel>{label}</SectionLabel>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {ids.map((id) => <EntityReference key={id} id={id} entityNames={entityNames} />)}
      </div>
    </div>
  );
}

function DetailBlock({
  label,
  text,
  secret,
  tone = "default",
}: {
  label: string;
  text: string;
  secret?: boolean;
  tone?: "default" | "success" | "danger";
}) {
  if (!text) return null;
  return (
    <div
      className={cn(
        "rounded-lg border p-3",
        tone === "default" && "border-zinc-800 bg-zinc-950/45",
        tone === "success" && "border-emerald-900/60 bg-emerald-950/20",
        tone === "danger" && "border-red-900/60 bg-red-950/20",
      )}
    >
      <div className="mb-1.5 flex items-center gap-2">
        <SectionLabel>{label}</SectionLabel>
        {secret && <KeeperBadge />}
      </div>
      <RichText>{text}</RichText>
    </div>
  );
}

function SecretBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-amber-900/50 bg-amber-950/20 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <SectionLabel>{label}</SectionLabel>
        <KeeperBadge />
      </div>
      {children}
    </div>
  );
}

function TagList({ label, values }: { label: string; values: readonly string[] }) {
  const names = useContext(EntityNames);
  return (
    <div>
      <SectionLabel>{label}</SectionLabel>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {values.map((value) => <span key={value} className="rounded bg-zinc-800 px-2 py-1 text-xs text-zinc-300">{displayModuleTitle(value, names)}</span>)}
      </div>
    </div>
  );
}

function StatBlock({ label, values }: { label: string; values: Record<string, number> }) {
  const entries = moduleStatEntries(values, useContext(EntityNames));
  if (entries.length === 0) return null;
  return (
    <div>
      <SectionLabel>{label}</SectionLabel>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {entries.map(([name, value]) => <span key={name} className="rounded bg-zinc-800 px-2 py-1 text-xs text-zinc-300">{name} {value}{characteristicBandSuffix(name, value)}</span>)}
      </div>
    </div>
  );
}

function RelationEndpoint({
  label,
  id,
  entityNames,
}: {
  label: string;
  id: string;
  entityNames: ReadonlyMap<string, string>;
}) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
      <SectionLabel>{label}</SectionLabel>
      <div className="mt-2"><EntityReference id={id} entityNames={entityNames} /></div>
    </div>
  );
}

function EntityReference({ id, entityNames }: { id: string; entityNames: ReadonlyMap<string, string> }) {
  const rawName = entityNames.get(id);
  const name = rawName && displayModuleTitle(rawName, entityNames);
  return (
    <span title={name ?? "找不到对应资料"} className={cn(
      "inline-flex max-w-full rounded-md border px-2 py-1.5 text-xs",
      name ? "border-zinc-800 bg-zinc-950/60 text-zinc-300" : "border-amber-900/60 bg-amber-950/20 text-amber-300",
    )}>
      {name ?? "找不到对应资料（请检查）"}
    </span>
  );
}

function MetadataRow({ label, value, code, source }: { label: string; value: string; code?: boolean; source?: boolean }) {
  const names = useContext(EntityNames);
  // 普通元数据与高级记录使用相同展示规则，原始字段仍用于导出和定位。
  const displayValue = source ? resolveModuleSourceLabel(value, names) : displayModuleTitle(value, names, code ? "内部编号已隐藏" : "未注明");
  return (
    <div>
      <dt className="text-xs text-zinc-500">{label}</dt>
      <dd className={cn("mt-1 break-all text-zinc-300", code && "font-mono text-xs")}>{displayValue}</dd>
    </div>
  );
}

function SectionHeading({ icon, title }: { icon: ReactNode; title: string }) {
  return <h3 className="flex items-center gap-2 font-semibold text-ink"><span className="text-brass">{icon}</span>{title}</h3>;
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{children}</span>;
}

function RichText({ children, className }: { children: string; className?: string }) {
  const names = useContext(EntityNames);
  return <ModuleRichText className={cn("text-sm leading-6 text-zinc-300", className)} text={sanitizeModuleDisplayText(children, names)} />;
}

function EmptyResult({ query }: { query: string }) {
  return (
    <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-10 text-center text-sm text-zinc-500">
      {query ? `没有与“${query}”匹配的内容。` : "AI 没有整理出这个分类的内容。如果原文里应该有，请点击“检查并修正”补上。"}
    </div>
  );
}

function filterItems<T>(items: readonly T[], query: string): T[] {
  if (!query) return [...items];
  return items.filter((item) => matchesQuery(query, [item]));
}

function matchesQuery(query: string, values: readonly unknown[]): boolean {
  if (!query) return true;
  return values.some((value) => searchableText(value).includes(query));
}

function searchableText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value).toLocaleLowerCase();
  }
  if (Array.isArray(value)) return value.map(searchableText).join(" ");
  if (typeof value === "object") return Object.values(value).map(searchableText).join(" ");
  return "";
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function formatParserProvider(value: string): string {
  if (value === "codex" || value === "codex-cli") return "本机 Codex CLI";
  if (value === "deepseek") return "DeepSeek API";
  if (value === "mock") return "内置模拟解析";
  return value;
}

function formatParserStatus(value: string): string {
  if (value === "ready_for_review") return "可供人工复核";
  if (value === "needs_review") return "需要人工修正";
  return value;
}
