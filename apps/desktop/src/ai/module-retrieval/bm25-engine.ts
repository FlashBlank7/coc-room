import { validateUtf16SpanInText, type AnchorRefV2, type ModulePackageV2,
  type PassageBlockV2, type SourceReferenceV1 } from "@coc-room/protocol";
import { foldSearchText, tokenize } from "./tokenizer";

const K1 = 1.2;
const B = 0.75;
const DELTA = 1;
const LIMIT = 24;
const weights = { heading: 3, aliases: 3, body: 1 } as const;
type Field = keyof typeof weights;
type Fields = Record<Field, string>;

interface DocumentKey {
  id: string;
  utf16Start: number;
}

interface SearchDocument extends DocumentKey {
  fields: Record<Field, ReadonlyMap<string, number>>;
  length: number;
}

interface Corpus {
  postings: ReadonlyMap<string, readonly { doc: DocumentKey; score: number }[]>;
}

interface CompiledModuleIndex {
  sourceSnapshot: ReadonlyMap<string, string>;
  passages: Corpus;
  entities: Corpus;
}

const cache = new WeakMap<ModulePackageV2, CompiledModuleIndex>();

function frequencies(text: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const term of tokenize(text)) result.set(term, (result.get(term) ?? 0) + 1);
  return result;
}

function document(id: string, utf16Start: number, text: Fields): SearchDocument {
  const fields = { heading: frequencies(text.heading), aliases: frequencies(text.aliases), body: frequencies(text.body) };
  let length = 0;
  for (const field of Object.values(fields)) for (const count of field.values()) length += count;
  return { id, utf16Start, fields, length };
}

function corpus(documents: SearchDocument[]): Corpus {
  const documentFrequency = new Map<string, number>();
  let length = 0;
  for (const doc of documents) {
    const terms = new Set<string>();
    for (const field of Object.values(doc.fields)) for (const term of field.keys()) terms.add(term);
    for (const term of terms) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    length += doc.length;
  }
  const averageLength = documents.length ? Math.max(1, length / documents.length) : 1;
  const postings = new Map<string, { doc: DocumentKey; score: number }[]>();
  for (const doc of documents) {
    const key = { id: doc.id, utf16Start: doc.utf16Start };
    const normalizer = K1 * (1 - B + B * doc.length / averageLength);
    const contributions = new Map<string, number>();
    for (const field of Object.keys(weights) as Field[]) {
      for (const [term, tf] of doc.fields[field]) {
        contributions.set(term, (contributions.get(term) ?? 0)
          + weights[field] * (tf * (K1 + 1) / (tf + normalizer) + DELTA));
      }
    }
    for (const [term, contribution] of contributions) {
      const df = documentFrequency.get(term)!;
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
      const entries = postings.get(term) ?? [];
      entries.push({ doc: key, score: idf * contribution });
      postings.set(term, entries);
    }
  }
  return { postings };
}

function matchesSources(index: CompiledModuleIndex, sources: ReadonlyMap<string, string>): boolean {
  if (index.sourceSnapshot.size !== sources.size) return false;
  for (const [id, text] of index.sourceSnapshot) if (sources.get(id) !== text) return false;
  return true;
}

/** V1 excerpts can quote a substring of their span; V2 exactQuote covers its entire anchor. */
export function validSourceReference(text: string, ref: SourceReferenceV1): boolean {
  if (!validateUtf16SpanInText(text, ref.start, ref.end).ok) return false;
  if (!ref.excerpt?.trim()) return true;
  const compact = (value: string) => foldSearchText(value).replace(/\s+/gu, "");
  return compact(text.slice(ref.start, ref.end)).includes(compact(ref.excerpt));
}

