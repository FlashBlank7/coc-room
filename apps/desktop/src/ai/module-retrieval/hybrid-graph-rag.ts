import { validateUtf16SpanInText } from "@coc-room/protocol";
import type { AnchorRefV2, ModulePackageV2, PassageBlockV2, SourceReferenceV1 } from "@coc-room/protocol";
import { searchModuleBm25, validSourceReference } from "./bm25-engine";
import { foldSearchText } from "./tokenizer";

export interface QuantizedPassageVectorsV2 {
  readonly model: string;
  readonly dimensions: number;
  readonly sourceTextSha256: string;
  readonly vectors: Readonly<Record<string, readonly number[] | Int8Array>>;
}

export interface HybridGraphRagQueryInput {
  readonly blueprint: ModulePackageV2;
  readonly sourceTextsById?: Readonly<Record<string, string>> | string;
  readonly activeLocationRefs?: readonly string[];
  readonly activeSceneId?: string;
  readonly coLocatedNpcIds?: readonly string[];
  readonly heldItemRefs?: readonly string[];
  readonly queryText: string;
  readonly maxEvidenceChars?: number;
  readonly semanticQuery?: {
    readonly model: string;
    readonly queryVector: readonly number[] | Float32Array;
    readonly index: QuantizedPassageVectorsV2;
  };
}

export interface HybridGraphRagEvidenceChunk {
  readonly passageId: string;
  readonly sourceId: string;
  readonly start: number;
  readonly end: number;
  readonly page?: number;
  readonly headingPath: readonly string[];
  readonly text: string;
  readonly reason: "graph-neighborhood" | "backpack-carrier" | "bm25-lexical" | "vector-semantic" | "global-sentinel";
  readonly rrfScore: number;
}

export interface HybridGraphRagResult {
  readonly selectedSceneIds: string[];
  readonly selectedLocationIds: string[];
  readonly selectedItemIds: string[];
  readonly selectedNpcIds: string[];
  readonly selectedCheckIds: string[];
  readonly selectedClueIds: string[];
  readonly selectedEdgeIds: string[];
  readonly sentinelCatalog: ReadonlyArray<{ id: string; category: string; title: string; summary: string }>;
  readonly evidence: HybridGraphRagEvidenceChunk[];
  readonly totalEvidenceChars: number;
  readonly warnings: string[];
}

const roundConstants = Uint32Array.of(
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
);

const rotate = (word: number, bits: number) => (word >>> bits) | (word << (32 - bits));

/** Synchronous FIPS 180-4 SHA-256 for the UTF-8 tuple used by the table projection. */
export function sha256HexUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(padded.length - 4, bytes.length * 8);
  const state = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!, y = words[i - 2]!;
      words[i] = words[i - 16]! + (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3))
        + words[i - 7]! + (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
    let e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g))
        + roundConstants[i]! + words[i]!;
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] = state[i]! + word; });
  }
  return Array.from(state, word => word.toString(16).padStart(8, "0")).join("");
}

type Category = ModulePackageV2["sentinelRules"][number]["category"];
type Reason = HybridGraphRagEvidenceChunk["reason"];
const collections = ["scenes", "locations", "items", "npcs", "checks", "clues", "locationEdges"] as const;
type Collection = typeof collections[number];

interface GraphNode {
  kind: Collection;
  anchors: readonly AnchorRefV2[];
  sourceRefs: readonly SourceReferenceV1[];
  neighbors: Set<string>;
  initialItems: string[];
}

