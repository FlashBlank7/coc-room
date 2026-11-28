// Opt-in browser check. Uses the configured real provider once for an opening.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || "F:/CodexData/tmp/job-browser/node_modules/playwright");
const fs=require("node:fs"), path=require("node:path"), assert=require("node:assert/strict");
const origin=process.env.COC_QA_ORIGIN || "http://127.0.0.1:19803";
async function run(){
  const pack=process.env.COC_QA_MODULE;
  if (!pack) throw Error("Set COC_QA_MODULE to the previously parsed Dead Boarder package.");
  const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,"../table-room-journey-20261127/sample-fixture-state.json")));
  fixture.origins.forEach(item=>item.origin=origin);
  const browser=await chromium.launch({channel:"msedge",headless:true});
  try {
    const ctx=await browser.newContext({viewport:{width:1500,height:1180},storageState:fixture});
    const page=await ctx.newPage();
    await page.routeWebSocket(origin.replace(/^http/,"ws")+"/**", () => {});
    page.setDefaultTimeout(25000);
    await page.goto(origin);
    const b=(name)=>page.getByRole("button",{name,exact:true});
    await b("KP 备团").click();
    await page.getByLabel("导入模组包文件",{exact:true}).setInputFiles(pack);
    await page.getByRole("button",{name:/用这份模组开新团：.*房客/}).first().click();
    await page.getByLabel("你的称呼").fill("林");
    await b("创建房间并进入").click();
    await b("我来当调查员").click();
    await page.getByRole("heading",{name:"我的分工：调查员"}).waitFor();
    assert.equal(await b("KP 备团").count(),0);
    assert.match(await page.getByLabel("本桌模组",{exact:true}).locator("option:checked").innerText(),/死去的房客/);
    await b("用于本桌").click();
    await page.getByLabel("选择本桌模组").getByText(/当前：死去的房客/).waitFor();
    const own=page.getByLabel("桌上座位与分工").getByRole("article",{name:"林",exact:true});
    await own.getByRole("combobox").selectOption({index:1});
    await own.getByRole("button",{name:"放到座位",exact:true}).click();
    await own.getByRole("button",{name:"从座位取下角色卡",exact:true}).waitFor();
    await b("添加座位").click();
    const responsePromise=page.waitForResponse(response=>response.url().endsWith("/keeper-turn"),{timeout:240000});
    await b("设为 AI KP").click();
    const response=await responsePromise;
    assert(response.ok(),"Provider returned "+response.status());
    const request=JSON.parse(response.request().postDataJSON().context);
    assert.equal(request.module.metadata.title,"死去的房客");
    const stream=await response.text();
    const envelopes=stream.trim().split(/\r?\n/).map(line=>JSON.parse(line));
    const result=envelopes.find(message=>message.type==="result")?.result?.turn;
    assert(result,"Missing completed keeper turn ("+envelopes.at(-1)?.type+")");
    const controls=page.getByLabel("AI 席位控制");
    try { await controls.getByText("等待桌上行动",{exact:true}).waitFor({timeout:60000}); }
    catch (error) { throw Error("AI opening state: "+(await controls.allTextContents()).join(" ")+" "+error.message); }
    // Compare published player text with the actual provider response, avoiding the private KP context.
    const strings=[];
    function collect(x){if(typeof x==="string" && x.length>=12)strings.push(x);else if(x && typeof x==="object")Object.values(x).forEach(collect);}
    collect(result);
    const rendered=await page.locator("main").innerText();
    const matched=strings.filter(s=>rendered.includes(s));
    assert(matched.length>0,"No model-generated opening text in investigator UI");
    const collapse=b("收起座位");
    if(await collapse.isVisible())await collapse.click();
    await page.screenshot({path:path.join(__dirname,"investigator-opening.png")});
    fs.writeFileSync(path.join(__dirname,"ai-opening.json"),JSON.stringify({
      title:request.module.metadata.title,revision:request.module.revision,status:response.status(),
      provider:response.request().postDataJSON().provider,model:response.request().postDataJSON().model || "(configured default)",
      matchingPublishedTextLengths:matched.map(s=>s.length),ownerGameRole:"investigator",aiGameRole:"keeper"
    },null,2));
    console.log("Browser investigator received actual AI opening from selected module");
  } finally {await browser.close();}
}
run().catch(error=>{console.error(error.message);process.exitCode=1;});
