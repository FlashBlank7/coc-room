import { z } from "zod";
import { entityIdSchema, extensionsSchema, isoDateTimeSchema } from "./common.js";

export const SESSION_ZERO_EXTENSION_KEY = "org.coc-room.session-zero.v1";
export const PARSER_STAMP_EXTENSION_KEY = "org.coc-room.parser-stamp.v1";
export const ORIGINAL_SOURCE_EXTENSION_KEY = "org.coc-room.original-source.v1";

// 车卡建议只描述模组要求，实际执行的房规仍由 KP 在桌内确认。
export const charCreationRulesV1Schema = z.object({
  pointBuyBudget: z.number().int().min(1).max(800).optional(),
  recommendedSkills: z.array(z.string().trim().min(1).max(120)).max(40).optional(),
  attributeCaps: z.record(z.string().trim().min(1).max(40), z.number().int().min(0).max(100)).optional(),
}).strict();

// 入场动机可公开选择，个人隐藏动机只放在预设卡的 secretHook。
export const investigatorHookV1Schema = z.object({
  id: entityIdSchema,
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(2_000),
  recommendedOccupations: z.array(z.string().trim().min(1).max(160)).max(40).optional(),
}).strict();

// 全桌只认这份白名单。模组以后新增的主持字段不会自动进入房间。
export const sessionZeroBriefV1Schema = z.object({
  eraSetting: z.string().trim().min(1).max(2_000).optional(),
  publicPitch: z.string().trim().min(1).max(8_000).optional(),
  charCreationRules: charCreationRulesV1Schema.optional(),
  investigatorHooks: z.array(investigatorHookV1Schema).max(500)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, "入场动机编号不能重复").optional(),
  contentWarnings: z.array(z.string().trim().min(1).max(1_000)).max(100).optional(),
}).strict();

// 仅模组本地资料包含主持节奏。缺项不填默认文案，旧包可完全省略扩展。
export const sessionZeroV1Schema = sessionZeroBriefV1Schema.extend({
  kpPacingNotes: z.array(z.string().trim().min(1).max(8_000)).max(200).optional(),
}).strict();

// 版本戳记录实际解析时间。旧包的显示版本不能冒充一次真实解析。
export const parserStampV1Schema = z.object({
  parserEngineVersion: z.string().trim().min(1).max(120),
  appVersion: z.string().trim().min(1).max(120).optional(),
  parsedAt: isoDateTimeSchema,
  sourceKind: z.enum(["pdf", "zip", "docx", "text"]).optional(),
  hasOriginalPdf: z.boolean().optional(),
}).strict();

// KP 原件仅存文件名与二进制摘要，禁止路径、文件正文或房间媒体授权。
export const originalSourceV1Schema = z.object({
  fileName: z.string().trim().min(1).max(255).regex(/^[^<>:"/\\|?*\x00-\x1f]+\.pdf$/iu),
  mimeType: z.literal("application/pdf"),
  byteLength: z.number().int().positive().max(200 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/iu),
  pageCount: z.number().int().positive().safe().optional(),
}).strict();

export type CharCreationRulesV1 = z.infer<typeof charCreationRulesV1Schema>;
export type InvestigatorHookV1 = z.infer<typeof investigatorHookV1Schema>;
export type SessionZeroV1 = z.infer<typeof sessionZeroV1Schema>;
export type SessionZeroBriefV1 = z.infer<typeof sessionZeroBriefV1Schema>;
export type ParserStampV1 = z.infer<typeof parserStampV1Schema>;
export type OriginalSourceV1 = z.infer<typeof originalSourceV1Schema>;

const knownExtensions = {
  [SESSION_ZERO_EXTENSION_KEY]: sessionZeroV1Schema,
  [PARSER_STAMP_EXTENSION_KEY]: parserStampV1Schema,
  [ORIGINAL_SOURCE_EXTENSION_KEY]: originalSourceV1Schema,
};

// 只校验本协议注册的扩展，第三方字段原样往返。错误路径指向具体扩展和子字段。
export const moduleExtensionsSchema = extensionsSchema.superRefine((extensions, context) => {
  for (const [key, schema] of Object.entries(knownExtensions)) {
    if (!Object.hasOwn(extensions, key)) continue;
    const result = schema.safeParse(extensions[key]);
    if (!result.success) for (const issue of result.error.issues) {
      context.addIssue({ ...issue, path: [key, ...issue.path] });
    }
  }
});

type ModuleWithExtensions = { readonly extensions: Readonly<Record<string, unknown>> };

export function getModuleSessionZero(pkg: ModuleWithExtensions): SessionZeroV1 | undefined {
  return sessionZeroV1Schema.optional().parse(pkg.extensions[SESSION_ZERO_EXTENSION_KEY]);
}

export function getModuleOriginalSource(pkg: ModuleWithExtensions): OriginalSourceV1 | undefined {
  return originalSourceV1Schema.optional().parse(pkg.extensions[ORIGINAL_SOURCE_EXTENSION_KEY]);
}

// 生成独立副本，只剔除顶层主持字段，嵌套对象继续执行严格校验。
export function createPublicSessionZeroBriefV2(value: SessionZeroV1 | undefined): SessionZeroBriefV1 | undefined {
  if (!value) return undefined;
  const brief = sessionZeroBriefV1Schema.strip().parse(value);
  return Object.values(brief).some(field => field !== undefined) ? brief : undefined;
}

// 构造器返回可合并进 extensions 的条目，避免覆盖来源和其他版本化扩展。
export function buildSessionZeroExtension(value: SessionZeroV1) {
  return { [SESSION_ZERO_EXTENSION_KEY]: sessionZeroV1Schema.parse(value) };
}

export function buildParserStampExtension(value: ParserStampV1) {
  return { [PARSER_STAMP_EXTENSION_KEY]: parserStampV1Schema.parse(value) };
}

export function buildOriginalSourceExtension(value: OriginalSourceV1) {
  return { [ORIGINAL_SOURCE_EXTENSION_KEY]: originalSourceV1Schema.parse(value) };
}
