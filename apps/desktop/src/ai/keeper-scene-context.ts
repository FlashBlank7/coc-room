import type { ModulePackageV1, RoomEventV2, RoomWorldStateV2, SourceReferenceV1 } from "@coc-room/protocol";
import type { SoloKeeperTrigger, SoloKeeperTurnRequest } from "./solo-keeper-contract";

type Entity = { id: string; sourceRefs: SourceReferenceV1[] };
interface SourceChunk { sourceId: string | null; start: number; end: number; page?: number; text: string }
const globalCondition = /離開|离开|離場|离场|復甦|复苏|甦醒|苏醒|結語|结语|結局|结局|生還|生还|存活|倖存|幸存|獎勵|奖励|時限|时限|倒計時|倒计时|觸發|触发|reviv|resurrect|surviv|reward|ending|deadline|leave the|leaving/iu;
const consequence = /離開|离开|帶走|带走|帶到|带到|被帶|被带|拿走|逃|撤|死亡|死去|殺死|杀死|擊倒|击倒|復甦|复苏|受傷|受伤|損失|损失|恢復|恢复|瘋狂|疯狂|眩暈|眩晕|昏迷|承諾|承诺|答應|答应|交給|交给|燒毀|烧毁|摧毀|摧毁|救出|活著|活着|回合|輪到|轮到|SAN|HP|POW|CON|DEX/iu;
// A small orthographic fold for search only; originals and their offsets are
// untouched. This is not a translation or a complete Chinese variant table.
const variants = new Map([..."書櫃檢屍體間門開關離帶過處來這夢復甦結語獎勵還覺現觀察對話說與當時會讓請後頭裡線索查員張燒毀牆鑰鎖藥記帳擋聽聲見內從為個們無沒發傷損懼觸壞戰鬥槍劍櫥傳靈"].map((letter, i) => [letter, [..."书柜检尸体间门开关离带过处来这梦复苏结语奖励还觉现观察对话说与当时会让请后头里线索查员张烧毁墙钥锁药记账挡听声见内从为个们无没发伤损惧触坏战斗枪剑橱传灵"][i]!]));
const compact = (text: string) => text.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, "").replace(/./gu, letter => variants.get(letter) ?? letter);
const visibleText = (event: RoomEventV2) => event.type === "chat.message" ? event.payload.message : JSON.stringify(event.payload);
const entityText = (entity: object) => JSON.stringify(entity);
function terms(text: string): string[] {
  const normalized = compact(text);
  const values = new Set<string>();
  for (const token of normalized.match(/[\p{Script=Han}]{2,}|[a-z][a-z0-9_-]{2,}/gu) ?? []) {
    if (/\p{Script=Han}/u.test(token)) for (let i = 0; i < token.length - 1; i++) values.add(token.slice(i, i + 2));
    else values.add(token);
  }
  return [...values];
}
function score(text: string, query: string[]): number {
  const normalized = compact(text);
  return query.reduce((sum, term) => sum + (normalized.includes(term) ? 1 : 0), 0) / Math.sqrt(Math.max(1, normalized.length / 300));
}

/** UTF-16 source offsets match module sourceRefs. PDF page labels are physical
 * pages, never invented printed-page references. No generated source claims. */
function chunksOf(module: ModulePackageV1, source: string): SourceChunk[] {
  if (!source) return [];
  const chunks: SourceChunk[] = [];
  const markers = [...source.matchAll(/\[PDF physical page (\d+)\]/gu)];
  const sections = markers.length ? markers.map((match, i) => ({ start: match.index!, end: markers[i + 1]?.index ?? source.length, page: Number(match[1]) })) : [{ start: 0, end: source.length, page: undefined }];
  for (const section of sections) {
    for (let start = section.start; start < section.end;) {
      let end = Math.min(start + 1_000, section.end);
      if (end < section.end) {
        const boundary = source.lastIndexOf("\n", end);
        if (boundary > start + 650) end = boundary + 1;
      }
      chunks.push({ sourceId: module.sourceDocuments.length === 1 ? module.sourceDocuments[0]!.id : null, start, end, ...(section.page ? { page: section.page } : {}), text: source.slice(start, end) });
      if (end === section.end) break;
      start = end - 160;
    }
  }
  return chunks;
}

