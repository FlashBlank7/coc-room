import {
  keeperGuideSchema,
  asModulePackageV1View, extractModuleV2Blueprint,
  keeperEvidenceSchema, keeperPlanSchema, keeperReviewSchema,
  type KeeperGuideV1,
  type ModulePackageV1,
} from "@coc-room/protocol";
import { ZodError } from "zod";
import { getRepository } from "../data/repository";
import { DEEPSEEK_KEY_MISSING_MESSAGE, callBrowserDeepSeek } from "./browser-deepseek";
import { runWebDevelopmentAiTask } from "./web-development-ai-bridge";

import { invoke } from "@tauri-apps/api/core";
import contract from "./keeper-guide-contract.json";
import workflowContracts from "./keeper-workflow-contracts.json";
import { GUIDE_INPUT_LIMIT, validateGuideEvidence } from "./keeper-guide-context";
import { applyKeeperRepairPatch, KeeperPatchError } from "./keeper-repair-patch";
export { buildModuleDigest } from "./keeper-guide-context";
const KEEPER_GUIDE_INSTRUCTIONS = contract.instructions;
const GUIDE_JSON_SCHEMA = contract.schema;

export interface GenerateKeeperGuideOptions {
  modulePackage: ModulePackageV1;
  provider: "deepseek" | "codex";
  model: string;
  signal: AbortSignal;
  sourceText?: string;
  preparationScope?: "opening" | "scene-batch" | "scene-publications";
  preparationCastIds?: string[];
  workflowContext?: Record<string, unknown>;
  /** 内部有界分片；不进入公开传输协议，也不修改原始模组。 */
  inputDigest?: Record<string, unknown>;
  coveredFactIds?: readonly string[];
  onProgress?(progress: { fraction: number; stageLabel: string; elapsedMs: number }): void;
}

/** 身份计算必须读完整输入；单次传输容量只在真正发送前检查。 */
export function keeperModuleInput(modulePackage: ModulePackageV1, sourceText = ""): Record<string, unknown> {
  const { keeperGuide: _guide, extensions: _extensions, ...content } = modulePackage;
  const blueprint = extractModuleV2Blueprint(modulePackage);
  const worldBlueprint = blueprint && (() => {
    const { keeperGuide: _guide, revision: _revision, extensions: _extensions, metadata, ...world } = blueprint;
    const { createdAt: _created, updatedAt: _updated, ...metadataContent } = metadata;
    return { ...world, metadata: metadataContent };
  })();
  const sources = sourceText.trim() && modulePackage.sourceDocuments.length === 1
    ? [{ sourceId: modulePackage.sourceDocuments[0]!.id, text: sourceText }] : [];
  return { ...content, ...(worldBlueprint ? { worldBlueprint } : {}),
    ...(sourceText.trim() && !sources.length ? { unattributedSourceText: sourceText } : {}),
    title: modulePackage.metadata.title, sourceCoverage: sources.length ? "full-text" : "excerpts-only", sources };
}

