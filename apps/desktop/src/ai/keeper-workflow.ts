import {
  keeperEvidenceSchema, keeperGuideSchema, keeperPlanSchema, keeperReviewSchema,
  type KeeperEvidence, type KeeperGuideV1, type KeeperReview, type KeeperWorkflow, type ModulePackageV1,
} from "@coc-room/protocol";
import { generateKeeperGuide, keeperModuleInput, normalizeGuide, runKeeperGuideStep, type GenerateKeeperGuideOptions } from "./keeper-guide";
import { validateNotesEvidence } from "./keeper-guide-context";
import { prepareKeeperGuideBatches } from "./keeper-preparation";
import { hasCompleteScenePublications } from "../lib/scene-publications";

type Options = GenerateKeeperGuideOptions & {
  onPartial?(guide: KeeperGuideV1): Promise<void> | void;
  /** Diagnostic runs only. Normal preparation gives the keeper reference material. */
  semanticReview?: boolean;
};

export async function keeperContentHash(value: unknown): Promise<string> {
  // Sorted keys survive JSON export/import; array order remains significant.
  const stable = (item: unknown): unknown => Array.isArray(item) ? item.map(stable)
    : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key, stable(value)])) : item;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(stable(value))));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const emptyGuide = (): KeeperGuideV1 => ({ schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "" });
const content = ({ workflow: _workflow, ...guide }: KeeperGuideV1) => guide;
const affectsOverview = (finding: KeeperReview["findings"][number]) => /(?:^|\.)(truth|hook|essentials|playerBriefing|timeline|endings)(?:\.|\[|$)/u.test(finding.field);

export async function keeperInputHash(modulePackage: ModulePackageV1, sourceText: string | undefined, provider: string, model: string): Promise<string> {
  const { revision: _revision, metadata: rawMetadata, ...digest } = keeperModuleInput(modulePackage, sourceText);
  const metadata = rawMetadata as ModulePackageV1["metadata"];
  const { createdAt: _created, updatedAt: _updated, ...metadataContent } = metadata;
  return keeperContentHash({ version: 1, digest: { ...digest, metadata: metadataContent }, provider, model });
}

/** 只切完整 JSON 值，长文本保留重叠；世界实体及结尾都进入提取，绝不取前 N 项。 */
export function keeperExtractionInputs(options: GenerateKeeperGuideOptions): Record<string, unknown>[] {
  const input = keeperModuleInput(options.modulePackage, options.sourceText);
  if (JSON.stringify(input).length <= 220_000 && options.modulePackage.scenes.length <= 100 && options.modulePackage.npcs.length <= 100) return [input];
  const split = (value: unknown): unknown[] => {
    if (value === undefined) return [];
    if (JSON.stringify(value).length <= 40_000 && (!Array.isArray(value) || value.length <= 50)) return [value];
    if (typeof value === "string") {
      const parts: string[] = [];
      for (let offset = 0; offset < value.length;) {
        let end = Math.min(value.length, offset + 16_000);
        if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1]!) && /[\uDC00-\uDFFF]/u.test(value[end]!)) end--;
        parts.push(value.slice(offset, end));
        if (end >= value.length) break;
        offset = end - 2_000;
        if (/[\uDC00-\uDFFF]/u.test(value[offset]!)) offset--;
      }
      return parts;
    }
    if (Array.isArray(value)) {
      const pages: unknown[][] = [];
      let pending: unknown[] = [];
      for (const member of value) for (const part of split(member)) {
        if (pending.length && (pending.length >= 50 || JSON.stringify([...pending, part]).length > 40_000)) {
          pages.push(pending);
          pending = [];
        }
        pending.push(part);
      }
      if (pending.length) pages.push(pending);
      return pages;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      // 原文来源是一个不可丢失的来源标识与文本组合，不能拆出无 text 的伪来源。
      if (typeof record.sourceId === "string" && typeof record.text === "string") {
        const { text, ...identity } = record;
        return split(text).map((part) => ({ ...identity, text: part }));
      }
      return Object.entries(record).flatMap(([key, member]) => split(member).map((part) => ({
        ...(typeof record.id === "string" ? { id: record.id } : {}),
        ...(typeof record.sourceId === "string" ? { sourceId: record.sourceId } : {}), [key]: part,
      })));
    }
    throw new Error("原始资料包含不可分片的超大值");
  };
  // 原文批次附场景目录，提取模型才能把跨章节条件指回现有场景。
  const catalog = options.modulePackage.scenes.map(({ id, name }) => ({ id, name }));
  const inlineCatalog = JSON.stringify(catalog).length <= 60_000;
  const inlineDocuments = JSON.stringify(options.modulePackage.sourceDocuments).length <= 30_000;
  const base = { moduleId: options.modulePackage.moduleId, title: options.modulePackage.metadata.title,
    ...(inlineDocuments ? { sourceDocuments: options.modulePackage.sourceDocuments } : {}),
    ...(inlineCatalog ? { guideSceneCatalog: catalog } : { guideSceneCatalogCoverage: "provided-in-world-pages" }),
    guideExtractionMode: "partial-source-and-world" };
  const fragments = Object.entries(input).filter(([key]) => !["moduleId", "revision", "schemaVersion", "title", "sourceCoverage", ...(inlineDocuments ? ["sourceDocuments"] : [])].includes(key))
    .filter(([, value]) => !Array.isArray(value) || value.length > 0)
    .flatMap(([key, value]) => split(value).map((part) => ({ [key]: part })));
  const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  const collides = (left: unknown, right: unknown): boolean => Array.isArray(left) && Array.isArray(right) ? false
    : record(left) && record(right) ? Object.keys(left).some((key) => key in right && collides(left[key], right[key])) : true;
  const merge = (left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> => {
    const result = { ...left };
    for (const [key, value] of Object.entries(right)) result[key] = Array.isArray(result[key]) && Array.isArray(value)
      ? [...result[key] as unknown[], ...value] : record(result[key]) && record(value) ? merge(result[key], value) : value;
    return result;
  };
  const pages: Record<string, unknown>[] = [];
  let pending: Record<string, unknown> = {};
  for (const fragment of fragments) {
    const candidate = merge(pending, fragment);
    if (Object.keys(pending).length && (collides(pending, fragment) || JSON.stringify({ ...base, ...candidate }).length > 180_000
      || ["scenes", "npcs"].some((key) => Array.isArray(candidate[key]) && candidate[key].length > 50))) {
      pages.push({ ...base, ...pending });
      pending = {};
    }
    pending = merge(pending, fragment);
  }
  if (Object.keys(pending).length) pages.push({ ...base, ...pending });
  return pages;
}

