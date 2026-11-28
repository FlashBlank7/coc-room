const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const origin = process.env.COC_QA_ORIGIN || 'http://127.0.0.1:19803';
const relay = process.env.COC_QA_RELAY || 'http://127.0.0.1:8787';
const checks = [];
const errors = [];
const observedPixels = {};
const pages = [];
const startedAt = new Date().toISOString();
const by = (p, name) => p.getByRole('button', { name, exact: true });
const mark = s => {
    checks.push(s);
    console.log(s);
};
async function noDialog(p) {
    await p.getByRole('dialog').waitFor({ state: 'hidden' });
}
async function escape(p) {
    await p.keyboard.press('Escape');
    await noDialog(p);
}
async function imagePixels(page, alt, rgb) {
    const img = page.getByRole('img', { name: alt, exact: true });
    await img.waitFor();
    await img.evaluate(el => el.decode());
    const pixel = await img.evaluate(el => {
        const c = document.createElement('canvas');
        c.width = el.naturalWidth;
        c.height = el.naturalHeight;
        const x = c.getContext('2d');
        x.drawImage(el, 0, 0);
        return Array.from(x.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data);
    });
    assert.equal(pixel[3], 255);
    for (let i = 0; i < 3; i++)
        assert.ok(Math.abs(pixel[i] - rgb[i]) <= 3, 'Image center RGB should match controlled fixture after WebP normalization');
    if (observedPixels[alt])
        assert.deepEqual(pixel, observedPixels[alt]);
    else
        observedPixels[alt] = pixel;
    return pixel;
}
async function fixture(page, name, rgb, width, height) {
    const data = await page.evaluate(({ rgb, width, height }) => {
        const c = document.createElement('canvas');
        c.width = width;
        c.height = height;
        const x = c.getContext('2d');
        x.fillStyle = 'rgb(' + rgb.join(',') + ')';
        x.fillRect(0, 0, width, height);
        x.strokeStyle = '#ffffff';
        x.lineWidth = 8;
        x.strokeRect(10, 10, width - 20, height - 20);
        return c.toDataURL('image/png').split(',')[1];
    }, { rgb, width, height });
    const f = path.join(__dirname, name);
    fs.writeFileSync(f, Buffer.from(data, 'base64'));
    return f;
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
async function main() {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        async function client(name) {
            const ctx = await browser.newContext({ viewport: { width: 1450, height: 1040 } });
            const p = await ctx.newPage();
            p.setDefaultTimeout(15000);
            pages.push({ name, p });
            p.on('pageerror', e => errors.push({ client: name, type: 'pageerror', message: e.message }));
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
        const owner = await client('qq');
        const portraitRgb = [240, 184, 24];
        const portraitFile = await fixture(owner, 'fixture-portrait.png', portraitRgb, 320, 480);
        await owner.evaluate(async (bytes) => {
            const { getRepository } = await import('/src/data/repository.ts');
            const { importManagedAssetBytes } = await import('/src/lib/asset-store.ts');
            const { deriveCoc7Stats } = await import('/src/lib/character-derivation.ts');
            const imported = await importManagedAssetBytes('image', new Uint8Array(bytes), 'image/png');
            const now = new Date().toISOString();
            const characteristics = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 };
            const card = { schemaVersion: 1, id: crypto.randomUUID(), ownerPeerId: 'qa-synthetic-owner', name: 'QA 合成调查员', playerName: 'qq', occupation: '记者', age: 25, residence: '', birthplace: '', characteristics, derived: deriveCoc7Stats({ characteristics, age: 25, skills: [] }), skills: [], status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false }, inventory: [], background: { personalDescription: '仅用于席位媒体验收的合成角色', ideologyAndBeliefs: '', significantPeople: '', meaningfulLocations: '', treasuredPossessions: '', traits: '', injuriesAndScars: '', phobiasAndManias: '', arcaneTomesSpellsAndArtifacts: '', encountersWithStrangeEntities: '' }, notes: '', updatedAt: now, extensions: {} };
            await (await getRepository()).savePersonalCharacterV2({ characterId: card.id, revision: 1, character: card, avatarAssetId: imported.asset.assetId, privateNotes: '', createdAt: now, updatedAt: now });
        }, Array.from(fs.readFileSync(portraitFile)));
        await owner.getByRole('button', { name: /创建房间/ }).click();
        await owner.getByLabel('你的称呼').fill('qq');
        await owner.getByLabel('房间名').fill('席位交互验收');
        await by(owner, '创建房间并进入').click();
        const own = owner.locator('#room-own-table-seat');
        await own.waitFor();
        assert.match(await own.getAttribute('aria-label'), /qq.*真人.*待选分工.*我的座位/);
        await noDialog(owner);
        assert.equal(await owner.getByLabel('在桌调查员', { exact: true }).count(), 0);
        assert.equal(await owner.getByRole('list', { name: '桌上座位', exact: true }).count(), 1);
        assert.equal(await owner.getByLabel('邀请朋友入桌', { exact: true }).count(), 0);
        assert.equal(await by(owner, '我来当 KP').count(), 0);
        mark('Fresh qq enters unassigned with one clickable top seat strip; default stage has no duplicate roster or inline management.');
        await own.click();
        const d = owner.getByRole('dialog', { name: 'qq', exact: true });
        await d.waitFor();
        await d.getByText('你已经入座，选择本团分工', { exact: true }).waitFor();
        assert.equal(await d.getByRole('button', { name: '我来当 KP', exact: true }).count(), 1);
        assert.equal(await owner.evaluate(() => Boolean(document.activeElement?.closest('dialog[open]'))), true);
        for (let i = 0; i < 8; i++)
            await owner.keyboard.press('Tab');
        assert.equal(await owner.evaluate(() => Boolean(document.activeElement?.closest('dialog'))), true);
        await owner.screenshot({ path: path.join(__dirname, '01-desktop-own-role-dialog.png') });
        await escape(owner);
        assert.equal(await own.evaluate(el => el === document.activeElement), true);
        mark('Own qq seat opens focused modal with both role choices; Tab stays within it, Escape closes and restores trigger focus.');
        await own.click();
        await by(d, '我来当调查员').click();
        await owner.waitForFunction(() => document.querySelector('#room-own-table-seat')?.getAttribute('aria-label')?.includes('调查员'));
        await escape(owner);
        mark('qq chooses investigator; seat strip reflects role.');
        async function menu(p, label) {
            const m = p.getByLabel('房间菜单', { exact: true });
            await m.click();
            await by(p, label).click();
        }
        await menu(owner, '邀请朋友');
        const inviteDialog = owner.getByRole('dialog', { name: '邀请朋友', exact: true });
        await inviteDialog.waitFor();
        await inviteDialog.getByLabel('要邀请的朋友称呼').fill('qaq');
        await by(inviteDialog, '生成专属邀请').click();
        const inviteBox = inviteDialog.getByLabel('朋友邀请内容');
        await inviteBox.waitFor();
        const invite = await inviteBox.textContent();
        assert.ok(invite.includes('coc-room:'));
        await escape(owner);
        mark('Room menu opens dedicated invitation dialog; generated a real local-relay invitation for qaq.');
        const friend = await client('qaq');
        await friend.getByRole('button', { name: /加入房间/ }).click();
        await friend.getByLabel('你的称呼').fill('qaq');
        await friend.getByLabel('房间邀请', { exact: true }).fill(invite);
        await by(friend, '加入调查').click();
        const friendOwn = friend.locator('#room-own-table-seat');
        await friendOwn.waitFor();
        assert.match(await friendOwn.getAttribute('aria-label'), /qaq.*待选分工.*我的座位/);
        assert.equal(await friend.getByRole('dialog').count(), 0);
        await friendOwn.click();
        const fd = friend.getByRole('dialog', { name: 'qaq', exact: true });
        await fd.getByText('你已经入座，选择本团分工', { exact: true }).waitFor();
        await by(fd, '我来当 KP').click();
        await friend.waitForFunction(() => document.querySelector('#room-own-table-seat')?.getAttribute('aria-label')?.includes('KP'));
        await escape(friend);
        const ownerStrip = owner.getByRole('list', { name: '桌上座位', exact: true });
        await ownerStrip.getByRole('button', { name: /qaq.*真人.*KP/ }).waitFor();
        assert.equal(await ownerStrip.locator('li').count(), 2);
        mark('Second isolated browser qaq joins unassigned, selects KP, and synchronizes role to qq without creating another roster.');
        const avatarRgb = [215, 37, 117], coverRgb = [20, 170, 210];
        const avatarFile = await fixture(owner, 'fixture-avatar.png', avatarRgb, 128, 128);
        const coverFile = await fixture(owner, 'fixture-cover.png', coverRgb, 640, 240);
        await own.click();
        const appearance = owner.getByRole('dialog', { name: 'qq', exact: true });
        await appearance.getByText('席位外观', { exact: true }).click();
        await appearance.getByLabel('上传玩家头像', { exact: true }).setInputFiles(avatarFile);
        await imagePixels(owner, 'qq的头像', avatarRgb);
        await appearance.getByLabel('上传席位封面', { exact: true }).setInputFiles(coverFile);
        await imagePixels(owner, 'qq的封面', coverRgb);
        await owner.screenshot({ path: path.join(__dirname, '04-desktop-appearance-dialog.png') });
        await escape(owner);
        await imagePixels(friend, 'qq的头像', avatarRgb);
        await imagePixels(friend, 'qq的封面', coverRgb);
        await friend.context().setOffline(true);
        await imagePixels(friend, 'qq的头像', avatarRgb);
        await imagePixels(friend, 'qq的封面', coverRgb);
        await friend.context().setOffline(false);
        await friend.reload();
        await friend.waitForFunction(() => document.querySelector('#room-own-table-seat') || Array.from(document.querySelectorAll('button')).some(b => b.textContent === '继续调查'));
        if (!await friendOwn.isVisible())
            await by(friend, '继续调查').click();
        await friendOwn.waitFor();
        await imagePixels(friend, 'qq的头像', avatarRgb);
        await imagePixels(friend, 'qq的封面', coverRgb);
        await friendOwn.click();
        const peerAppearance = friend.getByRole('dialog', { name: 'qaq', exact: true });
        await peerAppearance.getByText('席位外观', { exact: true }).click();
        const peerCoverRgb = [55, 110, 220];
        const peerCoverFile = await fixture(friend, 'fixture-peer-cover.png', peerCoverRgb, 640, 240);
        await peerAppearance.getByLabel('上传席位封面', { exact: true }).setInputFiles(peerCoverFile);
        await imagePixels(friend, 'qaq的封面', peerCoverRgb);
        await escape(friend);
        await imagePixels(owner, 'qaq的封面', peerCoverRgb);
        mark('Joining peer uploads its own controlled cover via file UI; host renders identical normalized center pixel.');
        await owner.screenshot({ path: path.join(__dirname, '05-desktop-seat-gallery.png') });
        mark('Two controlled PNGs uploaded through own-seat appearance file UI; matching normalized center pixels render across isolated contexts, remain visible during browser offline, and survive second-peer reload/rejoin.');
        await own.click();
        const cardDialog = owner.getByRole('dialog', { name: 'qq', exact: true });
        await cardDialog.getByText('席位外观', { exact: true }).click();
        await by(cardDialog, '移除玩家头像').click();
        await owner.getByRole('img', { name: 'qq的头像', exact: true }).waitFor({ state: 'hidden' });
        await by(cardDialog, '移除席位封面').click();
        await owner.getByRole('img', { name: 'qq的封面', exact: true }).waitFor({ state: 'hidden' });
        await cardDialog.getByLabel('qq的角色库', { exact: true }).selectOption({ label: 'QA 合成调查员 · 记者' });
        await by(cardDialog, '放到座位').click();
        await imagePixels(owner, 'qq的角色立绘', portraitRgb);
        await escape(owner);
        await imagePixels(friend, 'qq的角色立绘', portraitRgb);
        await friend.reload();
        await friend.waitForFunction(() => document.querySelector('#room-own-table-seat') || Array.from(document.querySelectorAll('button')).some(b => b.textContent === '继续调查'));
        if (!await friendOwn.isVisible())
            await by(friend, '继续调查').click();
        await friendOwn.waitFor();
        await imagePixels(friend, 'qq的角色立绘', portraitRgb);
        mark('Custom avatar/cover removed through appearance UI; seeded synthetic card selected through seat library UI shows its yellow portrait across peers and after reload/rejoin.');
        await ownerStrip.getByRole('button', { name: /qaq.*真人.*KP/ }).click();
        const other = owner.getByRole('dialog', { name: 'qaq', exact: true });
        await other.getByText('分工由这位朋友自己选择。', { exact: true }).waitFor();
        assert.equal(await by(other, '我来当 KP').count(), 0);
        assert.equal(await other.getByLabel('上传玩家头像', { exact: true }).count(), 0);
        assert.equal(await other.getByLabel('上传席位封面', { exact: true }).count(), 0);
        await escape(owner);
        mark('Other human seat opens its own context and preserves that player\'s role ownership.');
        await by(owner, '添加座位').click();
        await ownerStrip.getByRole('button', { name: /座位 3.*空位/ }).waitFor();
        await ownerStrip.getByRole('button', { name: /座位 3.*空位/ }).click();
        await by(owner.getByRole('dialog'), '设为 AI KP').click();
        await ownerStrip.getByRole('button', { name: /AI KP.*AI.*KP/ }).waitFor();
        await escape(owner);
        await friend.getByRole('list', { name: '桌上座位', exact: true }).getByRole('button', { name: /AI KP.*AI.*KP/ }).waitFor();
        await ownerStrip.getByRole('button', { name: /AI KP.*AI.*KP/ }).click();
        await by(owner.getByRole('dialog'), '移除 AI').click();
        await escape(owner);
        await ownerStrip.getByRole('button', { name: /空位/ }).last().click();
        await by(owner.getByRole('dialog'), '设为 AI 调查员').click();
        await ownerStrip.getByRole('button', { name: /AI 调查员.*AI.*调查员/ }).waitFor();
        await escape(owner);
        await friend.getByRole('list', { name: '桌上座位', exact: true }).getByRole('button', { name: /AI 调查员.*AI.*调查员/ }).waitFor();
        assert.equal(await ownerStrip.locator('li').count(), 3);
        mark('Creator investigator manages empty seat, adds AI KP, removes it, adds AI investigator; second browser sees both assignments. No module/model selected.');
        for (const label of ['本桌模组', '检定演出设置']) {
            await menu(owner, label);
            await owner.getByRole('dialog', { name: label, exact: true }).waitFor();
            await escape(owner);
        }
        mark('Module and check presentation settings are dedicated room-menu dialogs and close with Escape.');
        await by(friend, '画布').click();
        await friend.getByText('地点素材', { exact: true }).first().waitFor();
        await by(friend, '现场').click();
        await by(friend, '打开 KP 导演台').click();
        await friend.getByText('入场与调查', { exact: true }).first().waitFor();
        await friend.keyboard.press('Escape');
        await by(friend, '现场').click();
        mark('KP reaches canvas/location materials from room tabs and entry/investigation tools from the director console.');
        await checkDiceDock(friend, 'qaq desktop');
        await owner.screenshot({ path: path.join(__dirname, '02-desktop-clean-stage.png') });
        await friend.setViewportSize({ width: 390, height: 844 });
        await checkDiceDock(friend, 'qaq mobile');
        const mobileStrip = friend.getByRole('list', { name: '桌上座位', exact: true });
        const stripBounds = await mobileStrip.boundingBox();
        const mobileMetrics = await mobileStrip.evaluate(el => ({ height: el.getBoundingClientRect().height, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
        assert.ok(stripBounds.height < 160);
        assert.ok(mobileMetrics.scrollWidth > mobileMetrics.clientWidth);
        const composer = await friend.locator('textarea:visible').first().boundingBox();
        assert.ok(composer && composer.height >= 40 && composer.y + composer.height <= 844);
        await friend.screenshot({ path: path.join(__dirname, '06-mobile-clean-gallery.png') });
        await friendOwn.click();
        const mobileDialog = friend.getByRole('dialog', { name: 'qaq', exact: true });
        await mobileDialog.waitFor();
        const bounds = await mobileDialog.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 391);
        assert.equal(await friend.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        await friend.screenshot({ path: path.join(__dirname, '03-mobile-own-seat-dialog.png') });
        await escape(friend);
        assert.equal(await friend.getByLabel('在桌调查员', { exact: true }).count(), 0);
        mark('Mobile 390×844 role dialog fits viewport without horizontal overflow; Escape restores clean stage.');
        assert.deepEqual(errors, []);
        fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify({ status: 'passed', startedAt, finishedAt: new Date().toISOString(), origin, relay, viewportDesktop: { width: 1450, height: 1040 }, viewportMobile: { width: 390, height: 844 }, mobileMetrics, diceLayouts, observedPixels, checks, errors, limits: ['Two isolated browser contexts on one machine, local relay only; no cross-machine or public deployment claim.', 'No live model calls; AI seat setup only.'] }, null, 2));
    }
    catch (e) {
        for (const { name, p } of pages) {
            await p.evaluate(() => {
                for (const el of document.querySelectorAll('[aria-label="朋友邀请内容"]'))
                    el.textContent = '[invitation redacted]';
            }).catch(() => {
            });
            await p.screenshot({ path: path.join(__dirname, `failure-${name}.png`) }).catch(() => {
            });
            fs.writeFileSync(path.join(__dirname, `failure-${name}.txt`), (await p.locator('body').innerText().catch(() => '')));
        }
        fs.writeFileSync(path.join(__dirname, 'failure.json'), JSON.stringify({ startedAt, time: new Date().toISOString(), checks, errors, error: String(e) }, null, 2));
        throw e;
    }
    finally {
        await browser.close();
    }
}
main().catch(e => {
    console.error(String(e).replace(/coc-room:v2:[\w-]+/g, '[invite]'));
    process.exitCode = 1;
});