/** 写作只读取本幕实体和已经提取的逐字引文，全书原文只在提取时逐片读取。 */
export function keeperScopedInput(options: GenerateKeeperGuideOptions, context: Record<string, unknown>): Record<string, unknown> {
  const input = keeperModuleInput(options.modulePackage, options.sourceText);
  if (!isRecord(context.workflowEvidence) || !Array.isArray(context.workflowEvidence.facts)) return input;
  const quotes = new Map<string, { sourceId: string; text: string }>();
  for (const fact of context.workflowEvidence.facts) {
    if (!isRecord(fact) || !isRecord(fact.note) || !Array.isArray(fact.note.sources)) continue;
    for (const quote of fact.note.sources) if (isRecord(quote) && typeof quote.sourceId === "string" && typeof quote.excerpt === "string") {
      quotes.set(JSON.stringify(quote), { sourceId: quote.sourceId, text: quote.excerpt });
    }
  }
  input.sources = [...quotes.values()];
  input.sourceCoverage = "extracted-quotes";
  const scenes = options.modulePackage.scenes;
  const linked = new Set([...scenes.map((scene) => scene.id), ...(options.preparationCastIds ?? []),
    ...scenes.flatMap((scene) => [...scene.npcIds, ...scene.locationIds, ...scene.clueIds, ...scene.handoutIds,
      ...(scene.itemIds ?? []), ...scene.suggestedCheckIds])]);
  for (const key of ["npcs", "locations", "clues", "handouts", "suggestedChecks", "items"] as const) {
    input[key] = options.modulePackage[key]?.filter((entity) => linked.has(entity.id)) ?? [];
  }
  // 全书笔记、关系与章节已进入提取台账；后续请求只消费相应事实及其原文引文。
  input.keeperNotes = [];
  input.relations = [];
  input.chapters = [];
  delete input.worldBlueprint;
  delete input.unattributedSourceText;
  // 超长叙述已由提取分片完整读取。明确标注替代，绝不伪装成截断后的全文。
  const compact = (value: unknown): unknown => typeof value === "string" && value.length > 4_000
    ? "本字段已完整分批提取，请结合事实台账及逐字引文。"
    : Array.isArray(value) ? value.map(compact) : isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, key === "sourceRefs" ? member : compact(member)])) : value;
  const scoped = compact(input) as Record<string, unknown>;
  if (JSON.stringify({ ...scoped, ...context }).length <= 285_000) return scoped;
  // 单幕可能关联数百个实体，每个实体还可带百条引文。正文已分片提取，写作改用台账逐字证据和实体目录。
  const directory = {
    moduleId: input.moduleId, title: input.title, sourceCoverage: input.sourceCoverage, sources: input.sources,
    entityCoverage: "catalog-with-extracted-evidence",
    scenes: scenes.map(({ id, name, npcIds, locationIds, clueIds, suggestedCheckIds }) =>
      ({ id, name, npcIds, locationIds, clueIds, suggestedCheckIds })),
    npcs: options.modulePackage.npcs.filter(npc => linked.has(npc.id)).map(({ id, name }) => ({ id, name })),
    locations: options.modulePackage.locations.filter(place => linked.has(place.id)).map(({ id, name }) => ({ id, name })),
    clues: options.modulePackage.clues.filter(clue => linked.has(clue.id)).map(({ id, name }) => ({ id, name })),
    suggestedChecks: options.modulePackage.suggestedChecks.filter(check => linked.has(check.id)).map(({ id, skill }) => ({ id, skill })),
  };
  if (JSON.stringify({ ...directory, ...context }).length <= 285_000) return directory;
  // 规划只需要场景目录。写作还需保留本幕完整关联编号和本批人物，不重复传输整本的名称表。
  return {
    moduleId: input.moduleId, title: input.title, sourceCoverage: input.sourceCoverage, sources: input.sources,
    entityCoverage: "ids-with-extracted-evidence",
    scenes: context.workflowStage === "plan" ? scenes.map(({ id, name }) => ({ id, name })) : directory.scenes,
    npcs: directory.npcs.filter(npc => options.preparationCastIds?.includes(npc.id)),
  };
}

export async function generateKeeperGuide(options: GenerateKeeperGuideOptions): Promise<KeeperGuideV1> {
  // 独立生成入口同样走全书分片，不能只有界面调用工作流时才支持长模组。
  if (!options.workflowContext && (JSON.stringify(keeperModuleInput(options.modulePackage, options.sourceText)).length > 220_000
    || options.modulePackage.scenes.length > 100 || options.modulePackage.npcs.length > 100)) {
    const { prepareKeeperGuide } = await import("./keeper-workflow");
    return prepareKeeperGuide(options);
  }
  const guide = validateGuideEvidence(normalizeGuide(await runKeeperGuideStep(options, options.workflowContext)), options.modulePackage, options.sourceText);
  if (!options.coveredFactIds?.length) return guide;
  // 覆盖标记只供代码校验，不能变成主持人必须阅读的内部编号；逐字引文保持原样。
  const markers = new Set(options.coveredFactIds.map((id) => `【${id}】`));
  const clean = (value: unknown): unknown => typeof value === "string" ? value.replace(/【[^【】]+】/gu, (marker) => markers.has(marker) ? "" : marker)
    : Array.isArray(value) ? value.map(clean) : isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, member]) => [key, key === "sources" ? member : clean(member)])) : value;
  return keeperGuideSchema.parse(clean(guide));
}

