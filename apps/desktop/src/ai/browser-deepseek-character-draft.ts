import { z } from "zod";
import characterDraftContract from "./character-draft-contract.json";
import { entityIdSchema, type Coc7Character } from "@coc-room/protocol";
import { deriveCoc7Stats } from "../lib/character-derivation";
import { BrowserDeepSeekError, callBrowserDeepSeek } from "./browser-deepseek";
import {
  backstoryCandidateResultSchema, characterAssistActionSchema, completionScopeSchema, normalizeAiBackground, publicScenarioContextSchema,
  sessionTitlesResultSchema, type PublicScenarioContext, type ScopedAiCompletionMask, type ScopedAiCompletionRequest,
} from "./scoped-character-completion";

export { BrowserDeepSeekError, DEFAULT_DEEPSEEK_MODEL } from "./browser-deepseek";

/**
 * Direct browser→DeepSeek character drafting for pages that have no local AI
 * channel (the deployed test site). The DeepSeek API allows cross-origin
 * browser calls, so the keeper's key — stored only in this browser — travels
 * straight to api.deepseek.com and nowhere else. The instructions, output
 * schema, and derivation rules mirror the Python sidecar's
 * character_provider.py so both paths draft identical investigators.
 */

const CHARACTER_DRAFT_INSTRUCTIONS = characterDraftContract.instructions;

const characteristicSchema = z.object({
  str: z.number().int().min(0).max(100),
  con: z.number().int().min(0).max(100),
  siz: z.number().int().min(0).max(100),
  dex: z.number().int().min(0).max(100),
  app: z.number().int().min(0).max(100),
  int: z.number().int().min(0).max(100),
  pow: z.number().int().min(0).max(100),
  edu: z.number().int().min(0).max(100),
  luck: z.number().int().min(0).max(100),
}).strict();

const skillSchema = z.object({
  name: z.string().min(1).max(120),
  specialization: z.string().min(1).max(120).nullish(),
  baseValue: z.number().int().min(0).max(100),
  baseSource: z.enum(["edu", "half-dex"]).nullish(),
  value: z.number().int().min(0).max(100),
  checked: z.boolean().default(false),
}).strict();

const inventorySchema = z.object({
  name: z.string().min(1).max(160),
  quantity: z.number().int().min(0).max(10_000),
  description: z.string().max(4_000).default(""),
  equipped: z.boolean().default(false),
}).strict();

const backgroundSchema = z.object({
  personalDescription: z.string().max(4_000).default(""),
  ideologyAndBeliefs: z.string().max(4_000).default(""),
  significantPeople: z.string().max(4_000).default(""),
  meaningfulLocations: z.string().max(4_000).default(""),
  treasuredPossessions: z.string().max(4_000).default(""),
  traits: z.string().max(4_000).default(""),
  injuriesAndScars: z.string().max(4_000).default(""),
  phobiasAndManias: z.string().max(4_000).default(""),
  arcaneTomesSpellsAndArtifacts: z.string().max(4_000).default(""),
  encountersWithStrangeEntities: z.string().max(4_000).default(""),
}).strict();

const providerOutputSchema = z.object({
  name: z.string().min(1).max(160),
  occupation: z.string().max(160).default(""),
  age: z.number().int().min(15).max(120),
  residence: z.string().max(240).default(""),
  birthplace: z.string().max(240).default(""),
  gender: z.string().max(160).nullish(),
  weaponIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  occupationProfileId: z.string().min(1).max(128).nullish(),
  characteristics: characteristicSchema,
  skills: z.array(skillSchema).max(200).default([]),
  creation: z.object({
    occupationProfile: z.enum(["作家", "记者", "教授", "医生"]).nullish(),
    occupationFormula: z.enum(["edu4", "edu2-str2", "edu2-dex2", "edu2-app2", "edu2-pow2", "custom"]),
    occupationBudget: z.number().int().min(0).max(10000).nullish(),
    interestBudget: z.number().int().min(0).max(10000).nullish(),
    creditMin: z.number().int().min(0).max(99).nullish(),
    creditMax: z.number().int().min(0).max(99).nullish(),
    occupationSkillIndexes: z.array(z.number().int().min(0).max(199)).max(200),
    allocations: z.array(z.object({ skillIndex: z.number().int().min(0).max(199), occupation: z.number().int().min(0).max(100), interest: z.number().int().min(0).max(100) }).strict()).max(200),
  }).strict().nullish(),
  inventory: z.array(inventorySchema).max(500).default([]),
  background: z.preprocess(normalizeAiBackground, backgroundSchema),
  notes: z.string().max(20_000).default(""),
}).strict().superRefine((draft, context) => {
  if (draft.weaponIds && (new Set(draft.weaponIds).size !== draft.weaponIds.length || draft.weaponIds.some(id => !characterDraftContract.weaponIds.includes(id)))) context.addIssue({ code: "custom", path: ["weaponIds"], message: "武器 ID 重复或不在目录中" });
  if (draft.occupationProfileId && !characterDraftContract.occupationProfileIds.includes(draft.occupationProfileId)) context.addIssue({ code: "custom", path: ["occupationProfileId"], message: "职业 ID 不在目录中" });
  const plan = draft.creation;
  if (!plan) return;
  if (new Set(plan.occupationSkillIndexes).size !== plan.occupationSkillIndexes.length || plan.occupationSkillIndexes.some((index) => !draft.skills[index])) {
    context.addIssue({ code: "custom", path: ["creation", "occupationSkillIndexes"], message: "职业技能引用无效或重复" });
  }
  if (plan.allocations.length !== draft.skills.length || new Set(plan.allocations.map((item) => item.skillIndex)).size !== draft.skills.length || plan.allocations.some((item) => !draft.skills[item.skillIndex])) {
    context.addIssue({ code: "custom", path: ["creation", "allocations"], message: "每个技能都需要一条独立分配记录" });
  }
});