function compileGraph(pkg: ModulePackageV2) {
  const nodes = new Map<string, GraphNode>();
  for (const kind of collections) {
    for (const entity of pkg[kind]) {
      nodes.set(entity.id, {
        kind, anchors: entity.anchors ?? [],
        sourceRefs: "sourceRefs" in entity ? entity.sourceRefs : [], neighbors: new Set(), initialItems: [],
      });
    }
  }
  const link = (from: string | undefined, to: string | undefined) => {
    if (from !== undefined && to !== undefined) nodes.get(from)?.neighbors.add(to);
  };
  for (const scene of pkg.scenes) {
    for (const ids of [scene.locationIds, scene.npcIds, scene.itemIds ?? [], scene.suggestedCheckIds, scene.clueIds]) {
      for (const id of ids) link(scene.id, id);
    }
  }
  const hiddenChildren = new Map<string, Set<string>>();
  function hideChild(parent: string, child: string) {
    const children = hiddenChildren.get(parent) ?? new Set<string>();
    children.add(child);
    hiddenChildren.set(parent, children);
  }
  for (const edge of pkg.locationEdges) {
    const { fromLocationId: from, toLocationId: to } = edge;
    link(from, edge.id);
    if (edge.bidirectional) link(to, edge.id);
    if (edge.hiddenUntilDiscovered) {
      hideChild(from, to);
      hideChild(to, from);
    } else {
      link(from, to);
      if (edge.bidirectional) link(to, from);
    }
    link(edge.id, edge.discoveryCheckId);
    link(edge.unlockItemId, edge.id);
  }
  for (const loc of pkg.locations) {
    if (loc.parentLocationId && !hiddenChildren.get(loc.parentLocationId)?.has(loc.id)) {
      link(loc.parentLocationId, loc.id);
    }
    for (const variant of loc.conditionalVariants) for (const id of variant.unlockedClueIds) link(loc.id, id);
  }
  for (const item of pkg.items) {
    const holder = item.initialHolder;
    if (holder.kind === "location") nodes.get(holder.locationId)?.initialItems.push(item.id);
    if (holder.kind === "scene") nodes.get(holder.sceneId)?.initialItems.push(item.id);
    if (holder.kind === "npc") nodes.get(holder.npcId)?.initialItems.push(item.id);
  }
  for (const npc of pkg.npcs) for (const topic of npc.dialogueTopics) {
    link(npc.id, topic.checkId);
    for (const id of topic.revealedClueIds) link(npc.id, id);
  }
  for (const check of pkg.checks) {
    link(check.carrier.entityId, check.id);
    for (const participant of check.involvedEntities) link(participant.entityId, check.id);
    for (const id of check.onSuccess.unlockedClueIds) link(check.id, id);
    for (const id of check.onSuccess.unlockedEdgeIds) link(check.id, id);
  }
  for (const clue of pkg.clues) for (const path of clue.discoveryPaths) {
    link(path.carrierEntityId, clue.id);
    link(path.checkId, clue.id);
  }
  const passages = new Map(pkg.passages.map(p => [p.passageId, p]));
  const sentinelTags = new Map<string, Set<Category>>();
  const tag = (id: string, category: Category) => {
    const tags = sentinelTags.get(id) ?? new Set<Category>();
    tags.add(category);
    sentinelTags.set(id, tags);
  };
  for (const p of pkg.passages) for (const category of p.sentinelTags) tag(p.passageId, category);
  for (const rule of pkg.sentinelRules) for (const anchor of rule.anchors) tag(anchor.passageId, rule.category);
  return { nodes, passages, sentinelTags };
}

type Graph = ReturnType<typeof compileGraph>;
const graphCache = new WeakMap<ModulePackageV2, Graph>();
const opaqueCache = new WeakMap<ModulePackageV2, Map<string, string>>();
function resolveRef(pkg: ModulePackageV2, kind: "location" | "item" | "npc", ref: string) {
  let lookup = opaqueCache.get(pkg);
  if (!lookup) {
    lookup = new Map();
    for (const [type, entities] of [["location", pkg.locations], ["item", pkg.items], ["npc", pkg.npcs]] as const) {
      for (const { id } of entities) {
        const digest = sha256HexUtf8(JSON.stringify([pkg.moduleId, pkg.revision, id]));
        lookup.set(`${type}/module-${type}-${digest}`, id);
      }
      // A literal blueprint ID takes precedence, including IDs that resemble an opaque ref.
      for (const { id } of entities) lookup.set(`${type}/${id}`, id);
    }
    opaqueCache.set(pkg, lookup);
  }
  return lookup.get(`${kind}/${ref}`);
}

export function resolveLocationBlueprintIdSync(blueprint: ModulePackageV2, ref: string): string | undefined {
  return resolveRef(blueprint, "location", ref);
}

export function resolveItemBlueprintIdSync(blueprint: ModulePackageV2, ref: string): string | undefined {
  return resolveRef(blueprint, "item", ref);
}

export function resolveNpcBlueprintIdSync(blueprint: ModulePackageV2, ref: string): string | undefined {
  return resolveRef(blueprint, "npc", ref);
}

