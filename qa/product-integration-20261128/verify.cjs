// Portable migration acceptance. Defaults to a new isolated browser profile
// and a random-port dev server; no personal browser/configuration is opened.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

const projectRoot = path.resolve(__dirname, "../..");
const fixtures = path.join(__dirname, "fixtures");
const expected = JSON.parse(fs.readFileSync(path.join(fixtures, "expected.json"), "utf8"));

function configuration() {
  const args = {};
  const argv = process.argv.slice(2);
  const names = new Set([
    "playwright-module", "browser-executable", "browser-channel", "library-origin",
    "host-origin", "ai-profile", "profile-root", "output-dir", "observe-ms", "expand-ms",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help") {
      console.log("Usage: node qa/product-integration-20261128/verify.cjs [options]\n" +
        "Default: random-port Vite, fresh profile, portable migration checks.\n" +
        "--playwright-module PATH  --browser-executable PATH  --browser-channel NAME\n" +
        "--library-origin URL  --profile-root DIR  --output-dir DIR\n" +
        "--ai-profile DIR --host-origin URL  (optional isolated preseeded room)\n" +
        "--observe-ms N --expand-ms N  (optional AI observation windows)\n" +
        "Each option also supports COC_QA_<UPPERCASE_NAME_WITH_UNDERSCORES>.");
      return undefined;
    }
    const [name, inline] = argument.replace(/^--/, "").split("=", 2);
    if (!argument.startsWith("--") || !names.has(name)) throw new Error(`Unknown option: ${argument}`);
    const value = inline ?? argv[++index];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
    args[name] = value;
  }
  const get = (name) => args[name] ?? process.env[`COC_QA_${name.replaceAll("-", "_").toUpperCase()}`];
  const duration = (name, fallback) => {
    const value = Number(get(name) ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) throw new Error(`Invalid --${name}`);
    return value;
  };
  const origin = (name) => {
    const value = get(name);
    if (!value) return undefined;
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error(`--${name} must be a loopback HTTP(S) origin without credentials`);
    }
    return url.origin;
  };
  const aiProfile = get("ai-profile");
  const hostOrigin = origin("host-origin");
  if (Boolean(aiProfile) !== Boolean(hostOrigin)) throw new Error("Optional AI check requires both --ai-profile and --host-origin");
  return {
    playwrightModule: get("playwright-module") ?? "playwright",
    browserExecutable: get("browser-executable"), browserChannel: get("browser-channel"),
    libraryOrigin: origin("library-origin"), hostOrigin,
    aiProfile: aiProfile && path.resolve(aiProfile),
    profileRoot: path.resolve(get("profile-root") ?? os.tmpdir()),
    outputDir: path.resolve(get("output-dir") ?? path.join(os.tmpdir(), `coc-room-qa-output-${Date.now()}`)),
    observeMs: duration("observe-ms", 10_000), expandMs: duration("expand-ms", 5_000),
  };
}

