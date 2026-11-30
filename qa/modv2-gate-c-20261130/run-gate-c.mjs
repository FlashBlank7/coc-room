import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const qa = import.meta.dirname;
const root = path.resolve(qa, "../..");
const desktop = path.join(root, "apps/desktop");
const relay = path.join(root, "apps/relay");
const runtimeNode = "F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node";
const tempRoot = "F:/CodexData/tmp";
const python = path.join(root, "services/module-parser/.venv-windows-f/Scripts/python.exe");
const edge = process.env.COC_QA_EDGE ??
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const webPort = 19823;
const relayPort = 18797;
const origin = `http://127.0.0.1:${webPort}`;
const relayUrl = `http://127.0.0.1:${relayPort}`;
const archivePath = path.join(qa, "sample-v2.cocmod");
const compiledPath = path.join(qa, "compiled-v2.json");
const sourcePath = path.join(qa, "sample.md");
const prepareOnly = process.argv.includes("--prepare-only");
const steps = [
  "01-parse-v2-cli", "02-node-schema-and-utf16", "03-cocmod-v2-round-trip",
  "04-local-servers-and-browser", "browser-import-quarantine", "browser-reload-indexeddb",
  "browser-create-room-kp", "browser-investigator-joins-relay", "browser-opening-order-clue-guard",
  "browser-canvas-edges", "browser-item-backpack-no-spoiler", "browser-transport-observation",
  "12-no-uncaught-page-errors",
  "13-cleanup",
];
const result = {
  startedAt: new Date().toISOString(),
  worktree: realpathSync(root),
  commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  node: { version: process.version, executable: process.execPath },
  origins: { web: origin, relay: relayUrl },
  workflow: {
    implementationAgent: { model: "gpt-6.1-sol", reasoningEffort: "high" },
    requestedScheduling: "priority",
    confirmedServiceTier: null,
  },
  steps: [],
  screenshots: [],
  pageErrors: [],
};
const services = [];
const env = {
  ...process.env,
  PATH: `${runtimeNode}/bin;${process.env.PATH}`,
  TEMP: tempRoot, TMP: tempRoot, TMPDIR: tempRoot,
  PYTHONDONTWRITEBYTECODE: "1",
  npm_config_cache: "F:/CodexData/package-cache/npm",
  XDG_CACHE_HOME: "F:/CodexData/user-cache",
};

function cleanError(error) {
  return String(error?.stack ?? error).replace(/coc-room:v\d+:[\w./=+_-]+/gu, "[invitation]");
}

async function step(name, run, { continueOnFailure = false } = {}) {
  const start = Date.now();
  try {
    const detail = await run();
    result.steps.push({ name, status: "PASS", ms: Date.now() - start, detail });
    console.log(`PASS ${name}`);
    return detail;
  } catch (error) {
    const failure = cleanError(error);
    result.steps.push({ name, status: "FAIL", ms: Date.now() - start, error: failure });
    console.error(`FAIL ${name}\n${failure}`);
    if (!continueOnFailure) throw error;
  }
}

async function screenshot(page, filename) {
  const destination = path.join(qa, filename);
  await page.screenshot({ path: destination, animations: "disabled" });
  result.screenshots.push(path.relative(root, destination).split(path.sep).join("/"));
}

async function loadProtocolAndArchive() {
  const requireDesktop = createRequire(path.join(desktop, "package.json"));
  const requireVite = createRequire(requireDesktop.resolve("vite/package.json"));
  const { build } = requireVite("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents: [
        'export { modulePackageV2Schema, validateModulePackageV2TextSpans } from "@coc-room/protocol";',
        'export { createCocmodPackage, parseCocmodPackage } from "./apps/desktop/src/lib/cocmod-package.ts";',
      ].join("\n"),
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: "node",
    target: "node24",
    format: "esm",
    alias: { "@coc-room/protocol": path.join(root, "packages/protocol/src/index.ts") },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
}