function walkTwoHops(graph: Graph, seeds: readonly string[], held: ReadonlySet<string>) {
  const depths = new Map<string, number>();
  let frontier = seeds;
  for (let depth = 0; depth <= 2 && frontier.length; depth++) {
    const next = new Set<string>();
    for (const id of frontier) {
      const node = graph.nodes.get(id);
      if (!node || depths.has(id)) continue;
      depths.set(id, depth);
      if (depth === 2) continue;
      for (const neighbor of node.neighbors) next.add(neighbor);
      // Live inventory supersedes initial placement. Explicit scene/check links still apply.
      for (const item of node.initialItems) if (!held.has(item)) next.add(item);
    }
    frontier = Array.from(next);
  }
  return depths;
}

function graphPassages(graph: Graph, depths: ReadonlyMap<string, number>, sources: ReadonlyMap<string, string>,
  warnings: Set<string>, checkPassages: Set<string>) {
  const found = new Map<string, number>();
  const record = (id: string, depth: number) => found.set(id, Math.min(depth, found.get(id) ?? Infinity));
  for (const [id, depth] of depths) {
    const node = graph.nodes.get(id)!;
    for (const anchor of node.anchors) {
      const text = sources.get(anchor.sourceId);
      if (text === undefined) continue;
      if (validateUtf16SpanInText(text, anchor.utf16Start, anchor.utf16End, anchor.exactQuote).ok) {
        record(anchor.passageId, depth);
        if (node.kind === "checks") checkPassages.add(anchor.passageId);
      } else warnings.add(`Skipped invalid UTF-16 anchor or mismatched quote: ${anchor.passageId}`);
    }
    // V2 retains the V1 scene schema, whose sourceRefs have offsets but no passage ID.
    for (const ref of node.sourceRefs) {
      const text = sources.get(ref.sourceId);
      if (text === undefined || !validSourceReference(text, ref)) continue;
      for (const p of graph.passages.values()) {
        if (p.sourceId === ref.sourceId && p.utf16Start < ref.end && ref.start < p.utf16End) record(p.passageId, depth);
      }
    }
  }
  return found;
}

function sourcesFor(input: HybridGraphRagQueryInput, warnings: Set<string>) {
  const supplied = input.sourceTextsById;
  const documents = input.blueprint.sourceDocuments;
  const suppliedDigest = typeof supplied === "string" ? sha256HexUtf8(supplied).toLowerCase() : undefined;
  const sources = new Map<string, string>();
  for (const doc of documents) {
    const text = typeof supplied === "string" ? supplied
      : supplied && Object.hasOwn(supplied, doc.id) ? supplied[doc.id] : undefined;
    if (typeof text === "string" && text.length === doc.utf16Length
        && (suppliedDigest ?? sha256HexUtf8(text)) === doc.normalizedTextSha256.toLowerCase()) {
      sources.set(doc.id, text);
    } else warnings.add(`Missing source text or SHA-256/UTF-16 mismatch: ${doc.id}`);
  }
  return sources;
}

function comparePassages(left: PassageBlockV2, right: PassageBlockV2) {
  return left.utf16Start - right.utf16Start || (left.passageId < right.passageId ? -1 : left.passageId > right.passageId ? 1 : 0);
}

function semanticPassages(input: HybridGraphRagQueryInput, graph: Graph, sources: ReadonlyMap<string, string>, warnings: Set<string>) {
  const request = input.semanticQuery;
  if (!request) return [];
  const { index, queryVector } = request;
  const primary = input.blueprint.sourceDocuments[0];
  if (request.model !== index.model || index.dimensions !== queryVector.length || !index.dimensions
      || !primary || index.sourceTextSha256.toLowerCase() !== primary.normalizedTextSha256.toLowerCase()) {
    warnings.add("Skipped semantic index: model, dimensions or normalized source digest mismatch.");
    return [];
  }
  if (!sources.has(primary.id)) {
    warnings.add("Skipped semantic index: supplied source text is missing or does not match the vector index digest.");
    return [];
  }
  // Scale first so finite but very large/small query components can still be normalized.
  let scale = 0;
  for (const value of queryVector) scale = Math.max(scale, Math.abs(value));
  if (!Number.isFinite(scale) || scale === 0) {
    warnings.add("Skipped semantic query: expected a finite, nonzero vector.");
    return [];
  }
  const normalized = Float64Array.from(queryVector, value => value / scale);
  const norm = Math.sqrt(normalized.reduce((sum, value) => sum + value * value, 0));
  const ranked: { passage: PassageBlockV2; score: number }[] = [];
  for (const [id, vector] of Object.entries(index.vectors)) {
    const passage = graph.passages.get(id);
    if (!passage || !sources.has(passage.sourceId)) continue;
    if (vector.length !== normalized.length) {
      warnings.add("Skipped malformed quantized passage vector.");
      continue;
    }
    let dot = 0, squaredNorm = 0;
    for (let i = 0; i < vector.length; i++) {
      const value = vector[i]!;
      if (!Number.isInteger(value) || value < -128 || value > 127) {
        warnings.add("Skipped malformed quantized passage vector.");
        squaredNorm = 0;
        break;
      }
      dot += normalized[i]! * value;
      squaredNorm += value * value;
    }
    if (squaredNorm > 0) ranked.push({ passage, score: dot / (norm * Math.sqrt(squaredNorm)) });
  }
  return ranked.sort((a, b) => b.score - a.score || comparePassages(a.passage, b.passage))
    .slice(0, 24).map(entry => entry.passage.passageId);
}

