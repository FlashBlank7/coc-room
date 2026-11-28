import type { WebDevelopmentAiBridgeRunner } from "../ai/web-development-ai-bridge";

/** Exercise the same loopback page and POST endpoint as the development client.
 * The short-lived page token is kept in this closure and never logged. */
export async function createLiveRoomWebBridge(origin: string): Promise<WebDevelopmentAiBridgeRunner> {
  const address = new URL(origin);
  if (address.origin !== origin || address.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(address.hostname)) {
    throw new Error("实跑需要本机 CoC Room 网页的 origin");
  }
  const page = await fetch(origin, { redirect: "error" });
  const token = /<meta[^>]+name="coc-room-local-ai-token"[^>]+content="([A-Za-z0-9_-]+)"/u.exec(await page.text())?.[1];
  if (!page.ok || !token) throw new Error("当前本机网页没有可用的 AI 桥");
  return async (route, payload, signal) => {
    const response = await fetch(new URL("/__coc_room_local_ai/v1/" + route, origin), {
      method: "POST", redirect: "error", signal,
      headers: { origin, "content-type": "application/json", "x-coc-room-local-ai": token },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`本机 ${route} 返回 HTTP ${response.status}`);
    return (await response.text()).trim().split(/\r?\n/).map(line => JSON.parse(line));
  };
}