function evidenceAnchor(pkg, sourceText, text) {
  const matches = pkg.passages.filter(passage =>
    sourceText.slice(passage.utf16Start, passage.utf16End).includes(text));
  assert.equal(matches.length, 1, text);
  const [passage] = matches;
  const utf16Start = sourceText.indexOf(text, passage.utf16Start);
  return {
    passageId: passage.passageId, sourceId: passage.sourceId, utf16Start,
    utf16End: utf16Start + text.length, exactQuote: text,
  };
}

function prepareBlueprint(compiled, sourceText) {
  const blueprint = structuredClone(compiled);
  blueprint.metadata.title = "旧旅馆🗝️（Gate C）";
  const locations = new Map(blueprint.locations.map(location => [location.trueName, location]));
  for (const location of locations.values()) location.safePublicName = location.trueName;
  const lobby = locations.get("旅馆大堂");
  const corridor = locations.get("二楼走廊");
  const darkroom = locations.get("暗室");
  blueprint.locationEdges = [{
    id: "gate-c-open-corridor", fromLocationId: lobby.id, toLocationId: corridor.id,
    kind: "stairs", bidirectional: true, hiddenUntilDiscovered: false, locked: false,
    publicLabel: "大堂木梯",
    anchors: [evidenceAnchor(blueprint, sourceText, "大堂的木梯通向二楼走廊，住客可以自由往来。")],
  }, {
    id: "gate-c-secret-passage", fromLocationId: corridor.id, toLocationId: darkroom.id,
    kind: "hidden_passage", bidirectional: true, hiddenUntilDiscovered: true, locked: false,
    keeperNote: "落地镜后的秘密过道",
    anchors: [evidenceAnchor(blueprint, sourceText, "二楼走廊的落地镜后有一条通往暗室的秘密过道。")],
  }];
  const [item] = blueprint.items;
  item.publicName = "铜钥匙";
  item.publicAppearance = "一把齿口磨圆的铜钥匙，柄上缠着蓝线。";
  item.keeperTruth = "蓝线下面藏着乔的血迹；这把钥匙能从内部锁死钟楼。〔KP-ONLY-BLUE-THREAD〕";
  item.initialHolder = { kind: "location", locationId: lobby.id };
  item.anchors.push(evidenceAnchor(blueprint, sourceText, item.publicAppearance),
    evidenceAnchor(blueprint, sourceText, item.keeperTruth));
  blueprint.scenes[0].clueIds = [blueprint.clues[0].id];
  return blueprint;
}

function startService(name, argv, cwd, serviceEnv) {
  const log = openSync(path.join(qa, `${name}.log`), "w");
  try {
    const child = spawn(process.execPath, argv, {
      cwd, env: serviceEnv, windowsHide: true, stdio: ["ignore", log, log],
    });
    const service = { name, child, spawnError: null };
    child.on("error", error => { service.spawnError = error; });
    services.push(service);
    return service;
  } finally {
    closeSync(log);
  }
}

async function ready(service, url) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (service.spawnError) throw service.spawnError;
    if (service.child.exitCode !== null) {
      throw new Error(`${service.name} exited with ${service.child.exitCode}. See ${service.name}.log`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_200) });
      if (response.ok) return await response.text();
    } catch {
      // The isolated server is still starting.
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

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function stopService({ name, child }) {
  if (!processAlive(child.pid)) return;
  const exited = once(child, "exit");
  try {
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      timeout: 8_000, windowsHide: true, stdio: "pipe",
    });
  } catch {
    if (processAlive(child.pid)) child.kill();
  }
  await Promise.race([exited, delay(4_000, undefined, { ref: false })]);
  assert(!processAlive(child.pid), `${name} PID ${child.pid} survived cleanup`);
}

function listRuntimePids() {
  const stdout = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "ConvertTo-Json -Compress -InputObject @(Get-Process -Name msedge,workerd,esbuild -ErrorAction SilentlyContinue | Select-Object ProcessName,Id)",
  ], {
    encoding: "utf8", timeout: 8_000, windowsHide: true,
  });
  return JSON.parse(stdout).map(entry => ({ name: entry.ProcessName + ".exe", pid: entry.Id }));
}