const sentinelIntent: Record<Category, RegExp> = {
  timeline: /时间|推进|时限|倒计时|次日|翌日|明天|过夜|第.{1,4}天|天亮|\b(?:day|tomorrow|overnight|time|deadline|midnight)\b/u,
  leaving: /离开|离场|退出|出口|撤离|逃离|离去|返回|\b(?:exit|depart|escape|leave|leaving)\b/u,
  revival: /死亡|死去|身亡|复苏|复活|苏醒|复生|\b(?:die[ds]?|dying|death|dead|reviv\w*|resurrect\w*)\b/u,
  ending: /结局|结语|落幕|终幕|生还|尾声|\b(?:endings?|epilogue|finale|surviv\w*)\b/u,
  san_reward: /奖励|理智恢复|恢复理智|\b(?:rewards?|sanity|san reward)\b/u,
};

interface Candidate {
  passage: PassageBlockV2;
  reason: Reason;
  score: number;
}

function packEvidence(ranked: Candidate[], promoted: ReadonlySet<string>, checkPassages: ReadonlySet<string>,
  sources: ReadonlyMap<string, string>, limit: number, warnings: Set<string>) {
  const admitted = new Map<string, HybridGraphRagEvidenceChunk>();
  const included = new Map<string, PassageBlockV2[]>();
  const quotes = new Set<string>();
  let totalEvidenceChars = 0;
  function include({ passage, reason, score }: Candidate): boolean {
    const { passageId, sourceId, utf16Start: start, utf16End: end, headingPath, pageNumber } = passage;
    const source = sources.get(sourceId);
    if (source === undefined || end - start > limit - totalEvidenceChars) return false;
    if (!validateUtf16SpanInText(source, start, end).ok) {
      warnings.add(`Skipped invalid UTF-16 passage: ${passageId}`);
      return false;
    }
    const ranges = included.get(sourceId) ?? [];
    if (ranges.some(other => start < other.utf16End && other.utf16Start < end)) return false;
    const text = source.slice(start, end);
    // Keep the reached check's original citation even if the carrier quotes the same words.
    if (!checkPassages.has(passageId)) {
      if (quotes.has(text)) return false;
      quotes.add(text);
    }
    ranges.push(passage);
    included.set(sourceId, ranges);
    admitted.set(passageId, { passageId, sourceId, start, end, headingPath, ...(pageNumber === undefined ? {} : { page: pageNumber }),
      text, reason, rrfScore: score });
    totalEvidenceChars += text.length;
    return true;
  }
  // On explicit intent, protect one fitting rule before spending the budget on
  // carried-item evidence, then admit other context in its usual RRF order.
  if (promoted.size && limit > 0) {
    for (const candidate of ranked) if (promoted.has(candidate.passage.passageId) && include(candidate)) break;
  }
  for (const candidate of ranked) if (candidate.reason === "backpack-carrier") include(candidate);
  for (const candidate of ranked) {
    if (totalEvidenceChars >= limit) break;
    include(candidate);
  }
  // Reservation affects admission only; preserve the normal evidence ranking.
  const evidence = ranked.flatMap(candidate => {
    const chunk = admitted.get(candidate.passage.passageId);
    return chunk ? [chunk] : [];
  });
  return { evidence, totalEvidenceChars };
}

