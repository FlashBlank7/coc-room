const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "F:/CodexData/tmp/job-browser/node_modules/playwright");
const origin = process.env.COC_QA_ORIGIN || "http://127.0.0.1:19803";
const relay = process.env.COC_QA_RELAY || "http://127.0.0.1:8787";
const checks = [];
const mark = s => { checks.push(s); console.log(s); };
const by = (p, name) => p.getByRole("button", {name, exact:true});
async function expandSeats(page) {
  await page.getByLabel("桌上座位与分工").waitFor();
  const open=by(page,"管理座位");
  if(await open.isVisible()) await open.click();
}
async function run() {
  const browser = await chromium.launch({channel:"msedge", headless:true});
  try {
    async function client(){
      const ctx = await browser.newContext({viewport:{width:1450,height:1040}});
      const page = await ctx.newPage();
      await page.routeWebSocket(origin.replace(/^http/,"ws")+"/**", () => {});
      page.setDefaultTimeout(15000);
      await page.goto(origin);
      await page.getByRole("heading",{name:"进入房间",exact:true}).waitFor();
      return page;
    }
    const owner = await client();
    assert.equal(await owner.getByText("单人调查 · AI KP", {exact:true}).count(),0);
    await owner.screenshot({path:path.join(__dirname,"lobby.png")});
    await owner.route("**/v1/rooms", route=>route.abort("connectionrefused"));
    await owner.getByRole("button",{name:/创建房间/}).click();
    await owner.getByLabel("你的称呼").fill("林");
    await owner.getByLabel("房间名").fill("夜读会");
    await by(owner,"创建房间并进入").click();
    await owner.getByRole("heading",{name:"你已经入座，选择本团分工",exact:true}).waitFor();
    await by(owner,"我来当调查员").click();
    await owner.getByRole("heading",{name:"我的分工：调查员",exact:true}).waitFor();
    assert.equal(await by(owner,"KP 备团").count(),0);
    mark("Created offline and chose investigator in the shared room");
    await owner.unroute("**/v1/rooms");
    await owner.route("**/v1/rooms", async route => {
      const response=await route.fetch({url:relay+"/v1/rooms"});
      await route.fulfill({response});
    });
    await by(owner,"启用联机，邀请朋友").click();
    await by(owner,"邀请朋友").waitFor();
    await expandSeats(owner);
    await owner.getByRole("heading",{name:"我的分工：调查员",exact:true}).waitFor();
    mark("Connected same table to the local relay with its investigator seat intact");
    async function friend(name){
      const label=owner.getByLabel("要邀请的朋友称呼");
      if(!await label.isVisible()) await by(owner,"邀请朋友").click();
      await label.fill(name);
      const old=await owner.getByLabel("朋友邀请内容").allTextContents();
      await by(owner,"生成专属邀请").click();
      await owner.waitForFunction(prev=>{
        const text=document.querySelector('[aria-label="朋友邀请内容"]')?.textContent;
        return text && !prev.includes(text);
      }, old);
      const invite=await owner.getByLabel("朋友邀请内容").textContent();
      const page=await client();
      await page.getByRole("button",{name:/加入房间/}).click();
      await page.getByLabel("你的称呼").fill(name);
      await page.getByLabel("房间邀请",{exact:true}).fill(invite);
      await by(page,"加入调查").click();
      await page.getByRole("heading",{name:"你已经入座，选择本团分工",exact:true}).waitFor();
      await by(page,"我来当 KP").click();
      await page.getByRole("heading",{name:"我的分工：KP",exact:true}).waitFor();
      return page;
    }
    const friendA=await friend("陈");
    const friendB=await friend("周");
    const seats=owner.getByLabel("桌上座位与分工");
    await seats.getByText("真人 · KP",{exact:true}).first().waitFor();
    assert.equal(await seats.getByText("真人 · KP",{exact:true}).count(),2);
    assert.equal(await seats.locator("article").count(),3);
    mark("Two separate friends joined unassigned, each selected KP; creator remained investigator");
    await friendB.reload();
    const resume=by(friendB,"继续调查");
    if(await resume.isVisible() || await friendB.getByRole("heading",{name:"继续上次调查"}).isVisible()) await resume.first().click();
    else if(!await by(friendB,"我来当 KP").isVisible()) {await resume.first().waitFor();await resume.first().click();}
    await expandSeats(friendB);
    await friendB.getByRole("heading",{name:"我的分工：KP",exact:true}).waitFor();
    assert.equal(await seats.locator("article").count(),3);
    mark("Reopened a friend session; the same KP seat returned");
    await by(owner,"添加座位").click();
    await by(owner,"设为 AI KP").last().click();
    await seats.getByText("AI · KP",{exact:true}).waitFor();
    await by(owner,"添加座位").click();
    await by(owner,"设为 AI 调查员").last().click();
    await seats.getByText("AI · 调查员",{exact:true}).waitFor();
    await friendA.getByText("AI · 调查员",{exact:true}).waitFor();
    assert.equal(await seats.locator("article").count(),5);
    mark("Added both AI roles to empty seats and observed both from another browser");
    const toggle=by(owner,"邀请朋友");
    if(await owner.getByLabel("要邀请的朋友称呼").isVisible()) await toggle.click();
    await owner.setViewportSize({width:1450,height:2200});
    await seats.scrollIntoViewIfNeeded();
    await seats.screenshot({path:path.join(__dirname,"seats.png")});
    fs.writeFileSync(path.join(__dirname,"results.json"),JSON.stringify({origin,relay,checks},null,2));
  } finally {await browser.close();}
}
run().catch(e=>{console.error(String(e).replace(/coc-room:v2:[\w-]+/g,"[invite]"));process.exitCode=1;});
