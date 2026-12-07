import { relayCreateRoomRequestSchema, relayCreateRoomResponseSchema, relayRoomIdSchema } from "@coc-room/protocol";
import { ActionError } from "./action-error";
import { validateRelayOrigin } from "./relay-url";

export const localTableUrl = "local://table";

// A table created offline keeps its logical room id when a relay channel is attached.
export function relayChannelId(websocketUrl: string, roomId: string): string {
  try {
    const path = new URL(websocketUrl).pathname;
    const channel = /\/v1\/rooms\/([^/]+)\/ws\/?$/.exec(path)?.[1];
    return relayRoomIdSchema.safeParse(channel).success ? channel! : roomId;
  } catch { return roomId; }
}

export async function createRelayRoom(baseUrl: string, hostPeerId: string, signal = AbortSignal.timeout(5_000)) {
  const url = validateRelayOrigin(baseUrl) + "/v1/rooms";
  const request = relayCreateRoomRequestSchema.parse({ hostPeerId });
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request), signal,
    });
    if (!response.ok) throw new ActionError("relay_http_error", `中继节点创建房间失败（HTTP ${response.status}）`, { url, httpStatus: response.status });
    data = await response.json();
  } catch (error) {
    if (error instanceof ActionError) throw error;
    if (error instanceof SyntaxError) throw new ActionError("validation", "中继节点返回了无效 JSON", { url });
    throw new ActionError("relay_unreachable", error instanceof Error ? error.message : "无法连接中继节点", { url });
  }
  const parsed = relayCreateRoomResponseSchema.safeParse(data);
  if (!parsed.success || parsed.data.hostPeerId !== hostPeerId) throw new ActionError("validation", "中继建房响应无效或房主身份不符", { url });
  return parsed.data;
}

export async function createTableConnection(baseUrl: string, hostPeerId: string) {
  try { return await createRelayRoom(baseUrl, hostPeerId); }
  catch (error) {
    if (!(error instanceof ActionError && error.kind === "relay_unreachable")) throw error;
    return { roomId: crypto.randomUUID(), hostToken: "", joinToken: undefined, websocketUrl: localTableUrl };
  }
}
