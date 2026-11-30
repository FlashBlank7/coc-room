import assert from 'node:assert/strict';

// Fresh browser contexts and public UI actions are intentional. The only page
// evaluation reads IndexedDB/DOM; it never seeds state or calls application code.
export async function runBrowserJourney({ browser, origin, archivePath, blueprint, sourceText, expectedVectors, step, screenshot, pageErrors }) {
  const contexts = await Promise.all([0, 1].map(() => browser.newContext({ viewport: { width: 1440, height: 1000 } })));
  const [kp, investigator] = await Promise.all(contexts.map(context => context.newPage()));
  const report = { contexts: 2, blocked: [], transport: { websockets: [], ui: null }, checks: {} };
  for (const [index, page] of [kp, investigator].entries()) {
    const label = index ? 'investigator' : 'kp';
    page.setDefaultTimeout(20_000);
    page.on('pageerror', error => pageErrors.push({ page: label, error: error.message }));
    page.on('websocket', socket => {
      // Preserve endpoint identity, never invitation/authentication payloads.
      const url = new URL(socket.url());
      if (!/^\/v1\/rooms\/.+\/ws$/.test(url.pathname)) return;
      const entry = { page: label, endpoint: `${url.protocol}//${url.host}${url.pathname}`, opened: true, closed: false, receivedFrames: 0, sentFrames: 0 };
      report.transport.websockets.push(entry);
      socket.on('framereceived', () => entry.receivedFrames++);
      socket.on('framesent', () => entry.sentFrames++);
      socket.on('close', () => entry.closed = true);
    });
  }
  const title = blueprint.metadata.title;
  const libraryCard = () => kp.getByLabel(`已保存模组：${title}`, { exact: true });
  const run = async (name, requirements, operation) => {
    const missing = requirements.filter(key => !report.checks[key]);
    if (missing.length) {
      report.blocked.push({ name, status: 'BLOCKED', dependencies: missing });
      return;
    }
    const result = await step(name, async () => {
      const detail = await operation();
      report.checks[name] = true;
      return detail;
    }, { continueOnFailure: true });
    return result;
  };
  const closeDialog = async page => {
    const close = page.getByRole('button', { name: '关闭弹窗', exact: true });
    if (await close.isVisible()) await close.click();
  };
  const closeTools = async page => {
    const close = page.getByRole('button', { name: '关闭工具', exact: true });
    if (await close.isVisible()) await close.click();
  };
  const openWorkbench = async () => {
    const workbench = kp.getByLabel('推进当前场景', { exact: true });
    if (!(await workbench.isVisible())) await kp.getByRole('button', { name: '打开 KP 导演台', exact: true }).click();
    await workbench.waitFor({ state: 'visible' });
    return workbench;
  };
  const readStored = () => kp.evaluate(async () => {
    const known = await indexedDB.databases();
    if (!known.some(database => database.name === 'coc-room-web-dev')) throw new Error('Actual repository database is absent');
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('coc-room-web-dev');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction('modules', 'readonly').objectStore('modules').getAll();
        read.onerror = () => { db.close(); reject(read.error); };
        read.onsuccess = () => { db.close(); resolve(read.result.map(record => record.value)); };
      };
    });
  });
  const canvasTab = async page => {
    await closeTools(page);
    await page.getByRole('button', { name: '画布', exact: true }).click();
    const canvas = page.getByLabel('共享桌面画布', { exact: true });
    await canvas.waitFor({ state: 'visible' });
    const expand = canvas.getByRole('button', { name: '展开画布', exact: true });
    if (await expand.isVisible()) await expand.click();
    return canvas;
  };
  try {
    await run('browser-import-quarantine', [], async () => {
      await kp.goto(origin);
      const notice = kp.getByRole('button', { name: '关闭网页开发模式提示' });
      if (await notice.isVisible()) await notice.click();
      await kp.getByRole('button', { name: 'KP 备团', exact: true }).click();
      await kp.getByLabel('导入模组包文件', { exact: true }).setInputFiles(archivePath);
      await libraryCard().waitFor();
      await libraryCard().getByRole('button', { name: '查看资料', exact: true }).click();
      const warning = kp.getByText(/模组蓝图中有 \d+ 项内容已隔离/).first();
      await warning.waitFor({ state: 'visible' });
      const warningText = await warning.innerText();
      assert.ok(blueprint.diagnostics.quarantinedItems.length > 0);
      await screenshot(kp, '01-library-imported-quarantine.png');
      return { title, quarantineWarning: warningText, quarantinedItems: blueprint.diagnostics.quarantinedItems.length };
    });

    await run('browser-reload-indexeddb', ['browser-import-quarantine'], async () => {
      await kp.reload();
      const library = kp.getByRole('button', { name: 'KP 备团', exact: true });
      if (!(await libraryCard().isVisible())) await library.click();
      await libraryCard().waitFor();
      await libraryCard().getByRole('button', { name: '查看资料', exact: true }).click();
      await kp.getByText(/模组蓝图中有 \d+ 项内容已隔离/).first().waitFor({ state: 'visible' });
      const records = await readStored();
      const stored = records.find(record => record.package.moduleId === blueprint.moduleId && record.package.revision === blueprint.revision);
      assert.ok(stored, 'Imported module must survive full reload in the actual IndexedDB repository');
      assert.equal(stored.package.schemaVersion, 2);
      const actualBlueprint = structuredClone(stored.package);
      const contentsKey = 'org.coc-room.package.v1';
      const contents = actualBlueprint.extensions[contentsKey];
      assert.ok(contents, 'Actual IndexedDB must preserve packaged backup contents');
      assert.deepEqual(contents.assets, []);
      assert.deepEqual(contents.boards, []);
      assert.ok(expectedVectors, 'Runner must supply the actual archive vector fixture for durable verification');
      assert.deepEqual(contents.vectors, expectedVectors, 'Actual IndexedDB vectors must preserve dimensions, model, source digest and int8 bytes');
      if (!Object.hasOwn(blueprint.extensions, contentsKey)) delete actualBlueprint.extensions[contentsKey];
      assert.deepEqual(actualBlueprint, blueprint, 'Actual IndexedDB blueprint must preserve all fixture fields');
      assert.equal(stored.sourceText, sourceText, 'Actual IndexedDB source text must round-trip exactly');
      await screenshot(kp, '02-library-after-reload.png');
      return { database: 'coc-room-web-dev', objectStore: 'modules', schemaVersion: 2, exactBlueprint: true, exactSource: true, exactVectors: true, sourceUtf16Length: sourceText.length };
    });

    await run('browser-create-room-kp', ['browser-reload-indexeddb'], async () => {
      await libraryCard().getByRole('button', { name: `用这份模组开新团：${title}`, exact: true }).click();
      const create = kp.getByRole('button', { name: /^创建房间/ }).first();
      if (await create.isVisible()) await create.click();
      await kp.getByRole('textbox', { name: '你的称呼', exact: true }).fill('Gate C KP');
      await kp.getByRole('textbox', { name: '房间名', exact: true }).fill('模组 V2 Gate C 实机验收');
      await kp.getByRole('button', { name: '创建房间并进入', exact: true }).click();
      // Creating with a preselected package may return to the confirmation page.
      const later = kp.getByRole('button', { name: '稍后再决定', exact: true });
      if (await later.isVisible()) {
        await later.click();
        const siteRoom = kp.getByRole('button', { name: '跑团现场', exact: true });
        if (await siteRoom.isVisible()) await siteRoom.click();
      }
      await kp.locator('#room-own-table-seat').click();
      await kp.getByRole('button', { name: '我来当 KP', exact: true }).click();
      await closeDialog(kp);
      await kp.getByRole('button', { name: 'KP 备团', exact: true }).click();
      const confirm = kp.getByRole('button', { name: '确认使用并进入现场', exact: true });
      if (await confirm.isVisible()) await confirm.click();
      else await kp.getByRole('button', { name: `用于本次跑团并回到现场：${title}`, exact: true }).first().click();
      await kp.locator('#room-own-table-seat').waitFor();
      return { roomCreatedViaUI: true, role: 'keeper', importedModuleApplied: true };
    });

    await run('browser-investigator-joins-relay', ['browser-create-room-kp'], async () => {
      await kp.getByLabel('房间菜单', { exact: true }).click();
      await kp.getByRole('button', { name: '邀请朋友', exact: true }).click();
      await kp.getByRole('textbox', { name: '要邀请的朋友称呼', exact: true }).fill('Gate C 调查员');
      await kp.getByRole('button', { name: '生成专属邀请', exact: true }).click();
      const invitation = await kp.getByLabel('朋友邀请内容', { exact: true }).innerText();
      assert.match(invitation, /^coc-room:v2:/);
      await closeDialog(kp);
      await investigator.goto(origin);
      await investigator.getByRole('button', { name: /^加入房间/ }).click();
      await investigator.getByRole('textbox', { name: '你的称呼', exact: true }).fill('Gate C 调查员');
      await investigator.getByRole('textbox', { name: '房间邀请', exact: true }).fill(invitation);
      await investigator.getByRole('button', { name: '加入调查', exact: true }).click();
      await investigator.locator('#room-own-table-seat').click();
      await investigator.getByRole('button', { name: '我来当调查员', exact: true }).click();
      await closeDialog(investigator);
      await kp.getByRole('button', { name: /Gate C 调查员.*真人.*调查员/ }).waitFor();
      assert.ok(report.transport.websockets.some(value => value.page === 'investigator' && value.receivedFrames > 0), 'Investigator must connect to real room transport');
      return { isolatedContexts: true, role: 'investigator', roleSynchronizedToKP: true, actualWebsocketObserved: true };
    });

    await run('browser-opening-order-clue-guard', ['browser-create-room-kp'], async () => {
      const workbench = await openWorkbench();
      const sceneButtons = workbench.getByRole('button', { name: /^模组场景：/ });
      const labels = await sceneButtons.evaluateAll(buttons => buttons.map(button => ({ label: button.getAttribute('aria-label'), selected: button.getAttribute('aria-pressed') })));
      assert.equal(labels[0].label, '模组场景：抵达站台');
      assert.equal(labels[0].selected, 'true', 'Workbench must initially select actual opening scene');
      assert.ok(labels.find(value => value.label === '模组场景：终局钟楼'));
      const opening = workbench.getByRole('textbox', { name: '玩家可见的开场描述', exact: true });
      if (!(await opening.inputValue()).trim()) {
        const passage = blueprint.passages.find(value => value.kind === 'read_aloud' && value.headingPath.includes('抵达站台'));
        assert.ok(passage, 'Opening fixture must contain an explicitly player-facing read-aloud passage');
        await opening.fill(sourceText.slice(passage.utf16Start, passage.utf16End));
      }
      await workbench.getByRole('button', { name: '向所有人呈现这个场景', exact: true }).click();
      await workbench.getByText('玩家正在经历这里', { exact: true }).waitFor();
      const clue = blueprint.clues.find(value => value.draftOrigin === 'keeper_manual_needed' && !value.publicDraft.trim());
      assert.ok(clue, 'Fixture must contain an unwritten manual clue');
      // The V2 adapter intentionally hides a manual clue's keeper-side title.
      const clueName = clue.publicTitle?.trim() || `待整理线索（${blueprint.clues.indexOf(clue) + 1}）`;
      await workbench.getByRole('textbox', { name: '搜索全部模组线索', exact: true }).fill(clueName);
      const row = workbench.getByLabel('模组线索搜索结果', { exact: true }).getByLabel(`模组线索：${clueName}`, { exact: true });
      await row.getByText('需先填写玩家可见正文后才能公开', { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await row.getByRole('button', { name: '公开到调查案卷', exact: true }).isEnabled(), false, 'Unwritten clue publication must remain disabled even after the scene is presented');
      assert.equal(await row.getByText('未填写玩家可见正文', { exact: true }).count(), 0, 'Placeholder must not be presented as public content');
      await row.scrollIntoViewIfNeeded();
      await screenshot(kp, '03-kp-clue-guard.png');
      await closeTools(kp);
      return { sceneOrder: labels, openingPresentedViaUI: true, clueId: clue.id, publicDraftEmpty: true, publicationDisabled: true };
    });

    await run('browser-canvas-edges', ['browser-create-room-kp', 'browser-investigator-joins-relay'], async () => {
      const canvas = await canvasTab(kp);
      await canvas.getByRole('button', { name: '地点素材', exact: true }).click();
      const expectedSuggestions = [];
      for (const [name, x, y] of [['旅馆大堂', 180, 120], ['二楼走廊', 440, 120], ['暗室', 440, 290]]) {
        const source = canvas.getByLabel('地点素材列表', { exact: true }).getByRole('button', { name, exact: true });
        await source.dragTo(canvas.getByRole('img', { name: '无底图共享画布', exact: true }), { targetPosition: { x, y } });
        const draft = canvas.getByLabel('地点私密确认', { exact: true });
        await draft.getByRole('textbox', { name: '公开地点名称', exact: true }).waitFor();
        // No player copy in this fixture: prepareLocation correctly leaves the
        // draft empty until the KP explicitly writes the safe public content.
        const location = blueprint.locations.find(value => value.trueName === name);
        assert.ok(location && location.safePublicName === name);
        await draft.getByRole('textbox', { name: '公开地点名称', exact: true }).fill(location.safePublicName);
        await draft.getByRole('textbox', { name: '公开地点描述', exact: true }).fill(location.publicFirstImpression || `${location.safePublicName}。`);
        if (name === '二楼走廊') {
          assert.equal(await draft.getByRole('checkbox', { name: '旅馆大堂', exact: true }).isChecked(), true, 'Explicit open corridor should suggest the public lobby');
          expectedSuggestions.push('旅馆大堂 → 二楼走廊');
        }
        if (name === '暗室') {
          assert.equal(await draft.getByRole('checkbox', { name: '旅馆大堂', exact: true }).isChecked(), false, 'Hidden passage must not suggest a public edge');
          assert.equal(await draft.getByRole('checkbox', { name: '二楼走廊', exact: true }).isChecked(), false, 'Hidden destination must not receive unrelated fallback edges');
        }
        await draft.getByRole('button', { name: '确认公开地点', exact: true }).click();
        await canvas.getByRole('button', { name: `地点：${name}`, exact: true }).waitFor();
      }
      const publicCanvas = await canvasTab(investigator);
      for (const name of ['旅馆大堂', '二楼走廊', '暗室']) await publicCanvas.getByRole('button', { name: `地点：${name}`, exact: true }).waitFor();
      const svg = publicCanvas.getByRole('img', { name: '无底图共享画布', exact: true });
      assert.equal(await svg.locator('line').count(), 1, 'Only the explicit open corridor may become a public SVG edge');
      await screenshot(investigator, '04-canvas-edges.png');
      return { publishedLocations: ['旅馆大堂', '二楼走廊', '暗室'], expectedSuggestions, investigatorPublicEdges: 1, hiddenPassageAbsent: true };
    });

    await run('browser-item-backpack-no-spoiler', ['browser-create-room-kp', 'browser-investigator-joins-relay'], async () => {
      await closeTools(kp);
      await kp.getByRole('button', { name: '道具箱 / 派发道具', exact: true }).click();
      const toolbox = kp.getByRole('dialog', { name: 'KP 道具箱', exact: true });
      const item = blueprint.items.find(value => value.portable && value.publicName === '铜钥匙');
      assert.ok(item && item.keeperTruth && item.publicAppearance, 'Portable item fixture needs separate public and private content');
      const target = toolbox.getByRole('combobox', { name: '道具放置目标', exact: true });
      const option = await target.locator('option').evaluateAll(options => options.filter(value => value.value.startsWith('seat:')).map(value => ({ value: value.value, label: value.textContent })));
      assert.equal(option.length, 1, 'Only the real investigator seat should be eligible');
      await target.selectOption(option[0].value);
      const article = toolbox.getByRole('article', { name: `模组道具：${item.publicName}`, exact: true });
      assert.equal(await article.getByRole('textbox').inputValue(), item.publicAppearance, 'Public appearance must be the module item publication default');
      const confirm = article.getByRole('button', { name: '确认公开外观', exact: true });
      if (await confirm.isVisible()) await confirm.click();
      await article.getByRole('button', { name: `公开${item.publicName}`, exact: true }).click();
      await investigator.getByRole('button', { name: /的背包（1）$/ }).click();
      const backpack = investigator.getByRole('dialog', { name: /的背包$/ });
      const held = backpack.getByRole('article', { name: `持有道具：${item.publicName}`, exact: true });
      await held.getByText(item.publicAppearance, { exact: true }).waitFor({ state: 'visible' });
      assert.ok(await held.getByText(item.publicName, { exact: true }).isVisible());
      const dom = await investigator.content();
      assert.equal(dom.includes(item.keeperTruth), false, 'Exact keeper truth must be absent from the full investigator DOM');
      assert.equal(dom.includes('〔KP-ONLY-BLUE-THREAD〕'), false, 'Private marker must be absent even in hidden DOM');
      await screenshot(investigator, '05-investigator-backpack-no-spoiler.png');
      await kp.getByRole('button', { name: '关闭背包与道具箱', exact: true }).click();
      return { publicName: item.publicName, publicAppearance: item.publicAppearance, investigatorHeldItemVisible: true, exactKeeperTruthAbsentFullDOM: true, privateMarkerAbsentFullDOM: true };
    });
    await run('browser-transport-observation', ['browser-investigator-joins-relay'], async () => {
      await closeTools(kp);
      await kp.getByLabel('房间菜单', { exact: true }).click();
      await kp.getByRole('button', { name: '邀请朋友', exact: true }).click();
      const dialog = kp.getByRole('dialog', { name: '邀请朋友', exact: true });
      const text = await dialog.innerText();
      report.transport.ui = text.replace(/coc-room:v2:[A-Za-z0-9_-]+/g, '[REDACTED_INVITATION]');
      await closeDialog(kp);
      return report.transport;
    });
    return report;
  } finally {
    if (report.blocked.length || Object.keys(report.checks).length < 8) {
      await Promise.allSettled([screenshot(kp, 'failure-kp.png'), screenshot(investigator, 'failure-investigator.png')]);
    }
    await Promise.all(contexts.map(context => context.close()));
  }
}
