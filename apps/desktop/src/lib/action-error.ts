import { isLoopbackRelayUrl } from "./relay-url";

const kinds = [
  "relay_unreachable", "relay_http_error", "ack_timeout", "offline", "ai_provider_error",
  "conflict", "forbidden", "cancelled", "validation", "unknown",
] as const;
export type ActionErrorKind = typeof kinds[number];

interface ErrorContext {
  operationName?: string;
  url?: string;
  isAiOperation?: boolean;
}

interface ErrorDetails extends ErrorContext {
  httpStatus?: number;
  commandId?: string;
  committedUnknown?: boolean;
}

function bannerMessage(kind: ActionErrorKind, detail: string, options: ErrorDetails): string {
  switch (kind) {
    case "ack_timeout": return "尚未收到房主或房间确认，结果待对账（请勿盲目重复提交）";
    case "ai_provider_error": return `AI 操作失败${options.operationName ? `（${options.operationName}）` : ""}。请检查 AI 服务状态和模型设置。`;
    case "relay_unreachable":
      if (options.url && isLoopbackRelayUrl(options.url)) {
        const { protocol, host, pathname } = new URL(options.url);
        const address = protocol + "//" + host + (pathname === "/" ? "" : pathname);
        return `本机信令服务未运行或无法连接（${address}）。请在设置中配置公网信令服务器，或使用本地桌。`;
      }
      return "无法连接房间信令服务器。请检查网络和中继地址。";
    case "relay_http_error": return `房间信令服务器返回错误${options.httpStatus ? `（HTTP ${options.httpStatus}）` : ""}。`;
    case "offline": return "房间连接已离线。请等待房主恢复连接。";
    case "conflict": return "这项内容已有更新。请重新打开并核对最新版本。";
    case "forbidden": return "当前身份无权执行这项操作。请确认所用的邀请和席位。";
    case "cancelled": return "操作已取消。";
    case "validation": return "提交的数据未通过校验。请检查输入。";
    case "unknown": return /[\u3400-\u9fff]/u.test(detail) ? detail : "操作失败，请查看具体原因。";
  }
}

export class ActionError extends Error {
  readonly userMessage: string;
  readonly url?: string;
  readonly httpStatus?: number;
  readonly commandId?: string;
  readonly operationName?: string;
  readonly committedUnknown?: boolean;

  constructor(readonly kind: ActionErrorKind, readonly rawDetail: string, details: ErrorDetails = {}) {
    super(rawDetail);
    this.name = "ActionError";
    this.userMessage = bannerMessage(kind, rawDetail, details);
    this.url = details.url;
    this.httpStatus = details.httpStatus;
    this.commandId = details.commandId;
    this.operationName = details.operationName;
    this.committedUnknown = kind === "ack_timeout" || details.committedUnknown;
  }
}

function isKind(value: unknown): value is ActionErrorKind {
  return kinds.some(kind => kind === value);
}

function errorKind(info: Record<string, unknown>, detail: string, options: ErrorDetails): ActionErrorKind {
  const code = typeof info.code === "string" ? info.code.toLowerCase() : detail.toLowerCase();
  const kind = isKind(info.kind) ? info.kind : isKind(code) ? code : undefined;
  if (kind) return options.isAiOperation && kind !== "ack_timeout" && kind !== "cancelled" ? "ai_provider_error" : kind;
  if (info.name === "AbortError" || /^(?:operation |request )?cancel(?:led|ed)$/i.test(detail)) return "cancelled";
  if (/等待(?:房主|房间)确认超时|修改没有获得房主确认|\back(?:nowledg[e]?ment)?[ _-]+(?:timeout|timed out)\b/i.test(detail)) return "ack_timeout";
  if (options.isAiOperation) return "ai_provider_error";
  if (info.name === "BrowserDeepSeekError" || /\b(?:AI service|AI provider|DeepSeek|Codex)\b|AI (?:服务|主持|模型)/iu.test(detail)) return "ai_provider_error";
  if (code === "forbidden" || /\b(?:forbidden|unauthori[sz]ed)\b/i.test(detail)) return "forbidden";
  if (code === "conflict" || /\b(?:revision conflict|character revision mismatch|conflict)\b/i.test(detail)) return "conflict";
  if (code === "invalid" || info.name === "ZodError" || /\bvalidation (?:failed|error)\b/i.test(detail)) return "validation";
  if (options.httpStatus !== undefined) return "relay_http_error";
  if (code === "offline" || /\boffline\b|房主当前离线|房间已离线/i.test(detail)) return "offline";
  if (code === "econnrefused" || /\b(?:websocket|ice|networkerror|network error|failed to fetch|fetch failed|econnrefused|relay unreachable|cannot connect to relay)\b|无法连接中继节点|连接中继节点或验证房间超时/i.test(detail)
    || (options.url && info.name === "TimeoutError")) return "relay_unreachable";
  return "unknown";
}

export function classifyActionError(error: unknown, context: ErrorContext = {}): ActionError {
  if (error instanceof ActionError && !context.isAiOperation && !context.url && !context.operationName) return error;
  const info: Record<string, unknown> = error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
  const detail = typeof info.rawDetail === "string" ? info.rawDetail
    : typeof info.message === "string" ? info.message : typeof error === "string" ? error : "";
  const status = info.httpStatus ?? info.status ?? Number(/\bHTTP\s+(\d{3})\b/i.exec(detail)?.[1]);
  const details: ErrorDetails = {
    ...context,
    url: context.url ?? (typeof info.url === "string" ? info.url : undefined),
    operationName: context.operationName ?? (typeof info.operationName === "string" ? info.operationName : undefined),
    httpStatus: typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    commandId: typeof info.commandId === "string" ? info.commandId : undefined,
    committedUnknown: typeof info.committedUnknown === "boolean" ? info.committedUnknown : undefined,
  };
  return new ActionError(errorKind(info, detail, details), detail, details);
}

export function formatRoomBannerError(error: unknown): string {
  return classifyActionError(error).userMessage;
}