/** Shared fixed-contract transport for every pipeline step and provider. */
export async function runKeeperGuideStep(options: GenerateKeeperGuideOptions, context: Record<string, unknown> = {}): Promise<unknown> {
  let outputRetryReason: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await runKeeperGuideStepOnce(options, { ...context, ...(attempt ? { outputRetry: true, ...(outputRetryReason ? { outputRetryReason } : {}) } : {}) });
      if (context.workflowStage === "extract") return keeperEvidenceSchema.parse(raw);
      if (context.workflowStage === "plan") return keeperPlanSchema.parse(raw);
      if (context.workflowStage === "review") return keeperReviewSchema.parse(raw);
      if (context.workflowStage === "patch") return applyKeeperRepairPatch(normalizeGuide(context.candidate), raw, options.modulePackage, options.sourceText);
      if (context.workflowStage === "draft" || context.workflowStage === "repair") {
        if (!isRecord(raw) || !isRecord(raw.preparation)) throw new KeeperStepError("INVALID_STRUCTURE");
        return normalizeGuide(raw);
      }
      return raw;
    } catch (cause) {
      // One bounded output-format retry stays inside the current node; source/plan are not regenerated.
      const invalidOutput = cause instanceof ZodError || cause instanceof KeeperPatchError || cause instanceof KeeperStepError && ["INVALID_STRUCTURE", "TRUNCATED_RESPONSE", "EMPTY_RESPONSE"].includes(cause.code);
      if (options.signal.aborted || attempt > 0 || !context.workflowStage || !invalidOutput) throw cause;
      if (cause instanceof KeeperPatchError) outputRetryReason = cause.message.slice(0, 500);
    }
  }
  throw new Error("本步骤输出校验失败，已保留进度。");
}

async function runKeeperGuideStepOnce(options: GenerateKeeperGuideOptions, context: Record<string, unknown>): Promise<unknown> {
  if (options.signal.aborted) throw options.signal.reason ?? new Error("备团引导已停止");
  const input = options.inputDigest ?? keeperScopedInput(options, context);
  const digest = JSON.stringify({ ...input, preparationScope: options.preparationScope, preparationCastIds: options.preparationCastIds, ...context });
  if ([...digest].length > GUIDE_INPUT_LIMIT) throw new Error("本步骤存在不可再分的超大证据，已保存进度；没有截断原文或发送超容量请求。");
  const stage = context.workflowStage as keyof typeof workflowContracts | undefined;
  if (stage && !Object.hasOwn(workflowContracts, stage)) throw new Error("未知备团步骤");
  const selected = stage ? workflowContracts[stage] : { instructions: KEEPER_GUIDE_INSTRUCTIONS, schema: GUIDE_JSON_SCHEMA };
  if ("__TAURI_INTERNALS__" in globalThis) {
    const id = crypto.randomUUID();
    let nativeCleanup = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      const abort = () => reject(options.signal.reason ?? new Error("备团引导已停止"));
      options.signal.addEventListener("abort", abort, { once: true });
      nativeCleanup = () => options.signal.removeEventListener("abort", abort);
    });
    let cleanupCancel = () => {};
    try {
      const cancel = () => { void invoke("cancel_keeper_guide", { requestId: id }).catch(() => undefined); };
      options.signal.addEventListener("abort", cancel, { once: true });
      cleanupCancel = () => options.signal.removeEventListener("abort", cancel);
      const raw = await Promise.race([invoke("run_keeper_guide", { request: { id, provider: options.provider, model: options.model, digest } }), cancelled]);
      return extractBridgeGuide(raw);
    } finally { cleanupCancel(); nativeCleanup(); }
  }
  if (options.provider === "deepseek") {
    const apiKey = (await (await getRepository()).getSetting("deepseekApiKey"))?.trim();
    if (apiKey) {
      const payload = await callBrowserDeepSeek({
        apiKey,
        ...(options.model.trim() ? { model: options.model } : {}),
        // 浏览器直连与本地 Sidecar 一致：压缩时保留覆盖标记，写作时去掉内部编号。
        instructions: selected.instructions + (stage === "extract" && context.guideEvidenceSummary === true
          ? "\n本批压缩 workflowEvidence.facts。保留所有条件、例外、因果、公开时机及矛盾，在 note.text 中逐字保留 guideSummaryRequiredFactMarkers 的所有标记。尽量控制在 guideSummaryTargetCharacters 字以内。原文引文只能来自 sources。"
          : context.guideEvidenceCoverage ? "\n事实编号标记仅供核对覆盖。保留条件，正文不要显示内部编号。" : ""),
        inputJson: digest,
        schemaName: "coc7_keeper_guide_v1",
        schema: selected.schema,
        maxOutputTokens: 16_384,
        signal: options.signal,
      });
      return payload;
    }
  }
  try {
    const raw = await runWebDevelopmentAiTask("keeper-guide", {
      id: globalThis.crypto.randomUUID(),
      provider: options.provider,
      model: options.model,
      digest,
    }, options.signal);
    return extractBridgeGuide(raw);
  } catch (error) {
    if (options.provider === "deepseek" && error instanceof Error && error.message.includes("本地 AI 开发会话")) {
      throw new Error(DEEPSEEK_KEY_MISSING_MESSAGE);
    }
    throw error;
  }
}

