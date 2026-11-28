// Real browsers + real relay/WebRTC; no model calls or session/event mutations.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'F:/CodexData/tmp/job-browser/node_modules/playwright');
const origin = process.env.COC_QA_ORIGIN || 'http://127.0.0.1:19803';
const relay = process.env.COC_QA_RELAY || 'http://127.0.0.1:8787';
const packPath = process.env.COC_QA_MODULE || path.resolve(__dirname, '../module-parse-dead-boarder-20261127/run-2026-11-27T02-07-35-844Z/draft.cocmod.json');
const checks = [];
const errors = [];
const by = (page, name) => page.getByRole('button', { name, exact: true });
const mark = label => { checks.push(label); console.log(label); };
const output = name => path.join(__dirname, name);
async function expandSeats(page) {
  await page.getByLabel('桌上座位与分工').waitFor();
  if (await by(page, '管理座位').isVisible()) await by(page, '管理座位').click();
}
async function run() {
  assert.match(fs.realpathSync(require('node:os').tmpdir()), /^F:/i);
  const pack = JSON.parse(fs.readFileSync(packPath, 'utf8'));
  assert.equal(pack.metadata.title, '死去的房客');
  const scene = pack.scenes[0];
  const privateText = scene.keeperNotes || scene.synopsis || scene.description;
  assert(privateText && privateText.length > 20, 'Need an actual private scene passage');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const pages = [];
  let modelRequests = 0;
  try {
    async function client(storageState) {
      const context = await browser.newContext({ viewport: { width: 1500, height: 1180 }, ...(storageState ? { storageState } : {}) });
      await context.addInitScript(() => {
        window.__keeperWire = [];
        const transfers = new Map();
        const observe = channel => {
          const record = (direction, data) => {
            if (typeof data !== 'string') return;
            try {
              let value = JSON.parse(data);
              let bytes = new TextEncoder().encode(data).length;
              let frames = 1;
              if (value.kind === 'transport.fragment') {
                const key = direction + ':' + value.transferId;
                const transfer = transfers.get(key) || { chunks: new Map(), count: value.chunkCount, bytes: value.messageBytes };
                transfer.chunks.set(value.chunkIndex, Uint8Array.from(atob(value.data), char => char.charCodeAt(0)));
                transfers.set(key, transfer);
                if (transfer.chunks.size !== transfer.count) return;
                const joined = new Uint8Array(transfer.bytes); let offset = 0;
                for (let index = 0; index < transfer.count; index++) { const chunk = transfer.chunks.get(index); joined.set(chunk, offset); offset += chunk.length; }
                value = JSON.parse(new TextDecoder().decode(joined)); bytes = transfer.bytes; frames = transfer.count; transfers.delete(key);
              }
              if (value.kind?.startsWith('v2.keeper.module')) window.__keeperWire.push({ direction, kind: value.kind, bytes, frames, ok: value.ok, module: value.module ? { moduleId: value.module.package.moduleId, revision: value.module.package.revision, scenes: value.module.package.scenes.length } : undefined });
            } catch {}
          };
          channel.addEventListener('message', event => record('received', event.data));
          const send = channel.send.bind(channel);
          channel.send = data => { record('sent', data); return send(data); };
        };
        const Native = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends Native {
          constructor(...args) { super(...args); this.addEventListener('datachannel', event => observe(event.channel)); }
          createDataChannel(...args) { const channel = super.createDataChannel(...args); observe(channel); return channel; }
        };
      });
      const page = await context.newPage(); pages.push(page);
      page.setDefaultTimeout(25000);
      page.on('pageerror', error => errors.push(error.message));
      await page.routeWebSocket(origin.replace(/^http/, 'ws') + '/**', () => {});
      await page.route(/\/(?:keeper-turn|investigator-turn|npc-scene-reply|character-draft)(?:\?|$)/, route => { modelRequests++; return route.abort(); });
      await page.goto(origin);
      await page.getByRole('heading', { name: '进入房间', exact: true }).waitFor();
      return page;
    }
    const owner = await client();
    await by(owner, 'KP 备团').click();
    await owner.getByLabel('导入模组包文件', { exact: true }).setInputFiles(packPath);
    await owner.getByRole('button', { name: /用这份模组开新团：.*房客/ }).first().click();
    await owner.route('**/v1/rooms', route => route.abort('connectionrefused'));
    await owner.getByLabel('你的称呼').fill('调查员创建者');
    await by(owner, '创建房间并进入').click();
    await by(owner, '我来当调查员').click();
    await owner.getByRole('heading', { name: '我的分工：调查员', exact: true }).waitFor();
    assert.match(await owner.getByLabel('本桌模组', { exact: true }).locator('option:checked').innerText(), /死去的房客/);
    await by(owner, '用于本桌').click();
    await owner.getByLabel('选择本桌模组').getByText(/当前：死去的房客/).waitFor();
    assert.equal(await by(owner, 'KP 备团').count(), 0);
    assert(!(await owner.locator('body').innerText()).includes(privateText));
    mark('Owner selected the pending real Dead Boarder package while playing investigator; private scene passage absent');
    await owner.unroute('**/v1/rooms');
    await owner.route('**/v1/rooms', async route => { const response = await route.fetch({ url: relay + '/v1/rooms' }); await route.fulfill({ response }); });
    await by(owner, '启用联机，邀请朋友').click();
    await by(owner, '邀请朋友').waitFor();
    await by(owner, '邀请朋友').click();
    await owner.getByLabel('要邀请的朋友称呼').fill('远程真人 KP');
    await by(owner, '生成专属邀请').click();
    const invitation = await owner.getByLabel('朋友邀请内容').textContent();
    const friend = await client();
    await friend.getByRole('button', { name: /加入房间/ }).click();
    await friend.getByLabel('你的称呼').fill('远程真人 KP');
    await friend.getByLabel('房间邀请', { exact: true }).fill(invitation);
    await by(friend, '加入调查').click();
    await friend.getByRole('heading', { name: '你已经入座，选择本团分工', exact: true }).waitFor();
    await friend.getByText('连接详情', { exact: true }).click();
    await friend.getByLabel('房间连接详情').getByText('WebRTC 直连', { exact: true }).waitFor();
    await friend.getByText('连接详情', { exact: true }).click();
    mark('Fresh friend context joined unassigned and established an actual WebRTC direct path');
    await by(friend, '我来当 KP').click();
    await friend.getByRole('heading', { name: '我的分工：KP', exact: true }).waitFor();
    await by(friend, '打开 KP 导演台').click();
    const workbench = friend.getByLabel('推进当前场景', { exact: true });
    await workbench.waitFor();
    await workbench.getByRole('button', { name: '模组场景：' + scene.name, exact: true }).click();
    await workbench.getByText(privateText, { exact: true }).waitFor();
    const wire = await friend.evaluate(() => window.__keeperWire);
    const received = wire.find(item => item.direction === 'received' && item.kind === 'v2.keeper.module.result' && item.ok && item.module?.moduleId === pack.moduleId && item.module?.revision === pack.revision);
    assert(received, 'No measured real module result through RTCDataChannel');
    assert.equal(received.module.scenes, pack.scenes.length);
    const persistedModules = await friend.evaluate(async () => { const databases = await indexedDB.databases(); const result = []; for (const { name } of databases) { const db = await new Promise((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = reject; }); if (db.objectStoreNames.contains('modules')) { result.push(...await new Promise((resolve, reject) => { const request = db.transaction('modules').objectStore('modules').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = reject; })); } db.close(); } return result.map(item => item.value?.package?.moduleId || item.moduleId || item.package?.moduleId); });
    assert(!persistedModules.includes(pack.moduleId), 'Remote secret material must not be saved into the personal module library');
    mark('Remote human KP received the exact module revision over RTCDataChannel and rendered its real private workbench without persisting the module locally');
    const publicOpening = '远程真人 KP 验收：门厅亮着一盏灯，大家已经聚在楼梯口。';
    await workbench.getByLabel('玩家可见的开场描述', { exact: true }).fill(publicOpening);
    await by(friend, '向所有人呈现这个场景').click();
    await by(friend, '关闭工具').click();
    await owner.locator('p:visible').filter({ hasText: publicOpening }).first().waitFor();
    assert((await owner.locator('body').innerText()).includes(scene.name));
    assert(!(await owner.locator('body').innerText()).includes(privateText));
    assert.equal(await owner.getByLabel('推进当前场景', { exact: true }).count(), 0);
    await expandSeats(owner);
    await owner.getByRole('heading', { name: '我的分工：调查员', exact: true }).waitFor();
    await by(owner, '收起座位').click();
    if (await owner.getByLabel('要邀请的朋友称呼').isVisible()) await by(owner, '邀请朋友').click();
    await owner.screenshot({ path: output('remote-keeper-owner-public-scene.png'), mask: [owner.getByLabel('朋友邀请内容')] });
    await by(friend, '打开 KP 导演台').click();
    await workbench.getByText(privateText, { exact: true }).scrollIntoViewIfNeeded();
    await friend.screenshot({ path: output('remote-keeper-private-workbench.png') });
    mark('Remote KP confirmed a real scene publication; creator investigator received its visible effect without the private workbench/passage');
    assert.equal(modelRequests, 0);
    assert.deepEqual(errors, []);
    fs.writeFileSync(output('remote-keeper-module.json'), JSON.stringify({ completedAt: new Date().toISOString(), origin, relay, module: { path: packPath, bytes: fs.statSync(packPath).size, title: pack.metadata.title, moduleId: pack.moduleId, revision: pack.revision, scenes: pack.scenes.length }, contexts: 2, privatePassageSha256: crypto.createHash('sha256').update(privateText).digest('hex'), rtcModuleTransfer: received, remotePersistedModuleCount: persistedModules.length, checks, modelRequests, pageErrors: errors, limits: ['Two isolated browser contexts on the same Windows computer', 'Real local relay and direct WebRTC; cross-machine and public internet paths not checked', 'No real AI provider calls', 'Screenshots include actual private module material for local QA only'] }, null, 2));
  } catch (error) {
    fs.writeFileSync(output('remote-keeper-module-failure.json'), JSON.stringify({ failedAt: new Date().toISOString(), checks, error: error.message, pageErrors: errors, rtcObservations: await Promise.all(pages.map(page => page.evaluate(() => window.__keeperWire).catch(() => []))) }, null, 2));
    for (let index = 0; index < pages.length; index++) await pages[index].screenshot({ path: output('remote-keeper-failure-' + index + '.png'), mask: [pages[index].getByLabel('朋友邀请内容')] }).catch(() => {});
    throw error;
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });
