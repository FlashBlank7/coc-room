import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const playerName = "Gate C 调查员";
const weaponName = ".357 马格南左轮";
const ownSeat = page => page.locator("#room-own-table-seat");
const button = (page, name) => page.getByRole("button", { name, exact: typeof name === "string" });

async function closeRoomDialog(page) {
  const close = button(page, "关闭弹窗");
  if (await close.isVisible()) await close.click();
}

async function dismissDevNotice(page) {
  const close = button(page, "关闭网页开发模式提示");
  if (await close.isVisible()) await close.click();
}

export async function eventually(read, accept, label, timeout = 12_000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(125);
  } while (Date.now() < end);
  throw new Error(label);
}

export async function runChargen({
  host, player, origin, archive, moduleTitle, characterName, check, screenshot, sentinel,
  privacy, auditHostDom, readCards, readStore, readAuthority, readChargen, events,
}) {
  const wizard = player.getByLabel("调查员车卡向导", { exact: true });
  const step = number => button(wizard.getByLabel("车卡步骤", { exact: true }), new RegExp(`^${number}\\.`));
  const spectator = host.getByRole("dialog", { name: "现场车卡围观", exact: true });
  const remoteTile = host.getByRole("button", { name: /Gate C 调查员.*真人.*调查员/u });
  const assignments = async () => (await readAuthority(host))
    .filter(event => event.type === "table.seat.character.assigned" && event.payload.character);
  let saved;

  await check("room-and-empty-seat", async () => {
    await Promise.all([host.goto(origin), player.goto(origin)]);
    await Promise.all([dismissDevNotice(host), dismissDevNotice(player)]);
    const initialDbs = await player.evaluate(() => indexedDB.databases());
    assert.deepEqual(await readStore(player, "modules"), []);
    assert.deepEqual(await readCards(player), []);
    await button(host, "KP 备团").click();
    await host.getByLabel("导入模组包文件", { exact: true }).setInputFiles(archive);
    const libraryCard = host.getByLabel(`已保存模组：${moduleTitle}`, { exact: true });
    await button(libraryCard, `用这份模组开新团：${moduleTitle}`).click();
    const create = button(host, /^创建房间/u).first();
    if (await create.isVisible()) await create.click();
    await host.getByRole("textbox", { name: "你的称呼", exact: true }).fill("Gate C KP");
    await host.getByRole("textbox", { name: "房间名", exact: true }).fill("车卡 Gate C 实测");
    await button(host, "创建房间并进入").click();
    const later = button(host, "稍后再决定");
    await ownSeat(host).or(later).first().waitFor();
    if (await later.isVisible()) {
      await later.click();
      const room = button(host, "跑团现场");
      if (await room.isVisible()) await room.click();
    }
    await ownSeat(host).click();
    await button(host, "我来当 KP").click();
    await button(host, "我来当 KP").and(host.locator('[aria-pressed="true"]')).waitFor();
    await closeRoomDialog(host);
    await button(host, "KP 备团").click();
    const confirm = button(host, "确认使用并进入现场");
    const use = button(host, `用于本次跑团并回到现场：${moduleTitle}`).first();
    await confirm.or(use).first().waitFor();
    if (await confirm.isVisible()) await confirm.click();
    else await use.click();
    await ownSeat(host).waitFor();
    const moduleEvent = await eventually(() => readAuthority(host),
      rows => rows.some(event => event.type === "module.switched" && event.payload.title === moduleTitle),
      "Official module was not applied to the room");
    const active = moduleEvent.find(event => event.type === "module.switched" && event.payload.title === moduleTitle).payload;
    assert.equal(active.originTier, "official");
    assert(active.pregenDirectory?.some(template => template.id === "gate-c-reporter"));

    await host.getByLabel("房间菜单", { exact: true }).click();
    await button(host, "邀请朋友").click();
    await host.getByRole("textbox", { name: "要邀请的朋友称呼", exact: true }).fill(playerName);
    await button(host, "生成专属邀请").click();
    const invite = await host.getByLabel("朋友邀请内容", { exact: true }).innerText();
    assert.match(invite, /^coc-room:v2:/u);
    await closeRoomDialog(host);
    await button(player, /^加入房间/u).click();
    await player.getByRole("textbox", { name: "你的称呼", exact: true }).fill(playerName);
    await player.getByRole("textbox", { name: "房间邀请", exact: true }).fill(invite);
    await button(player, "加入调查").click();
    await ownSeat(player).click();
    await button(player, "我来当调查员").click();
    await remoteTile.waitFor();
    await player.getByText("尚未放置角色卡", { exact: true }).waitFor();
    await player.getByText(/带卡入座/u).waitFor();
    await button(player, "🎲 现场车卡").waitFor();
    assert.deepEqual(await readStore(player, "modules"), []);
    await screenshot(player, "01-empty-seat-two-entry-paths.png");
    return { initialPlayerDatabases: initialDbs, localPlayerModules: 0, localPlayerCards: 0,
      seatRole: "investigator", initialSeatCard: null, entryOptions: ["带卡入座", "现场车卡"],
      publicPregenCount: active.pregenDirectory.length, moduleId: active.moduleId, moduleRevision: active.revision };
  });

  await check("official-template-badge", async () => {
    await button(player, "🎲 现场车卡").click();
    await button(player, /^选用经典模板卡/u).click();
    const classic = player.getByLabel("经典调查员原型", { exact: true });
    const matching = classic.getByRole("button", { name: "调查记者", exact: true });
    await matching.hover();
    const tooltip = player.getByRole("tooltip").filter({ hasText: `来源：《${moduleTitle}》` });
    await tooltip.waitFor();
    assert.equal(await matching.getAttribute("data-source-tier"), "official");
    assert.match(await matching.getAttribute("class"), /border-amber-400/u);
    await screenshot(player, "02-official-classic-tooltip.png");
    const publicTemplate = player.getByLabel("本桌模组预设", { exact: true });
    const badge = publicTemplate.getByRole("button", { name: "见习记者", exact: true });
    await badge.click();
    await publicTemplate.getByRole("tooltip").getByText(`来源：《${moduleTitle}》`, { exact: true }).waitFor();
    assert.equal(await badge.getAttribute("data-source-tier"), "official");
    await button(publicTemplate, "认领QA 见习记者").click();
    await eventually(() => readAuthority(host),
      rows => rows.some(row => row.type === "chat.message" && row.payload.pregenClaim?.pregenId === "gate-c-reporter"),
      "Host did not receive the public pregen claim");
    await button(wizard, "查看总览并微调").click();
    await wizard.getByRole("heading", { name: /^QA 见习记者 · 见习记者/u }).waitFor();
    assert.deepEqual(await readStore(player, "modules"), []);
    return { classicLabel: "调查记者", classTier: "official", tooltip: `来源：《${moduleTitle}》`,
      publicModulePregenClaimed: true, playerModuleRecords: 0 };
  });

  await check("live-spectator", async () => {
    assert.equal(await remoteTile.getByText(/正在车卡/u).isVisible(), true);
    await remoteTile.click();
    await spectator.waitFor();
    await spectator.getByText(/^QA 见习记者/u).waitFor();
    const str = spectator.locator("dl > div").filter({ has: host.getByText("STR", { exact: true }) });
    await str.getByText("55", { exact: true }).waitFor();
    await wizard.getByText("切换车卡方式（保留当前草稿）", { exact: true }).click();
    await button(wizard, "直接打开完整卡面编辑").click();
    await player.getByText("只给自己看的笔记", { exact: true }).click();
    const note = player.getByRole("textbox", { name: "仅自己可见", exact: true });
    await note.fill(sentinel);
    assert.equal(await note.inputValue() === sentinel, true, "The remote draft must contain the generated sentinel");
    await auditHostDom();
    await button(player, "切换车卡方式").click();
    const guided = button(player, /^新手引导车卡/u);
    if (await guided.isVisible()) await guided.click();
    await step(1).click();
    await player.getByRole("textbox", { name: "调查员姓名", exact: true }).fill(characterName);
    await spectator.getByText(new RegExp(`^${characterName}`, "u")).waitFor();
    await step(2).click();
    await button(wizard, "手动填写").click();
    await player.getByRole("spinbutton", { name: "力量 STR", exact: true }).fill("65");
    await str.getByText("65", { exact: true }).waitFor();
    await eventually(() => privacy.hostPreviewFrames, count => count > 0, "No live preview traversed the real Host WebSocket");
    await auditHostDom();
    await screenshot(host, "03-host-live-spectator.png");
    return { seatBadge: "正在车卡", openedModal: "现场车卡围观", initialDraftName: "QA 见习记者",
      liveDraftName: characterName, liveSTR: { before: 55, after: 65 }, privateNoteEntered: true };
  });

  await check("catalog-firearm", async () => {
    await step(6).click();
    const catalog = player.getByLabel("预设武器库", { exact: true });
    await catalog.getByRole("textbox", { name: "搜索武器", exact: true }).fill(weaponName);
    await button(catalog, `带上${weaponName}`).click();
    const weaponText = `${weaponName} · 1D8+1D4`;
    await spectator.getByText(weaponText, { exact: true }).waitFor();
    await auditHostDom();
    await screenshot(player, "04-wizard-preset-firearm.png");
    await screenshot(host, "05-host-live-weapon-update.png");
    return { weapon: weaponName, damageFormula: "1D8+1D4", addedViaCatalog: true, liveHostWeaponUpdate: true };
  });

  await check("finish-and-durable-save", async () => {
    assert.equal((await readCards(player)).length, 0);
    assert.equal((await assignments()).length, 0);
    await step(8).click();
    await button(wizard, "完成车卡").click();
    await wizard.getByText("车卡已完成，已保存到个人角色库。", { exact: true }).waitFor();
    const rows = await readCards(player);
    saved = rows.find(row => row.character.name === characterName);
    assert(saved, "Completed card should already be persisted in real IndexedDB");
    assert.equal(saved.privateNotes === sentinel, true, "The privateNotes field must round-trip on this browser only");
    privacy.remoteNoteProven = true;
    const weapon = readChargen(saved.character)?.weapons?.find(item => item.snapshot.name === weaponName);
    assert(weapon, "The saved character lost its preset weapon");
    assert.equal(weapon.snapshot.ammo, 6);
    assert.equal(saved.character.characteristics.str, 65);
    assert.equal((await assignments()).length, 0);
    assert.equal(await remoteTile.getByText(new RegExp(characterName, "u")).count(), 0);
    await button(wizard, "放入当前座位（独立入桌）").waitFor();
    await auditHostDom();
    await screenshot(player, "06-complete-before-independent-seat.png");
    return { indexedDbStore: "personal-characters-v2", revision: saved.revision,
      durablePrivateNotes: true, characterId: saved.characterId, weaponAmmo: weapon.snapshot.ammo,
      tableCharacterAssignments: 0, independentSeatActionVisible: true };
  });

  await check("independent-seat-assignment", async () => {
    await button(wizard, "放入当前座位（独立入桌）").click();
    await ownSeat(player).getByText(new RegExp(characterName, "u")).waitFor();
    await button(spectator, "关闭围观").click();
    await remoteTile.getByText(new RegExp(characterName, "u")).waitFor();
    const rows = await assignments();
    assert.equal(rows.length, 1);
    const assignment = rows[0];
    assert.equal(assignment.payload.character.name, characterName);
    assert.equal(JSON.stringify(assignment).includes(sentinel), false);
    assert(events.some(event => event.page === "player" && event.direction === "received" && event.eventId === assignment.eventId));
    assert.deepEqual(await readStore(player, "modules"), []);
    await auditHostDom();
    await screenshot(host, "07-host-seat-after-explicit-assignment.png");
    return { persistedCardId: saved.characterId, liveCharacterId: assignment.payload.character.id,
      assignmentEventId: assignment.eventId, playerAndHostShowSeatedCharacter: true, localPlayerModules: 0 };
  });
}
