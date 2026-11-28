// Real browser acceptance. Import a saved module, use the investigator UI, and audit
// only that seat's projected events. Source text and private room history stay local.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.COC_QA_ORIGIN || "http://127.0.0.1:19803";
assert.equal(new URL(origin).hostname, "127.0.0.1");
const pack = process.env.COC_QA_MODULE;
if (!pack) throw Error("Set COC_QA_MODULE to the saved Dead Boarder package.");
const output = process.env.COC_QA_OUTPUT || path.join(__dirname, "local-results");
fs.mkdirSync(output, { recursive: true });

async function projections(page) {
  return page.evaluate(async () => {
    const database = await new Promise((ok, fail) => {
      const open = indexedDB.open("coc-room-web-dev"); open.onsuccess = () => ok(open.result); open.onerror = () => fail(open.error);
    });
    try {
      const entries = await new Promise((ok, fail) => {
        const request = database.transaction("settings").objectStore("settings").getAll();
        request.onsuccess = () => ok(request.result); request.onerror = () => fail(request.error);
      });
      return entries.filter(row => row.key.includes(":player:repository:view:"))
        .map(row => JSON.parse(row.value)).filter(view => view.view === "full")
        .map(view => view.event).sort((a,b) => a.sequence - b.sequence);
    } finally { database.close(); }
  });
}