const OUTPUT_JSON_SCHEMA = characterDraftContract.schema;

export interface BrowserDeepSeekCharacterDraftRequest {
  prompt: string;
  playerName: string;
  ownerSeatId: string;
  apiKey: string;
  model?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  completionScope?: ScopedAiCompletionMask;
  lockedCharacteristics?: Coc7Character["characteristics"];
  randomMode?: boolean;
  eraHint?: ScopedAiCompletionRequest["eraHint"];
  roomScenarioPublicContext?: PublicScenarioContext;
  gender?: string;
  weaponIds?: string[];
}

export async function generateBrowserDeepSeekCharacterDraft(
  request: BrowserDeepSeekCharacterDraftRequest,
): Promise<Coc7Character> {
  const draft = await callCharacterProvider(request, providerOutputSchema, CHARACTER_DRAFT_INSTRUCTIONS, OUTPUT_JSON_SCHEMA);
  const skills = draft.skills.map((skill) => ({
    id: globalThis.crypto.randomUUID(),
    name: skill.name,
    ...(skill.specialization ? { specialization: skill.specialization } : {}),
    baseValue: skill.baseValue,
    ...(skill.baseSource ? { baseSource: skill.baseSource } : {}),
    value: skill.value,
    checked: skill.checked,
  }));
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: globalThis.crypto.randomUUID(),
    ownerPeerId: request.ownerSeatId,
    name: draft.name,
    playerName: request.playerName,
    occupation: draft.occupation,
    age: draft.age,
    residence: draft.residence,
    birthplace: draft.birthplace,
    characteristics: draft.characteristics,
    derived: deriveCoc7Stats({
      characteristics: draft.characteristics,
      age: draft.age,
      skills,
    }),
    skills,
    ...(draft.creation ? { creation: {
      origin: "ai" as const,
      ...(draft.creation.occupationProfile == null ? {} : { occupationProfile: draft.creation.occupationProfile }),
      occupationFormula: draft.creation.occupationFormula,
      ...(draft.creation.occupationBudget == null ? {} : { occupationBudget: draft.creation.occupationBudget }),
      ...(draft.creation.interestBudget == null ? {} : { interestBudget: draft.creation.interestBudget }),
      ...(draft.creation.creditMin == null ? {} : { creditMin: draft.creation.creditMin }),
      ...(draft.creation.creditMax == null ? {} : { creditMax: draft.creation.creditMax }),
      occupationSkillIds: draft.creation.occupationSkillIndexes.map((index) => skills[index]!.id),
      allocations: Object.fromEntries(draft.creation.allocations.map(({ skillIndex, occupation, interest }) => [skills[skillIndex]!.id, { occupation, interest }])),
    } } : {}),
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    inventory: draft.inventory.map((item) => ({
      id: globalThis.crypto.randomUUID(),
      name: item.name,
      quantity: item.quantity,
      description: item.description,
      equipped: item.equipped,
    })),
    background: draft.background,
    notes: draft.notes,
    updatedAt: now,
    extensions: {
      ...(draft.weaponIds !== undefined || request.weaponIds !== undefined || draft.occupationProfileId ? { "coc-room.ai-draft": { weaponIds: draft.weaponIds ?? request.weaponIds ?? [], ...(draft.occupationProfileId ? { occupationProfileId: draft.occupationProfileId } : {}) } } : {}),
      ...(draft.gender != null || request.gender !== undefined ? { "coc-room.chargen": { version: 1, identity: { gender: draft.gender ?? request.gender! } } } : {}),
    },
  };
}

export interface BrowserDeepSeekCharacterAssistRequest extends BrowserDeepSeekCharacterDraftRequest {
  action: "backstory-field" | "session-titles";
  actionInput: Record<string, unknown>;
}

/** The same credential and channel as character drafting, with a bounded public DTO. */
export async function generateBrowserDeepSeekCharacterAssist(request: BrowserDeepSeekCharacterAssistRequest): Promise<{ candidate: string } | { titles: string[] }> {
  const assist = characterAssistActionSchema.parse({ action: request.action, actionInput: request.actionInput });
  request = { ...request, actionInput: assist.actionInput };
  const contract = characterDraftContract;
  if (request.action === "backstory-field") {
    return callCharacterProvider(request, backstoryCandidateResultSchema, contract.actionInstructions[request.action], contract.actionSchemas[request.action]);
  }
  return callCharacterProvider(request, sessionTitlesResultSchema, contract.actionInstructions[request.action], contract.actionSchemas[request.action]);
}

