import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const qa = realpathSync(import.meta.dirname);
const root = realpathSync(path.resolve(qa, "../.."));
const desktop = path.join(root, "apps/desktop");
const relay = path.join(root, "apps/relay");
const runtime = "F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node";
const edge = process.env.COC_QA_EDGE ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const temp = "F:/CodexData/tmp";
const env = { ...process.env, PATH: `${runtime}/bin;${process.env.PATH}`,
  TEMP: temp, TMP: temp, TMPDIR: temp, npm_config_cache: "F:/CodexData/package-cache/npm",
  XDG_CACHE_HOME: "F:/CodexData/user-cache" };
Object.assign(process.env, { TEMP: env.TEMP, TMP: env.TMP, TMPDIR: env.TMPDIR });
const webPort = 19824;
const relayPort = 18798;
const origin = `http://127.0.0.1:${webPort}`;
const relayUrl = `http://127.0.0.1:${relayPort}`;
const characterName = "林泉 Gate C";
const moduleTitle = "鬼屋";
const sentinel = `GATE-C-PRIVATE-NOTES-${randomUUID()}`;
const steps = [
  ["official-metadata-fixture", "SPEC-C01"], ["local-edge-and-relay", "SPEC-C22"],
  ["room-and-empty-seat", "SPEC-C01", "SPEC-C02"],
  ["official-template-badge", "SPEC-C01", "SPEC-C13"], ["live-spectator", "SPEC-C13", "SPEC-C14"],
  ["catalog-firearm", "SPEC-C08"], ["finish-and-durable-save", "SPEC-C03"],
  ["independent-seat-assignment", "SPEC-C03"], ["table.seated-character-baseline", "SPEC-C09", "SPEC-C21"],
  ["table.firearm-attack-consumes-exactly-one-round", "SPEC-C09"],
  ["table.multi-term-weapon-damage-in-dice-inbox", "SPEC-C10"],
  ["table.seated-own-hp-edit-preserves-ammunition", "SPEC-C21"],
  ["table.full-player-and-host-reload-reconnect-exact-hp-ammo", "SPEC-C21"],
  ["settlement-card-ready-after-seat-reload", "SPEC-C18"],
  ["real-regular-skill-checks-highest-success-ledger", "SPEC-C18"],
  ["publish-story-ending-and-open-four-step-settlement", "SPEC-C19"],
  ["highest-success-badges-do-not-auto-select-growth", "SPEC-C18"],
  ["selected-growth-real-roll-and-per-item-exact-undo", "SPEC-C19"],
  ["official-module-settlement-title-visible-and-persistent", "SPEC-C19"],
  ["retired-original-detaches-and-cannot-be-seated", "SPEC-C20"],
  ["clone-retired-template-fresh-full-hp-and-playable", "SPEC-C20"], ["private-notes-audit", "SPEC-C14"],
  ["page-errors", "SPEC-C22"], ["cleanup", "SPEC-C22"],
];
const report = {
  spec: "SPEC-C22", startedAt: new Date().toISOString(), worktree: root,
  commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  node: { version: process.version, executable: process.execPath },
  origins: { web: origin, relay: relayUrl },
  workflow: { implementationAgents: [
    { task: "table", model: "gpt-6.1-sol", reasoningEffort: "high" },
    { task: "settlement", model: "gpt-6.1-sol", reasoningEffort: "high" },
  ], requestedScheduling: "priority", confirmedServiceTier: null },
  steps: [], screenshots: [], pageErrors: [], sockets: [],
};
const services = [];
const events = [];
const trackedProcesses = new Map();
const privacy = { hostFramesScanned: 0, hostFrameMatches: 0, hostDomChecks: 0, hostDomMatches: 0,
  remoteNoteProven: false, hostPreviewFrames: 0 };
let scratch, browser, browserServer, browserPid, browserCdp, host, player, portsReserved, protocol;

function redact(error) {
  return String(error?.stack ?? error).replace(/coc-room:v\d+:[\w./=+_-]+/gu, "[invitation]")
    .replaceAll(sentinel, "[private-notes sentinel]");
}

async function check(name, run) {
  const started = Date.now();
  try {
    const detail = await run();
    if (browserCdp && name !== "cleanup") await trackBrowserProcesses();
    report.steps.push({ name, status: "PASS", ms: Date.now() - started, detail });
    console.log(`PASS ${name}`);
    return detail;
  } catch (error) {
    const message = redact(error);
    report.steps.push({ name, status: "FAIL", ms: Date.now() - started, error: message });
    console.error(`FAIL ${name}\n${message}`);
    throw error;
  }
}