function extractBridgeGuide(value: unknown): unknown {
  if (!Array.isArray(value)) throw new Error("运行指引 sidecar 返回了非法消息列表");
  for (const message of value) {
    if (isRecord(message) && message.type === "error") {
      const code = isRecord(message.error) && typeof message.error.code === "string" && /^[A-Z0-9_]{1,80}$/u.test(message.error.code) ? message.error.code : "LOCAL_AI_FAILED";
      throw new KeeperStepError(code);
    }
  }
  for (const message of value) {
    if (!isRecord(message) || message.type !== "result" || !isRecord(message.result)) continue;
    if (message.result.guide !== undefined) return message.result.guide;
  }
  throw new Error("运行指引提供者没有返回内容");
}

class KeeperStepError extends Error {
  constructor(readonly code: string) { super(`运行指引生成失败，当前步骤的进度已保留，可以重试。（${code}）`); }
}

/** Null optional ids become absent; the protocol schema is the final word. */
export function normalizeGuide(payload: unknown): KeeperGuideV1 {
  if (!isRecord(payload)) throw new Error("运行指引结构无效");
  if (!isRecord(payload.preparation)) throw new Error("提供者只返回了旧式摘要，没有初次主持引导。已整理资料仍保留，请重试。");
  const clueTrail = Array.isArray(payload.clueTrail) ? payload.clueTrail.map((step) => {
    if (!isRecord(step)) return step;
    return {
      ...(typeof step.sceneId === "string" && step.sceneId.length > 0 ? { sceneId: step.sceneId } : {}),
      title: step.title,
      goal: step.goal ?? "",
      leadIn: step.leadIn ?? "",
      keyClues: Array.isArray(step.keyClues) ? step.keyClues.map((clue) => {
        if (!isRecord(clue)) return clue;
        return {
          ...(typeof clue.clueId === "string" && clue.clueId.length > 0 ? { clueId: clue.clueId } : {}),
          summary: clue.summary,
          pointsTo: clue.pointsTo ?? "",
        };
      }) : [],
      ifStuck: step.ifStuck ?? "",
    };
  }) : [];
  return keeperGuideSchema.parse({
    schemaVersion: 1,
    truth: isRecord(payload.preparation.truth) ? payload.preparation.truth.text : payload.truth ?? "",
    hook: isRecord(payload.preparation.hook) ? payload.preparation.hook.text : payload.hook ?? "",
    clueTrail,
    timeline: payload.timeline ?? [],
    endings: payload.endings ?? [],
    pacing: payload.pacing ?? "",
    ...(payload.preparation ? { preparation: normalizePreparation(payload.preparation) } : {}),
  });
}