async function callCharacterProvider<S extends z.ZodTypeAny>(request: BrowserDeepSeekCharacterDraftRequest & { action?: string; actionInput?: Record<string, unknown> }, schema: S, instructions: string, outputSchema: unknown): Promise<z.output<S>> {
  entityIdSchema.parse(request.ownerSeatId);
  z.string().min(1).refine(value => Array.from(value).length <= 160).parse(request.playerName);
  const input: Record<string, unknown> = request.action ? { taskAction: request.action, actionInput: request.actionInput } : { prompt: request.prompt, playerName: request.playerName };
  if (request.action) {
    const scopedFields = ["completionScope", "lockedCharacteristics", "randomMode", "eraHint", "roomScenarioPublicContext", "gender", "weaponIds"] as const;
    if (request.prompt !== "" || scopedFields.some(field => request[field] !== undefined)) throw new Error("单项候选只能使用该操作的公开输入");
  } else {
    z.string().refine(value => Array.from(value).length <= 100_000 && (!!value.trim() || request.randomMode === true)).parse(request.prompt);
    if (request.completionScope !== undefined) input.completionScope = completionScopeSchema.parse(request.completionScope);
    if (request.lockedCharacteristics !== undefined) input.lockedCharacteristics = characteristicSchema.parse(request.lockedCharacteristics);
    if (request.roomScenarioPublicContext !== undefined) input.roomScenarioPublicContext = publicScenarioContextSchema.parse(request.roomScenarioPublicContext);
    if (request.weaponIds !== undefined) input.weaponIds = z.array(z.string().refine(id => characterDraftContract.weaponIds.includes(id))).max(500).refine(ids => new Set(ids).size === ids.length).parse(request.weaponIds);
    if (request.gender !== undefined) input.gender = z.string().max(160).parse(request.gender);
    if (request.randomMode !== undefined) input.randomMode = z.boolean().parse(request.randomMode);
    if (request.eraHint !== undefined) input.eraHint = z.enum(["1920s", "modern"]).parse(request.eraHint);
  }
  if (!request.action && Object.keys(input).length > 2) {
    input.weaponCatalogIds = characterDraftContract.weaponIds;
    input.occupationProfileIds = characterDraftContract.occupationProfileIds;
  }
  let correction: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("角色生成已取消", "AbortError");
    // Network, authentication, cancellation and provider failures escape immediately.
    let payload: unknown;
    try {
      payload = await callBrowserDeepSeek({
        apiKey: request.apiKey,
        ...(request.model === undefined ? {} : { model: request.model }),
        instructions: instructions + (!request.action && Object.keys(input).length > 2 ? `\n${characterDraftContract.scopedInstructions}` : ""),
        inputJson: JSON.stringify(correction ? { ...input, validationFeedback: correction } : input),
        schemaName: request.action ? `coc7_${request.action.replaceAll("-", "_")}_v1` : "coc7_character_draft_v1",
        schema: outputSchema,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(request.fetchImpl === undefined ? {} : { fetchImpl: request.fetchImpl }),
        ...(request.baseUrl === undefined ? {} : { baseUrl: request.baseUrl }),
      });
    } catch (error) {
      if (request.signal?.aborted) throw request.signal.reason ?? error;
      if (attempt === 0 && error instanceof BrowserDeepSeekError && ["DeepSeek 没有返回内容", "DeepSeek 返回了无法解析的 JSON", "DeepSeek 响应结构无效", "DeepSeek 返回了非 JSON 响应"].includes(error.message)) {
        correction = "Return one complete valid JSON object matching the supplied output schema; the previous output was empty or malformed.";
        continue;
      }
      throw error;
    }
    if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("角色生成已取消", "AbortError");
    const result = schema.safeParse(payload);
    if (result.success) {
      if (!request.action && request.lockedCharacteristics && !request.completionScope?.characteristics) {
        const characteristics = (result.data as { characteristics?: Coc7Character["characteristics"] }).characteristics;
        if (characteristics && Object.keys(request.lockedCharacteristics).some(key => characteristics[key as keyof typeof characteristics] !== request.lockedCharacteristics![key as keyof typeof characteristics])) {
          correction = "Locked characteristics must be copied exactly. Return the complete JSON again.";
          if (attempt < 1) continue;
          throw new Error("AI 修改了锁定属性，请重新生成。");
        }
      }
      if (!request.action && request.completionScope?.backstory) {
        const background = (result.data as { background: Coc7Character["background"] }).background;
        if ([background.ideologyAndBeliefs, background.significantPeople, background.treasuredPossessions].some(value => !value.trim())) {
          correction = "backstory requires non-empty ideologyAndBeliefs, significantPeople and treasuredPossessions";
          if (attempt < 1) continue;
          throw new Error(correction);
        }
      }
      return result.data;
    }
    if (attempt === 1) throw result.error;
    correction = result.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ").slice(0, 4_000);
  }
  throw new Error("AI 角色资料校验失败");
}