export interface KeeperRetrieval {
  version: 1;
  mode: "scene-retrieval";
  visibility: "keeper-only";
  selectedSceneIds: string[];
  catalog: { kind: string; id: string; name: string }[];
  evidence: (SourceChunk & { reason: "global-condition" | "source-reference" | "scene-and-query" })[];
  warnings: string[];
  /** Exact public events, not model-generated recollections. Long-term facts
   * remain in world.facts; all real dice remain here with their event IDs. */
  record: { eventId: string; sequence: number; type: string; senderSeatId: string; payload: unknown;
    sender?: Pick<RoomEventV2["sender"], "seatId" | "extensions"> }[];
  omittedRecentEvents: number;
}

/** AI seats can be reassigned. Only the assignment that actually spoke can
 * authorize moving that seat. Keep this one public identity field for binding. */
export function withKeeperMovementSources(context: SoloKeeperTurnRequest["context"], history: readonly RoomEventV2[]) {
  const authors = new Map<string, { seatId: string; extensions: { tableAiAssignmentId: string } }>();
  for (const event of history) {
    const assignment = event.sender.extensions.tableAiAssignmentId;
    if (event.type === "chat.message" && event.audience.kind === "room" && typeof assignment === "string"
        && !event.payload.persona && event.sequence <= context.world.lastSequence) {
      authors.set(event.eventId, { seatId: event.sender.seatId, extensions: { tableAiAssignmentId: assignment } });
    }
  }
  return { ...context, recentPublicEvents: context.recentPublicEvents.map(event => {
    const author = authors.get(event.eventId);
    return author && author.seatId === event.sender.seatId ? { ...event, sender: { ...event.sender, ...author } } : event;
  }), ...(context.retrieval ? { retrieval: { ...context.retrieval, record: context.retrieval.record.map(event => {
    const author = authors.get(event.eventId);
    return author && author.seatId === event.senderSeatId ? { ...event, sender: author } : event;
  }) } } : {}) };
}

/** Use the wider source only between the host and its local evidence selector.
 * Very long documents keep original offsets and existing anchored evidence. */
export function expandLocalKeeperEvidence(context: SoloKeeperTurnRequest["context"], source: string) {
  if (source.length <= 120_000) return { ...context, originalSourceText: source, sourceCoverage: "full-original" as const };
  if (!context.retrieval) return context;
  const retrieval = context.retrieval;
  const query = terms(context.recentPublicEvents.slice(-8).map(visibleText).join("\n"));
  const existing = new Set(retrieval.evidence.map(chunk => chunk.start + ":" + chunk.end));
  const extra = chunksOf(context.module, source)
    .filter(chunk => !existing.has(chunk.start + ":" + chunk.end))
    .map(chunk => ({ chunk, relevance: score(chunk.text, query) }))
    .filter(entry => entry.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance || a.chunk.start - b.chunk.start)
    .slice(0, 96)
    .map(({ chunk }) => ({ ...chunk, reason: "scene-and-query" as const }));
  return { ...context, sourceCoverage: "original-excerpt" as const, retrieval: { ...retrieval,
    evidence: [...retrieval.evidence, ...extra], warnings: [...retrieval.warnings, "长篇仅提供带出处的候选片段，未匹配的部分仍然未知。"] } };
}

/** Run at the shared product request boundary, including corrections/resume.
 * Selection never changes the repository, archive/export, or investigator view. */
