// Actual local UI acceptance in a new profile, with all AI routes blocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'F:/CodexData/tmp/job-browser/node_modules/playwright');
const output = process.env.COC_TOOLS_UI_OUTPUT || path.join(__dirname, 'replay-' + new Date().toISOString().replace(/[:.]/g, '-'));
const origin = 'http://127.0.0.1:19803';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const field = (page, label) => page.getByText(label, { exact: true }).locator('..').locator('input');
fs.mkdirSync(output, { recursive: true });

async function events(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('coc-room-web-dev');
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    try {
      const rows = await new Promise((resolve, reject) => {
        const request = db.transaction('authority-events-v2').objectStore('authority-events-v2').getAll();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      return rows.map(row => row.value).sort((a, b) => a.sequence - b.sequence);
    } finally { db.close(); }
  });
}

async function main() {
  assert.match(fs.realpathSync(require('node:os').tmpdir()), /^F:/i);
  const profile = path.join(output, 'profile');
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    viewport: { width: 1440, height: 1050 },
  });
  const page = context.pages()[0]; page.setDefaultTimeout(12000);
  const result = { at: new Date().toISOString(), origin, profile, role: 'investigator',
    scope: 'local room creator playing investigator; non-creator investigator not tested', blockedRequests: [], modelRequests: 0 };
  const save = () => fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2));
  try {
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const model = /\/(keeper-turn|npc-reply|npc-scene-reply|character-draft|parse)(\?|$)/.test(url.pathname);
      if (model) result.modelRequests++;
      if (model || !['127.0.0.1', 'localhost'].includes(url.hostname) || /\/v1\/rooms(?:\/|$)/.test(url.pathname)) {
        result.blockedRequests.push({ host: url.hostname, path: url.pathname }); return route.abort();
      }
      return route.continue();
    });
    await page.routeWebSocket('ws://127.0.0.1:*/**', () => {});
    await page.goto(origin);
    await page.getByRole('heading', { name: '进入房间', exact: true }).waitFor();
    await page.getByRole('button', { name: /创建房间/ }).click();
    await page.getByLabel('你的称呼').fill('工具验收调查员');
    await page.getByLabel('房间名').fill('自由骰SAN独立验收');
    await button(page, '创建房间并进入').click();
    await page.locator('#room-own-table-seat').click();
    await button(page, '我来当调查员').click();
    await button(page, '关闭弹窗').click();
    await button(page, '打开调查员工具').click();
    await page.getByText('自由掷骰', { exact: true }).click();
    await page.getByLabel('骰式', { exact: true }).fill('1d4');
    await page.getByLabel('为什么掷骰', { exact: true }).fill('真实UI自由骰验收');
    await page.screenshot({ path: path.join(output, '01-investigator-free-d4-before.png') });
    await button(page, '掷骰并记录').click();
    await page.getByLabel('现场聊天记录').getByText('真实UI自由骰验收', { exact: true }).waitFor();
    await button(page, '关闭工具').click();
    const dice = (await events(page)).find(event => event.type === 'dice.result');
    assert(dice && dice.sender.gameRole === 'investigator');
    assert.equal(dice.payload.result.expression, '1d4');
    assert.equal(dice.payload.result.rolls.length, 1);
    assert(dice.payload.result.total >= 1 && dice.payload.result.total <= 4);
    result.dice = dice;
    await page.screenshot({ path: path.join(output, '02-investigator-d4-result.png') });
    await page.locator('#room-own-table-seat').click();
    await button(page, '详细车卡').click();
    await field(page, '当前理智 SAN').waitFor();
    await field(page, '姓名').fill('SAN验收调查员');
    await field(page, '职业').fill('记者');
    await button(page, '加入常见调查技能').click();
    await button(page, '保存到座位并回到现场').click();
    await button(page, '打开调查员工具').click();
    await page.getByRole('dialog', { name: '我的工具' }).getByText('SAN 50', { exact: false }).waitFor();
    await page.screenshot({ path: path.join(output, '03-investigator-san-before.png') });
    await button(page, '打开角色卡').click();
    const sanity = field(page, '当前理智 SAN');
    result.sanBefore = Number(await sanity.inputValue());
    assert.equal(result.sanBefore, 50); assert.equal(await sanity.isDisabled(), false);
    await sanity.fill('47'); await sanity.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, '04-edit-own-san.png') });
    await button(page, '更新当前房间角色卡').click();
    await button(page, '打开调查员工具').click();
    await page.getByRole('dialog', { name: '我的工具' }).getByText('SAN 47', { exact: false }).waitFor();
    await page.screenshot({ path: path.join(output, '05-room-san-updated.png') });
    const update = (await events(page)).filter(event => event.type === 'character.updated').at(-1);
    assert(update && update.payload.character.derived.sanity === 47);
    assert.equal(update.sender.gameRole, 'investigator');
    result.sanAfter = 47;
    result.characterUpdate = { eventId: update.eventId, sequence: update.sequence, type: update.type,
      sender: update.sender, sanity: update.payload.character.derived.sanity };
    assert.equal(result.modelRequests, 0);
    result.passed = true; save();
  } catch (error) {
    result.error = error.message; save();
    await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {});
    throw error;
  } finally { await context.close(); }
  console.log(JSON.stringify({ output, diceTotal: result.dice.payload.result.total, sanAfter: result.sanAfter, passed: true }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
