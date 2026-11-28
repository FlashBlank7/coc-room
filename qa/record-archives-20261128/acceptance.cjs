const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const origin = process.env.COC_ARCHIVE_ORIGIN || 'http://127.0.0.1:19825';
const profile = path.join(__dirname, 'local-results', `profile-${Date.now()}`);
const output = path.join(__dirname, 'local-results');
fs.mkdirSync(output, { recursive: true });
const checks = [];
const launch = () => chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true, viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
async function openRecord(page) {
  await page.getByRole('button', { name: '只看记录', exact: true }).click();
  await page.getByRole('button', { name: '记录', exact: true }).click();
  await page.getByRole('button', { name: '归档到本机', exact: true }).waitFor();
}
(async () => {
  let context = await launch();
  try {
    let page = context.pages()[0];
    await page.goto(origin);
    await page.evaluate(async () => {
      const { getRepository } = await import('/src/data/repository.ts');
      const repo = await getRepository();
      const room = { id: 'qa-local-archive', name: '本机归档验收', localRole: 'player', localPeerId: 'peer-player', hostPeerId: 'peer-host', localSeatId: 'seat-player', hostSeatId: 'seat-host', protocolVersion: 2, inviteToken: 'QA_CREDENTIAL_NEVER_EXPORT', relayUrl: 'ws://127.0.0.1:1/blocked', lastSeq: 0, createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' };
      await repo.saveRoom(room);
      for (const [index, audience, message] of [[1, { kind: 'room' }, '雨夜抵达旅馆，调查开始。'], [2, { kind: 'host' }, 'QA_KEEPER_SECRET_DO_NOT_LEAK'], [3, { kind: 'seats', seatIds: ['seat-other'] }, 'QA_OTHER_SEAT_SECRET_DO_NOT_LEAK'], [4, { kind: 'seats', seatIds: ['seat-player'] }, '只对我的调查员公开的便笺。']]) {
        await repo.saveEventViewV2({ view: 'full', event: { protocolVersion: 2, roomId: room.id, eventId: `00000000-0000-4000-8000-${String(index).padStart(12,'0')}`, sequence: index, occurredAt: room.createdAt, sender: { seatId: 'seat-host', role: 'host', displayName: 'KP', extensions: {} }, audience, type: 'chat.message', payload: { message, format: 'plain' } } });
      }
    });
    await page.reload();
    await openRecord(page);
    assert.ok(!(await page.locator('body').innerText()).includes('QA_KEEPER_SECRET'));
    const directHtml = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出 HTML', exact: true }).click();
    const direct = await directHtml;
    await direct.saveAs(path.join(output, 'room-record.html'));
    const html = fs.readFileSync(path.join(output, 'room-record.html'), 'utf8');
    assert.ok(html.includes('雨夜抵达旅馆'));
    assert.ok(html.includes('只对我的调查员公开'));
    assert.ok(!/QA_KEEPER_SECRET|QA_OTHER_SEAT_SECRET|QA_CREDENTIAL/.test(html));
    checks.push('record-tab-direct-html-download-and-seat-privacy');
    const second = await context.newPage();
    await second.goto(origin);
    await openRecord(second);
    await Promise.all([page.getByRole('button', { name: '归档到本机', exact: true }).click(), second.getByRole('button', { name: '归档到本机', exact: true }).click()]);
    await page.getByText('已归档到本机，可在大厅反复阅读和下载。', { exact: true }).waitFor();
    await second.getByText('已归档到本机，可在大厅反复阅读和下载。', { exact: true }).waitFor();
    await page.getByRole('button', { name: '去大厅查看归档' }).click();
    assert.equal(await page.getByRole('button', { name: '阅读归档', exact: true }).count(), 2);
    checks.push('two-real-tabs-concurrent-archive-no-index-loss');
    await page.getByRole('button', { name: '阅读归档', exact: true }).first().click();
    const frame = page.frameLocator('iframe[title="归档记录正文"]');
    await frame.getByText('雨夜抵达旅馆，调查开始。', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, 'archive-reader.png') });
    await context.close();
    context = await launch();
    page = context.pages()[0];
    let forbiddenRequests = 0;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { forbiddenRequests++; return route.abort(); }
      return route.continue();
    });
    await page.goto(origin);
    await page.getByRole('button', { name: '阅读归档', exact: true }).first().click();
    await page.frameLocator('iframe').getByText('只对我的调查员公开的便笺。', { exact: true }).waitFor();
    assert.equal(await page.frameLocator('iframe').getByText(/QA_KEEPER_SECRET|QA_OTHER_SEAT_SECRET/).count(), 0);
    const pendingDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载 Markdown', exact: true }).click();
    await (await pendingDownload).saveAs(path.join(output, 'archived-record.md'));
    const markdown = fs.readFileSync(path.join(output, 'archived-record.md'), 'utf8');
    assert.ok(markdown.includes('雨夜抵达旅馆'));
    assert.ok(!/QA_KEEPER_SECRET|QA_OTHER_SEAT_SECRET|QA_CREDENTIAL/.test(markdown));
    assert.equal(forbiddenRequests, 0);
    checks.push('persistent-browser-restart-reopen-with-no-room-or-account-network');
    checks.push('archive-markdown-download-preserves-seat-privacy');
    const offlinePage = await context.newPage();
    await context.setOffline(true);
    await offlinePage.goto(pathToFileURL(path.join(output, 'room-record.html')).href);
    await offlinePage.getByText('雨夜抵达旅馆，调查开始。', { exact: true }).waitFor();
    await offlinePage.getByText('只对我的调查员公开的便笺。', { exact: true }).waitFor();
    checks.push('downloaded-html-opens-as-local-file-with-browser-offline');
    fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify({ ok: true, origin, browser: 'Edge headless', viewport: '1440x1000', checks, limitations: ['App shell was served locally; this does not prove service-worker offline cold start.', 'Synthetic persisted room and event fixture; no public relay or human acceptance claimed.'] }, null, 2));
    console.log(JSON.stringify({ ok: true, checks }));
  } finally { await context.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
