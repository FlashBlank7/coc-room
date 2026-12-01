import assert from 'node:assert/strict';

const WEAPON = '.357 马格南左轮';
const EXTENSION = 'coc-room.chargen';
const weaponsOf = character => character.extensions?.[EXTENSION]?.weapons ?? [];

async function eventually(read, description, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}; last value: ${JSON.stringify(last)}`);
}

async function closeTools(page) {
  const close = page.getByRole('button', { name: '关闭工具', exact: true });
  if (await close.isVisible()) await close.click();
}

async function closeDice(page) {
  const close = page.getByRole('button', { name: '收起骰子', exact: true });
  if (await close.isVisible()) await close.click();
}

async function weaponPanel(page, characterName, keeper = false) {
  await closeDice(page);
  const tools = page.getByRole('button', { name: keeper ? '打开 KP 导演台' : '打开调查员工具', exact: true });
  if (await tools.isVisible()) await tools.click();
  const summary = page.locator('summary').filter({ hasText: `${characterName} · 随身武器与战绩` });
  await summary.waitFor({ state: 'visible' });
  const details = summary.locator('..');
  if ((await details.getAttribute('open')) === null) await summary.click();
  const weapon = details.getByRole('article', { name: WEAPON, exact: true });
  await weapon.waitFor({ state: 'visible' });
  return weapon;
}

async function assertAmmo(page, characterName, ammo, capacity, keeper = false) {
  const weapon = await weaponPanel(page, characterName, keeper);
  await eventually(async () => {
    const text = await weapon.innerText();
    return new RegExp(`弹药\\s+${ammo}\\s*/\\s*${capacity}(?:\\D|$)`).test(text) && text;
  }, `${keeper ? 'host' : 'player'} visible ammunition ${ammo}/${capacity}`);
  return weapon;
}

async function openOwnCard(page) {
  await closeTools(page);
  await page.locator('#room-own-table-seat').click();
  await page.getByRole('button', { name: '查看并修改角色卡', exact: true }).click();
  const hp = page.getByLabel(/^当前生命 HP/);
  await hp.waitFor({ state: 'visible' });
  return hp;
}

async function assertHostHp(host, characterName, hp, maxHp) {
  await closeTools(host);
  const expand = host.getByRole('button', { name: /^展开骰子/ });
  if (await expand.isVisible()) await expand.click();
  const inbox = host.getByRole('region', { name: '骰子收件箱', exact: true });
  const latest = inbox.getByRole('button', { name: `引用角色卡：${characterName}`, exact: true }).first().locator('xpath=ancestor::article[1]');
  await eventually(async () => new RegExp(`HP\\s+${hp}\\s*/\\s*${maxHp}(?:\\D|$)`).test(await latest.innerText()), 'host latest public card HP');
  return latest;
}

async function resume(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  const resumeButton = page.getByRole('button', { name: '继续调查', exact: true }).first();
  await resumeButton.waitFor({ state: 'visible', timeout: 30000 });
  await resumeButton.click();
  await page.locator('#room-own-table-seat').waitFor({ state: 'visible', timeout: 30000 });
}

/** All mutations use visible room controls. `events` contains observed WS event payloads. */
export async function runTable({ host, player, check, screenshot, events, characterName, readCards }) {
  let assigned, firearm, initialHp, initialAmmo, capacity, expectedHp, attackRequest, attackRoll, damageRoll;
  const since = (index, type, predicate = () => true) => events.slice(index).filter(event => event.type === type && predicate(event.payload));
  const unique = rows => [...new Map(rows.map(row => [row.payload.eventId ?? row.eventId ?? JSON.stringify(row.payload), row])).values()];
  const tableStart = events.length;

  await check('table.seated-character-baseline', async () => {
    const assignment = await eventually(() => [...events].reverse().find(event => event.type === 'table.seat.character.assigned' && event.payload.character?.name === characterName), 'observed seated character assignment');
    assigned = assignment.payload.character;
    firearm = weaponsOf(assigned).find(weapon => weapon.snapshot.name === WEAPON);
    assert.ok(firearm, `Wizard character must carry ${WEAPON}`);
    initialHp = assigned.derived.hitPoints;
    initialAmmo = firearm.snapshot.ammo;
    capacity = firearm.snapshot.capacity;
    assert.ok(Number.isInteger(initialHp) && initialHp >= 3, 'Need at least 3 HP for a nonfatal HP edit');
    assert.ok(Number.isInteger(initialAmmo) && initialAmmo > 0, 'Firearm must start loaded');
    assert.equal(firearm.snapshot.damage.toUpperCase().replace(/\s/g, ''), '1D8+1D4');
    const weapon = await assertAmmo(player, characterName, initialAmmo, capacity);
    await screenshot(player, '20-table-loaded-firearm.png');
    assert.equal(await weapon.getByRole('button', { name: '攻击', exact: true }).isEnabled(), true);
    await closeTools(player);
    return { characterId: assigned.id, tableSeatId: assignment.payload.tableSeatId, hp: initialHp, ammo: initialAmmo, capacity, weaponInstanceId: firearm.instanceId };
  });

  await check('table.firearm-attack-consumes-exactly-one-round', async () => {
    const start = events.length;
    const weapon = await weaponPanel(player, characterName);
    await weapon.getByRole('button', { name: '攻击', exact: true }).click();
    const message = `Gate C · ${WEAPON}真实攻击验收`;
    await player.getByRole('textbox', { name: '现场发言', exact: true }).fill(message);
    await player.getByRole('button', { name: '发送消息', exact: true }).click();
    attackRequest = await eventually(() => since(start, 'check.requested', payload => payload.characterId === assigned.id && payload.weaponInstanceId === firearm.instanceId).at(-1), 'weapon-bound player check request');
    await closeTools(host);
    const expand = host.getByRole('button', { name: /^展开骰子/ });
    if (await expand.isVisible()) await expand.click();
    const pending = host.getByRole('region', { name: '待批准检定列表', exact: true }).getByRole('article').filter({ hasText: message });
    await pending.getByRole('button', { name: '直接批准', exact: true }).click();
    await eventually(() => since(start, 'check.authorized', payload => payload.requestId === attackRequest.payload.requestId).at(-1), 'KP approval');
    const request = player.getByRole('article', { name: /^检定申请：/ }).filter({ hasText: message });
    await request.getByRole('button', { name: '确认本人掷骰', exact: true }).click();
    attackRoll = await eventually(() => since(start, 'dice.result', payload => payload.checkRequestId === attackRequest.payload.requestId && payload.characterEffect?.weaponAttack?.instanceId === firearm.instanceId).at(-1), 'authoritative weapon attack roll receipt');
    assert.equal(attackRoll.payload.characterEffect.weaponAttack.ammoAfter, initialAmmo - 1);
    assert.equal(unique(since(start, 'dice.result', payload => payload.checkRequestId === attackRequest.payload.requestId)).length, 1, 'One click must produce exactly one attack result');
    await assertAmmo(player, characterName, initialAmmo - 1, capacity);
    await screenshot(player, '21-player-ammo-after-one-shot.png');
    await assertAmmo(host, characterName, initialAmmo - 1, capacity, true);
    await screenshot(host, '22-host-ammo-after-one-shot.png');
    await closeTools(host);
    await closeTools(player);
    return { requestId: attackRequest.payload.requestId, ammoBefore: initialAmmo, ammoAfter: initialAmmo - 1, receipt: attackRoll.payload.characterEffect, roll: attackRoll.payload.result };
  });

  await check('table.multi-term-weapon-damage-in-dice-inbox', async () => {
    const start = events.length;
    const weapon = await weaponPanel(player, characterName);
    await weapon.getByRole('button', { name: '伤害', exact: true }).click();
    damageRoll = await eventually(() => since(start, 'dice.result', payload => payload.reason === `${WEAPON} · 伤害`).at(-1), 'weapon damage roll');
    const result = damageRoll.payload.result;
    assert.equal(result.kind, 'standard');
    assert.deepEqual(result.terms.map(({ count, sides }) => ({ count, sides })), [{ count: 1, sides: 8 }, { count: 1, sides: 4 }]);
    assert.equal(result.modifier, 0);
    for (const term of result.terms) {
      assert.equal(term.rolls.length, term.count);
      for (const roll of term.rolls) assert.ok(Number.isInteger(roll) && roll >= 1 && roll <= term.sides);
    }
    assert.equal(result.total, result.terms.flatMap(term => term.rolls).reduce((sum, roll) => sum + roll, result.modifier));
    await assertAmmo(player, characterName, initialAmmo - 1, capacity);
    await closeTools(player);
    const expand = host.getByRole('button', { name: /^展开骰子/ });
    if (await expand.isVisible()) await expand.click();
    const inbox = host.getByRole('region', { name: '骰子收件箱', exact: true });
    const expectedGroups = result.terms.map(term => `${term.count}D${term.sides} [${term.rolls.join('、')}]`).join(' + ') + ` = ${result.total}`;
    const groups = inbox.getByLabel('分组骰点', { exact: true }).filter({ hasText: '1D8' }).first();
    await groups.waitFor({ state: 'visible' });
    assert.equal((await groups.innerText()).replace(/\s+/g, ' ').trim(), expectedGroups);
    const article = groups.locator('xpath=ancestor::article[1]');
    await article.getByRole('button', { name: /^掷骰 · .* · 查看$/ }).click();
    assert.ok((await article.innerText()).includes(`${WEAPON} · 伤害`));
    await screenshot(host, '23-host-multi-term-damage-inbox.png');
    await closeDice(host);
    return { expression: result.expression, groups: expectedGroups, result, ammunitionUnchanged: initialAmmo - 1 };
  });

  await check('table.seated-own-hp-edit-preserves-ammunition', async () => {
    const start = events.length;
    const hp = await openOwnCard(player);
    assert.equal(Number(await hp.inputValue()), initialHp);
    expectedHp = initialHp - 2;
    await hp.fill(String(expectedHp));
    await player.getByRole('button', { name: '保存到座位并回到现场', exact: true }).click();
    const update = await eventually(() => since(start, 'character.updated', payload => payload.character.id === assigned.id && payload.character.derived.hitPoints === expectedHp).at(-1), 'seated HP update');
    assert.equal(weaponsOf(update.payload.character).find(weapon => weapon.instanceId === firearm.instanceId)?.snapshot.ammo, initialAmmo - 1);
    await player.locator('#room-own-table-seat').waitFor({ state: 'visible' });
    const card = await eventually(async () => (await readCards(player)).find(record => record.character.name === characterName && record.character.derived.hitPoints === expectedHp), 'saved personal card HP');
    assert.equal(weaponsOf(card.character).find(weapon => weapon.instanceId === firearm.instanceId)?.snapshot.ammo, initialAmmo - 1);
    await assertHostHp(host, characterName, expectedHp, assigned.derived.maxHitPoints);
    await screenshot(host, '24-host-reduced-hp-public-card.png');
    await closeDice(host);
    return { hpBefore: initialHp, hpAfter: expectedHp, ammoAfter: initialAmmo - 1, characterId: update.payload.character.id, libraryCardId: card.characterId };
  });

  await check('table.full-player-and-host-reload-reconnect-exact-hp-ammo', async () => {
    await resume(player);
    const hp = await openOwnCard(player);
    assert.equal(Number(await hp.inputValue()), expectedHp, 'Player full reload must preserve exact reduced HP');
    await screenshot(player, '25-player-full-reload-exact-hp.png');
    await player.getByRole('button', { name: '回到现场', exact: true }).first().click();
    await assertAmmo(player, characterName, initialAmmo - 1, capacity);
    await screenshot(player, '25b-player-full-reload-exact-ammo.png');
    await closeTools(player);
    await resume(host);
    await assertAmmo(host, characterName, initialAmmo - 1, capacity, true);
    await screenshot(host, '26-host-full-reload-exact-ammo.png');
    await closeTools(host);
    await assertHostHp(host, characterName, expectedHp, assigned.derived.maxHitPoints);
    await screenshot(host, '27-host-full-reload-exact-hp.png');
    await closeDice(host);
    // A fresh round trip proves both reopened pages are live after host recovery.
    const start = events.length;
    const message = `Gate C 重连后状态确认 HP=${expectedHp} 弹药=${initialAmmo - 1}/${capacity}`;
    await player.getByRole('textbox', { name: '现场发言', exact: true }).fill(message);
    await player.getByRole('button', { name: '发送消息', exact: true }).click();
    await host.getByText(message, { exact: true }).waitFor({ state: 'visible' });
    const delivery = await eventually(() => since(start, 'chat.message', payload => payload.message === message).at(-1), 'fresh post-reconnect WS chat delivery');
    const playerWeapon = await assertAmmo(player, characterName, initialAmmo - 1, capacity);
    assert.equal(await playerWeapon.getByRole('button', { name: '攻击', exact: true }).isEnabled(), true);
    await screenshot(player, '28-player-live-reconnected-ammo.png');
    await closeTools(player);
    assert.equal(unique(since(tableStart, 'dice.result', payload => payload.checkRequestId === attackRequest.payload.requestId)).length, 1, 'Reload/reconnect must not replay attack consumption');
    return { hp: expectedHp, ammo: initialAmmo - 1, capacity, playerAndHostReloaded: true, liveRoundTrip: delivery.payload, firearm: WEAPON };
  });
}
