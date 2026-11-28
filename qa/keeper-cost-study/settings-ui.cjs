const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("F:/CodexData/tmp/job-browser/node_modules/playwright");
const origin = "http://127.0.0.1:19854";

async function main() {
  const profile = await fs.mkdtemp("F:/CodexData/tmp/coc-cost-settings-");
  const report = { origin, browser: "Edge headless, isolated persistent F-drive profile", profile,
    steps: [], blockedAiRequests: 0, blockedAiPaths: [], blockedExternalRequests: 0, pageErrors: [] };
  let context;
  async function launch() {
    context = await chromium.launchPersistentContext(profile, {
      headless: true, channel: "msedge", viewport: { width: 1360, height: 1100 },
    });
    await context.route("**/*", async route => {
      const u = new URL(route.request().url());
      if (u.pathname.startsWith("/__coc_room_local_ai/")) { report.blockedAiRequests++; report.blockedAiPaths.push(u.pathname); return route.abort(); }
      if (["http:", "https:"].includes(u.protocol) && u.origin !== origin) { report.blockedExternalRequests++; return route.abort(); }
      return route.continue();
    });
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", error => report.pageErrors.push(error.message));
    await page.goto(origin);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByLabel("AI KP 输入", { exact: true }).waitFor();
    return page;
  }
  const settings = async page => {
    await page.reload();
    await page.getByRole("button", { name: "设置", exact: true }).click();
  };
  const saved = async page => {
    await page.getByRole("button", { name: "保存设置", exact: true }).click();
    await page.getByText("设置已保存", { exact: true }).waitFor();
  };
  const verify = async page => {
    assert.equal(await page.getByLabel("AI 文字服务", { exact: true }).inputValue(), "deepseek");
    assert.equal(await page.getByLabel("AI KP 输入", { exact: true }).inputValue(), "compact");
    assert.equal(await page.getByLabel("AI 调查员队友", { exact: true }).inputValue(), "deepseek-flash");
    assert.equal(await page.getByLabel("DeepSeek 模型", { exact: true }).inputValue(), "deepseek-v4-pro");
    assert.equal(await page.locator("input[type=password]").inputValue(), "");
  };
  try {
    let page = await launch();
    assert.equal(await page.getByLabel("AI KP 输入", { exact: true }).inputValue(), "standard");
    await page.getByLabel("AI KP 输入", { exact: true }).selectOption({ label: "精简（实验）" });
    await saved(page);
    report.steps.push("Fresh profile defaults to standard; selected compact and saved.");
    await settings(page);
    assert.equal(await page.getByLabel("AI KP 输入", { exact: true }).inputValue(), "compact");
    report.steps.push("Compact remains selected after page refresh.");
    await page.getByLabel("AI 文字服务", { exact: true }).selectOption("deepseek");
    await page.getByLabel("DeepSeek 模型", { exact: true }).fill("deepseek-v4-pro");
    await page.getByLabel("AI 调查员队友", { exact: true }).selectOption({ label: "使用 DeepSeek Flash" });
    await verify(page);
    await saved(page);
    report.steps.push("Selected DeepSeek, independent KP model deepseek-v4-pro and investigator Flash; saved without a key.");
    await settings(page);
    await verify(page);
    report.steps.push("Refresh preserved compact, Flash and independent KP model.");
    await context.close(); context = null;
    page = await launch();
    await verify(page);
    report.steps.push("Closed and reopened browser profile: all four preferences persisted; API key remains empty.");
    await page.screenshot({ path: path.join(__dirname, "settings.png"), fullPage: true });
    assert.deepEqual(report.pageErrors, []);
    report.modelRequestsSent = 0; // Every local AI request was blocked before delivery; external HTTP was blocked too.
    report.success = true;
  } catch (error) {
    report.success = false; report.error = error.message; process.exitCode = 1;
    if (context?.pages()[0]) await context.pages()[0].screenshot({ path: path.join(__dirname, "settings-failure.png"), fullPage: true });
  } finally {
    if (context) await context.close();
    await fs.writeFile(path.join(__dirname, "settings-ui-verification.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
