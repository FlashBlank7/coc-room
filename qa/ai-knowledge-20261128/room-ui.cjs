const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "F:/CodexData/tmp/job-browser/node_modules/playwright");
const origin = process.env.COC_QA_ORIGIN || "http://127.0.0.1:19854";
const by = (root, name) => root.getByRole("button", { name, exact: true });

async function main() {
  const browser = await chromium.launch({ headless: true, channel: "msedge" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
  try {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(18000);
    await page.goto(origin);
    await page.getByRole("button", { name: /创建房间/ }).click();
    await page.getByLabel("你的称呼").fill("周文");
    await page.getByLabel("房间名").fill("分头调查操作验收");
    await by(page, "创建房间并进入").click();
    await page.locator("#room-own-table-seat").click();
    await by(page, "我来当调查员").click();
    await page.waitForFunction(() => document.querySelector("#room-own-table-seat")?.getAttribute("aria-label")?.includes("调查员"));
    await page.keyboard.press("Escape");
    await by(page, "添加座位").click();
    await page.getByRole("button", { name: /座位 2.*空位/ }).click();
    await by(page, "设为 AI 调查员").click();
    await page.getByRole("dialog").getByText("AI · 调查员", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    const open = async () => {
      await page.getByLabel("房间菜单", { exact: true }).click();
      await by(page, "分头调查").click();
      return page.getByRole("dialog", { name: "分头调查" });
    };
    const modal = await open();
    await modal.getByRole("checkbox", { name: /周文/ }).check();
    await modal.getByLabel("目的地").fill("邻居家");
    await by(modal, "移动所选调查员").click();
    await modal.getByRole("checkbox", { name: /周文.*邻居家/ }).waitFor();
    await modal.getByRole("checkbox", { name: /AI 调查员.*同桌/ }).waitFor();
    await modal.screenshot({ path: path.join(__dirname, "分头调查.png") });
    await page.keyboard.press("Escape");
    const again = await open();
    await again.getByRole("checkbox", { name: /周文.*邻居家/ }).waitFor();
    await again.getByLabel("目的地").fill("楼梯口");
    await by(again, "全员在此会合").click();
    const reunited = again.getByRole("checkbox", { name: /楼梯口/ });
    await reunited.nth(1).waitFor(); assert.equal(await reunited.count(), 2);
    await again.getByLabel("目的地").fill("大厅");
    await by(again, "仅切换主持地点").click();
    await again.getByText("大厅", { exact: true }).first().waitFor();
    assert.equal(await reunited.count(), 2);
    await page.keyboard.press("Escape");
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, "网页操作.json"), JSON.stringify({ origin, actions: ["真人以调查员身份建桌、增加 AI 调查员", "将真人移到邻居家，AI 仍在同桌", "重新打开保留分组", "两席会合至楼梯口", "仅切换至大厅，两席仍在楼梯口"], errors }, null, 2));
  } catch (error) {
    console.error(await page.getByRole("dialog").allTextContents());
    throw error;
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