async function screenshot(page, filename) {
  const destination = path.join(qa, filename);
  assert.equal(path.dirname(destination), qa);
  await page.locator('[aria-label="检定掷骰演出"]').waitFor({ state: "hidden" });
  await page.screenshot({ path: destination, animations: "disabled",
    mask: [page.getByLabel("朋友邀请内容", { exact: true }), page.getByLabel("房间邀请", { exact: true }),
      page.getByRole("textbox", { name: "仅自己可见", exact: true })] });
  report.screenshots.push(path.relative(root, destination).split(path.sep).join("/"));
}

function startService(name, argv, cwd, serviceEnv) {
  const log = openSync(path.join(qa, `${name}.log`), "w");
  try {
    const child = spawn(process.execPath, argv, { cwd, env: serviceEnv, windowsHide: true, stdio: ["ignore", log, log] });
    const service = { name, child, error: undefined };
    child.on("error", error => { service.error = error; });
    services.push(service);
    return service;
  } finally {
    closeSync(log);
  }
}

async function ready(service, url) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (service.error) throw service.error;
    assert.equal(service.child.exitCode, null, `${service.name} exited. See ${service.name}.log`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (response.ok) return await response.text();
    } catch {
      // Poll the isolated service until ready.
    }
    await delay(200);
  }
  throw new Error(`${service.name} did not serve ${url}. See ${service.name}.log`);
}

async function assertPortFree(port) {
  const socket = createServer().listen(port, "127.0.0.1");
  await once(socket, "listening");
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}

async function stopService({ name, child }) {
  if (!alive(child.pid)) return;
  const exited = once(child, "exit");
  try {
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 8_000, windowsHide: true, stdio: "pipe" });
  } catch {
    if (alive(child.pid)) child.kill();
  }
  await Promise.race([exited, delay(4000, undefined, { ref: false })]);
  assert(!alive(child.pid), `${name} PID ${child.pid} survived cleanup`);
}

function snapshotProcesses() {
  const stdout = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "ConvertTo-Json -Compress -InputObject @(Get-Process -Name msedge,workerd,esbuild -ErrorAction SilentlyContinue | Select-Object ProcessName,Id)"],
  { encoding: "utf8", timeout: 8_000, windowsHide: true });
  return JSON.parse(stdout);
}

async function trackBrowserProcesses() {
  const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
  for (const { type, id } of processInfo) trackedProcesses.set(id, `Edge ${type}`);
}

function worktreeFingerprint() {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "apps/desktop", "apps/relay", "packages/protocol"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const hash = createHash("sha256");
  for (const name of [...new Set(files)].sort()) {
    const file = path.join(root, name);
    hash.update(name).update("\0").update(existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest() : "missing");
  }
  return hash.digest("hex");
}

export function readStore(page, store) {
  return page.evaluate(async storeName => {
    const name = "coc-room-web-dev";
    const databases = await indexedDB.databases();
    if (!databases.some(database => database.name === name)) return [];
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.close();
          reject(new Error(`Missing actual IndexedDB store ${storeName}`));
          return;
        }
        const read = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
        read.onerror = () => { db.close(); reject(read.error); };
        read.onsuccess = () => { db.close(); resolve(read.result.map(record => record.value)); };
      };
    });
  }, store);
}
const readCards = page => readStore(page, "personal-characters-v2");
const readAuthority = page => readStore(page, "authority-events-v2");