export function buildKeeperSceneContext(module: ModulePackageV1, sourceText: string | undefined, world: RoomWorldStateV2,
  events: readonly RoomEventV2[], trigger: SoloKeeperTrigger) {
  const publicEvents = events.filter(event => event.audience.kind === "room");
  const triggerEvent = publicEvents.find(event => event.eventId === trigger.eventId);
  const recentSpeech = publicEvents.filter(event => event.type === "chat.message").slice(-4);
  const queryText = [...recentSpeech.map(visibleText), triggerEvent ? visibleText(triggerEvent) : ""].join("\n");
  const queryTerms = terms(queryText);
  const activeEntity = world.activeSceneEntityId ? world.entities.get(world.activeSceneEntityId) : undefined;
  const activeId = typeof activeEntity?.data.soloModuleSceneId === "string" ? activeEntity.data.soloModuleSceneId : world.activeSceneEntityId;
  const all = [
    ...module.scenes.map(value => ({ kind: "scene", value })), ...module.locations.map(value => ({ kind: "location", value })),
    ...(module.items ?? []).map(value => ({ kind: "item", value })), ...module.npcs.map(value => ({ kind: "npc", value })),
    ...module.clues.map(value => ({ kind: "clue", value })), ...module.handouts.map(value => ({ kind: "handout", value })),
    ...module.suggestedChecks.map(value => ({ kind: "check", value })), ...module.keeperNotes.map(value => ({ kind: "note", value })),
  ];
  const ids = new Set<string>(activeId ? [activeId] : []);
  // Names/aliases mentioned by the real participants are stronger anchors than
  // generic location co-occurrence; never expand every scene sharing a room.
  const mentioned = all.filter(({ value }) => {
    const name = "name" in value ? value.name : "title" in value ? value.title : "";
    return name.length >= 2 && compact(queryText).includes(compact(name));
  });
  for (const entry of mentioned) ids.add(entry.value.id);
  const rankedScenes = module.scenes.map(scene => ({ scene, rank: score(`${scene.name} ${scene.description} ${scene.keeperNotes}`, queryTerms)
    + (scene.id === activeId ? 100 : 0) + (scene.locationIds.includes(activeId ?? "") ? 2 : 0)
    + [...scene.npcIds, ...scene.clueIds, ...scene.handoutIds, ...(scene.itemIds ?? [])].filter(id => ids.has(id)).length * 3 }))
    .sort((a, b) => b.rank - a.rank);
  const selectedScenes = new Set(rankedScenes.filter(entry => entry.rank > 0).slice(0, 2).map(entry => entry.scene.id));
  if (trigger.kind === "start" || !selectedScenes.size) for (const scene of module.scenes.slice(0, 2)) selectedScenes.add(scene.id);
  const activeScenes = new Set(selectedScenes);
  for (const scene of module.scenes) if (globalCondition.test(`${scene.name} ${scene.keeperNotes}`)) selectedScenes.add(scene.id);
  for (const id of selectedScenes) ids.add(id);
  for (const scene of module.scenes.filter(scene => activeScenes.has(scene.id))) {
    for (const id of [...scene.locationIds, ...scene.npcIds, ...scene.clueIds, ...scene.handoutIds, ...(scene.itemIds ?? []), ...scene.suggestedCheckIds]) ids.add(id);
  }
  // Resolve explicit entity relations one hop, not recursively through the
  // entire adventure graph. Keep the recorded relationship as evidence.
  const anchors = new Set(ids);
  for (const relation of module.relations) if (anchors.has(relation.fromEntityId) || anchors.has(relation.toEntityId)) {
    ids.add(relation.fromEntityId); ids.add(relation.toEntityId);
  }
  for (const note of module.keeperNotes) if (!note.relatedEntityIds.length || globalCondition.test(`${note.title} ${note.content}`)
    || note.relatedEntityIds.some(id => ids.has(id))) ids.add(note.id);
  const related = all.filter(entry => ids.has(entry.value.id));
  const source = sourceText ?? "";
  const chunks = chunksOf(module, source);
  const refs = related.flatMap(entry => entry.value.sourceRefs);
  const validRefs = refs.filter(ref => ref.start >= 0 && ref.end > ref.start && ref.end <= source.length
    && (!ref.excerpt?.trim() || compact(source.slice(ref.start, ref.end)).includes(compact(ref.excerpt))));
  const sourceTerms = terms([...related.filter(entry => mentioned.some(mention => mention.value.id === entry.value.id) || selectedScenes.has(entry.value.id) && !globalCondition.test("name" in entry.value ? entry.value.name : "")).map(entry => {
    const value = entry.value;
    return "name" in value ? value.name : "title" in value ? value.title : "purpose" in value ? value.purpose : "";
  }), queryText].join(" "));
  const evidence = new Map<string, KeeperRetrieval["evidence"][number]>();
  const addChunk = (chunk: SourceChunk, reason: KeeperRetrieval["evidence"][number]["reason"]) => evidence.set(`${chunk.sourceId}:${chunk.start}`, { ...chunk, reason });
  // Global transition, revival, ending and reward paragraphs stay present even
  // when the current activity is an unrelated conversation or an attempted exit.
  for (let i = 0; i < chunks.length; i++) if (globalCondition.test(compact(chunks[i]!.text))) {
    addChunk(chunks[i]!, "global-condition");
    // Preserve the following conditional/reward paragraph at a chunk seam.
    if (chunks[i + 1] && globalCondition.test(compact(chunks[i]!.text.slice(-240)))) addChunk(chunks[i + 1]!, "global-condition");
  }
  for (const ref of validRefs) for (const chunk of chunks) if (chunk.sourceId === ref.sourceId && chunk.start < ref.end && chunk.end > ref.start) addChunk(chunk, "source-reference");
  for (const entry of chunks.map(chunk => ({ chunk, rank: score(chunk.text, sourceTerms) + score(chunk.text, queryTerms) * 2 }))
    .filter(entry => entry.rank > 0).sort((a, b) => b.rank - a.rank).slice(0, 6)) if (!evidence.has(`${entry.chunk.sourceId}:${entry.chunk.start}`)) addChunk(entry.chunk, "scene-and-query");
  if (!evidence.size && chunks[0]) addChunk(chunks[0], "scene-and-query");
  const recent = publicEvents.filter(event => ["chat.message", "dice.result", "check.requested", "check.authorized", "check.closed", "check.outcome.described", "scene.focused"].includes(event.type)
    || event.type === "table.action" && !event.payload.action.kind.startsWith("activity.canvas."));
  const selectedRecent: RoomEventV2[] = [];
  let remaining = 14_000;
  for (const event of recent.slice(-24).reverse()) {
    const size = JSON.stringify(event).length;
    if (size > remaining && selectedRecent.length) break;
    selectedRecent.push({ ...event, sender: { ...event.sender, extensions: {} } }); remaining -= size;
  }
  if (triggerEvent && !selectedRecent.some(event => event.eventId === triggerEvent.eventId)) selectedRecent.push({ ...triggerEvent, sender: { ...triggerEvent.sender, extensions: {} } });
  const recentIds = new Set(selectedRecent.map(event => event.eventId));
  const record: KeeperRetrieval["record"] = [];
  for (const event of publicEvents) {
    if (recentIds.has(event.eventId)) continue;
    // Keep exact real rolls and their request/result links regardless of age.
    // Player statements are intentions, not facts; their sender/type is retained.
    // Shared-table KP seats also use transport role=player. Game role wins.
    const investigator = event.sender.gameRole ? event.sender.gameRole === "investigator" : event.sender.role === "player";
    let payload: unknown = event.payload;
    const durable = event.type === "dice.result" || event.type === "scene.focused"
      || event.type === "chat.message" && (investigator || consequence.test(event.payload.message));
    if (durable && event.type === "chat.message" && !investigator) {
      const excerpts = [...event.payload.message.matchAll(/[^。！？.!?\n]+[。！？.!?\n]*/gu)]
        .filter(match => consequence.test(match[0])).map(match => ({ start: match.index!, end: match.index! + match[0].length, text: match[0] }));
      payload = { format: "plain", excerpts };
    }
    if (durable) record.push({ eventId: event.eventId, sequence: event.sequence, type: event.type, senderSeatId: event.sender.seatId, payload });
  }
  const warnings: string[] = [];
  if (!source.trim()) warnings.push("未提供本修订原文；仅有结构化资料，不能声称核对过原文。");
  if (source && module.sourceDocuments.length !== 1) warnings.push("原文对应零个或多个 sourceId，来源归属未知；sourceId:null 的偏移仅定位保存的合并原文，不能当成某份文档的已核实引用。");
  if (source && refs.length !== validRefs.length) warnings.push("部分 sourceRefs 越界或摘录与本次原文不一致；这些定位没有作为 source-reference 证据使用。");
  if (related.some(entry => !entry.value.sourceRefs.length)) warnings.push("部分条目没有原文定位；词项检索块只是候选证据，须核对原句后裁定，缺失不能推断为不存在。");
  const retrieval: KeeperRetrieval = { version: 1, mode: "scene-retrieval", visibility: "keeper-only", selectedSceneIds: [...selectedScenes],
    catalog: all.map(({ kind, value }) => ({ kind, id: value.id, name: "name" in value ? value.name : "title" in value ? value.title : "skill" in value ? value.skill : "" })),
    evidence: [...evidence.values()].sort((a, b) => a.start - b.start), warnings, record,
    omittedRecentEvents: recent.length - selectedRecent.length };
  const keep = <T extends Entity>(values: T[]) => values.filter(value => ids.has(value.id));
  const sliced: ModulePackageV1 = { ...module, extensions: {},
    chapters: module.chapters.filter(chapter => chapter.sceneIds.some(id => selectedScenes.has(id))).map(chapter => ({ ...chapter, sceneIds: chapter.sceneIds.filter(id => selectedScenes.has(id)) })),
    scenes: module.scenes.filter(scene => selectedScenes.has(scene.id)).map(scene => ({ ...scene, synopsis: scene.synopsis === scene.description ? "" : scene.synopsis,
      locationIds: scene.locationIds.filter(id => ids.has(id)), npcIds: scene.npcIds.filter(id => ids.has(id)), clueIds: scene.clueIds.filter(id => ids.has(id)),
      handoutIds: scene.handoutIds.filter(id => ids.has(id)), suggestedCheckIds: scene.suggestedCheckIds.filter(id => ids.has(id)),
      ...(scene.itemIds ? { itemIds: scene.itemIds.filter(id => ids.has(id)) } : {}),
    })), locations: keep(module.locations), ...(module.items ? { items: keep(module.items) } : {}), npcs: keep(module.npcs), clues: keep(module.clues),
    handouts: keep(module.handouts), suggestedChecks: keep(module.suggestedChecks), keeperNotes: keep(module.keeperNotes).map(note => ({ ...note, relatedEntityIds: note.relatedEntityIds.filter(id => ids.has(id)) })),
    relations: module.relations.filter(relation => ids.has(relation.fromEntityId) && ids.has(relation.toEntityId)),
    ...(module.keeperGuide ? { keeperGuide: { ...module.keeperGuide, workflow: undefined,
      clueTrail: module.keeperGuide.clueTrail.filter(step => !step.sceneId || selectedScenes.has(step.sceneId)),
      ...(module.keeperGuide.preparation ? { preparation: { ...module.keeperGuide.preparation,
        scenes: module.keeperGuide.preparation.scenes.filter(scene => selectedScenes.has(scene.sceneId)),
        cast: module.keeperGuide.preparation.cast.filter(npc => ids.has(npc.npcId)),
        publicClues: module.keeperGuide.preparation.publicClues?.filter(clue => ids.has(clue.clueId)),
      } } : {}),
    } } : {}),
  };
  return { module: sliced, retrieval, recentPublicEvents: selectedRecent.sort((a, b) => a.sequence - b.sequence) };
}
