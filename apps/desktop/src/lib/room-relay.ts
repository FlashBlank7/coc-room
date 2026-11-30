import { relayCreateRoomRequestSchema, relayCreateRoomResponseSchema, relayRoomIdSchema } from "@coc-room/protocol";

export const localTableUrl = "local://table";

// A table created offline keeps its logical room id when a relay channel is attached.
export function relayChannelId(websocketUrl: string, roomId: string): string {
  try {
    const path = new URL(websocketUrl).pathname;
    const channel = /\/v1\/rooms\/([^/]+)\/ws\/?$/.exec(path)?.[1];
    return relayRoomIdSchema.safeParse(channel).success ? channel! : roomId;
  } catch { return roomId; }
}

export async function createRelayRoom(baseUrl: string, hostPeerId: string) {
  const request = relayCreateRoomRequestSchema.parse({ hostPeerId });
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/rooms`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request), signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`中继节点创建房间失败（HTTP ${response.status}）`);
  const value = relayCreateRoomResponseSchema.parse(await response.json());
  if (value.hostPeerId !== hostPeerId) throw new Error("中继节点未正确预留房主身份");
  return value;
}

export async function createTableConnection(baseUrl: string, hostPeerId: string) {
  try { return await createRelayRoom(baseUrl, hostPeerId); }
  catch (error) {
    if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError"))) throw error;
    return { roomId: crypto.randomUUID(), hostToken: "", joinToken: undefined, websocketUrl: localTableUrl };
  }
}