function normalizePreparation(value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.scenes)) return value;
  return { ...value, scenes: value.scenes.map((scene) => {
    if (!isRecord(scene) || !Array.isArray(scene.actions)) return scene;
    return { ...scene, actions: scene.actions.map((action) => {
      if (!isRecord(action)) return action;
      const { checkId, ...rest } = action;
      return { ...rest, ...(typeof checkId === "string" && checkId ? { checkId } : {}) };
    }) };
  }) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Guide runs are owned here, not by any view: navigating away must neither
 * cancel a run nor hide that it is still going. Finished runs save the module
 * as a NEW revision (the repository rightly refuses in-place rewrites).
 */
interface KeeperGuideRun {
  readonly abort: AbortController;
  readonly startedAt: number;
}

const keeperGuideRuns = new Map<string, KeeperGuideRun>();
const keeperGuideErrors = new Map<string, string>();
const keeperGuideListeners = new Set<() => void>();

function notifyKeeperGuideListeners(): void {
  for (const listener of [...keeperGuideListeners]) listener();
}

export function subscribeKeeperGuideRuns(listener: () => void): () => void {
  keeperGuideListeners.add(listener);
  return () => keeperGuideListeners.delete(listener);
}

export function isKeeperGuideRunning(moduleId: string): boolean {
  return keeperGuideRuns.has(moduleId);
}

export function keeperGuideRunError(moduleId: string): string | undefined {
  return keeperGuideErrors.get(moduleId);
}

export function stopKeeperGuideRun(moduleId: string): void {
  keeperGuideRuns.get(moduleId)?.abort.abort(new Error("已停止生成运行指引"));
  keeperGuideRuns.delete(moduleId);
  notifyKeeperGuideListeners();
}

export async function startKeeperGuideRun(options: {
  modulePackage: ModulePackageV1;
  provider: "deepseek" | "codex";
  model: string;
  onProgress?: GenerateKeeperGuideOptions["onProgress"];
}): Promise<void> {
  const moduleId = options.modulePackage.moduleId;
  if (keeperGuideRuns.has(moduleId)) return;
  const abort = new AbortController();
  keeperGuideRuns.set(moduleId, { abort, startedAt: Date.now() });
  keeperGuideErrors.delete(moduleId);
  notifyKeeperGuideListeners();
  try {
    const repository = await getRepository();
    const stored = await repository.getModule(options.modulePackage.moduleId, options.modulePackage.revision);
    const draftId = `keeper-guide:${moduleId}:${options.modulePackage.revision}`;
    const recovered = await repository.getModuleDraft(draftId);
    // V2 蓝图关联在 WeakMap 中，展开兼容视图会丢失；持久化始终由原蓝图生成。
    const canonical = extractModuleV2Blueprint(options.modulePackage) ?? options.modulePackage;
    const { prepareKeeperGuide } = await import("./keeper-workflow");
    const guide = await prepareKeeperGuide({
      modulePackage: recovered?.package ?? options.modulePackage,
      provider: options.provider,
      model: options.model,
      signal: abort.signal,
      onProgress: options.onProgress,
      sourceText: stored?.sourceText ?? "",
      onPartial: async (partial) => {
        if (abort.signal.aborted) throw abort.signal.reason;
        await repository.saveModuleDraft({ draftId, package: asModulePackageV1View({ ...canonical, keeperGuide: partial }), sourceText: stored?.sourceText ?? "", sourceName: "", warnings: [], updatedAt: new Date().toISOString() });
      },
    });
    if (abort.signal.aborted) return;
    const latest = await repository.getModule(options.modulePackage.moduleId);
    if (latest && latest.package.revision !== options.modulePackage.revision) {
      throw new Error("生成期间模组已有新修改，请打开最新版本后重新生成引导。新修改没有被覆盖。");
    }
    await repository.saveModule({
      package: {
        ...canonical,
        revision: options.modulePackage.revision + 1,
        metadata: { ...canonical.metadata, updatedAt: new Date().toISOString() },
        keeperGuide: guide,
      },
      sourceText: stored?.sourceText ?? "",
    }, { expectedBaseRevision: options.modulePackage.revision });
    await repository.deleteModuleDraft(draftId);
  } catch (cause) {
    if (!abort.signal.aborted) {
      keeperGuideErrors.set(moduleId, cause instanceof Error ? cause.message : String(cause));
    }
  } finally {
    if (keeperGuideRuns.get(moduleId)?.abort === abort) {
      keeperGuideRuns.delete(moduleId);
      notifyKeeperGuideListeners();
    }
  }
}