/** 全量台账留在检查点；写作只使用逐层压缩且逐编号核对过的派生视图。 */
async function summarizeKeeperEvidence(options: GenerateKeeperGuideOptions, original: KeeperEvidence,
  onProgress: (label: string) => void): Promise<{ evidence: KeeperEvidence; coverage?: Record<string, string[]>; coveredFactIds?: string[] }> {
  let evidence = original;
  let coverage = Object.fromEntries(original.facts.map((fact) => [fact.id, [fact.id]]));
  const allMarkers = new Set(original.facts.map((fact) => fact.id));
  const payload = (facts: KeeperEvidence["facts"]) => {
    const quotes = new Map(facts.flatMap((fact) => fact.note.sources.map((quote) => [JSON.stringify(quote), { sourceId: quote.sourceId, text: quote.excerpt }] as const)));
    return { sources: [...quotes.values()], workflowEvidence: { facts } };
  };
  for (let level = 0; level < 3; level++) {
    if (JSON.stringify(payload(evidence.facts)).length <= 100_000 && evidence.facts.length <= 200) return { evidence, ...(level ? { coverage, coveredFactIds: [...allMarkers] } : {}) };
    const pages: KeeperEvidence["facts"][] = [];
    let pending: KeeperEvidence["facts"] = [];
    for (const fact of evidence.facts) {
      if (pending.length && (pending.length >= 80 || JSON.stringify(payload([...pending, fact])).length > 100_000)) {
        pages.push(pending);
        pending = [];
      }
      pending.push(fact);
    }
    if (pending.length) pages.push(pending);
    const facts: KeeperEvidence["facts"] = [];
    const nextCoverage: Record<string, string[]> = {};
    for (const [index, page] of pages.entries()) {
      if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
      onProgress(`压缩事实台账 ${level + 1}层 ${index + 1}/${pages.length}`);
      const required = [...new Set(page.flatMap((fact) => [fact.id, ...coverage[fact.id]!,
        ...Array.from(fact.note.text.matchAll(/【([^【】]+)】/gu), match => match[1]!).filter(id => allMarkers.has(id))]))];
      const input = payload(page);
      const summary = keeperEvidenceSchema.parse(await runKeeperGuideStep({ ...options, inputDigest: {
        moduleId: options.modulePackage.moduleId, title: options.modulePackage.metadata.title,
        sourceCoverage: "extracted-quotes", sources: input.sources,
      } }, { workflowStage: "extract", workflowEvidence: input.workflowEvidence,
        guideEvidenceSummary: true, guideSummaryTargetCharacters: 12_000, guideSummaryRequiredFactMarkers: required.map((id) => `【${id}】`) }));
      const text = summary.facts.map((fact) => fact.note.text).join("\n");
      if (required.some((id) => !text.includes(`【${id}】`))) throw new Error("台账摘要遗漏了事实编号，完整台账已保留，可继续压缩。");
      validateNotesEvidence(summary.facts.map((fact) => fact.note), options.modulePackage, options.sourceText);
      const scoped = page.some((fact) => !fact.sceneIds.length) ? [] : [...new Set(page.flatMap((fact) => fact.sceneIds))];
      summary.facts.forEach((fact, factIndex) => {
        const id = `guide-summary-${level}-${index}-${factIndex}`;
        allMarkers.add(id);
        facts.push({ ...fact, id, sceneIds: scoped });
        nextCoverage[id] = [...new Set(page.flatMap((input) => fact.note.text.includes(`【${input.id}】`)
          ? coverage[input.id]! : coverage[input.id]!.filter((originalId) => fact.note.text.includes(`【${originalId}】`))))];
      });
    }
    evidence = keeperEvidenceSchema.parse({ facts });
    coverage = nextCoverage;
  }
  if (JSON.stringify(payload(evidence.facts)).length > 100_000 || evidence.facts.length > 200) throw new Error("三层台账摘要仍超过容量，完整证据及已有参考已保留，没有截断后发送。");
  return { evidence, coverage, coveredFactIds: [...allMarkers] };
}