function compile(blueprint: ModulePackageV2, sources: ReadonlyMap<string, string>): CompiledModuleIndex {
  const validPassages = new Map<string, PassageBlockV2>();
  const passageBodies = new Map<string, string>();
  const passageAliases = new Map<string, Set<string>>();
  const knownSources = new Map(blueprint.sourceDocuments.map(source => [source.id, source]));
  for (const passage of blueprint.passages) {
    const text = sources.get(passage.sourceId);
    const source = knownSources.get(passage.sourceId);
    if (text === undefined || !source || text.length !== source.utf16Length
        || !validateUtf16SpanInText(text, passage.utf16Start, passage.utf16End).ok) continue;
    validPassages.set(passage.passageId, passage);
    passageBodies.set(passage.passageId, text.slice(passage.utf16Start, passage.utf16End));
    passageAliases.set(passage.passageId, new Set());
  }

  const validAnchor = (anchor: AnchorRefV2): boolean => {
    const passage = validPassages.get(anchor.passageId);
    const text = sources.get(anchor.sourceId);
    return passage !== undefined && text !== undefined && anchor.sourceId === passage.sourceId
      && anchor.utf16Start >= passage.utf16Start && anchor.utf16End <= passage.utf16End
      && validateUtf16SpanInText(text, anchor.utf16Start, anchor.utf16End, anchor.exactQuote).ok;
  };
  const anchorAliases = (anchors: readonly AnchorRefV2[], aliases: readonly string[]) => {
    for (const anchor of anchors) if (validAnchor(anchor)) {
      const target = passageAliases.get(anchor.passageId)!;
      for (const alias of aliases) if (alias) target.add(alias);
    }
  };
  const entityDocuments: SearchDocument[] = [];
  const addEntity = (id: string, anchors: readonly AnchorRefV2[], fields: Fields) => {
    anchorAliases(anchors, [fields.heading, fields.aliases]);
    const valid = anchors.filter(validAnchor);
    // Keep structured cards searchable even when source evidence is unavailable.
    // Only exact, validated source spans can contribute verbatim source text.
    const excerpts = new Set(valid.map(anchor => sources.get(anchor.sourceId)!.slice(anchor.utf16Start, anchor.utf16End)));
    const start = valid.reduce((minimum, anchor) => Math.min(minimum, anchor.utf16Start), Number.MAX_SAFE_INTEGER);
    entityDocuments.push(document(id, start, { ...fields, body: [fields.body, ...excerpts].join("\n") }));
  };

  for (const location of blueprint.locations) addEntity(location.id, location.anchors, {
    heading: location.trueName,
    aliases: [location.safePublicName, ...location.aliases].join("\n"),
    body: [location.publicFirstImpression, location.keeperOverview,
      ...location.conditionalVariants.flatMap(variant => [variant.publicText, variant.keeperNote])].join("\n"),
  });
  for (const item of blueprint.items) addEntity(item.id, item.anchors, {
    heading: item.trueName, aliases: item.publicName,
    body: [item.publicAppearance, item.keeperTruth].join("\n"),
  });
  for (const npc of blueprint.npcs) addEntity(npc.id, npc.anchors, {
    heading: npc.trueName,
    aliases: [npc.safePublicAlias, ...npc.aliases,
      ...npc.dialogueTopics.flatMap(topic => [topic.topic, ...topic.triggerKeywords])].join("\n"),
    body: [npc.publicAppearance, npc.role, npc.coreTruthConstraint, ...npc.roleplayHooks,
      ...npc.dialogueTopics.map(topic => topic.responseSummary)].join("\n"),
  });
  for (const check of blueprint.checks) addEntity(check.id, check.anchors, {
    heading: check.primarySkill,
    aliases: [check.triggerAction, ...check.triggerKeywords, ...check.alternativeSkills].join("\n"),
    body: [check.onSuccess.narrative, check.onFailure.narrative, check.onFailure.failForwardHint,
      check.onFailure.consequence, check.pushConsequence].join("\n"),
  });
  for (const clue of blueprint.clues) addEntity(clue.id, clue.anchors, {
    heading: clue.title, aliases: "",
    body: [clue.keeperTruth, clue.publicDraft, ...clue.discoveryPaths.map(path => path.description)].join("\n"),
  });

  // Other anchored entities enrich passage aliases without becoming one of the
  // five entity-card collections returned by this lexical retrieval channel.
  for (const edge of blueprint.locationEdges) anchorAliases(edge.anchors, [edge.publicLabel ?? ""]);
  for (const character of blueprint.pregenCharacters) anchorAliases(character.anchors, [character.name, character.occupation]);
  for (const sentinel of blueprint.sentinelRules) anchorAliases(sentinel.anchors, [sentinel.title]);
  for (const ending of blueprint.endings) anchorAliases(ending.anchors, [ending.title]);

  // The retained V1 scene/handout/note shapes use sourceRefs rather than anchors.
  // A scene may cite a source span spanning more than one passage.
  const addSourceRefAliases = (refs: readonly SourceReferenceV1[], aliases: string[]) => {
    for (const ref of refs) {
      const text = sources.get(ref.sourceId);
      if (text === undefined || !validSourceReference(text, ref)) continue;
      for (const passage of validPassages.values()) {
        if (passage.sourceId === ref.sourceId && ref.start < passage.utf16End && ref.end > passage.utf16Start) {
          for (const alias of aliases) if (alias) passageAliases.get(passage.passageId)!.add(alias);
        }
      }
    }
  };
  for (const scene of blueprint.scenes) addSourceRefAliases(scene.sourceRefs, [scene.name]);
  for (const handout of blueprint.handouts) addSourceRefAliases(handout.sourceRefs, [handout.name, handout.title]);
  for (const note of blueprint.keeperNotes) addSourceRefAliases(note.sourceRefs, [note.title]);

  const passageDocuments = [...validPassages.values()].map(passage => document(passage.passageId, passage.utf16Start, {
    heading: passage.headingPath.join(" "),
    aliases: [...passageAliases.get(passage.passageId)!].join("\n"),
    body: passageBodies.get(passage.passageId)!,
  }));
  return { sourceSnapshot: new Map(sources), passages: corpus(passageDocuments), entities: corpus(entityDocuments) };
}

function rank(index: Corpus, terms: readonly string[]): string[] {
  const scores = new Map<DocumentKey, number>();
  for (const term of terms) for (const posting of index.postings.get(term) ?? []) {
    // Only matched terms have postings; absent terms receive no delta bonus.
    scores.set(posting.doc, (scores.get(posting.doc) ?? 0) + posting.score);
  }
  const results = [...scores].map(([doc, score]) => ({ doc, score }));
  results.sort((a, b) => b.score - a.score || a.doc.utf16Start - b.doc.utf16Start
    || (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0));
  return results.slice(0, LIMIT).map(result => result.doc.id);
}

/** Pure lexical candidates; graph closure, reranking and visibility are handled
 * by the caller. A cache entry is reusable only for the same exact source text. */
export function searchModuleBm25(
  blueprint: ModulePackageV2, sources: ReadonlyMap<string, string>, query: string,
): { passageIds: string[]; entityIds: string[] } {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return { passageIds: [], entityIds: [] };
  let index = cache.get(blueprint);
  if (!index || !matchesSources(index, sources)) {
    index = compile(blueprint, sources);
    cache.set(blueprint, index);
  }
  return { passageIds: rank(index.passages, terms), entityIds: rank(index.entities, terms) };
}
