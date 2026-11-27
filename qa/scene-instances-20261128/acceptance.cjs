const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const config = {
  playwrightModule: process.env.COC_SCENE_PLAYWRIGHT_MODULE
    || 'F:/CodexData/tmp/job-browser/node_modules/playwright',
  browserPath: process.env.COC_SCENE_BROWSER_PATH
    || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  fixturePath: process.env.COC_SCENE_FIXTURE_PATH
    || path.join(__dirname, '../table-room-journey-20261127/sample-fixture-state.json'),
  hostOrigin: process.env.COC_SCENE_HOST_ORIGIN || 'http://127.0.0.1:19813',
  playerOrigin: process.env.COC_SCENE_PLAYER_ORIGIN || 'http://127.0.0.1:19814',
  outputDir: process.env.COC_SCENE_OUTPUT_DIR || __dirname,
};
const { chromium } = require(config.playwrightModule);
const checks = [];

function outputFile(name) {
  return path.join(config.outputDir, name);
}

function redactInvitations(value) {
  return String(value).replace(/coc-room:v2:[A-Za-z0-9+/_=-]+/g, '[invitation redacted]');
}

function loadHostLibraryFixture() {
  const fixture = JSON.parse(fs.readFileSync(config.fixturePath, 'utf8'));
  fixture.origins.forEach(origin => { origin.origin = config.hostOrigin; });
  const modules = fixture.origins[0].indexedDB[0].stores.find(store => store.name === 'modules');
  const modulePackage = modules.records[0].value.value.package;
  // This synthetic source exists only in KP's library. No room/session fixture
  // is injected; the public copy must still be prepared through the UI.
  modulePackage.locations.push({
    id: 'KEEPER_PRIVATE_SOURCE_ID',
    name: 'KEEPER_PRIVATE_SOURCE_NAME',
    description: 'KEEPER_PRIVATE_SOURCE_TRUTH',
    aliases: [],
    sourceRefs: [],
  });
  return fixture;
}

async function createHostRoom(host) {
  await host.goto(config.hostOrigin);
  await host.getByRole('button', { name: /我是 KP/ }).click();
  await host.getByRole('textbox', { name: '你的称呼' }).fill('地点验收 KP');
  await host.getByRole('textbox', { name: '房间名' }).fill('地点实例与同步验收');
  await host.getByRole('button', { name: '创建房间并进入', exact: true }).click();
  await host.getByRole('heading', { name: '房间聊天' }).waitFor();
  await host.getByRole('button', { name: 'KP 备团', exact: true }).click();
  await host.getByRole('button', { name: /用于本次跑团并回到现场/ }).first().click();
  await host.getByText('场景、座位与房间管理', { exact: true }).click();
}

async function inviteAndJoinPlayer(host, player) {
  await host.getByRole('textbox', { name: '第一位玩家称呼' }).fill('地点验收玩家');
  await host.getByRole('button', { name: '生成专属邀请' }).click();
  const invitation = await host.getByLabel('第一份玩家邀请内容').textContent();
  await player.goto(config.playerOrigin);
  await player.getByRole('button', { name: /我是玩家/ }).click();
  await player.getByRole('textbox', { name: '你的称呼' }).fill('地点验收玩家');
  await player.getByRole('textbox', { name: 'KP 发给你的邀请' }).fill(invitation);
  await player.getByRole('button', { name: '加入调查', exact: true }).click();
  await player.getByRole('heading', { name: '房间聊天' }).waitFor();
  // Normal copy workflow dismisses the invitation before screenshots.
  await host.getByRole('button', { name: '复制并发给这位玩家', exact: true }).click();
}

async function openSharedCanvas(host) {
  await host.locator('summary').filter({ hasText: /^共享画布$/ }).click();
  const canvas = host.getByLabel('共享桌面画布', { exact: true });
  await canvas.locator('summary').filter({ hasText: '从模组拖入地点' }).click();
  await host.evaluate(() => {
    window.dragLog = [];
    for (const kind of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) {
      document.addEventListener(kind, event => window.dragLog.push({
        kind,
        target: event.target.tagName,
        types: [...(event.dataTransfer?.types || [])],
        x: event.clientX,
        y: event.clientY,
      }), true);
    }
  });
  return canvas;
}

