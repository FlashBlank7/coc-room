const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, 'native-receipt.json'), 'utf8').replace(/^\uFEFF/, ''));
const reopening = process.argv.includes('--reopen');
const continuing = process.argv.includes('--continue') || reopening;
const resultName = reopening ? 'native-restart-results.json' : 'native-results.json';
const oldResult = continuing ? JSON.parse(fs.readFileSync(path.join(__dirname, 'native-results.json'), 'utf8')) : undefined;
const checks = reopening ? [] : oldResult?.checks ?? [], errors = [];
const startedAt = new Date().toISOString();
let page;
const mark = s => { checks.push(s); console.log(s); };
async function shot(name) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(__dirname, reopening ? name.replace('native-', 'native-final-') : name), Buffer.from(result.data, 'base64'));
  } finally { await cdp.detach(); }
}
async function loadedImage(alt) {
  const img = page.getByRole('img', { name: alt, exact: true });
  await img.waitFor(); await img.evaluate(el => el.decode());
  const result = await img.evaluate(el => ({ loaded: el.complete, width: el.naturalWidth, height: el.naturalHeight, src: el.src }));
  assert.ok(result.loaded && result.width > 0 && result.height > 0);
  return result;
}

async function main() {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${receipt.cdpPort}`);
  page = browser.contexts().flatMap(c => c.pages()).find(p => /tauri\.localhost|tauri:\/\/localhost/.test(p.url()));
  assert.ok(page, 'Expected the isolated native application WebView target.');
  page.setDefaultTimeout(20000);
  page.on('pageerror', e => errors.push(e.message));
  if (!continuing) {
  await page.getByRole('button', { name: /创建房间/ }).waitFor();
  assert.equal(await page.evaluate(() => Boolean(window.__TAURI_INTERNALS__)), true);
  mark('Actual release native WebView opened the normal product lobby using Tauri runtime.');
  await page.getByRole('button', { name: /创建房间/ }).click();
  await page.getByLabel('你的称呼').fill('native-seat-smoke');
  await page.getByLabel('房间名').fill('Native 席位与外观验收 1128');
  await page.getByRole('button', { name: '创建房间并进入', exact: true }).click();
  const own = page.locator('#room-own-table-seat'); await own.waitFor();
  assert.match(await own.getAttribute('aria-label'), /native-seat-smoke.*真人.*待选分工.*我的座位/);
  await own.click();
  const dialog = page.getByRole('dialog', { name: 'native-seat-smoke', exact: true }); await dialog.waitFor();
  assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('dialog[open]'))), true);
  await shot('native-own-seat.png');
  await dialog.getByRole('button', { name: '我来当调查员', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#room-own-table-seat')?.getAttribute('aria-label')?.includes('调查员'));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await own.evaluate(el => el === document.activeElement), true);
  mark('Native room creator clicked their own named image tile, chose investigator, and Escape restored seat focus.');
  await own.click(); await dialog.waitFor();
  await dialog.locator('summary').filter({ hasText: '席位外观' }).click();
  for (const [label, file] of [['上传玩家头像', 'fixture-avatar.png'], ['上传席位封面', 'fixture-cover.png']]) {
    await dialog.getByLabel(label).setInputFiles(path.join(__dirname, file));
    await dialog.getByRole('status').filter({ hasText: '已更新' }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('input[type=file]')].every(el => !el.disabled));
  }
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  }
  if (reopening) {
    await page.getByRole('button', { name: '继续调查', exact: true }).click();
    mark('The final packaged-hash native EXE reopens the existing isolated room after an owned-process restart.');
  }
  const own = page.locator('#room-own-table-seat'); await own.waitFor();
  const avatar = await loadedImage('native-seat-smoke的头像');
  const cover = await loadedImage('native-seat-smoke的封面');
  await shot('native-seat-gallery.png');
  mark('Native image inputs imported avatar and cover; both real asset images decode and display (canvas pixel reads are blocked by the native asset origin).');
  await page.reload();
  await page.getByRole('button', { name: '继续调查', exact: true }).click(); await own.waitFor();
  assert.match(await own.getAttribute('aria-label'), /native-seat-smoke.*调查员.*我的座位/);
  assert.deepEqual(await loadedImage('native-seat-smoke的头像'), avatar);
  assert.deepEqual(await loadedImage('native-seat-smoke的封面'), cover);
  await shot('native-seat-restored.png');
  mark('Reload and reconnect restored the same native SQLite-backed seat, role, avatar and cover.');
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(__dirname, resultName), JSON.stringify({ ok: true, startedAt, completedAt: new Date().toISOString(), checks, errors, avatarImage: avatar, coverImage: cover, nativeOrigin: page.url(), runId: receipt.runId, binarySha256: receipt.process.binarySha256, processRestartVerified: reopening, ordinaryCloseVerified: false, previousProcessTermination: reopening ? 'owned-process-tree-stop-after-window-close-timeout' : undefined }, null, 2));
}
main().then(() => process.exit(0)).catch(async error => {
  if (page) {
    fs.writeFileSync(path.join(__dirname, 'native-failure-body.txt'), await page.locator('body').innerText().catch(() => 'Unavailable'));
    await shot('native-failure.png').catch(() => {});
  }
  fs.writeFileSync(path.join(__dirname, resultName), JSON.stringify({ ok: false, startedAt, completedAt: new Date().toISOString(), checks, errors, message: error.message, runId: receipt.runId }, null, 2));
  console.error(error.message); process.exit(1);
});