export function unresolvedKeeperFindings(workflow: KeeperWorkflow): KeeperReview["findings"] {
  const findings = [...workflow.reviews.flatMap((entry) => entry.review.findings), ...(workflow.pending?.review?.findings ?? []), ...(workflow.audit?.findings ?? [])];
  return [...new Map(findings.map((finding) => [JSON.stringify([finding.sceneIds, finding.field, finding.note.text]), finding])).values()];
}

/** Each arrow is a separate model request. Only code, not the writer, decides completion. */
export async function prepareKeeperGuide(options: Options): Promise<KeeperGuideV1> {
  const startedAt = performance.now();
  let lastFraction = 0;
  const progress = (fraction: number, stageLabel: string) => {
    lastFraction = Math.max(lastFraction, fraction);
    options.onProgress?.({ fraction: lastFraction, stageLabel, elapsedMs: Math.round(performance.now() - startedAt) });
  };
  const checkAbort = () => { if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止"); };
  checkAbort();
  const { modulePackage } = options;
  const inputHash = await keeperInputHash(modulePackage, options.sourceText, options.provider, options.model);
  let guide = modulePackage.keeperGuide ?? emptyGuide();
  const previous = guide.workflow;
  const contentHash = await keeperContentHash(content(guide));
  const resumable = previous?.version === 1 && previous.inputHash === inputHash && previous.contentHash === contentHash && previous.stage !== "complete";
  const priorAuditFindings = resumable && previous.stage === "needs-review" ? previous.audit?.findings ?? [] : [];
  const completeContent = guide.preparation && modulePackage.scenes.every((scene) => hasCompleteScenePublications(modulePackage, scene.id, guide.preparation?.scenes.find((entry) => entry.sceneId === scene.id)?.publicEntities) && guide.preparation?.scenes.some((entry) => entry.sceneId === scene.id))
    && modulePackage.npcs.every((npc) => guide.preparation?.cast.some((entry) => entry.npcId === npc.id));
  let workflow: KeeperWorkflow = resumable ? structuredClone(previous) : {
    version: 1, inputHash, contentHash, provider: options.provider, model: options.model, stage: "extract", reviews: [],
    restartFromBeginning: Boolean(completeContent && !(previous && previous.contentHash !== contentHash)),
  };
  // Earlier checkpoints treated scene association as an instruction to repeat
  // every related future event. Retain semantic findings, discard only these
  // mechanically added batch errors; whole-book coverage remains mandatory.
  const removeScopeFalsePositives = (review: KeeperReview) => {
    review.findings = review.findings.filter((finding) => !(finding.note.title === "相关条件尚未核对"
      && review.checks.some((check) => check.verdict === "not-applicable" && finding.field === `facts.${check.factId}`)));
  };
  workflow.reviews.forEach((entry) => removeScopeFalsePositives(entry.review));
  if (workflow.pending?.review && !workflow.finalRepair) removeScopeFalsePositives(workflow.pending.review);
  if (workflow.stage === "needs-review") {
    delete workflow.audit;
    // A new explicit preparation request may retry unresolved findings. The
    // budget stays bounded within each invocation; resuming an interrupted
    // repair must retain its existing queue and repair count.
    if (workflow.finalRepair?.remaining.length === 0) delete workflow.finalRepair;
  }
  const checkpoint = async (stage: KeeperWorkflow["stage"]) => {
    checkAbort();
    workflow.stage = stage;
    workflow.contentHash = await keeperContentHash(content(guide));
    guide = keeperGuideSchema.parse({ ...guide, workflow });
    await options.onPartial?.(guide);
    checkAbort();
  };
  const knownSceneIds = new Set(modulePackage.scenes.map((scene) => scene.id));
  const validateScenes = (ids: string[]) => { if (ids.some((id) => !knownSceneIds.has(id))) throw new Error("中间资料引用了不存在的场景，进度已保留。"); };
  let writingEvidence: KeeperEvidence | undefined;
  let evidenceCoverage: Record<string, string[]> | undefined;
  const summaryIds = new Map<string, string[]>();
  const stageContext = (scenes = modulePackage.scenes, writing = false) => {
    const ids = new Set(scenes.map((scene) => scene.id));
    const evidence = writing ? writingEvidence ?? workflow.evidence : workflow.evidence;
    return { workflowEvidence: evidence && { facts: evidence.facts.filter((fact) => !fact.sceneIds.length || fact.sceneIds.some((id) => ids.has(id))) },
      ...(writing && evidenceCoverage ? { guideEvidenceCoverage: true } : {}),
      workflowPlan: workflow.plan && { scenes: workflow.plan.scenes.filter((scene) => ids.has(scene.sceneId)).map((scene) => writing && evidenceCoverage
        ? { ...scene, factIds: [...new Set(scene.factIds.flatMap((id) => summaryIds.get(id) ?? [id]))] } : scene) } };
  };

  const extractionInputs = keeperExtractionInputs(options);
  const pagedExtraction = extractionInputs.length > 1;
  const extractedPage = (index: number) => workflow.evidence?.facts.some((fact) => fact.id.startsWith(`b${index}-`));
  if (!workflow.evidence || workflow.stage === "extract" && pagedExtraction && extractionInputs.some((_, index) => !extractedPage(index))) {
    await checkpoint("extract");
    for (const [index, inputDigest] of extractionInputs.entries()) {
      if (pagedExtraction && extractedPage(index)) continue;
      progress(0.3 * index / extractionInputs.length, `提取原文与世界资料 ${index + 1}/${extractionInputs.length}`);
      const evidence = keeperEvidenceSchema.parse(await runKeeperGuideStep({ ...options, inputDigest }, { workflowStage: "extract" }));
      checkAbort();
      if (new Set(evidence.facts.map((fact) => fact.id)).size !== evidence.facts.length) throw new Error("事实台账含重复编号，请重试此步骤。");
      evidence.facts.forEach((fact) => validateScenes(fact.sceneIds));
      validateNotesEvidence(evidence.facts.map((fact) => fact.note), modulePackage, options.sourceText);
      workflow.evidence = keeperEvidenceSchema.parse({ facts: pagedExtraction
        ? [...(workflow.evidence?.facts ?? []), ...evidence.facts.map((fact, factIndex) => ({ ...fact, id: `b${index}-${factIndex}` }))]
        : evidence.facts });
      await checkpoint("extract");
    }
    await checkpoint("plan");
  }
  const summary = await summarizeKeeperEvidence(options, workflow.evidence!, (label) => progress(0.3, label));
  writingEvidence = summary.evidence;
  evidenceCoverage = summary.coverage;
  if (evidenceCoverage) for (const [summaryId, originals] of Object.entries(evidenceCoverage)) {
    for (const id of originals) summaryIds.set(id, [...(summaryIds.get(id) ?? []), summaryId]);
  }
  const coveredFactIds = summary.coveredFactIds;
  if (!workflow.plan || workflow.plan.scenes.length !== modulePackage.scenes.length) {
    await checkpoint("plan");
    const pendingScenes = modulePackage.scenes.filter((scene) => !workflow.plan?.scenes.some((entry) => entry.sceneId === scene.id));
    const batches = pagedExtraction || modulePackage.scenes.length > 100 ? Array.from({ length: Math.ceil(pendingScenes.length / 8) }, (_, index) => pendingScenes.slice(index * 8, index * 8 + 8)) : [pendingScenes];
    for (const [index, scenes] of batches.entries()) {
      progress(0.3 + 0.2 * index / batches.length, `规划场景 ${index + 1}/${batches.length}`);
      const batchOptions = { ...options, inputDigest: undefined, modulePackage: { ...modulePackage, scenes } };
      const plan = keeperPlanSchema.parse(await runKeeperGuideStep(batchOptions, { workflowStage: "plan", ...stageContext(scenes, true) }));
      checkAbort();
      validateScenes(plan.scenes.map((scene) => scene.sceneId));
      if (new Set(plan.scenes.map((scene) => scene.sceneId)).size !== scenes.length || plan.scenes.length !== scenes.length || plan.scenes.some((entry) => !scenes.some((scene) => scene.id === entry.sceneId))) throw new Error("场景计划有缺项或重复，已保留事实台账，可继续整理。");
      const factIds = new Set(workflow.evidence!.facts.map((fact) => fact.id));
      if (evidenceCoverage) for (const scene of plan.scenes) scene.factIds = [...new Set(scene.factIds.flatMap((id) => evidenceCoverage![id] ?? [id]))];
      if (plan.scenes.some((scene) => scene.factIds.some((id) => !factIds.has(id)))) throw new Error("场景计划引用了不存在的事实，已保留台账。");
      // 代码补回全部适用条件，规划模型不得遗漏跨场景先决条件。
      for (const scene of plan.scenes) scene.factIds = [...new Set([...scene.factIds, ...workflow.evidence!.facts.filter((fact) => !fact.sceneIds.length || fact.sceneIds.includes(scene.sceneId)).map((fact) => fact.id)])];
      validateNotesEvidence(plan.scenes.map((scene) => scene.alternativeRoutes), modulePackage, options.sourceText);
      workflow.plan = keeperPlanSchema.parse({ scenes: [...(workflow.plan?.scenes ?? []), ...plan.scenes] });
      await checkpoint("plan");
    }
    await checkpoint("draft");
  }

  if (!options.semanticReview) {
    // Reference mode keeps source grounding and scene planning, without asking
    // additional models to approve and repeatedly rewrite the keeper's notes.
    if (workflow.finalRepair) delete workflow.pending;
    delete workflow.finalRepair;
    delete workflow.audit;
    workflow.reviews = [];
    guide = await prepareKeeperGuideBatches({ ...options,
      modulePackage: { ...modulePackage, keeperGuide: workflow.restartFromBeginning ? undefined : guide },
      preserveExisting: resumable || Boolean(previous && previous.contentHash !== contentHash),
      generateBatch: async (batch) => {
        const key = JSON.stringify({ scenes: batch.modulePackage.scenes.map((scene) => scene.id), cast: batch.preparationCastIds, scope: batch.preparationScope });
        if (workflow.pending && workflow.pending.key !== key) throw new Error("待整理草稿与当前批次不一致，已有资料已保留。");
        if (workflow.pending) return normalizeGuide({ preparation: workflow.pending.preparation });
        await checkpoint("draft");
        const candidate = await generateKeeperGuide({ ...batch, coveredFactIds, workflowContext: { workflowStage: "draft", ...stageContext(batch.modulePackage.scenes, true) } });
        checkAbort();
        if (!candidate.preparation) throw new Error("写作步骤没有返回主持参考");
        workflow.pending = { key, preparation: candidate.preparation, repairs: 0 };
        await checkpoint("draft");
        return candidate;
      },
      onPartial: async (merged) => {
        guide = merged;
        workflow.restartFromBeginning = false;
        delete workflow.pending;
        const done = (guide.preparation?.scenes.length ?? 0) + (guide.preparation?.cast.length ?? 0);
        const total = modulePackage.scenes.length + modulePackage.npcs.length;
        progress(0.5 + 0.49 * Math.min(1, done / Math.max(1, total)), "整理主持参考");
        await checkpoint("draft");
      },
    });
    await checkpoint(workflow.evidence!.facts.some((fact) => fact.note.kind === "uncertain") || !options.sourceText?.trim() || modulePackage.sourceDocuments.length !== 1 ? "needs-review" : "complete");
    progress(1, "主持参考已整理");
    return guide;
  }

  const review = async (candidate: KeeperGuideV1, scope: string, recheckCorrectedLedger = true): Promise<KeeperReview> => {
    // Review sees all source scenes, including conditions described outside this batch.
    const result = keeperReviewSchema.parse(await runKeeperGuideStep(options, {
      workflowStage: "review", ...stageContext(), reviewScope: scope,
      candidate: { preparation: candidate.preparation },
      ...(scope === "scene-batch" ? { alreadyPrepared: guide.preparation } : {}),
      ...(scope === "audit" ? { priorFindings: [...priorAuditFindings, ...unresolvedKeeperFindings(workflow)] } : {}),
    }));
    checkAbort();
    const factIds = new Set(workflow.evidence!.facts.map((fact) => fact.id));
    if (result.checks.length !== factIds.size || new Set(result.checks.map((check) => check.factId)).size !== factIds.size || result.checks.some((check) => !factIds.has(check.factId))) throw new Error("审查没有逐条核对事实台账，草稿已保留，可继续审查。");
    result.findings.forEach((finding) => validateScenes(finding.sceneIds));
    validateNotesEvidence(result.findings.map((finding) => finding.note), modulePackage, options.sourceText);
    // The extractor can misinterpret a quote. A reviewer may correct an existing
    // fact with verified source text; never invent or silently drop a fact ID.
    const correctedFields = new Set<string>();
    for (const finding of result.findings) {
      const fact = workflow.evidence!.facts.find((item) => finding.field === `workflowEvidence.facts.${item.id}`);
      if (fact && finding.note.kind === "source" && finding.note.sources.length && JSON.stringify(fact.note) !== JSON.stringify(finding.note)) {
        fact.note = structuredClone(finding.note);
        correctedFields.add(finding.field);
      }
    }
    if (correctedFields.size && recheckCorrectedLedger) {
      // Clear only the ledger corrections actually applied, never prose issues.
      for (const entry of workflow.reviews) entry.review.findings = entry.review.findings.filter((finding) => !correctedFields.has(finding.field));
      await checkpoint(scope === "audit" ? "audit" : "review");
      return review(candidate, scope, false);
    }
    if (result.checks.some((check) => check.verdict === "issue") && !result.findings.length) throw new Error("审查发现问题但未给出修正依据，草稿已保留，可继续审查。");
    // A claim of coverage is insufficient if relevant constraints were skipped.
    for (const check of result.checks) {
      const fact = workflow.evidence!.facts.find((fact) => fact.id === check.factId)!;
      if (check.verdict === "not-applicable" && scope === "audit") {
        result.findings.push({ severity: "error", sceneIds: fact.sceneIds, field: `facts.${fact.id}`, note: { title: "相关条件尚未核对", text: `${fact.note.text}\n审查跳过了这项条件：${check.reason}`, kind: "uncertain", sources: fact.note.sources } });
      }
    }
    return keeperReviewSchema.parse(result);
  };

  const generateBatch: typeof generateKeeperGuide = async (batch) => {
    const key = JSON.stringify({ scenes: batch.modulePackage.scenes.map((scene) => scene.id), cast: batch.preparationCastIds, scope: batch.preparationScope });
    const bookRepair = Boolean(workflow.finalRepair && batch.modulePackage.scenes.length === modulePackage.scenes.length);
    const reviewScope = bookRepair ? "audit" : batch.preparationScope ?? "opening";
    if (workflow.pending && workflow.pending.key !== key) throw new Error("待审查草稿与当前批次不一致，已有资料已保留。");
    if (!workflow.pending) {
      await checkpoint("draft");
      const candidate = await generateKeeperGuide({ ...batch, coveredFactIds, workflowContext: { workflowStage: "draft", ...stageContext(batch.modulePackage.scenes, true) } });
      checkAbort();
      if (!candidate.preparation) throw new Error("写作步骤没有返回主持参考");
      workflow.pending = { key, preparation: candidate.preparation, repairs: 0 };
      await checkpoint("review");
    }
    let candidate = normalizeGuide({ preparation: workflow.pending.preparation });
    if (!workflow.pending.review) {
      await checkpoint("review");
      workflow.pending.review = await review(candidate, reviewScope);
      await checkpoint("review");
    }
    if (workflow.pending.review.findings.some((finding) => finding.severity === "error") && workflow.pending.repairs < 1) {
      await checkpoint("repair");
      candidate = keeperGuideSchema.parse(await runKeeperGuideStep(batch, {
        workflowStage: "patch", ...stageContext(), candidate: { preparation: candidate.preparation }, review: workflow.pending.review,
      }));
      checkAbort();
      workflow.pending = { key, preparation: candidate.preparation!, repairs: 1 };
      await checkpoint("review");
      workflow.pending.review = await review(candidate, reviewScope);
      await checkpoint("review");
    }
    // The complete-book recheck sees every prior finding and supersedes earlier
    // batch checks; legacy partial repair queues still retain unrelated reviews.
    workflow.reviews = [...(bookRepair ? [] : workflow.reviews.filter((entry) => entry.key !== key)), { key, review: workflow.pending.review }];
    // Kept until onPartial saves the merged guide atomically with the cleared pending draft.
    return candidate;
  };

  if (!workflow.finalRepair) guide = await prepareKeeperGuideBatches({ ...options, modulePackage: { ...modulePackage, keeperGuide: workflow.restartFromBeginning ? undefined : guide },
    preserveExisting: resumable || Boolean(previous && previous.contentHash !== contentHash), generateBatch,
    onPartial: async (merged) => {
      guide = merged;
      workflow.restartFromBeginning = false;
      delete workflow.pending;
      delete workflow.audit;
      await checkpoint("draft");
    },
  });
  // Final independent pass checks the real merged result, including retained keeper edits.
  if (!workflow.audit) {
    await checkpoint("audit");
    workflow.audit = await review(guide, "audit");
  }
  // A merged-book audit can discover errors no individual batch saw. Give it
  // one bounded repair pass, retaining the queue and candidate across cancellation.
  // Keeper-edited prose is reviewed but never replaced by this automatic pass.
  const keeperEdited = Boolean(previous && previous.contentHash !== contentHash);
  if (!workflow.finalRepair && !keeperEdited) {
    const errors = unresolvedKeeperFindings(workflow).filter((finding) => finding.severity === "error");
    if (errors.length) {
      // Patch output is small, so final repair can see the complete book. This
      // avoids independently rewriting the same shared rule in several batches.
      const sceneIds = modulePackage.scenes.map((scene) => scene.id);
      const castIds = modulePackage.npcs.map((npc) => npc.id);
      const scope = "opening" as const;
      workflow.finalRepair = { remaining: [{ key: JSON.stringify({ scenes: sceneIds, cast: castIds, scope }), sceneIds, castIds, scope }] };
      await checkpoint("repair");
    }
  }
  while (workflow.finalRepair?.remaining.length) {
    const target = workflow.finalRepair.remaining[0]!;
    const scenes = modulePackage.scenes.filter((scene) => target.sceneIds.includes(scene.id));
    const clueIds = new Set(scenes.flatMap((scene) => scene.clueIds));
    if (!workflow.pending) {
      const preparation = guide.preparation!;
      workflow.pending = { key: target.key, repairs: 0, preparation: {
        ...preparation, scenes: preparation.scenes.filter((scene) => target.sceneIds.includes(scene.sceneId)),
        cast: preparation.cast.filter((npc) => target.castIds.includes(npc.npcId)),
        publicClues: preparation.publicClues?.filter((clue) => clueIds.has(clue.clueId)),
      }, review: { checks: [], findings: unresolvedKeeperFindings(workflow).filter((finding) =>
        !finding.sceneIds.length || finding.sceneIds.some((id) => target.sceneIds.includes(id)) || target.scope === "opening" && affectsOverview(finding)) } };
      await checkpoint("repair");
    }
    const repaired = await generateBatch({ ...options, modulePackage: { ...modulePackage, scenes },
      preparationScope: target.scope, preparationCastIds: target.castIds });
    const current = guide.preparation!;
    const next = repaired.preparation!;
    const replacements = new Map(next.scenes.map((scene) => [scene.sceneId, scene]));
    const cast = new Map(current.cast.map((npc) => [npc.npcId, npc]));
    next.cast.forEach((npc) => cast.set(npc.npcId, npc));
    guide = normalizeGuide({ ...guide, preparation: {
      // A patch preserves untouched global notes. Keep deliberate shared-note
      // corrections even when the finding was located in a later scene.
      ...next,
      scenes: current.scenes.map((scene) => {
        const replacement = replacements.get(scene.sceneId);
        return replacement ? target.scope === "scene-publications" ? { ...scene, publicEntities: replacement.publicEntities } : replacement : scene;
      }),
      cast: [...cast.values()],
      publicClues: target.scope === "scene-publications" ? current.publicClues
        : [...(current.publicClues ?? []).filter((clue) => !clueIds.has(clue.clueId)), ...(next.publicClues ?? [])],
    } });
    workflow.finalRepair.remaining.shift();
    delete workflow.pending;
    // Persist the merge and queue together; retain the original audit until the
    // last patch so subsequent repairs still see its outstanding findings.
    if (!workflow.finalRepair.remaining.length) delete workflow.audit;
    await checkpoint("repair");
  }
  if (!workflow.audit) {
    await checkpoint("audit");
    workflow.audit = await review(guide, "audit");
  }
  const needsReview = unresolvedKeeperFindings(workflow).length > 0 || workflow.evidence!.facts.some((fact) => fact.note.kind === "uncertain") || !options.sourceText?.trim() || modulePackage.sourceDocuments.length !== 1;
  await checkpoint(needsReview ? "needs-review" : "complete");
  progress(1, "主持参考已整理");
  return guide;
}