async function buildFixture() {
  const requireDesktop = createRequire(path.join(desktop, "package.json"));
  const requireVite = createRequire(requireDesktop.resolve("vite/package.json"));
  const esbuild = requireVite("esbuild");
  let bundled;
  try {
    bundled = await esbuild.build({
      stdin: {
        contents: [
          'export { modulePackageV2Schema, readChargenExtension, RelayFragmentReassembler, deriveRoomWorldStateV2 } from "@coc-room/protocol";',
          'export { createCocmodPackage } from "./apps/desktop/src/lib/cocmod-package.ts";',
        ].join("\n"), resolveDir: root,
      }, bundle: true, write: false, platform: "node", target: "node24", format: "esm",
      alias: { "@coc-room/protocol": path.join(root, "packages/protocol/src/index.ts") },
    });
  } finally {
    await esbuild.stop();
  }
  protocol = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
  const reference = path.join(root, "qa/modv2-gate-c-20261130");
  const sourceText = readFileSync(path.join(reference, "sample.md"), "utf8").replace(/\r\n/gu, "\n").trim().normalize("NFC");
  const fixture = JSON.parse(readFileSync(path.join(reference, "compiled-v2.json"), "utf8"));
  fixture.moduleId = "chargen-gate-c-qa";
  fixture.metadata.title = moduleTitle;
  fixture.extensions.originTier = "official";
  fixture.pregenCharacters = [{
    id: "gate-c-reporter", name: "QA 见习记者", occupation: "见习记者",
    characteristics: { str: 55, con: 60, siz: 60, dex: 60, app: 50, int: 70, pow: 60, edu: 65, luck: 55 },
    skills: { "侦查": 60, "firearms-handgun": 55 }, initialItemIds: [],
    publicBackstory: "为报社核实一则目击报道。此预设为 QA 编写。", anchors: [],
  }];
  const pack = await protocol.createCocmodPackage(protocol.modulePackageV2Schema.parse(fixture), { sourceText });
  return { fixture, archive: { name: "chargen-qa.cocmod", mimeType: "application/zip", buffer: Buffer.from(pack) },
    sha256: createHash("sha256").update(pack).digest("hex") };
}

function observe(page, label) {
  page.setDefaultTimeout(12_000);
  page.on("pageerror", error => report.pageErrors.push({ page: label, message: redact(error) }));
  page.on("websocket", socket => {
    const url = new URL(socket.url());
    if (!/^\/v1\/rooms\/.+\/ws$/u.test(url.pathname)) return;
    const record = { page: label, endpoint: `${url.host}/v1/rooms/[room]/ws`, sent: 0, received: 0, closed: false };
    report.sockets.push(record);
    const fragments = new Map();
    const scan = (direction, raw) => {
      record[direction]++;
      if (label === "host") {
        privacy.hostFramesScanned++;
        if (raw.includes(sentinel)) privacy.hostFrameMatches++;
      }
      try {
        const envelope = JSON.parse(raw);
        let message = envelope.payload;
        if (envelope.kind !== "relay" || !message) return;
        if (message.kind === "transport.fragment") {
          const key = `${direction}:${envelope.fromPeerId ?? envelope.targetPeerId}`;
          if (!fragments.has(key)) fragments.set(key, new protocol.RelayFragmentReassembler());
          message = fragments.get(key).add(envelope.fromPeerId ?? envelope.targetPeerId, message);
          if (!message) return;
          if (typeof message === "string") message = JSON.parse(message);
          if (label === "host" && JSON.stringify(message).includes(sentinel)) privacy.hostFrameMatches++;
        }
        if (label === "host" && direction === "received" && message.kind === "chargen.preview") privacy.hostPreviewFrames++;
        const append = view => {
          const event = view?.event ?? view;
          if (typeof event?.type === "string" && event.payload) events.push({ ...event, page: label, direction });
        };
        if (message.kind === "v2.event") append(message.view);
        if (Array.isArray(message.views)) message.views.forEach(append);
      } catch (error) {
        report.transportDecodeErrors ??= [];
        report.transportDecodeErrors.push({ page: label, direction, message: redact(error) });
      }
    };
    socket.on("framesent", ({ payload }) => scan("sent", payload.toString()));
    socket.on("framereceived", ({ payload }) => scan("received", payload.toString()));
    socket.on("close", () => { record.closed = true; });
  });
}

