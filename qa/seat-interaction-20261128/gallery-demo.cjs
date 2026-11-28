const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const origin = 'http://127.0.0.1:19803', relay = 'http://127.0.0.1:8787';
const by = (p, name) => p.getByRole('button', { name, exact: true });
const errors = [];
const checks = [];
const samples = {};
const mark = x => {
    checks.push(x);
    console.log(x);
};
async function close(p) {
    await p.keyboard.press('Escape');
    await p.getByRole('dialog').waitFor({ state: 'hidden' });
}
async function sample(p, name) {
    const img = p.getByRole('img', { name, exact: true });
    await img.waitFor();
    await img.evaluate(e => e.decode());
    const pixels = await img.evaluate(e => {
        const c = document.createElement('canvas');
        c.width = 3;
        c.height = 3;
        const g = c.getContext('2d');
        g.drawImage(e, 0, 0, 3, 3);
        return Array.from(g.getImageData(0, 0, 3, 3).data);
    });
    if (samples[name])
        assert.deepEqual(samples[name], pixels);
    else
        samples[name] = pixels;
    assert.ok(new Set(pixels).size > 5);
}
const diceLayouts = [];
async function checkDiceDock(p, label) {
    await p.waitForFunction(() => {
        const d = document.querySelector('[aria-label="KP 浮动骰子"]'), n = document.querySelector('nav[aria-label="现场视图"]');
        return d && n && d.getBoundingClientRect().top >= n.getBoundingClientRect().bottom - .5;
    });
    const bounds = await p.evaluate(() => {
        const d = document.querySelector('[aria-label="KP 浮动骰子"]').getBoundingClientRect(), n = document.querySelector('nav[aria-label="现场视图"]').getBoundingClientRect();
        return { width: innerWidth, dice: { x: d.x, y: d.y, width: d.width, height: d.height }, tabsBottom: n.bottom };
    });
    assert.ok(bounds.dice.y >= bounds.tabsBottom - .5);
    diceLayouts.push({ label, ...bounds });
}
(async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        async function client() {
            const ctx = await browser.newContext({ viewport: { width: 1450, height: 1040 } });
            const p = await ctx.newPage();
            p.setDefaultTimeout(15000);
            p.on('pageerror', e => errors.push(e.message));
            await p.routeWebSocket(origin.replace(/^http/, 'ws') + '/**', () => {
            });
            await p.route('**/v1/rooms', async (route) => {
                const r = await route.fetch({ url: relay + '/v1/rooms' });
                await route.fulfill({ response: r });
            });
            await p.goto(origin);
            await p.getByRole('heading', { name: '进入房间', exact: true }).waitFor();
            return p;
        }
        const host = await client();
        await host.getByRole('button', { name: /创建房间/ }).click();
        await host.getByLabel('你的称呼').fill('林若岚');
        await host.getByLabel('房间名').fill('雨夜茶会');
        await by(host, '创建房间并进入').click();
        await host.locator('#room-own-table-seat').click();
        await by(host.getByRole('dialog'), '我来当调查员').click();
        await close(host);
        await host.getByLabel('房间菜单', { exact: true }).click();
        await by(host, '邀请朋友').click();
        await host.getByLabel('要邀请的朋友称呼').fill('宋知秋');
        await by(host, '生成专属邀请').click();
        await host.getByLabel('朋友邀请内容').waitFor();
        const invitation = await host.getByLabel('朋友邀请内容').textContent();
        await close(host);
        const peer = await client();
        await peer.getByRole('button', { name: /加入房间/ }).click();
        await peer.getByLabel('你的称呼').fill('宋知秋');
        await peer.getByLabel('房间邀请', { exact: true }).fill(invitation);
        await by(peer, '加入调查').click();
        await peer.locator('#room-own-table-seat').click();
        await by(peer.getByRole('dialog'), '我来当 KP').click();
        await close(peer);
        for (const [p, name, file] of [[host, '林若岚', 'anime.webp'], [peer, '宋知秋', 'watercolor.webp']]) {
            await p.locator('#room-own-table-seat').click();
            const dialog = p.getByRole('dialog', { name, exact: true });
            await dialog.getByText('席位外观', { exact: true }).click();
            const asset = path.resolve(__dirname, '../../apps/desktop/public/portrait-styles', file);
            await dialog.getByLabel('上传玩家头像', { exact: true }).setInputFiles(asset);
            await sample(p, name + '的头像');
            await dialog.getByLabel('上传席位封面', { exact: true }).setInputFiles(asset);
            await sample(p, name + '的封面');
            await close(p);
        }
        for (const p of [host, peer])
            for (const name of ['林若岚', '宋知秋'])
                for (const kind of ['头像', '封面'])
                    await sample(p, name + '的' + kind);
        mark('Two real browser contexts independently upload repo-owned illustrated cover/avatar through file UI; all four rendered image samples match across peers.');
        await checkDiceDock(peer, '宋知秋 desktop');
        await host.screenshot({ path: path.join(__dirname, '07-illustrated-desktop-gallery.png') });
        await host.getByRole('list', { name: '桌上座位' }).screenshot({ path: path.join(__dirname, '10-seat-portraits.png') });
        await peer.locator('#room-own-table-seat').click();
        await peer.getByRole('dialog', { name: '宋知秋', exact: true }).getByText('席位外观', { exact: true }).click();
        await peer.screenshot({ path: path.join(__dirname, '08-illustrated-appearance-dialog.png') });
        await close(peer);
        await peer.setViewportSize({ width: 390, height: 844 });
        assert.equal(await peer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const composer = await peer.locator('textarea:visible').first().boundingBox();
        assert.ok(composer && composer.y + composer.height <= 844);
        await checkDiceDock(peer, '宋知秋 mobile');
        await peer.screenshot({ path: path.join(__dirname, '09-illustrated-mobile-gallery.png') });
        await host.locator('#room-own-table-seat').click();
        await by(host.getByRole('dialog'), '我来当 KP').click();
        await close(host);
        await checkDiceDock(host, '林若岚 desktop');
        await host.setViewportSize({ width: 390, height: 844 });
        await checkDiceDock(host, '林若岚 mobile');
        mark('Both peers in KP role dock dice at or below tab-bar bottom at desktop and mobile widths.');
        assert.deepEqual(errors, []);
        fs.writeFileSync(path.join(__dirname, 'demo-results.json'), JSON.stringify({ status: 'passed', time: new Date().toISOString(), origin, relay, checks, errors, diceLayouts, sources: ['apps/desktop/public/portrait-styles/anime.webp', 'apps/desktop/public/portrait-styles/watercolor.webp'], scope: 'Two authorized repo preview artworks shown as QA illustrations; no new generation, no user photos, no live models. Browser contexts isolated, local relay only.', sampleValues: samples }, null, 2));
    }
    finally {
        await browser.close();
    }
})().catch(e => {
    console.error(String(e).replace(/coc-room:v2:[\w-]+/g, '[invite]'));
    process.exitCode = 1;
});