async function run() {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "../table-room-journey-20261127/sample-fixture-state.json")));
  fixture.origins.forEach(item => item.origin = origin);
  const browser = await chromium.launch({ channel: process.env.COC_QA_BROWSER_CHANNEL || "msedge", headless: true });
  const result = { provider: "codex", model: process.env.COC_QA_MODEL || "", parserCalls: 0, relayCalls: 0, keeperCalls: 0, playerActions: 0, rolls: [], timings: [] };
  const log = () => fs.writeFileSync(path.join(output,"result.json"),JSON.stringify(result,null,2));
  try {
    const ctx = await browser.newContext({ storageState: fixture, viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    // Pin the loaded UI for the lifetime of a real playthrough on a development server.
    await page.routeWebSocket("ws://127.0.0.1:*/**", () => {});
    page.setDefaultTimeout(20000);
    const contextChecks = [];
    page.on("request", request => {
      const route = new URL(request.url()).pathname;
      if (request.method() !== "POST") return;
      if (route.endsWith("/keeper-turn")) {
        result.keeperCalls++;
        const context = JSON.parse(request.postDataJSON().context);
        contextChecks.push({
          moduleId: context.module.moduleId, revision: context.module.revision,
          title: context.module.metadata.title, coverage: context.sourceCoverage,
          unrelatedCampaignName: /潮汐[馆館]/.test(JSON.stringify(context)),
        });
      }
      if (route.endsWith("/parse") || route.endsWith("/parse-module")) result.parserCalls++;
      if (route.endsWith("/rooms")) result.relayCalls++;
    });
    await page.goto(origin);
    await page.getByRole("button",{ name:"KP 备团",exact:true }).click();
    await page.getByLabel("导入模组包文件",{exact:true}).setInputFiles(pack);
    await page.getByRole("button",{name:/用这份模组开新团：.*房客/}).first().click();
    await page.getByRole("button",{name:/用这份模组单人调查/}).click();
    assert.match(await page.getByLabel("模组",{exact:true}).locator("option:checked").innerText(), /死去的房客/);
    await page.getByLabel("主持模型").fill(result.model);
    await page.screenshot({path:path.join(output,"setup.png")});
    await page.getByRole("button",{name:"开始单人调查"}).click();
    const controls = page.getByRole("region",{name:"AI KP 主持控制"});
    const status = controls.getByRole("status");
    await controls.waitFor();
    const ready = async () => {
      const t = Date.now();
      await page.waitForFunction(() => {
        const value = document.querySelector('[aria-label="AI KP 主持控制"] [role="status"]')?.textContent;
        return ["等待调查员行动","本回合未完成","本次调查已结束"].includes(value);
      }, undefined, {timeout:300000});
      result.timings.push(Math.round((Date.now()-t)/1000)); log();
      if (await status.innerText() === "本回合未完成") throw Error(await controls.getByRole("alert").innerText());
    };
    const active = async () => { await page.waitForFunction(() => {
      const value = document.querySelector('[aria-label="AI KP 主持控制"] [role="status"]')?.textContent;
      return value?.includes("正在") || value === "本回合未完成" || value === "本次调查已结束";
    },undefined,{timeout:10000}); };
    const actions = [
      "我愿意替管理员作见证。请他开门，我留意门和窗，从门口侦查屋内发生了什么，也留意是否有人还活着。",
      "我让管理员请人报警、找医生，自己先顺着看得见的痕迹调查死者周围，看看手边留下了什么文字或随身物件。",
      "我想辨认眼前能够读到的文字，把可以确认的内容记在本子上。我保持警觉，也想在安静时做一次聆听检定，留意走廊和房内的动静。",
      "我把发现交代给管理员，护送其他房客撤到街上。等警员到达，我向他们指认房间，告知里面的危险和我的调查发现，请他们接手。",
      "我在街上把所见记进笔录，确认有人照看撤出的房客，向警方正式交接。我决定离开公寓，不再返回现场。"
    ];
    for (let loop=0; loop<24; loop++) {
      await ready();
      const events=await projections(page);
      assert(!contextChecks.some(check=>check.title!=="死去的房客" || check.unrelatedCampaignName), "wrong module or carryover of another campaign's material");
      const publicText=JSON.stringify(events.filter(e=>e.sender.role==="host" && ["chat.message","entity.upserted","artifact.upserted","table.action"].includes(e.type)));
      assert(!/潮汐[馆館]/.test(publicText), "Keeper described another campaign");
      assert(/加德[納纳]|馬.香克斯|马.香克斯/.test(publicText), "opening must identify the boarding-house case");
      if (events.some(e=>e.type==="table.action" && e.payload.action.kind==="story.ending")) break;
      const roll=page.getByRole("button",{name:"准备好了，掷骰",exact:true});
      if (await roll.count()) {
        const pending = events.filter(e=>e.type==="check.authorized").find(e=>
          !events.some(d=>d.type==="dice.result" && d.payload.checkRequestId===e.payload.requestId));
        assert(pending,"pending authoritative check");
        await page.screenshot({path:path.join(output,"awaiting-player-roll.png")});
        await roll.first().click(); await active();
        result.rolls.push({ target:pending.payload.target, skill:pending.payload.skillName, beforeClickResults:0, requestId:pending.payload.requestId });
      } else if(result.playerActions<actions.length) {
        await page.getByRole("textbox",{name:"现场发言"}).fill(actions[result.playerActions]);
        await page.getByRole("button",{name:"发送消息",exact:true}).click(); result.playerActions++;
        await active();
      } else {
        await controls.getByRole("button",{name:"请 KP 继续",exact:true}).click(); await active();
      }
      log();
    }
    const before=await projections(page);
    assert.equal(await status.innerText(),"本次调查已结束");
    const ending=before.find(e=>e.type==="table.action" && e.payload.action.kind==="story.ending");
    assert(before.some(e=>e.eventId===ending.payload.action.causeEventId && e.type==="table.action" && e.payload.action.kind==="story.incident"));
    assert(result.rolls.length>0);
    for(const roll of result.rolls) {
      const dice=before.filter(e=>e.type==="dice.result" && e.payload.checkRequestId===roll.requestId);
      assert.equal(dice.length,1); assert.equal(dice[0].sender.role,"player");
      roll.total=dice[0].payload.result.total; delete roll.requestId;
    }
    const counts = before.reduce((obj,e)=>{const type=e.type==="table.action" ? e.payload.action.kind:e.type; obj[type]=(obj[type]||0)+1;return obj;},{});
    Object.assign(result,{counts,endingTitle:ending.payload.action.title,endingHasConfirmedCause:true,
      openingContext:contextChecks[0], allTurnsUsedSelectedModule:contextChecks.every(c=>c.moduleId===contextChecks[0].moduleId && c.revision===contextChecks[0].revision),
      projectedStoryContainsBoarderAndNoTideHall:true});
    await page.screenshot({path:path.join(output,"completed.png")});
    const calls=result.keeperCalls;
    await page.reload(); await page.getByRole("button",{name:"继续调查",exact:true}).click();
    await controls.getByText("本次调查已结束",{exact:true}).waitFor();
    assert.deepEqual((await projections(page)).map(e=>e.eventId),before.map(e=>e.eventId));
    assert.equal(result.keeperCalls,calls); assert.equal(result.parserCalls,0); assert.equal(result.relayCalls,0);
    result.reopenPreservedEveryEvent=true; result.passed=true; log();
  } catch(error) { result.error=error.message; log(); throw error; }
  finally { await browser.close(); }
}
run().catch(error=>{ console.error(error);process.exitCode=1; });