let scratch;
let browser;
let browserServer;
let browserPid;
let baseline;
let portsReserved = false;
let sourceText;
let compiled;
let realApi;
let blueprint;
let expectedVectors;

try {
  await step("01-parse-v2-cli", async () => {
    assert.match(process.version, /^v24\./u);
    // coc_module_parser.__main__ calls cli.main. The cli module alone has no __main__ guard.
    const args = ["-m", "coc_module_parser", "parse-v2", sourcePath,
      "--provider", "local-rules", "--output", compiledPath];
    execFileSync(python, args, { cwd: root, env, timeout: 30_000, windowsHide: true });
    compiled = JSON.parse(readFileSync(compiledPath, "utf8"));
    sourceText = readFileSync(sourcePath, "utf8").replace(/\r\n/gu, "\n").trim().normalize("NFC");
    const [clue] = compiled.clues;
    assert.equal(compiled.clues.length, 1);
    assert.equal(clue.draftOrigin, "keeper_manual_needed");
    assert.equal(clue.keeperTruth, "经理杀害了乔。");
    assert.equal(clue.publicDraft, "");
    assert.match(clue.title, /^线索 P\d+-\d+$/u);
    assert.deepEqual(compiled.chapters.map(chapter => chapter.title), ["抵达站台", "终局钟楼"]);
    const sceneNames = new Map(compiled.scenes.map(scene => [scene.id, scene.name]));
    assert.deepEqual(compiled.chapters.flatMap(chapter => chapter.sceneIds.map(id => sceneNames.get(id))),
      ["抵达站台", "终局钟楼"]);
    assert.equal(compiled.items.length, 1);
    assert.equal(compiled.items[0].portable, true);
    assert.equal(compiled.npcs.length, 1);
    const [quarantine] = compiled.diagnostics.quarantinedItems;
    assert.equal(compiled.diagnostics.quarantinedItems.length, 1);
    assert.equal(quarantine.rawKind, "checks");
    assert.match(quarantine.reason, /Nothing happens/u);
    assert.equal(compiled.checks.length, 0);
    return { command: [python, ...args], scenes: [...sceneNames.values()],
      clue: { title: clue.title, draftOrigin: clue.draftOrigin, publicDraft: clue.publicDraft }, quarantine };
  });
  await step("02-node-schema-and-utf16", async () => {
    realApi = await loadProtocolAndArchive();
    compiled = realApi.modulePackageV2Schema.parse(compiled);
    const spans = realApi.validateModulePackageV2TextSpans(compiled, sourceText);
    assert.deepEqual(spans, { ok: true, errors: [] });
    const span = evidenceAnchor(compiled, sourceText, "A😀BC");
    assert.equal(span.utf16End - span.utf16Start, 5);
    assert.equal(Array.from(span.exactQuote).length, 4);
    assert.equal(compiled.sourceDocuments[0].utf16Length, sourceText.length);
    assert.equal(createHash("sha256").update(sourceText).digest("hex"),
      compiled.sourceDocuments[0].normalizedTextSha256);
    return { protocolSource: "packages/protocol/src/index.ts", spans,
      passages: compiled.passages.length, nonBmpEvidence: span };
  });
  await step("03-cocmod-v2-round-trip", async () => {
    blueprint = realApi.modulePackageV2Schema.parse(prepareBlueprint(compiled, sourceText));
    assert.deepEqual(realApi.validateModulePackageV2TextSpans(blueprint, sourceText), { ok: true, errors: [] });
    const vectors = {
      model: "gate-c-qa-int8-fixture",
      dimensions: 4,
      sourceTextSha256: blueprint.sourceDocuments[0].normalizedTextSha256,
      vectors: { [blueprint.passages[0].passageId]: Int8Array.of(-128, -25, 30, 127) },
    };
    const packed = await realApi.createCocmodPackage(blueprint, { sourceText, vectors });
    writeFileSync(archivePath, packed);
    const unpacked = await realApi.parseCocmodPackage(readFileSync(archivePath));
    assert.deepEqual(unpacked.blueprintV2, blueprint);
    assert.equal(unpacked.sourceText, sourceText);
    expectedVectors = {
      ...vectors,
      vectors: Object.fromEntries(Object.entries(vectors.vectors).map(([id, values]) => [id, Array.from(values)])),
    };
    assert.deepEqual(unpacked.vectors, expectedVectors);
    return {
      bytes: packed.byteLength, moduleId: blueprint.moduleId,
      archiveSha256: createHash("sha256").update(packed).digest("hex"),
      roundTrip: { blueprintV2: true, sourceText: true, vectors: true },
      fixtureEnrichment: ["display title", "public location names", "two anchored location edges",
        "portable item's public copy, private truth and initial holder", "opening scene clue reference"],
      edges: blueprint.locationEdges.map(({ id, hiddenUntilDiscovered }) => ({ id, hiddenUntilDiscovered })),
      inputVectorType: "Int8Array", vectors: expectedVectors,
    };
  });

  if (!prepareOnly) {
    await step("04-local-servers-and-browser", async () => {
      baseline = listRuntimePids();
      await Promise.all([assertPortFree(webPort), assertPortFree(relayPort)]);
      portsReserved = true;
      scratch = mkdtempSync(path.join(qa, ".run-"));
      const viteConfig = path.join(scratch, "vite.config.mjs");
      const originalConfig = pathToFileURL(path.join(desktop, "vite.config.ts")).href;
      writeFileSync(viteConfig, `import original from ${JSON.stringify(path.join(desktop, "vite.config.ts").replaceAll("\\", "/"))};
export default (env) => ({ ...original(env), cacheDir: ${JSON.stringify(path.join(scratch, "vite-cache"))} });
`);
      const relayConfig = JSON.parse(readFileSync(path.join(relay, "wrangler.jsonc"), "utf8")
        .replace(/^\s*\/\/.*$/gmu, ""));
      delete relayConfig.$schema;
      relayConfig.main = path.join(relay, relayConfig.main);
      relayConfig.assets.directory = path.resolve(relay, relayConfig.assets.directory);
      const relayConfigPath = path.join(scratch, "wrangler.json");
      writeFileSync(relayConfigPath, JSON.stringify(relayConfig, null, 2));
      const wranglerLogs = path.join(scratch, "wrangler-logs");
      mkdirSync(wranglerLogs);
      const relayService = startService("relay", [
        path.join(relay, "node_modules/wrangler/wrangler-dist/cli.js"),
        "dev", "--config", relayConfigPath, "--ip", "127.0.0.1", "--port", String(relayPort),
        "--persist-to", path.join(scratch, "relay-state"), "--show-interactive-dev-session=false",
      ], scratch, { ...env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: wranglerLogs,
        XDG_CONFIG_HOME: path.join(scratch, "config") });
      const webService = startService("vite", [
        path.join(desktop, "node_modules/vite/bin/vite.js"), "--config", viteConfig, "--mode", "web",
      ], desktop, { ...env, VITE_RELAY_URL: relayUrl,
        COC_ROOM_WEB_PORT: String(webPort), COC_ROOM_LOCAL_AI_BRIDGE: "disabled" });
      const [health, html] = await Promise.all([ready(relayService, `${relayUrl}/health`), ready(webService, origin)]);
      assert.equal(JSON.parse(health).service, "coc-room-relay");
      assert.match(html, /\/src\/main\.tsx/u);
      const require = createRequire(import.meta.url);
      const { chromium } = require(`${runtimeNode}/node_modules/playwright`);
      assert(existsSync(edge), `Edge executable missing: ${edge}`);
      // Playwright creates its own disposable Chromium profile and artifacts under os.tmpdir().
      const previousTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
      Object.assign(process.env, { TEMP: scratch, TMP: scratch, TMPDIR: scratch });
      try {
        browserServer = await chromium.launchServer({ executablePath: edge, headless: true, host: "127.0.0.1",
          downloadsPath: path.join(scratch, "downloads"),
          env: { ...env, TEMP: scratch, TMP: scratch, TMPDIR: scratch },
          args: ["--disable-breakpad", `--disk-cache-dir=${path.join(scratch, "edge-cache")}`],
        });
      } finally {
        for (const [key, value] of Object.entries(previousTemp)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      browserPid = browserServer.process().pid;
      browser = await chromium.connect(browserServer.wsEndpoint());
      return { relayHealth: JSON.parse(health), servedAppEntry: "/src/main.tsx", originalConfig,
        browser: { executable: edge, version: browser.version(), pid: browserPid, headless: true },
        temporaryFiles: { serviceEnv: tempRoot, browserAndVite: "owned QA scratch directory" },
        servicePids: services.map(({ name, child }) => ({ name, pid: child.pid })) };
    });
    const { runBrowserJourney } = await import("./browser-journey.mjs");
    result.browserJourney = await runBrowserJourney({ browser, origin, archivePath, blueprint, expectedVectors,
      sourceText, step, screenshot, pageErrors: result.pageErrors });
  }
} catch (error) {
  result.error = cleanError(error);
} finally {
  if (!prepareOnly && result.steps.some(entry => entry.name === "browser-import-quarantine")) {
    await step("12-no-uncaught-page-errors", async () => {
      assert.deepEqual(result.pageErrors, []);
      return { count: result.pageErrors.length };
    }, { continueOnFailure: true });
  }
  await step("13-cleanup", async () => {
    const failures = [];
    const cleanup = async run => {
      try { await run(); } catch (error) { failures.push(cleanError(error)); }
    };
    await cleanup(async () => {
      try { await browser?.close(); } finally {
        try { await browserServer?.close(); } finally {
          if (processAlive(browserPid)) await browserServer.kill();
        }
      }
      assert(!processAlive(browserPid), `Chromium PID ${browserPid} survived cleanup`);
    });
    await Promise.all(services.map(service => cleanup(() => stopService(service))));
    if (portsReserved) await cleanup(() => Promise.all([assertPortFree(webPort), assertPortFree(relayPort)]));
    let added;
    if (baseline) {
      await cleanup(async () => {
        const prior = new Set(baseline.map(({ pid }) => pid));
        const currentAdditions = () => listRuntimePids().filter(({ pid }) => !prior.has(pid));
        // The packer's esbuild process belongs to this Node runner and stays until Node exits.
        added = currentAdditions().filter(({ name }) => !/^esbuild\.exe$/iu.test(name));
        for (let attempt = 0; added.length && attempt < 8; attempt += 1) {
          await delay(250);
          added = currentAdditions().filter(({ name }) => !/^esbuild\.exe$/iu.test(name));
        }
        assert.deepEqual(added, []);
      });
    }
    if (scratch) {
      await cleanup(() => {
        const resolved = realpathSync(scratch);
        assert.equal(path.dirname(resolved), realpathSync(qa));
        assert(path.basename(resolved).startsWith(".run-"));
        rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
      });
    }
    assert.deepEqual(failures, []);
    return { browserPid: browserPid ?? null, servicePids: services.map(({ child }) => child.pid),
      portsReleased: portsReserved ? [webPort, relayPort] : [], additionalEdgeOrWorkerdProcesses: added ?? null,
      scratchRemoved: scratch ? !existsSync(scratch) : null };
  }, { continueOnFailure: true });
  result.steps = steps.map(name => result.steps.find(entry => entry.name === name)
    ?? result.browserJourney?.blocked.find(entry => entry.name === name) ?? {
    name, status: "BLOCKED", reason: prepareOnly ? "Preparation-only invocation" : "A prerequisite did not complete",
  });
  result.overall = !result.error && result.steps.every(entry => entry.status === "PASS") ? "PASS" : "FAIL";
  result.completedAt = new Date().toISOString();
  writeFileSync(path.join(qa, "gate-c-result.json"), `${JSON.stringify(result, null, 2)}\n`);
  if (result.overall !== "PASS" && !prepareOnly) process.exitCode = 1;
  if (prepareOnly && result.steps.some(entry => entry.status === "FAIL")) process.exitCode = 1;
}