const beforeSource = worktreeFingerprint();
const baseline = snapshotProcesses();
const baselinePids = new Set(baseline.map(process => process.Id));
let phaseFailure;
try {
  const fixture = await check("official-metadata-fixture", async () => {
    assert.equal(process.version, "v24.22.3");
    const prepared = await buildFixture();
    report.fixture = { moduleId: prepared.fixture.moduleId, title: moduleTitle, originTier: "official",
      character: "Original synthetic QA pregen", scenarioText: "Synthetic sample from the prior Gate C",
      sha256: prepared.sha256 };
    return prepared;
  });
  await check("local-edge-and-relay", async () => {
    await Promise.all([assertPortFree(webPort), assertPortFree(relayPort)]);
    portsReserved = true;
    scratch = mkdtempSync(path.join(qa, ".run-"));
    const viteConfig = path.join(scratch, "vite.config.mjs");
    writeFileSync(viteConfig, `import original from ${JSON.stringify(path.join(desktop, "vite.config.ts").replaceAll("\\", "/"))};
export default (env) => ({ ...original(env), cacheDir: ${JSON.stringify(path.join(scratch, "vite-cache"))} });
`);
    const relayConfig = JSON.parse(readFileSync(path.join(relay, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gmu, ""));
    delete relayConfig.$schema;
    relayConfig.main = path.join(relay, relayConfig.main);
    // The real Worker handles relay and health. The browser gets the live app from Vite.
    delete relayConfig.assets;
    const relayConfigPath = path.join(scratch, "wrangler.json");
    writeFileSync(relayConfigPath, JSON.stringify(relayConfig, null, 2));
    const wranglerLogs = path.join(scratch, "wrangler-logs");
    mkdirSync(wranglerLogs);
    const relayService = startService("relay", [path.join(relay, "node_modules/wrangler/wrangler-dist/cli.js"),
      "dev", "--config", relayConfigPath, "--ip", "127.0.0.1", "--port", String(relayPort),
      "--persist-to", path.join(scratch, "relay-state"), "--show-interactive-dev-session=false"],
    scratch, { ...env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: wranglerLogs, XDG_CONFIG_HOME: path.join(scratch, "config") });
    const webService = startService("vite", [path.join(desktop, "node_modules/vite/bin/vite.js"),
      "--config", viteConfig, "--mode", "web"], desktop,
    { ...env, VITE_RELAY_URL: relayUrl, COC_ROOM_WEB_PORT: String(webPort), COC_ROOM_LOCAL_AI_BRIDGE: "disabled" });
    const [health, html] = await Promise.all([ready(relayService, `${relayUrl}/health`), ready(webService, origin)]);
    assert.equal(JSON.parse(health).service, "coc-room-relay");
    assert.match(html, /\/src\/main\.tsx/u);
    for (const entry of snapshotProcesses()) {
      if (!baselinePids.has(entry.Id) && entry.ProcessName !== "msedge") trackedProcesses.set(entry.Id, entry.ProcessName);
    }
    const { chromium } = createRequire(import.meta.url)(`${runtime}/node_modules/playwright`);
    assert(existsSync(edge), `Edge executable missing: ${edge}`);
    const browserTemp = { TEMP: scratch, TMP: scratch, TMPDIR: scratch };
    Object.assign(process.env, browserTemp);
    try {
      browserServer = await chromium.launchServer({ executablePath: edge, headless: true, host: "127.0.0.1",
        downloadsPath: path.join(scratch, "downloads"), env: { ...env, ...browserTemp },
        args: ["--disable-breakpad", "--disable-crash-reporter", `--disk-cache-dir=${path.join(scratch, "edge-cache")}`] });
    } finally {
      Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp });
    }
    browserPid = browserServer.process().pid;
    browser = await chromium.connect(browserServer.wsEndpoint());
    browserCdp = await browser.newBrowserCDPSession();
    await trackBrowserProcesses();
    const contexts = await Promise.all([0, 1].map(() => browser.newContext({ viewport: { width: 1440, height: 1000 } })));
    // Browser environment only: exercise the real relay fallback and make all peer traffic observable.
    await Promise.all(contexts.map(context => context.addInitScript(() => {
      Object.defineProperty(window, "RTCPeerConnection", { value: undefined, configurable: true });
    })));
    [host, player] = await Promise.all(contexts.map(context => context.newPage()));
    await host.exposeBinding("__reportGateCPrivateDomMatch", () => { privacy.hostDomMatches++; });
    await host.addInitScript(secret => {
      const scan = () => {
        if (document.documentElement?.outerHTML.includes(secret) ||
          Array.from(document.querySelectorAll("input, textarea")).some(element => element.value.includes(secret))) {
          window.__reportGateCPrivateDomMatch();
        }
      };
      new MutationObserver(scan).observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
      document.addEventListener("input", scan, true);
    }, sentinel);
    observe(host, "host");
    observe(player, "player");
    return { browser: { executable: edge, version: browser.version(), pid: browserPid, headless: true },
      isolatedContexts: contexts.length, transport: "Worker WebSocket fallback with RTCPeerConnection unavailable in both contexts",
      relayHealth: JSON.parse(health), viteEntry: "/src/main.tsx",
      services: services.map(({ name, child }) => ({ name, pid: child.pid })) };
  });
  const { runChargen } = await import("./chargen-journey.mjs");
  const auditHostDom = async () => {
    const evidence = await host.evaluate(secret => ({
      markup: document.documentElement.outerHTML.includes(secret),
      field: Array.from(document.querySelectorAll("input, textarea")).some(element => element.value.includes(secret)),
    }), sentinel);
    privacy.hostDomChecks++;
    if (evidence.markup || evidence.field) privacy.hostDomMatches++;
    assert.equal(privacy.hostDomMatches, 0, "The private note was observed in the host DOM");
  };
  const inputs = { host, player, origin, moduleTitle, characterName, check, screenshot, events,
    archive: fixture.archive, sentinel, privacy, auditHostDom, readCards, readStore, readAuthority,
    readWorld: async () => protocol.deriveRoomWorldStateV2(await readAuthority(host)),
    readChargen: protocol.readChargenExtension };
  await runChargen(inputs);
  const { runTable } = await import("./table-journey.mjs");
  await runTable(inputs);
  const { runSettlement } = await import("./settlement-journey.mjs");
  await runSettlement(inputs);
  await auditHostDom();
} catch (error) {
  phaseFailure = redact(error);
  report.journeyError = phaseFailure;
  if (host && player) {
    for (const [name, page] of [["host", host], ["player", player]]) {
      try { await screenshot(page, `failure-${name}.png`); } catch { /* retain the original failure */ }
    }
  }
} finally {
  await check("private-notes-audit", async () => {
    if (!privacy.remoteNoteProven) {
      report.privacyPartial = privacy;
      throw new Error("Remote private note persistence was not reached");
    }
    assert(privacy.hostFramesScanned > 0 && privacy.hostPreviewFrames > 0 && privacy.hostDomChecks > 0);
    assert.equal(privacy.hostFrameMatches, 0);
    assert.equal(privacy.hostDomMatches, 0);
    assert.deepEqual(report.transportDecodeErrors ?? [], [], "All relay frames must remain inspectable");
    return privacy;
  }).catch(() => {});
  await check("page-errors", async () => {
    assert(host && player, "Browser contexts did not start");
    assert.deepEqual(report.pageErrors, []);
    return { count: report.pageErrors.length };
  }).catch(() => {});
  await check("cleanup", async () => {
    const errors = [];
    const attempt = async fn => { try { await fn(); } catch (error) { errors.push(redact(error)); } };
    if (browserCdp) await attempt(trackBrowserProcesses);
    await attempt(async () => {
      try { await browser?.close(); }
      finally {
        try { await browserServer?.close(); }
        finally { if (alive(browserPid)) await browserServer.kill(); }
      }
      assert(!alive(browserPid), `Edge PID ${browserPid} survived cleanup`);
    });
    await Promise.all(services.map(service => attempt(() => stopService(service))));
    if (portsReserved) await attempt(() => Promise.all([assertPortFree(webPort), assertPortFree(relayPort)]));
    let survivors, unmatchedProcessIds;
    await attempt(async () => {
      for (let i = 0; i < 20; i++) {
        survivors = [...trackedProcesses].filter(([pid]) => alive(pid));
        if (!survivors.length) break;
        await delay(250);
      }
      assert.deepEqual(survivors, [], "Tracked Edge, workerd or esbuild processes survived cleanup");
      unmatchedProcessIds = snapshotProcesses().filter(p => !baselinePids.has(p.Id) && !trackedProcesses.has(p.Id));
    });
    if (scratch) await attempt(() => {
      const resolved = realpathSync(scratch);
      assert.equal(path.dirname(resolved), qa);
      assert(path.basename(resolved).startsWith(".run-"));
      rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    });
    const afterSource = worktreeFingerprint();
    report.sourceFingerprint = { before: beforeSource, after: afterSource, unchanged: beforeSource === afterSource };
    assert.deepEqual(errors, []);
    return { portsReleased: portsReserved ? [webPort, relayPort] : [], browserPid,
      servicePids: services.map(service => service.child.pid),
      trackedProcesses: [...trackedProcesses].map(([pid, name]) => ({ pid, name })),
      trackedSurvivors: survivors, unmatchedProcessIds,
      scratchRemoved: scratch ? !existsSync(scratch) : null };
  }).catch(() => {});
  report.steps = steps.map(([name, ...specs]) => ({
    ...report.steps.find(row => row.name === name) ?? { name, status: "BLOCKED", reason: "A prerequisite did not complete" },
    specs,
  })).map(row => {
    // The fixture Buffer is only for in-memory upload and should not be copied into the evidence.
    if (row.name === "official-metadata-fixture" && row.status === "PASS") row.detail = report.fixture;
    return row;
  });
  report.overall = !phaseFailure && report.steps.every(row => row.status === "PASS") && report.screenshots.length >= 5 ? "PASS" : "FAIL";
  report.completedAt = new Date().toISOString();
  writeFileSync(path.join(qa, "gate-c-result.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (report.overall !== "PASS") process.exitCode = 1;
}