async function checkMissingPublicCopy(canvas, player) {
  await canvas.getByRole('button', { name: 'KEEPER_PRIVATE_SOURCE_NAME', exact: true }).click();
  await canvas.getByLabel('公开地点描述').waitFor();
  assert.equal(await canvas.getByLabel('公开地点名称').inputValue(), '');
  assert.equal(await canvas.getByLabel('公开地点描述').inputValue(), '');
  assert.equal(await canvas.getByRole('button', { name: '确认公开地点' }).isEnabled(), false);
  assert.doesNotMatch(await player.locator('body').innerText(), /KEEPER_PRIVATE_SOURCE/);
  await canvas.getByRole('button', { name: '关闭草稿' }).click();
  checks.push('missing-public-text-no-private-name-fallback');
}

async function dragLocationTemplate(host, canvas, offsetX) {
  const source = canvas.getByRole('button', { name: '潮汐馆', exact: true });
  const target = canvas.getByRole('img', { name: '无底图共享画布' });
  await source.evaluate(element => element.scrollIntoView({ block: 'center' }));
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  assert.ok(from && to, 'Both template and canvas must have rendered bounds');
  // Stay above the fixed chat composer. Native mouse movement exercises the
  // browser's HTML drag/drop path and custom DataTransfer payload.
  await host.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await host.mouse.down();
  await host.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 3 });
  await host.mouse.move(to.x + offsetX, to.y + 50, { steps: 15 });
  await host.mouse.move(to.x + offsetX + 2, to.y + 52);
  await host.mouse.up();
  await canvas.getByLabel('公开地点描述').waitFor();
}

async function checkCancelledDraft(host, canvas, player) {
  await dragLocationTemplate(host, canvas, 230);
  assert.equal(await player.getByText('地点已公开', { exact: true }).count(), 0);
  await canvas.getByRole('button', { name: '关闭草稿' }).click();
  assert.equal(await player.getByText('地点已公开', { exact: true }).count(), 0);
  checks.push('private-drag-cancel');
}

async function publishLocationInstance(host, canvas, player, offsetX, name, text) {
  await dragLocationTemplate(host, canvas, offsetX);
  await canvas.getByLabel('公开地点名称').fill(name);
  await canvas.getByLabel('公开地点描述').fill(text);
  await canvas.getByRole('button', { name: '确认公开地点' }).click();
  await player.getByRole('heading', { name, exact: true }).waitFor();
}

async function publishTwoInstances(host, canvas, player) {
  await publishLocationInstance(host, canvas, player, 230, '地点A', '已经公开的门厅，有一盏黄灯。');
  await publishLocationInstance(host, canvas, player, 630, '地点A二号', '第二个独立实例。');
  const ids = await canvas.locator('[data-location-id]').evaluateAll(nodes =>
    nodes.map(node => node.getAttribute('data-location-id')));
  assert.equal(new Set(ids).size, 2);
  checks.push('literal-location-template-twice-distinct-ids');
  return ids;
}

async function checkInheritedReferences(canvas) {
  await canvas.getByRole('button', { name: '地点：地点A', exact: true }).click();
  const inheritance = canvas.locator('summary').filter({ hasText: '继承的检定与线索' });
  assert.equal(await inheritance.count(), 1);
  await inheritance.click();
  const selectedInstance = canvas.getByLabel('选中的地点实例');
  assert.match(await selectedInstance.innerText(), /同场景参考|直接关联/);
  await selectedInstance.screenshot({ path: outputFile('04-host-inherited-reference.png') });
  checks.push('inherited-check-and-clue-reference');
}

async function showCurrentScene(page, name) {
  await page.getByLabel('当前场景状态', { exact: true }).getByText(name, { exact: true }).waitFor();
  const heading = page.getByLabel('当前情境', { exact: true }).getByRole('heading', { name, exact: true });
  if (await heading.isHidden()) {
    await page.getByText('场景、座位与房间管理', { exact: true }).click();
  }
  await heading.waitFor();
}

async function confirmFirstEntry(host, canvas, player) {
  await canvas.getByRole('button', { name: '进入调查：地点A', exact: true }).click();
  assert.equal(await player.getByText('地点A调查', { exact: true }).count(), 0);
  await canvas.getByRole('button', { name: '确认进入：地点A', exact: true }).click();
  await player.getByText('地点A调查', { exact: true }).waitFor();
  await showCurrentScene(player, '地点A');
  await host.screenshot({ path: outputFile('01-host-enter-location.png'), mask: [host.getByText(/^coc-room:v2:/)] });
  await player.screenshot({ path: outputFile('02-player-current-location.png') });
  assert.equal(await player.getByRole('button', { name: /进入调查：/ }).count(), 0);
  checks.push('kp-confirm-entry', 'public-current-scene', 'player-receive-only');
}

