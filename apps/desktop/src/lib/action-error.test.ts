import { describe, expect, it } from "vitest";
import { ActionError, classifyActionError, formatRoomBannerError } from "./action-error";

describe("room action failures", () => {
  it.each(["等待房主确认超时，修改仍保留在本机草稿中", "ack timeout", "acknowledgement timed out"])(
    "keeps an unconfirmed command reconcilable (%s)", message => {
      const error = classifyActionError({ message, code: "PAUSED", commandId: "command-2" });
      expect(error).toMatchObject({ kind: "ack_timeout", commandId: "command-2", rawDetail: message, committedUnknown: true });
      expect(formatRoomBannerError(error)).toBe("尚未收到房主或房间确认，结果待对账（请勿盲目重复提交）");
    });

  it("retains the typed error and metadata across formatting", () => {
    const error = new ActionError("relay_http_error", "bad gateway", {
      url: "https://relay.test", httpStatus: 502, commandId: "cmd-1", operationName: "建房",
    });
    expect(error).toBeInstanceOf(Error);
    expect(classifyActionError(error)).toBe(error);
    expect(error).toMatchObject({ httpStatus: 502, commandId: "cmd-1", operationName: "建房" });
    expect(formatRoomBannerError(error)).toContain("HTTP 502");
    expect(classifyActionError("中继节点创建房间失败（HTTP 503）")).toMatchObject({ kind: "relay_http_error", httpStatus: 503 });
  });

  it.each(["http://127.0.0.1:8787", "ws://localhost:8787/v1/rooms/table/ws"])("names the local address %s", url => {
    const error = classifyActionError(new TypeError("Failed to fetch"), { url });
    expect(error.kind).toBe("relay_unreachable");
    expect(error.userMessage).toContain(url);
    for (const option of ["未运行", "设置", "公网", "本地桌"]) expect(error.userMessage).toContain(option);
  });

  it("keeps URL credentials out of the visible banner", () => {
    expect(classifyActionError("ICE timeout", { url: "ws://secret@localhost/ws?token=secret" }).userMessage).not.toContain("secret");
  });

  it.each(["Failed to fetch", "API revision mismatch", "HTTP 401 unauthorized"])("identifies an AI operation (%s)", detail => {
    const error = classifyActionError(new Error(detail), { isAiOperation: true, operationName: "生成角色" });
    expect(error).toMatchObject({ kind: "ai_provider_error", rawDetail: detail });
    expect(error.userMessage).toContain("AI 操作失败");
    expect(error.userMessage).toContain("生成角色");
  });

  it.each([
    ["AI service unavailable", "ai_provider_error"], ["service unavailable", "unknown"],
    ["dice result unavailable", "unknown"], ["API revision mismatch", "unknown"], ["ICE timeout", "relay_unreachable"],
    ["character revision conflict", "conflict"], ["房主当前离线，房间已暂停", "offline"],
  ])("classifies %s as %s", (detail, kind) => {
    expect(classifyActionError(detail).kind).toBe(kind);
  });

  it.each([
    [{ code: "FORBIDDEN", message: "拒绝" }, "forbidden"], [{ code: "INVALID" }, "validation"],
    [{ name: "AbortError" }, "cancelled"], [undefined, "unknown"],
  ] as const)("handles structured errors and missing values", (error, kind) => {
    expect(classifyActionError(error).kind).toBe(kind);
  });
});
