// Run against a local build of this checkout. No AI or relay needed.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

async function main() {
  const [origin, packPath, out] = process.argv.slice(2);
  assert.ok(origin && packPath && out, "node browser.cjs <local URL> <Dead Boarder.cocmod> <output dir>");
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(origin).hostname));
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 960 } });
    const aiRequests = [];
    page.on("request", req => { if (req.url().includes("/__coc_room_local_ai/")) aiRequests.push(new URL(req.url()).pathname); });
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));
    await page.goto(origin);
    await page.getByRole("button", { name: "KP 备团", exact: true }).click();
    await page.getByLabel("导入模组包文件", { exact: true }).setInputFiles(path.resolve(packPath));
    const library = page.getByRole("region", { name: "我的备团资料", exact: true });
    await library.getByText("死去的房客", { exact: true }).first().waitFor();
    await library.getByRole("button", { name: "詹姆斯-加德納的房間", exact: true }).click();
    const contents = page.getByRole("region", { name: "死去的房客模组内容浏览" });
    await contents.getByRole("region", { name: "模组关联查询" }).getByRole("heading", { name: "詹姆斯-加德納的房間", exact: true }).waitFor();
    await contents.getByRole("tab", { name: /^地点/ }).click();
    const room = contents.getByRole("article").filter({ has: page.getByRole("heading", { name: "詹姆斯-加德納的房間", exact: true }) });
    await room.getByRole("button", { name: "查这里的人物、物品和检定" }).click();
    const lookup = contents.getByRole("region", { name: "模组关联查询" });
    const group = name => lookup.getByRole("group", { name: name + "查询结果", exact: true });
    const detail = lookup.getByRole("article", { name: "所选条目详情" });
    const kind = lookup.getByLabel("查询起点"), select = lookup.getByLabel("选择条目");
    const report = { sha256: crypto.createHash("sha256").update(fs.readFileSync(packPath)).digest("hex"), location: {} };
    for (const label of ["人物", "物品", "检定", "线索"]) {
      report.location[label] = await group(label).getByRole("button").count();
      assert.ok(report.location[label] > 0, label);
    }
    await lookup.getByRole("searchbox", { name: "搜索关联结果" }).fill("黑曜石");
    await group("物品").getByRole("button", { name: "黑曜石小刀", exact: true }).click();
    await detail.getByRole("heading", { name: "黑曜石小刀" }).waitFor();
    assert.ok(await group("地点").getByRole("button", { name: "詹姆斯-加德納的房間", exact: true }).isVisible());
    const appraise = group("检定").getByRole("button", { name: /估價黑曜石小刀/ });
    await appraise.click();
    assert.ok((await detail.innerText()).includes("估價黑曜石小刀"));
    await lookup.getByRole("button", { name: "返回上一条" }).click();
    await detail.getByRole("heading", { name: "黑曜石小刀" }).waitFor();
    await lookup.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, "legacy-item.png") });
    await lookup.getByRole("button", { name: "返回上一条" }).click();
    assert.equal(await lookup.getByRole("searchbox", { name: "搜索关联结果" }).inputValue(), "黑曜石");
    await kind.selectOption("npc");
    await select.selectOption({ label: "馬德拉太太" });
    const destinations = await group("地点").getByRole("button").allTextContents();
    assert.ok(destinations.includes("馬德拉太太的房間"));
    await kind.selectOption("skill");
    await select.selectOption({ label: "急救" });
    report.firstAid = await group("检定").getByRole("button").count();
    assert.ok(report.firstAid >= 2);
    await lookup.getByText("组合筛选", { exact: true }).click();
    await lookup.getByLabel("限定地点").selectOption({ label: "詹姆斯-加德納的房間" });
    report.firstAidInRoom = await group("检定").getByRole("button").count();
    assert.ok(report.firstAidInRoom > 0);
    await lookup.getByLabel("仅列直接关联").check();
    assert.equal(await group("检定").getByRole("button").count(), 0);
    await lookup.getByLabel("仅列直接关联").uncheck();
    await lookup.getByLabel("限定人物").selectOption({ label: "馬德拉太太" });
    report.firstAidWithBothFilters = await group("检定").getByRole("button").count();
    const sample = path.resolve(__dirname, "../ordered-parser-20261128/live-canonical.json");
    await page.getByLabel("导入模组包文件", { exact: true }).setInputFiles({
      name: "旧站调查.cocmod.json", mimeType: "application/json", buffer: fs.readFileSync(sample),
    });
    const sampleCard = page.getByLabel("已保存模组：合成测试：旧站调查", { exact: true });
    await sampleCard.getByRole("button", { name: "站房", exact: true }).click();
    const station = page.getByRole("region", { name: "合成测试：旧站调查模组内容浏览" }).getByRole("region", { name: "模组关联查询" });
    await station.getByRole("group", { name: "检定查询结果" }).getByRole("button", { name: /侦查.*困难/ }).waitFor();
    await station.getByRole("group", { name: "物品查询结果" }).getByRole("button", { name: "铜钥匙", exact: true }).click();
    await station.getByRole("article", { name: "所选条目详情" }).getByRole("heading", { name: "铜钥匙" }).waitFor();
    await sampleCard.getByRole("button", { name: "仓库", exact: true }).click();
    await station.getByRole("article", { name: "所选条目详情" }).getByRole("heading", { name: "仓库" }).waitFor();
    await station.getByRole("group", { name: "线索查询结果" }).getByRole("button", { name: "周三停运" }).waitFor();
    assert.equal(await station.getByRole("group", { name: "检定查询结果" }).count(), 0);
    report.liveSampleScopedCheckAndNoRollClue = true;
    assert.equal(aiRequests.length, 0);
    assert.deepEqual(errors, []);
    Object.assign(report, { itemToLocationAndCheck: true, characterToLocation: true, checkDetailAndBack: true, noDirectLocationInvented: true, aiRequests: aiRequests.length, pageErrors: errors });
    fs.writeFileSync(path.join(out, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report));
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
