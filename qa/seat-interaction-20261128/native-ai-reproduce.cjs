const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, 'native-receipt.json'), 'utf8').replace(/^\uFEFF/, ''));
const stages = [], errors = [];
const roomName = 'Native 无手动AI复现 1128-b';
const startedAt = new Date().toISOString();
let page;
async function snapshot(stage) {
  const seats = await page.getByRole('list', { name: '桌上座位', exact: true }).locator('button').evaluateAll(buttons => buttons.map(button => ({ label: button.getAttribute('aria-label'), text: button.textContent })));
  stages.push({ stage, observedAt: new Date().toISOString(), count: seats.length, seats });
  console.log(stage, JSON.stringify(seats));
}
async function main() {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${receipt.cdpPort}`);
  page = browser.contexts().flatMap(c => c.pages()).find(p => /tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('button', { name: /创建房间/ }).click();
  await page.getByLabel('你的称呼').fill('native-no-ai');
  await page.getByLabel('房间名').fill(roomName);
  await page.getByRole('button', { name: '创建房间并进入', exact: true }).click();
  const own = page.locator('#room-own-table-seat'); await own.waitFor();
  await snapshot('fresh-unassigned');
  assert.equal(stages[0].count, 1); assert.match(stages[0].seats[0].label, /待选分工/);
  await own.click();
  const dialog = page.getByRole('dialog', { name: 'native-no-ai', exact: true });
  await dialog.getByRole('button', { name: '我来当调查员', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#room-own-table-seat')?.getAttribute('aria-label')?.includes('调查员'));
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await snapshot('chosen-investigator');
  await page.waitForTimeout(1200); await snapshot('investigator-settled');
  await own.click();
  await dialog.locator('summary').filter({ hasText: '席位外观' }).click();
  await dialog.getByLabel('上传玩家头像').setInputFiles(path.join(__dirname, 'fixture-avatar.png'));
  await dialog.getByRole('status').filter({ hasText: '已更新' }).waitFor();
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await snapshot('uploaded-avatar');
  await page.reload();
  await page.getByRole('article').filter({ has: page.getByRole('heading', { name: roomName, exact: true }) }).getByRole('button', { name: '继续调查', exact: true }).click();
  await own.waitFor(); await snapshot('reloaded-rejoined');
  await page.waitForTimeout(1200); await snapshot('rejoined-settled');
  const cdp = await page.context().newCDPSession(page);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(__dirname, 'native-ai-reproduce.png'), Buffer.from(shot.data, 'base64')); await cdp.detach();
  const unsolicitedAi = stages.some(stage => stage.seats.some(seat => / · AI · /.test(seat.label)));
  fs.writeFileSync(path.join(__dirname, 'native-ai-reproduce-results.json'), JSON.stringify({ completed: true, roomName, startedAt, completedAt: new Date().toISOString(), binarySha256: receipt.process.binarySha256, generation: receipt.process.generation, onlyNormalUi: true, manualAiSetup: false, unsolicitedAi, stages, errors }, null, 2));
  assert.deepEqual(errors, []);
  console.log('Unsolicited AI reproduced:', unsolicitedAi);
}
main().then(() => process.exit(0)).catch(async error => {
  fs.writeFileSync(path.join(__dirname, 'native-ai-reproduce-results.json'), JSON.stringify({ completed: false, roomName, stages, errors, message: error.message, binarySha256: receipt.process.binarySha256 }, null, 2));
  if (page) fs.writeFileSync(path.join(__dirname, 'native-ai-reproduce-failure.txt'), await page.locator('body').innerText().catch(() => 'Unavailable'));
  console.error(error.message); process.exit(1);
});
