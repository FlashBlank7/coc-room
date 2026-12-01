import assert from 'node:assert/strict';

const extension = card => card?.extensions?.['coc-room.chargen'];
const excludedSkill = /^(luck|san|sanity|credit|creditrating|cthulhumythos|幸运|理智值?|信用(?:评级)?|克苏鲁神话(?:学)?)$/u;
const eligible = skill => ![skill.id, skill.name].some(value => excludedSkill.test(value.normalize('NFKC').toLowerCase().replace(/^skill[-_:]/u, '').replace(/[\s_:-]+/gu, '')));
const degreeLabel = { regular: '常规', hard: '困难', extreme: '极难', critical: '大成功' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(label, read, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (value) return value;
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}; last value=${JSON.stringify(value)}`);
}

async function visible(locator) {
  for (let index = 0; index < await locator.count(); index++) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible()) return candidate;
  }
  return undefined;
}

async function closeDialog(page) {
  const close = await visible(page.getByRole('button', { name: '关闭弹窗', exact: true }));
  if (close) await close.click();
}

async function closeTools(page) {
  const close = await visible(page.getByRole('button', { name: '关闭工具', exact: true }));
  if (close) await close.click();
}

async function openTools(page, keeper) {
  if (!(await visible(page.getByRole('button', { name: '关闭工具', exact: true })))) {
    await page.getByRole('button', { name: keeper ? '打开 KP 导演台' : '打开调查员工具', exact: true }).click();
  }
}

function replay(record) {
  const state = structuredClone(record.baseline);
  const active = new Set();
  const mastered = new Set(Object.keys(state.skills).filter(id => state.skills[id] >= 90));
  const crossings = new Set();
  for (const op of record.operations) {
    if (op.reverted || (op.dependsOnOpId && !active.has(op.dependsOnOpId))) continue;
    if (op.kind === 'mastery_san_reward' && !crossings.has(op.dependsOnOpId)) continue;
    active.add(op.opId);
    const skill = op.kind === 'skill_growth' || op.kind === 'skill_set';
    const before = skill ? state.skills[op.skillId] : state.sanity;
    const next = op.kind === 'skill_set' || op.kind === 'san_set' ? op.setValue : before + op.delta;
    const after = Math.max(0, Math.min(op.maxCap ?? (skill ? 100 : 99), next));
    if (skill) {
      state.skills[op.skillId] = after;
      if (after >= 90) {
        if (op.kind === 'skill_growth' && !mastered.has(op.skillId)) crossings.add(op.opId);
        mastered.add(op.skillId);
      }
    } else state.sanity = after;
  }
  return state;
}

/** Genuine UI actions only. Browser evaluation and injected RNG are unnecessary.
 * The caller owns both Edge pages, WebSocket observation, screenshots and checks.
 * Invoke after the personal card has been seated and the player has reloaded.
 */
export async function runSettlement({ host, player, check, screenshot, events, characterName, moduleTitle, readCards, readWorld }) {
  const report = { rolls: [], growthAttempts: [], characterId: null, cloneId: null };
  const observed = (type, predicate = () => true, start = 0) => events.slice(start).filter(event => event.type === type && predicate(event.payload, event));
  const latestCard = id => [...events].reverse().find(event => ['character.updated', 'table.seat.character.assigned'].includes(event.type) && event.payload?.character?.id === id)?.payload.character;
  let source, libraryId, skills, highestSuccesses, settlement, sessionId, growth, growthCard, independentOp, retired;
  const card = () => latestCard(source.id) ?? source;
  const record = value => extension(value)?.settlementHistory?.find(item => item.sessionId === sessionId);
  const updated = async (start, predicate) => until('confirmed character.updated', () => observed('character.updated', payload => payload.character?.id === source.id && predicate(payload.character), start).at(-1)?.payload.character);
  const saved = async action => {
    const start = events.length;
    await action();
    return updated(start, () => true);
  };
  const openSettlement = async () => {
    await closeDialog(player);
    await closeTools(player);
    await player.getByLabel('房间菜单', { exact: true }).click();
    await player.getByRole('button', { name: '🏅 结团清算', exact: true }).click();
    settlement = player.getByRole('dialog', { name: '结团清算', exact: true });
    await settlement.waitFor({ state: 'visible' });
    await settlement.getByLabel('结算调查员', { exact: true }).selectOption(source.id);
  };

  await check('settlement-card-ready-after-seat-reload', async () => {
    const cards = await readCards(player);
    libraryId = cards.find(item => item.character.name === characterName)?.characterId;
    assert.ok(libraryId, `Personal card ${characterName} exists after reload`);
    const assigned = observed('table.seat.character.assigned', payload => extension(payload.character)?.sourceCardRef?.libraryCardId === libraryId).at(-1);
    assert.ok(assigned, 'Observed the live seat card linked to the personal card');
    source = latestCard(assigned.payload.character.id);
    assert.ok(extension(source), 'Card has a readable chargen extension');
    assert.ok(!extension(source).retirement, 'Source is playable');
    skills = source.skills.filter(eligible).filter(skill => skill.value >= 30 && skill.value <= 90).sort((a, b) => b.value - a.value).slice(0, 2);
    assert.equal(skills.length, 2, 'Two eligible skills allow selected-versus-unselected growth verification');
    report.characterId = source.id;
    return { characterId: source.id, libraryId, skills: skills.map(({ id, name, value }) => ({ id, name, value })) };
  });

  await check('real-regular-skill-checks-highest-success-ledger', async () => {
    for (const skill of skills) {
      let regular;
      // Real rolls are deliberately retried through KP and investigator UI. A
      // failed roll or a better success remains part of the actual room history.
      for (let attempt = 0; attempt < 24 && !regular; attempt++) {
        await closeDialog(host);
        await openTools(host, true);
        await (await visible(host.getByRole('button', { name: 'KP 直接发起检定', exact: true }))).click();
        const composer = host.getByRole('dialog', { name: 'KP 直接发起检定', exact: true });
        await composer.getByLabel('直接检定角色', { exact: true }).selectOption(source.id);
        await composer.getByLabel('直接检定技能', { exact: true }).fill(skill.name);
        await until('skill target follows actual card', async () => Number(await composer.getByLabel('直接检定数值', { exact: true }).inputValue()) === skill.value);
        await composer.getByLabel('直接检定难度', { exact: true }).selectOption('regular');
        await composer.getByLabel('直接检定公开说明', { exact: true }).fill(`Gate C ${skill.name} 公开检定 ${attempt + 1}`);
        const start = events.length;
        await composer.getByRole('button', { name: '发给调查员掷骰', exact: true }).click();
        const request = await until('actual check.requested', () => observed('check.requested', payload => payload.characterId === source.id && payload.skillName === skill.name, start).at(-1));
        await until('actual check.authorized', () => observed('check.authorized', payload => payload.requestId === request.payload.requestId, start).at(-1));
        await closeDialog(host);
        await closeTools(host);
        await closeDialog(player);
        const handoff = await visible(player.getByRole('button', { name: '回到现场掷骰', exact: true }));
        if (handoff) await handoff.click();
        else {
          await openTools(player, false);
          await (await visible(player.getByRole('button', { name: /^当前行动/ }))).click();
        }
        const action = player.getByRole('dialog', { name: '当前行动', exact: true });
        await action.getByRole('button', { name: `掷骰：${skill.name}（${skill.value}）`, exact: true }).click();
        const rolled = await until('actual authoritative dice.result', () => observed('dice.result', payload => payload.checkRequestId === request.payload.requestId, start).at(-1));
        const result = rolled.payload.result;
        assert.equal(result.kind, 'percentile');
        assert.equal(result.check.requiredDifficulty, 'regular');
        assert.equal(result.check.target, skill.value);
        report.rolls.push({ skillId: skill.id, skillName: skill.name, requestId: request.payload.requestId, total: result.total, outcome: result.check.outcome, success: result.check.success });
        regular = result.check.outcome === 'regular' && result.check.success;
        await closeDialog(player);
        await closeTools(player);
      }
      assert.ok(regular, `Observed a genuine regular success for ${skill.name} within 24 attempts`);
    }
    const world = await readWorld();
    const liveCard = world.latestCharacters.get(source.id);
    highestSuccesses = Object.values(extension(liveCard).sessionSkillSuccesses ?? {}).filter(row => row.sessionId === (world.sessionId ?? world.roomId));
    await openTools(player, false);
    const summary = player.locator('summary').filter({ hasText: `${characterName} · 随身武器与战绩` });
    if (await summary.locator('..').getAttribute('open') === null) await summary.click();
    const badges = player.getByLabel(`${characterName}的本局最高成功`, { exact: true });
    for (const skill of skills) {
      const row = highestSuccesses.find(row => row.skillId === skill.id);
      assert.ok(row, `Authority must retain ${skill.name}'s success for this session`);
      assert.equal(liveCard.skills.find(item => item.id === skill.id).checked, false, 'The success must not toggle the card skill.checked flag');
      await badges.getByText(`${row.skillName} · 本局成功 · ${degreeLabel[row.highestDegree]}`, { exact: true }).waitFor();
    }
    await screenshot(player, 'settlement-01-real-skill-successes.png');
    await closeTools(player);
    return { rolls: report.rolls, highestSuccesses, skillCheckedFlags: Object.fromEntries(skills.map(skill => [skill.id, false])) };
  });

  await check('publish-story-ending-and-open-four-step-settlement', async () => {
    await openTools(host, true);
    const disclosure = host.locator('summary').filter({ hasText: '线索与剧情裁定' });
    const summary = await visible(disclosure);
    assert.ok(summary, 'Story tools disclosure is visible');
    if (await summary.locator('..').getAttribute('open') === null) await summary.click();
    const tools = host.getByRole('region', { name: '线索与剧情裁定', exact: true });
    await tools.locator('summary').filter({ hasText: /^事件与结局$/ }).click();
    const incident = 'Gate C：调查员完成调查，安全离开鬼屋。';
    const start = events.length;
    await tools.getByLabel('桌上发生的事件', { exact: true }).fill(incident);
    await tools.getByRole('button', { name: '记录事件', exact: true }).click();
    await until('story.incident confirmation', () => observed('table.action', payload => payload.action?.kind === 'story.incident' && payload.action.text === incident, start).at(-1));
    const cause = tools.getByLabel('触发剧情的事件', { exact: true });
    await until('incident available as ending cause', async () => (await cause.locator('option').allTextContents()).includes(incident));
    await cause.selectOption({ label: incident });
    await tools.getByLabel('结局标题', { exact: true }).fill('Gate C 安全归来');
    const ending = '调查员带着调查记录离开鬼屋。本局结束，现由 KP 与调查员共同清算。';
    await tools.getByLabel('给玩家的结局', { exact: true }).fill(ending);
    await tools.getByRole('button', { name: '确认公布结局', exact: true }).click();
    const published = await until('actual story.ending', () => observed('table.action', payload => payload.action?.kind === 'story.ending' && payload.action.text === ending, start).at(-1));
    await closeTools(host);
    await until('ending visible to investigator', async () => await player.getByText(ending, { exact: true }).count());
    await openSettlement();
    assert.ok((await settlement.innerText()).includes(moduleTitle));
    for (const name of ['1. 伤痕与理智', '2. 技能成长', '3. 战利品归档', '4. 称号与纪念']) assert.equal(await settlement.getByRole('button', { name, exact: true }).count(), 1);
    await screenshot(player, 'settlement-02-public-ending-four-steps.png');
    return { ending: published.payload.action, moduleTitle };
  });

  await check('highest-success-badges-do-not-auto-select-growth', async () => {
    await settlement.getByRole('button', { name: '2. 技能成长', exact: true }).click();
    for (const skill of skills) {
      const highest = highestSuccesses.find(row => row.skillId === skill.id).highestDegree;
      const row = settlement.locator('label').filter({ hasText: `${skill.name} ${skill.value}% · 本局最高${degreeLabel[highest]}` });
      assert.equal(await row.count(), 1, `${skill.name} displays the highest actual successful degree`);
      assert.equal(await row.getByRole('checkbox').isChecked(), false, 'Success never auto-selects growth');
    }
    assert.equal(await settlement.getByRole('button', { name: '检定所选技能', exact: true }).isDisabled(), true);
    await screenshot(player, 'settlement-03-highest-success-unchecked.png');
    return { autoChecked: false };
  });

  await check('selected-growth-real-roll-and-per-item-exact-undo', async () => {
    const chosen = skills[0];
    const beforeSkills = Object.fromEntries(card().skills.map(skill => [skill.id, skill.value]));
    for (let attempt = 0; attempt < 16; attempt++) {
      const row = settlement.locator('label').filter({ hasText: `${chosen.name} ` }).filter({ has: player.getByRole('checkbox') });
      await row.getByRole('checkbox').check();
      growthCard = await saved(() => settlement.getByRole('button', { name: '检定所选技能', exact: true }).click());
      sessionId ??= extension(growthCard).settlementHistory.at(-1).sessionId;
      growth = record(growthCard).operations.filter(op => op.kind === 'skill_growth' && !op.reverted).at(-1);
      assert.ok(growth);
      assert.equal(growth.skillId, chosen.id);
      assert.equal(growth.beforeValue, beforeSkills[chosen.id]);
      assert.ok(growth.roll >= 1 && growth.roll <= 100);
      assert.ok(growth.delta >= 0 && growth.delta <= 10);
      assert.equal(growth.delta > 0, growth.roll > growth.beforeValue || growth.roll >= 96);
      assert.equal(growthCard.skills.find(skill => skill.id === chosen.id).value, Math.min(100, beforeSkills[chosen.id] + growth.delta));
      for (const skill of growthCard.skills.filter(skill => skill.id !== chosen.id)) assert.equal(skill.value, beforeSkills[skill.id], `Unselected ${skill.name} unchanged`);
      assert.ok(!record(growthCard).operations.some(op => op.kind === 'skill_growth' && op.skillId === skills[1].id));
      report.growthAttempts.push({ roll: growth.roll, delta: growth.delta, opId: growth.opId });
      const summary = settlement.locator('summary').filter({ hasText: '结算记录与单项回退' });
      const details = summary.locator('..');
      if (await details.getAttribute('open') === null) await summary.click();
      if (growth.delta > 0) break;
      const activeRow = details.locator('li').filter({ hasText: `${chosen.name}：1D100=${growth.roll}，成长 +0` }).filter({ has: player.getByRole('button', { name: '↩️ 回退此项', exact: true }) });
      await saved(() => activeRow.getByRole('button', { name: '↩️ 回退此项', exact: true }).click());
    }
    assert.ok(growth.delta > 0, 'A real positive growth roll is required to demonstrate a nontrivial exact undo');
    await screenshot(player, 'settlement-04-selected-growth.png');
    await settlement.getByRole('button', { name: '1. 伤痕与理智', exact: true }).click();
    await settlement.getByLabel('独立 SAN 调整', { exact: true }).fill('-1');
    const withIndependent = await saved(() => settlement.getByRole('button', { name: '记录 SAN 调整', exact: true }).click());
    independentOp = record(withIndependent).operations.filter(op => op.kind === 'san_delta' && !op.reverted).at(-1);
    assert.equal(independentOp.delta, -1);
    const details = settlement.locator('summary').filter({ hasText: '结算记录与单项回退' }).locator('..');
    if (await details.getAttribute('open') === null) await details.locator('summary').click();
    const growthRow = details.locator('li').filter({ hasText: `${chosen.name}：1D100=${growth.roll}，成长 +${growth.delta}` }).filter({ has: player.getByRole('button', { name: '↩️ 回退此项', exact: true }) });
    const undone = await saved(() => growthRow.getByRole('button', { name: '↩️ 回退此项', exact: true }).click());
    const log = record(undone);
    assert.equal(log.operations.find(op => op.opId === growth.opId).reverted, true);
    assert.ok(!log.operations.find(op => op.opId === independentOp.opId).reverted, 'Independent SAN adjustment survives growth undo');
    const expected = replay(log);
    assert.equal(undone.derived.sanity, expected.sanity);
    assert.deepEqual(Object.fromEntries(undone.skills.map(skill => [skill.id, skill.value])), expected.skills);
    assert.deepEqual(Object.fromEntries(undone.skills.map(skill => [skill.id, skill.value])), beforeSkills);
    for (const op of log.operations.filter(op => op.dependsOnOpId === growth.opId)) assert.equal(op.reverted, true);
    await screenshot(player, 'settlement-05-growth-undo-preserves-independent-san.png');
    return { growth, independentOp, expectedAfterUndo: expected, attempts: report.growthAttempts };
  });

  await check('official-module-settlement-title-visible-and-persistent', async () => {
    await settlement.getByRole('button', { name: '4. 称号与纪念', exact: true }).click();
    const label = '鬼屋归来的见证者';
    await settlement.getByLabel('手写结团称号', { exact: true }).fill(label);
    const titled = await saved(() => settlement.getByRole('button', { name: '授予手写称号', exact: true }).click());
    const title = extension(titled).titles.find(item => item.label === label);
    assert.equal(title.sourceTier, 'official');
    assert.equal(title.sourceTitle, moduleTitle);
    assert.equal(title.grantKind, 'settlement');
    assert.equal(title.equipped, true);
    const active = (await readWorld()).activeModule;
    assert.equal(title.moduleId, active.moduleId);
    assert.equal(title.moduleRevision, active.revision);
    const badge = settlement.locator('button[data-source-tier="official"][data-grant-kind="settlement"]').filter({ hasText: label });
    await badge.click();
    const tooltip = settlement.getByRole('tooltip');
    await tooltip.waitFor({ state: 'visible' });
    assert.ok((await tooltip.innerText()).includes(`来源：《${moduleTitle}》`));
    assert.ok((await tooltip.innerText()).includes('官方经典模组'));
    await screenshot(player, 'settlement-06-official-module-title.png');
    await settlement.getByRole('button', { name: '存回我的角色库', exact: true }).click();
    await until('title stored in personal repository', async () => (await readCards(player)).find(item => item.characterId === libraryId && extension(item.character)?.titles?.some(item => item.label === label && item.sourceTier === 'official')));
    return { title };
  });

  await check('retired-original-detaches-and-cannot-be-seated', async () => {
    await settlement.getByRole('button', { name: '1. 伤痕与理智', exact: true }).click();
    await settlement.getByLabel('永久伤疤', { exact: true }).fill('Gate C：左臂留下的调查伤痕。');
    await settlement.getByLabel('角色去向', { exact: true }).selectOption('retired');
    await settlement.getByLabel('退场纪念语', { exact: true }).fill('把鬼屋中的经历留给后来的人。');
    const start = events.length;
    const save = settlement.getByRole('button', { name: '保存伤痕与去向', exact: true });
    await save.click();
    const first = await until('first retirement save result', async () => {
      if (observed('character.updated', payload => payload.character?.id === source.id && extension(payload.character)?.retirement, start).length) {
        return { retry: false };
      }
      const pendingDetach = settlement.getByRole('status').filter({ hasText: '角色离席尚未同步' });
      if (await pendingDetach.isVisible()) return { retry: true, notice: await pendingDetach.innerText() };
    });
    if (first.retry) {
      await screenshot(player, 'settlement-07a-first-retirement-save-needs-retry.png');
      await until('seat detach reached the investigator', () => observed('table.seat.character.assigned',
        (payload, event) => payload.character === null && event.page === 'player' && event.direction === 'received', start).at(-1));
      await player.locator('#room-own-table-seat').getByText(new RegExp(characterName, 'u')).waitFor({ state: 'hidden' });
      assert.equal(await settlement.getByLabel('角色去向', { exact: true }).inputValue(), 'retired');
      await save.click();
    }
    retired = await updated(start, value => extension(value)?.retirement?.kind === 'retired');
    const detach = observed('table.seat.character.assigned', payload => payload.character === null, start).at(-1);
    assert.ok(detach, 'Retirement is accompanied by an actual confirmed seat detach');
    await settlement.getByRole('button', { name: '4. 称号与纪念', exact: true }).click();
    await settlement.getByRole('button', { name: '存回我的角色库', exact: true }).click();
    await until('retirement archived to personal card', async () => (await readCards(player)).find(item => item.characterId === libraryId && extension(item.character)?.retirement?.kind === 'retired'));
    await settlement.getByRole('button', { name: '关闭清算', exact: true }).click();
    // Reload the real repository-backed picker so an earlier library snapshot
    // cannot accidentally make a stale unretired record look playable.
    await player.reload({ waitUntil: 'domcontentloaded' });
    await player.getByRole('button', { name: '继续调查', exact: true }).first().click();
    await player.locator('#room-own-table-seat').waitFor({ state: 'visible' });
    await player.locator('#room-own-table-seat').click();
    const seat = player.getByRole('dialog');
    const picker = seat.getByRole('combobox', { name: /的角色库$/ });
    await picker.selectOption(libraryId);
    assert.equal(await seat.getByRole('button', { name: '放到座位', exact: true }).isDisabled(), true);
    await seat.getByText('退场角色原身不能入座。新建角色会使用全新身份，去除退场状态与旧伤。', { exact: true }).waitFor();
    assert.ok((await picker.locator(`option[value="${libraryId}"]`).innerText()).includes('[已退场 · 仅可新建]'));
    await screenshot(player, 'settlement-07-retired-original-blocked.png');
    return { retirement: extension(retired).retirement, detachedSeatId: detach.payload.tableSeatId,
      seatingDisabled: true, saveAttempts: first.retry ? 2 : 1, firstAttemptNotice: first.notice ?? null };
  });

  await check('clone-retired-template-fresh-full-hp-and-playable', async () => {
    const before = new Set((await readCards(player)).map(item => item.characterId));
    const seat = player.getByRole('dialog');
    await seat.getByRole('button', { name: '以此卡为模板新建角色', exact: true }).click();
    const cloned = await until('new template clone persisted', async () => (await readCards(player)).find(item => !before.has(item.characterId) && item.character.name === characterName));
    const fresh = cloned.character;
    report.cloneId = fresh.id;
    assert.notEqual(fresh.id, libraryId);
    assert.ok(!extension(fresh).retirement);
    assert.ok(!extension(fresh).settlementHistory?.length);
    assert.ok(!Object.keys(extension(fresh).sessionSkillSuccesses ?? {}).length);
    assert.ok(!extension(fresh).sourceCardRef);
    assert.ok(!(extension(fresh).titles ?? []).some(item => item.grantKind === 'settlement'));
    assert.ok(fresh.skills.every(skill => !skill.checked));
    assert.ok(Object.values(fresh.status).every(value => value === false));
    assert.equal(fresh.derived.hitPoints, fresh.derived.maxHitPoints);
    assert.equal(fresh.derived.magicPoints, fresh.derived.maxMagicPoints);
    assert.equal(fresh.background.injuriesAndScars, '');
    assert.equal(fresh.background.phobiasAndManias, '');
    const original = (await readCards(player)).find(item => item.characterId === libraryId).character;
    assert.equal(extension(original).retirement.kind, 'retired');
    assert.ok(original.background.injuriesAndScars.includes('Gate C'));
    const picker = seat.getByRole('combobox', { name: /的角色库$/ });
    await picker.selectOption(fresh.id);
    const place = seat.getByRole('button', { name: '放到座位', exact: true });
    assert.equal(await place.isEnabled(), true);
    const start = events.length;
    await place.click();
    const assigned = await until('fresh clone actually seated', () => observed('table.seat.character.assigned', payload => extension(payload.character)?.sourceCardRef?.libraryCardId === fresh.id, start).at(-1));
    assert.equal(assigned.payload.character.derived.hitPoints, assigned.payload.character.derived.maxHitPoints);
    await closeDialog(player);
    await screenshot(player, 'settlement-08-fresh-clone-seated-full-hp.png');
    return { originalId: libraryId, cloneId: fresh.id, cloneLiveId: assigned.payload.character.id,
      hitPoints: fresh.derived.hitPoints, maxHitPoints: fresh.derived.maxHitPoints, seated: true };
  });
  return report;
}