async function checkDeliveryWindowAndSwitch(canvas, player) {
  await new Promise(resolve => setTimeout(resolve, 6000));
  assert.equal(await player.getByText('地点A调查', { exact: true }).count(), 1);
  await canvas.getByRole('button', { name: '地点：地点A二号', exact: true }).click();
  await canvas.getByRole('button', { name: '进入调查：地点A二号', exact: true }).click();
  await canvas.getByRole('button', { name: '确认进入：地点A二号', exact: true }).click();
  await showCurrentScene(player, '地点A二号');
  await new Promise(resolve => setTimeout(resolve, 6000));
  checks.push('finite-notification-no-extra-chat');
}

async function resumeRoom(page) {
  await page.reload();
  await page.getByRole('button', { name: '继续调查', exact: true }).click();
  await page.getByRole('heading', { name: '房间聊天' }).waitFor();
  await showCurrentScene(page, '地点A二号');
}

async function checkDurableRecovery(host, player) {
  await resumeRoom(player);
  await player.screenshot({ path: outputFile('03-player-reloaded-after-window.png') });
  assert.equal(await player.getByText('地点A调查', { exact: true }).count(), 1);
  assert.equal(await player.getByText('地点A二号调查', { exact: true }).count(), 1);
  checks.push('player-reload-after-five-seconds');
  await resumeRoom(host);
  await host.screenshot({ path: outputFile('05-host-reloaded-durable-focus.png') });
  checks.push('host-reload-restores-authoritative-instance');
}

async function saveFailure(host, player, error) {
  fs.writeFileSync(outputFile('failure.txt'), redactInvitations(error));
  // One diagnostic failing must not prevent saving the others or closing Edge.
  const diagnostics = await Promise.allSettled([
    host.screenshot({ path: outputFile('failure-host.png'), mask: [host.getByText(/^coc-room:v2:/)] }),
    player.screenshot({ path: outputFile('failure-player.png'), mask: [player.getByRole('textbox', { name: 'KP 发给你的邀请' })] }),
    host.locator('body').innerText().then(body => fs.writeFileSync(outputFile('failure-body.txt'), redactInvitations(body))),
    host.evaluate(() => window.dragLog ?? []).then(log => fs.writeFileSync(outputFile('drag-log.json'), JSON.stringify(log, null, 2))),
  ]);
  for (const diagnostic of diagnostics) {
    if (diagnostic.status === 'rejected') console.error('Could not save one diagnostic:', diagnostic.reason.message);
  }
}

async function main() {
  fs.mkdirSync(config.outputDir, { recursive: true });
  assert.match(fs.realpathSync(os.tmpdir()), /^F:/i, 'Launch with F-drive TEMP/TMP/TMPDIR');
  assert.notEqual(config.hostOrigin, config.playerOrigin, 'Use separate KP/player origins');
  const browser = await chromium.launch({ executablePath: config.browserPath, headless: true });
  const hostContext = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    storageState: loadHostLibraryFixture(),
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const playerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const host = await hostContext.newPage();
  const player = await playerContext.newPage();
  const errors = [];
  for (const [index, page] of [host, player].entries()) {
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => errors.push({ page: index, error: error.message }));
  }
  try {
    console.log('Stage 1: Create room, enable sample module, and join the player');
    await createHostRoom(host);
    await inviteAndJoinPlayer(host, player);
    const canvas = await openSharedCanvas(host);
    console.log('Stage 2: Check private draft boundaries and independent location instances');
    await checkMissingPublicCopy(canvas, player);
    await checkCancelledDraft(host, canvas, player);
    const ids = await publishTwoInstances(host, canvas, player);
    await checkInheritedReferences(canvas);
    console.log('Stage 3: Confirm KP entry and finite scene notifications');
    await confirmFirstEntry(host, canvas, player);
    await checkDeliveryWindowAndSwitch(canvas, player);
    console.log('Stage 4: Reload both sides and recover the authoritative instance');
    await checkDurableRecovery(host, player);
    assert.equal(errors.length, 0);
    checks.push('no-browser-errors');
    fs.writeFileSync(outputFile('result.json'), JSON.stringify({
      completedAt: new Date().toISOString(),
      origins: [config.hostOrigin, config.playerOrigin],
      fixture: path.resolve(config.fixturePath),
      ids,
      checks,
      errors,
    }, null, 2));
    console.log('SCENE_ACCEPTANCE_PASSED');
  } catch (error) {
    console.error(error);
    await saveFailure(host, player, error);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