async function startLibraryServer(outputDir) {
  const reservation = net.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const entry = path.join(projectRoot, "apps/desktop/node_modules/vite/bin/vite.js");
  if (!fs.existsSync(entry)) throw new Error("Vite missing: run pnpm install --frozen-lockfile in the checkout first.");
  const log = fs.openSync(path.join(outputDir, "vite.log"), "a");
  const child = spawn(process.execPath, [entry, "--mode", "web"], {
    cwd: path.join(projectRoot, "apps/desktop"), windowsHide: true,
    env: { ...process.env, COC_ROOM_WEB_PORT: String(port), COC_ROOM_LOCAL_AI_BRIDGE: "disabled" },
    stdio: ["ignore", log, log],
  });
  fs.closeSync(log);
  try {
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Vite exited with ${child.exitCode}; see vite.log`);
      try {
        if ((await fetch(origin, { signal: AbortSignal.timeout(1_000) })).ok) return { origin, child };
      } catch { /* The new dev server may still be starting. */ }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("Isolated Vite did not become ready; see vite.log");
  } catch (error) { child.kill(); throw error; }
}

async function stopServer(server) {
  if (!server || server.child.exitCode !== null) return;
  const exited = once(server.child, "exit");
  server.child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function openLibrary(page) {
  await page.getByRole("button", { name: "KP 备团", exact: true }).click();
  await page.getByRole("heading", { name: "把模组变成随手可查的备团资料" }).waitFor();
}

async function libraryState(page) {
  return page.evaluate(async (fixture) => {
    const { getRepository } = await import("/src/data/repository.ts");
    const { readManagedAssetChunk } = await import("/src/lib/asset-store.ts");
    const repository = await getRepository();
    const stored = await repository.getModule(fixture.moduleId);
    const versions = await repository.listModules({ moduleId: fixture.moduleId, latestOnly: false });
    const asset = await readManagedAssetChunk(fixture.asset.assetId, 0, fixture.asset.byteLength);
    return { sourceText: stored?.sourceText, package: stored?.package, versionCount: versions.length, assetBytes: Array.from(asset.bytes) };
  }, expected);
}

function verifyLibrary(value) {
  assert.equal(value.sourceText, expected.sourceText);
  assert.equal(value.package.revision, expected.revision);
  assert.deepEqual(value.package, expected.module);
  assert.equal(value.versionCount, 1);
  assert.deepEqual(value.assetBytes, expected.assetBytes);
}

async function dropPackage(page, bytes, name) {
  const transfer = await page.evaluateHandle(({ data, filename }) => {
    const value = new DataTransfer();
    value.items.add(new File([Uint8Array.from(data)], filename, { type: "application/zip" }));
    return value;
  }, { data: Array.from(bytes), filename: name });
  try {
    const zone = page.getByLabel("拖入已整理模组包", { exact: true });
    await zone.dispatchEvent("dragover", { dataTransfer: transfer });
    await zone.dispatchEvent("drop", { dataTransfer: transfer });
  } finally { await transfer.dispose(); }
}

async function migrationChecks(chromium, browserOptions, config, origin, result) {
  fs.mkdirSync(config.profileRoot, { recursive: true });
  const profile = fs.mkdtempSync(path.join(config.profileRoot, "coc-room-qa-profile-"));
  let context;
  try {
    context = await chromium.launchPersistentContext(profile, browserOptions);
    let page = await context.newPage();
    const requests = [];
    const watchRequests = (target) => target.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/__coc_room_local_ai/")) requests.push(url.pathname);
    });
    watchRequests(page);
    await page.goto(origin);
    await openLibrary(page);
    const initialCount = await page.evaluate(async () => (await (await import("/src/data/repository.ts")).getRepository()).listModules().then((items) => items.length));
    assert.equal(initialCount, 0, "Migration must start with a fresh isolated browser library");
    const bytes = fs.readFileSync(path.join(fixtures, "portable-v3.cocmod"));
    await dropPackage(page, bytes, "portable-v3.cocmod");
    await page.getByText(expected.title, { exact: true }).first().waitFor();
    verifyLibrary(await libraryState(page));
    result.migration.dropRestoresSourceRevisionAndBytes = true;

    await dropPackage(page, bytes, "portable-v3.cocmod");
    await page.waitForTimeout(750);
    verifyLibrary(await libraryState(page));
    result.migration.duplicateDropVersionCount = 1;

    const conflicting = await page.evaluate(async (data) => {
      const { parseCocmodPackage, createCocmodPackage } = await import("/src/lib/cocmod-package.ts");
      const parsed = await parseCocmodPackage(Uint8Array.from(data));
      return Array.from(await createCocmodPackage(parsed.module, {
        boards: parsed.boards, assets: parsed.assets,
        sourceText: parsed.sourceText + "\n同版本篡改原文，必须拒绝。",
      }));
    }, Array.from(bytes));
    const conflictPath = path.join(config.outputDir, "conflicting-v3.cocmod");
    fs.writeFileSync(conflictPath, Buffer.from(conflicting));
    await page.getByLabel("导入模组包文件", { exact: true }).setInputFiles(conflictPath);
    await page.getByText(`本机已有内容不同的 v${expected.revision}，这份备份没有写入。`, { exact: true }).waitFor();
    verifyLibrary(await libraryState(page));
    result.migration.conflictingSourceSameRevisionRejected = true;
    result.migration.conflictLeavesPriorLibraryAndAssetBytesUnchanged = true;
    await page.getByRole("button", { name: "查看资料", exact: true }).click();
    await page.getByLabel(`${expected.title}模组内容浏览`, { exact: true }).waitFor();
    await page.screenshot({ path: path.join(config.outputDir, "portable-library-conflict.png") });

    await context.close();
    context = await chromium.launchPersistentContext(profile, browserOptions);
    page = await context.newPage();
    watchRequests(page);
    await page.goto(origin);
    await openLibrary(page);
    await page.getByRole("button", { name: "查看资料", exact: true }).click();
    await page.getByLabel(`${expected.title}模组内容浏览`, { exact: true }).waitFor();
    verifyLibrary(await libraryState(page));
    result.migration.fullBrowserRelaunchPreservesExactSourceVersionAndAttachment = true;
    assert.equal(requests.length, 0, "Migration/browsing must not contact AI or the local bridge");
    result.migration.aiOrBridgeRequests = requests.length;
    result.migration.startedWithEmptyLibrary = true;
  } finally { if (context) await context.close(); }
}

async function optionalAiChecks(chromium, browserOptions, config, result) {
  if (!config.aiProfile) {
    result.ai = { status: "skipped", reason: "No preseeded isolated QA room/profile supplied; migration does not require one." };
    return;
  }
  const context = await chromium.launchPersistentContext(config.aiProfile, browserOptions);
  try {
    const page = await context.newPage();
    const requests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/__coc_room_local_ai/")) requests.push({ method: request.method(), path: url.pathname });
    });
    await page.goto(config.hostOrigin);
    assert.equal(await page.locator('meta[name="coc-room-local-ai-token"]').count(), 1, "Optional AI check requires a bridge-enabled isolated KP dev origin");
    await page.getByRole("button", { name: "继续调查", exact: true }).click();
    await page.getByRole("heading", { name: "房间聊天" }).waitFor();
    await page.waitForTimeout(config.observeMs);
    assert.equal(requests.length, 0);
    result.ai.roomReopen = { windowMs: config.observeMs, requests: 0 };
    await openLibrary(page);
    await page.getByRole("button", { name: "查看资料", exact: true }).first().click();
    await page.waitForTimeout(config.observeMs);
    assert.equal(requests.length, 0);
    result.ai.savedModuleBrowse = { windowMs: config.observeMs, requests: 0 };
    await page.reload();
    await page.getByRole("button", { name: "继续调查", exact: true }).click();
    await page.getByRole("heading", { name: "房间聊天" }).waitFor();
    await page.waitForTimeout(config.observeMs);
    assert.equal(requests.length, 0);
    result.ai.pageReloadAndRoomResume = { windowMs: config.observeMs, requests: 0 };
    await page.getByRole("button", { name: "打开 KP 导演台", exact: true }).click();
    await page.locator("summary").filter({ hasText: "图片草稿" }).click();
    const detect = page.getByRole("button", { name: "检测图片生成能力", exact: true });
    await detect.waitFor();
    await page.waitForTimeout(config.expandMs);
    assert.equal(requests.length, 0);
    result.ai.expandImageDraft = { windowMs: config.expandMs, requests: 0 };
    const capabilityRequest = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith("/image-capabilities"));
    await detect.click();
    await capabilityRequest;
    await page.waitForTimeout(1_500);
    assert.deepEqual(requests, [{ method: "POST", path: "/__coc_room_local_ai/v1/image-capabilities" }]);
    result.ai.explicitCapabilityRequests = requests;
    result.ai.status = "passed";
  } finally { await context.close(); }
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Node.js 22+ is required");
  const config = configuration();
  if (!config) return;
  fs.mkdirSync(config.outputDir, { recursive: true });
  let chromium;
  try { ({ chromium } = require(config.playwrightModule)); }
  catch { throw new Error("Playwright missing: install it or pass --playwright-module; see README.md."); }
  const browserOptions = {
    headless: true, viewport: { width: 1440, height: 1000 },
    ...(config.browserExecutable ? { executablePath: config.browserExecutable } : {}),
    ...(!config.browserExecutable && config.browserChannel ? { channel: config.browserChannel } : {}),
  };
  const result = {
    startedAt: new Date().toISOString(), source: "current checkout", node: process.version,
    browser: config.browserChannel ?? (config.browserExecutable ? "explicit executable" : "Playwright Chromium"),
    fixture: { moduleId: expected.moduleId, revision: expected.revision, sourceCharacters: expected.sourceText.length, assetBytes: expected.asset.byteLength },
    ai: {}, migration: {},
  };
  let server;
  try {
    if (!config.libraryOrigin) server = await startLibraryServer(config.outputDir);
    const origin = config.libraryOrigin ?? server.origin;
    result.libraryServer = config.libraryOrigin ? "explicit loopback development origin" : "fresh random-port Vite; bridge disabled";
    result.libraryPort = Number(new URL(origin).port);
    await migrationChecks(chromium, browserOptions, config, origin, result);
    await optionalAiChecks(chromium, browserOptions, config, result);
    result.status = "passed";
    result.completedAt = new Date().toISOString();
    console.log(`PASS: portable import, duplicate, conflict, browser relaunch; optional AI check: ${result.ai.status}`);
  } catch (error) {
    result.status = "failed";
    result.error = String(error.message).replace(/coc-room:v2:[A-Za-z0-9_-]+/g, "[redacted invitation]");
    for (const location of [config.aiProfile, config.profileRoot, config.outputDir, projectRoot]) {
      if (location) result.error = result.error.split(location).join("[local QA path]");
    }
    throw error;
  } finally {
    fs.writeFileSync(path.join(config.outputDir, "result.json"), JSON.stringify(result, null, 2));
    await stopServer(server);
    console.log(`QA output: ${config.outputDir}`);
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
