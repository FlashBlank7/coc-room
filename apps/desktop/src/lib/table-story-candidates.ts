import { resolveModuleDisplayText, type ModulePackageV1, type RoomEventV2, type RoomWorldStateV2, type SourceReferenceV1 } from "@coc-room/protocol";
import { coalesceSourceReferences, displayModuleTitle, moduleEntityDisplayNames, type ReaderReference } from "./module-source-slicer";

export interface TableStoryCandidate {
  id: string;
  kind: "ending" | "fact";
  title: string;
  text: string;
  condition?: string;
  outcome?: string;
  reasons: string[];
  sources: ReaderReference[];
  unmetConditions: string[];
  uncertainConditions: string[];
}
export interface TableStoryCandidateSelection {
  candidates: TableStoryCandidate[];
  omittedCount: number;
  limitations: string[];
}
interface Input {
  sourceTextBySourceId?: ReadonlyMap<string, string>;
  event?: RoomEventV2;
  modulePackage?: ModulePackageV1;
  world: RoomWorldStateV2;
  isHost: boolean;
  /** Keeper-local map from module clue ID to its opaque public card hash. */
  clueArtifactIds?: ReadonlyMap<string, string>;
  /** Keeper-local reverse lookup: opaque published location reference -> source ID. */
  locationReferenceIds?: ReadonlyMap<string, string>;
}
type Source = SourceReferenceV1 | { sourceId: string; excerpt: string };
type NamedEntity = { id: string; name: string; sourceRefs: readonly Source[] };
const normalize = (text: string) => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Pure keeper-only reference selection. It cannot publish or execute an ending. */
export function selectTableStoryCandidates({ event, modulePackage: module, world, isHost, clueArtifactIds, locationReferenceIds, sourceTextBySourceId = new Map() }: Input): TableStoryCandidateSelection {
  const limitations = ["以下内容可能与当前剧情有关。是否满足条件，由 KP 判断。", "持有状态按当前桌上角色核对，不推断角色曾经知道、已销毁物品或尚未公开的行动。"];
  if (!isHost) return { candidates: [], omittedCount: 0, limitations: [] };
  const endings = module?.keeperGuide?.endings ?? [];
  const facts = module?.keeperGuide?.workflow?.evidence?.facts ?? [];
  const total = endings.length + facts.length;
  if (!module || !event || event.roomId !== world.roomId || event.audience.kind !== "room" || !world.tableStory.facts.has(event.eventId)) {
    return { candidates: [], omittedCount: total, limitations: [...limitations, "请先选择本团已经记录的公开事件。"] };
  }
  const names = moduleEntityDisplayNames(module);
  const display = (text: string) => resolveModuleDisplayText(text, names, "相关资料");
  const fromSameModule = (ref: unknown): ref is Record<string, unknown> => record(ref) && ref.moduleId === module.moduleId && ref.revision === module.revision;
  const entities: NamedEntity[] = [...module.scenes, ...module.locations, ...module.clues, ...module.npcs];
  const eventEntityIds = new Set<string>();
  const relatedSceneIds = new Set<string>();
  const currentHeldClues = new Set<string>();
  const publicLocations = new Set<string>();
  const uncertainIdentity = new Set<string>();
  const clueSourcesByArtifact = new Map([...(clueArtifactIds ?? [])].map(([source, artifact]) => [artifact, source]));
  const sourceLocation = (id: string) => locationReferenceIds?.get(id) ?? id;
  const addRoomEntity = (id: string) => {
    const entity = world.entities.get(id);
    const ref = entity?.data.sourceRef;
    if (fromSameModule(ref) && typeof ref.id === "string") eventEntityIds.add(ref.id);
    else if (!record(ref) && entities.some((item) => item.id === id)) eventEntityIds.add(id);
  };
  const artifactSource = (id: string): string | undefined => {
    const artifact = world.artifacts.get(id);
    if (!artifact || artifact.kind !== "clue" || artifact.archived || artifact.audience.kind !== "room") return undefined;
    const ref = artifact.extensions.sourceRef;
    if (fromSameModule(ref) && ref.kind === "clue" && typeof ref.id === "string" && module.clues.some((clue) => clue.id === ref.id)) return ref.id;
    if (!record(ref)) {
      // 新发行实例只有来源编号，须由当前模组版本确认归属；私发实例已在上面排除。
      if (world.activeModule?.moduleId === module.moduleId && world.activeModule.revision === module.revision
        && module.clues.some((clue) => clue.id === artifact.sourceEntityId)) return artifact.sourceEntityId;
      const source = clueSourcesByArtifact.get(id);
      if (source && module.clues.some((clue) => clue.id === source)) return source;
    }
    if (!record(ref) && module.clues.some((clue) => clue.id === id)) return id;
    return undefined;
  };
  for (const location of Object.values(world.tableActivities.locations)) {
    if (location.sourceLocationId && location.sourceModuleId === module.moduleId && location.sourceRevision === module.revision) publicLocations.add(sourceLocation(location.sourceLocationId));
  }
  for (const [artifactId, holders] of world.tableStory.holders) {
    const clueId = artifactSource(artifactId);
    if (clueId && [...holders].some((id) => world.latestCharacters.has(id))) currentHeldClues.add(clueId);
  }
  const addLocation = (id: string) => {
    const location = world.tableActivities.locations[id];
    if (location?.sourceLocationId && location.sourceModuleId === module.moduleId && location.sourceRevision === module.revision) eventEntityIds.add(sourceLocation(location.sourceLocationId));
    else if (!location && module.locations.some((item) => item.id === id)) eventEntityIds.add(id);
  };
  const addClue = (id: string) => { const source = artifactSource(id); if (source) eventEntityIds.add(source); };
  let eventText = world.tableStory.facts.get(event.eventId) ?? "";
  if (event.type === "scene.focused") { addRoomEntity(event.payload.sceneEntityId); addLocation(event.payload.sceneEntityId); }
  if (event.type === "artifact.upserted") { addClue(event.payload.artifact.artifactId); eventText += ` ${event.payload.artifact.title} ${event.payload.artifact.body}`; }
  if (event.type === "check.outcome.described") eventText += ` ${event.payload.text}`;
  if (event.type === "dice.result") eventText += ` ${event.payload.reason ?? ""}`;
  if (event.type === "table.action") {
    const action = event.payload.action;
    if (action.kind === "story.incident") eventText += ` ${action.text}`;
    if (action.kind === "story.clue.publish" || action.kind === "story.clue.give") addClue(action.artifactId);
    if (action.kind === "activity.location.publish" || action.kind === "activity.location.move" || action.kind === "activity.investigation.open") addLocation(action.locationId);
    if (action.kind === "activity.investigation.reveal") {
      const investigation = world.tableActivities.investigations[action.activityId];
      if (investigation) addLocation(investigation.locationId);
      for (const id of action.clueIds) addClue(id);
      eventText += ` ${action.text}`;
    }
    if (action.kind === "activity.entry.start") {
      for (const locationId of Object.values(world.tableActivities.entries[action.activityId]?.choices ?? {})) addLocation(locationId);
    }
  }
  const normalizedEvent = normalize(eventText);
  // An entity named in the actual event is a text association, not proof of its identity.
  for (const entity of entities) {
    if (normalize(entity.name).length >= 2 && normalizedEvent.includes(normalize(entity.name))) {
      if (!eventEntityIds.has(entity.id)) uncertainIdentity.add(entity.id);
      eventEntityIds.add(entity.id);
    }
  }
  for (const scene of module.scenes) {
    if (eventEntityIds.has(scene.id) || [...scene.locationIds, ...scene.clueIds, ...scene.npcIds].some((id) => eventEntityIds.has(id))) relatedSceneIds.add(scene.id);
  }
  const eventEntities = entities.filter((entity) => eventEntityIds.has(entity.id));
  const sceneEntityIds = new Set(module.scenes.filter((scene) => relatedSceneIds.has(scene.id)).flatMap((scene) => [scene.id, ...scene.locationIds, ...scene.clueIds, ...scene.npcIds]));
  // 整段锚点可省略 excerpt；只从当前修订已核对的 UTF-16 缓冲区补齐。
  const references = (values: readonly Source[]) => coalesceSourceReferences(values, sourceTextBySourceId).filter(source => Boolean(source.excerpt?.trim()));
  const candidates: TableStoryCandidate[] = [];
  const match = (text: string, sceneIds: readonly string[], ownSources: readonly Source[], conditionText = text) => {
    const ownReferences = references(ownSources);
    const evidenceText = `${text} ${ownReferences.map(source => source.excerpt).join(" ")}`;
    const normalized = normalize(evidenceText);
    const named = eventEntities.filter((entity) => normalized.includes(normalize(entity.name)) || evidenceText.includes(entity.id));
    const linked = entities.filter((entity) => sceneEntityIds.has(entity.id) && !eventEntityIds.has(entity.id)
      && (normalized.includes(normalize(entity.name)) || evidenceText.includes(entity.id)));
    const sceneMatches = sceneIds.filter((id) => relatedSceneIds.has(id));
    const phrases = [...eventText.matchAll(/[「『“"]([^」』”"\n]{3,40})[」』”"]/gu)].map((item) => item[1]!)
      .concat(eventText.split(/[，。！？；：、\n,.!?;:]/u).map((part) => part.trim()).filter((part) => normalize(part).length >= 4 && normalize(part).length <= 28));
    const phraseMatches = [...new Set(phrases)].filter((phrase) => normalized.includes(normalize(phrase)));
    const reasons = [
      ...named.map((entity) => `所选事件关联${entity.name}`),
      ...linked.map((entity) => `同一幕中的相关资料：${entity.name}`),
      ...sceneMatches.map((id) => `同一场景：${module.scenes.find((scene) => scene.id === id)?.name ?? "未命名场景"}`),
      ...phraseMatches.map((phrase) => `模组也提到了「${phrase}」。`),
    ];
    const day = evaluateDays(conditionText, world.tableActivities.day);
    // A day condition alone is a useful trigger only when time itself was changed.
    if (event.type === "table.action" && event.payload.action.kind === "activity.day.set" && day.checked.length && !day.unmet.length) reasons.push(...day.checked);
    const sources = references([...ownSources, ...[...named, ...linked].flatMap((entity) => entity.sourceRefs)]);
    return { reasons, sources, named, linked, day, hasOwnSource: ownReferences.length > 0 };
  };
  const assess = (text: string, matched: ReturnType<typeof match>, condition?: string) => {
    const unmetConditions = [...matched.day.unmet];
    const uncertainConditions = [...matched.day.uncertain];
    for (const clue of module.clues) {
      if (!normalize(condition ?? text).includes(normalize(clue.name))) continue;
      const positivePossession = new RegExp(`(?:获得|持有|拿到|找到|收集|取得)[^，。；]{0,24}${escapeRegex(clue.name)}`, "u").test(condition ?? text);
      const ambiguous = /未|没有|失去|不曾|或/u.test(condition ?? text);
      if (positivePossession && !ambiguous && !currentHeldClues.has(clue.id)) unmetConditions.push(`尚未记录本团角色实际持有“${clue.name}”`);
      if (positivePossession && ambiguous) uncertainConditions.push(`“${clue.name}”的条件含否定或分支，需要 KP 核对原文。`);
    }
    for (const location of module.locations) {
      if (normalize(condition ?? text).includes(normalize(location.name)) && !publicLocations.has(location.id)) uncertainConditions.push(`还不能确认调查员已经到过「${location.name}」。`);
    }
    if (matched.named.some((entity) => uncertainIdentity.has(entity.id))) uncertainConditions.push("名称相同仍需结合剧情确认。");
    if (matched.linked.length) uncertainConditions.push("出现在同一幕仍需结合剧情确认，相关行动或条件未必已经发生。");
    if (!matched.sources.length) uncertainConditions.push("没有可直接展示的原文摘录；当前文字仅为已整理的主持参考。");
    else if (condition && !matched.hasOwnSource) uncertainConditions.push("这些原文可以帮助判断，但还不足以确认结局条件。");
    if (condition) uncertainConditions.push(`完整触发条件仍需 KP 判断：${condition}`);
    return { unmetConditions: [...new Set(unmetConditions)], uncertainConditions: [...new Set(uncertainConditions)] };
  };
  for (const fact of facts) {
    const text = `${fact.note.title} ${fact.note.text}`;
    const matched = match(text, fact.sceneIds, fact.note.sources);
    if (!matched.reasons.length) continue;
    const assessment = assess(text, matched);
    candidates.push({ id: `fact:${fact.id}`, kind: "fact", title: displayModuleTitle(fact.note.title, names, "模组依据"), text: display(fact.note.text), reasons: matched.reasons, sources: matched.sources, ...assessment,
      ...(fact.note.kind !== "source" ? { uncertainConditions: [...assessment.uncertainConditions, fact.note.kind === "advice" ? "此条是整理建议，并非原文事实。" : "此条在整理资料中已标为不确定。"] } : {}),
    });
  }
  for (const [index, ending] of endings.entries()) {
    const prepared = module.keeperGuide?.preparation?.endings.find((note) => note.title === ending.title);
    const text = `${ending.title} ${ending.condition} ${ending.outcome}`;
    const matched = match(text, [], prepared?.sources ?? [], ending.condition);
    if (!matched.reasons.length) continue;
    const outcome = display(ending.outcome);
    candidates.push({ id: `ending:${index}`, kind: "ending", title: displayModuleTitle(ending.title, names, "可选结局"), text: outcome, condition: display(ending.condition), outcome, reasons: matched.reasons, sources: matched.sources, ...assess(text, matched, ending.condition) });
  }
  // 只清理展示副本；关联与条件核对仍使用原文，来源锚点和事件 ID 不变。
  for (const candidate of candidates) {
    candidate.reasons = candidate.reasons.map(display);
    candidate.unmetConditions = candidate.unmetConditions.map(display);
    candidate.uncertainConditions = candidate.uncertainConditions.map(display);
  }
  candidates.sort((left, right) => Number(Boolean(left.unmetConditions.length)) - Number(Boolean(right.unmetConditions.length)) || right.reasons.length - left.reasons.length);
  return { candidates, omittedCount: total - candidates.length, limitations };
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const dayNumber = (text: string) => {
  if (/^\d+$/u.test(text)) return Number(text);
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0; let current = 0;
  for (const char of text) { if (char === "十") { total += (current || 1) * 10; current = 0; } else if (char === "百") { total += (current || 1) * 100; current = 0; } else { current = digits[char] ?? 0; } }
  return total + current;
};

/** Only explicit absolute days are machine-checked. Relative time stays unknown. */
function evaluateDays(text: string, day: number) {
  const checked: string[] = []; const unmet: string[] = []; const uncertain: string[] = [];
  for (const match of text.matchAll(/第([0-9零〇一二两三四五六七八九十百]+)天(及以后|结束前|当天|之前|以后|之后|起|前|内)?/gu)) {
    const expected = dayNumber(match[1]!); const relation = match[2] ?? "当天";
    const satisfied = ["起", "以后", "及以后"].includes(relation) ? day >= expected : relation === "之后" ? day > expected : ["前", "之前"].includes(relation) ? day < expected : ["内", "结束前"].includes(relation) ? day <= expected : day === expected;
    const message = `明确天数“${match[0]}”；当前第 ${day} 天`;
    checked.push(message);
    if (/或|任选|任一/u.test(text)) uncertain.push(`${message}；含分支，不自动判断整个条件。`);
    else if (!satisfied) unmet.push(message);
  }
  if (/(?:[0-9一二两三四五六七八九十]+天[前后]|次日|翌日|当晚|傍晚|午夜|日落)/u.test(text)) uncertain.push("包含相对时间或日内时刻，当前天数不能确认此条件。");
  return { checked, unmet, uncertain };
}