/** Keeper-only source material. Every chunk is one complete original PassageBlock. */
export function queryHybridModuleGraphRag(input: HybridGraphRagQueryInput): HybridGraphRagResult {
  const { blueprint } = input;
  let graph = graphCache.get(blueprint);
  if (!graph) {
    graph = compileGraph(blueprint);
    graphCache.set(blueprint, graph);
  }
  const warnings = new Set<string>();
  const sources = sourcesFor(input, warnings);
  const localSeeds: string[] = [];
  if (input.activeSceneId && graph.nodes.get(input.activeSceneId)?.kind === "scenes") localSeeds.push(input.activeSceneId);
  for (const ref of input.activeLocationRefs ?? []) {
    const id = resolveLocationBlueprintIdSync(blueprint, ref);
    if (id) localSeeds.push(id);
  }
  for (const id of input.coLocatedNpcIds ?? []) if (graph.nodes.get(id)?.kind === "npcs") localSeeds.push(id);
  const heldSeeds: string[] = [];
  for (const ref of input.heldItemRefs ?? []) {
    const id = resolveItemBlueprintIdSync(blueprint, ref);
    if (id) heldSeeds.push(id);
  }

  const inventory = new Set(heldSeeds);
  const local = walkTwoHops(graph, localSeeds, inventory);
  const held = walkTwoHops(graph, heldSeeds, inventory);
  const checkPassages = new Set<string>();
  const localPassages = graphPassages(graph, local, sources, warnings, checkPassages);
  const heldPassages = graphPassages(graph, held, sources, warnings, checkPassages);
  const graphIds = new Set([...localPassages.keys(), ...heldPassages.keys()]);
  const depthOf = (id: string) => Math.min(localPassages.get(id) ?? Infinity, heldPassages.get(id) ?? Infinity);
  const byId = graph.passages;
  const tie = (a: string, b: string) => comparePassages(byId.get(a)!, byId.get(b)!);
  const graphRanks = Array.from(graphIds).sort((a, b) => depthOf(a) - depthOf(b) || tie(a, b));
  const lexical = searchModuleBm25(blueprint, sources, input.queryText);
  const semantic = semanticPassages(input, graph, sources, warnings);

  const candidates = new Map<string, Candidate>();
  function vote(id: string, index: number, reason: Reason, weight = 1) {
    const prior = candidates.get(id);
    const score = weight / (60 + index + 1);
    if (prior) {
      prior.score += score;
      if (reason === "global-sentinel" && prior.reason !== "graph-neighborhood" && prior.reason !== "backpack-carrier") {
        prior.reason = reason;
      }
    } else candidates.set(id, { passage: byId.get(id)!, reason, score });
  }
  graphRanks.forEach((id, i) => vote(id, i, heldPassages.has(id) ? "backpack-carrier" : "graph-neighborhood", 1.5));
  lexical.passageIds.forEach((id, i) => vote(id, i, "bm25-lexical"));
  semantic.forEach((id, i) => vote(id, i, "vector-semantic"));

  const folded = foldSearchText(input.queryText);
  const matched = new Set((Object.keys(sentinelIntent) as Category[]).filter(category => sentinelIntent[category].test(folded)));
  const promoted: string[] = [];
  for (const [id, tags] of graph.sentinelTags) {
    if (Array.from(tags).some(tag => matched.has(tag))) promoted.push(id);
  }
  promoted.sort(tie).forEach((id, i) => vote(id, i, "global-sentinel"));
  // Catalog membership alone never admits full text. A passage needs a
  // lexical, semantic, graph or explicit category-intent retrieval hit.
  const ranked = Array.from(candidates.values()).sort((a, b) =>
    b.score - a.score || comparePassages(a.passage, b.passage));

  const requested = input.maxEvidenceChars ?? 16_000;
  const limit = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
  const packed = packEvidence(ranked, new Set(promoted), checkPassages, sources, limit, warnings);

  const selected = new Set([...local.keys(), ...held.keys(), ...lexical.entityIds]);
  const ids = (kind: Collection) => Array.from(selected).filter(id => graph.nodes.get(id)?.kind === kind);
  return {
    selectedSceneIds: ids("scenes"), selectedLocationIds: ids("locations"), selectedItemIds: ids("items"),
    selectedNpcIds: ids("npcs"), selectedCheckIds: ids("checks"), selectedClueIds: ids("clues"),
    selectedEdgeIds: ids("locationEdges"),
    // The V2 schema bounds each summary to 500 UTF-16 units.
    sentinelCatalog: blueprint.sentinelRules.map(({ id, category, title, summary }) => ({ id, category, title, summary })),
    ...packed, warnings: Array.from(warnings),
  };
}
