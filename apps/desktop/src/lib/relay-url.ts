function isLoopbackHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "::1" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  return octets.length === 4 && octets[0] === "127"
    && octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

export function isLoopbackRelayUrl(input: string): boolean {
  try {
    return isLoopbackHostname(new URL(input).hostname);
  } catch {
    return false;
  }
}

export function validateRelayOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("中继节点必须是有效的 HTTP(S) 根地址");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("中继节点必须使用 HTTP(S) 地址");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new Error("公网中继必须使用 HTTPS（仅本机开发允许 HTTP）");
  }
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error("中继根地址不得包含凭据、查询参数或片段");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(?:v1\/rooms(?:\/ws)?|health)$/, "");
  return url.origin + path.replace(/\/+$/, "");
}
