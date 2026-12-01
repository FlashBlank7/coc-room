// Dependency-free reverse proxy for testers who cannot reach workers.dev.
// Set COC_ROOM_UPSTREAM to the relay's HTTP(S) origin on deployment.
// The local default uses Wrangler on port 8787. X-Forwarded-Host keeps
// room invites pointed at the gateway.
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
const { urlToHttpOptions } = require("node:url");

const configuredUpstream = process.env.COC_ROOM_UPSTREAM || "http://127.0.0.1:8787";
// Existing deployments may supply just the HTTPS hostname.
const target = new URL(configuredUpstream.includes("://") ? configuredUpstream : `https://${configuredUpstream}`);
if (!["http:", "https:"].includes(target.protocol) || target.username || target.password
    || target.pathname !== "/" || target.search || target.hash) {
  throw new Error("COC_ROOM_UPSTREAM must be an HTTP(S) origin");
}
const { hostname } = urlToHttpOptions(target);
const secureUpstream = target.protocol === "https:";
const upstreamPort = target.port ? Number(target.port) : secureUpstream ? 443 : 80;
const transport = secureUpstream ? https : http;
const PORT = Number(process.env.PORT ?? 8080);
const GATEWAY_HEADER = "x-coc-room-gateway";

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

function forwardHeaders(request) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const normalizedName = name.toLowerCase();
    if (normalizedName !== GATEWAY_HEADER && !HOP_BY_HOP.has(normalizedName) && value !== undefined) {
      headers[name] = value;
    }
  }
  headers.host = target.host;
  headers["x-forwarded-host"] = request.headers.host ?? "";
  headers["x-forwarded-proto"] = "https";
  return headers;
}

const server = http.createServer((request, response) => {
  const upstream = transport.request({
    hostname,
    port: upstreamPort,
    path: request.url,
    method: request.method,
    headers: forwardHeaders(request),
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    response.end("gateway upstream error");
  });
  request.pipe(upstream);
});

// WebSocket upgrades: replay the handshake against the upstream and
// then splice the sockets; the tunnel is protocol-agnostic after 101.
server.on("upgrade", (request, socket, head) => {
  const connection = { host: hostname, port: upstreamPort };
  const upstream = secureUpstream
    ? tls.connect({ ...connection, servername: net.isIP(hostname) ? undefined : hostname })
    : net.connect(connection);
  upstream.once(secureUpstream ? "secureConnect" : "connect", () => {
    const lines = [`GET ${request.url} HTTP/1.1`];
    const headers = forwardHeaders(request);
    headers.connection = "Upgrade";
    headers.upgrade = request.headers.upgrade ?? "websocket";
    if (request.method === "GET" && request.headers.upgrade?.toLowerCase() === "websocket") {
      headers[GATEWAY_HEADER] = "china-gateway";
    }
    for (const [name, value] of Object.entries(headers)) {
      for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${item}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  const drop = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", drop);
  socket.on("error", drop);
  upstream.on("close", () => socket.end());
  socket.on("close", () => upstream.destroy());
});

server.listen(PORT, () => {
  console.log(`coc-room gateway listening on :${server.address().port}, COC_ROOM_UPSTREAM=${target.origin}`);
});
