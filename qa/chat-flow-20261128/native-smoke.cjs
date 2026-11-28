const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, 'native-receipt.json'), 'utf8').replace(/^\uFEFF/, ''));
const checks = [], errors = [], observations = [];
const startedAt = new Date().toISOString();
let page;
const by = (name) => page.getByRole('button', { name, exact: true });
async function shot(name) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.writeFileSync(path.join(__dirname, name), Buffer.from(result.data, 'base64'));
  } finally { await cdp.detach(); }
}
async function metrics() {
  return page.locator('div.overflow-y-auto').filter({has:page.locator('#live-story')}).first().evaluate(el=>{
    const row=[...el.querySelectorAll('[id^="table-event-"]')].find(x=>x.getBoundingClientRect().bottom>el.getBoundingClientRect().top);
    return {top:el.scrollTop,height:el.scrollHeight,client:el.clientHeight,firstId:row?.id,offset:row?row.getBoundingClientRect().top-el.getBoundingClientRect().top:null};
  });
}
async function stable(label, action) {
  const before=await metrics();
  await action();
  await page.waitForTimeout(180);
  const after=await metrics();
  observations.push({label,before,after});
  assert.equal(after.firstId,before.firstId,label+' keeps visible row');
  assert.ok(Math.abs(after.offset-before.offset)<=2,label+' keeps row offset');
}
async function role(label) {
  await page.locator('#room-own-table-seat').click();
  const dialog=page.getByRole('dialog',{name:'native-chat-smoke',exact:true});
  await dialog.getByRole('button',{name:label,exact:true}).click();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
}
async function main() {
  const browser=await chromium.connectOverCDP(`http://127.0.0.1:${receipt.cdpPort}`);
  page=browser.contexts().flatMap(c=>c.pages()).find(p=>/tauri\.localhost|tauri:\/\/localhost/.test(p.url()));
  assert.ok(page,'Actual isolated native WebView target');
  page.setDefaultTimeout(20000);
  page.on('pageerror',e=>errors.push(e.message));
  assert.equal(await page.evaluate(()=>Boolean(window.__TAURI_INTERNALS__)),true);
  await page.getByRole('button',{name:/创建房间/}).click();
  await page.getByLabel('你的称呼').fill('native-chat-smoke');
  await page.getByLabel('房间名').fill('Native 聊天输入与阅读验收 1128');
  await by('创建房间并进入').click();
  await page.locator('#room-own-table-seat').waitFor();
  await role('我来当 KP');
  checks.push('Final native EXE opens Tauri product lobby, creates a fresh isolated room, and selects KP through UI.');
  const input=page.getByLabel('现场发言',{exact:true});
  assert.equal(await input.getAttribute('rows'),'1');
  assert.equal(await page.getByLabel('聊天附加检定',{exact:true}).count(),0);
  assert.equal(await by('贤者之书').getAttribute('aria-expanded'),'false');
  for(let i=1;i<=24;i++) {
    const text=`原生聊天第 ${String(i).padStart(2,'0')} 句：雨停了，我们继续沿着旧书店的走廊调查。`;
    await input.fill(text);await by('发送消息').click();await page.getByText(text,{exact:true}).first().waitFor();
  }
  const scroll=page.locator('div.overflow-y-auto').filter({has:page.locator('#live-story')}).first();
  await scroll.evaluate(el=>{el.scrollTop=(el.scrollHeight-el.clientHeight)*.45;el.dispatchEvent(new Event('scroll',{bubbles:true}));});
  await page.waitForTimeout(200);
  assert.ok((await metrics()).top>0,'Populated native history is scrollable');
  await stable('native-typing',async()=>input.fill('这句话留在输入框里。'));
  await stable('native-action-menu-escape',async()=>{await by('发言操作').click();await page.getByLabel('发言操作选项',{exact:true}).waitFor();await shot('native-action-menu.png');await page.keyboard.press('Escape');assert.equal(await by('发言操作').evaluate(el=>el===document.activeElement),true);});
  await stable('native-attach-select-cancel',async()=>{await by('发言操作').click();await by('附加检定').click();await page.getByLabel('附加检定项目',{exact:true}).fill('侦查');await page.getByLabel('附加检定难度',{exact:true}).selectOption('hard');await by('取消附加检定').click();});
  assert.equal(await input.inputValue(),'这句话留在输入框里。');
  assert.equal(await input.evaluate(el=>el===document.activeElement),true);
  await stable('native-book-escape',async()=>{await by('贤者之书').click();await page.keyboard.press('Escape');assert.equal(await by('贤者之书').evaluate(el=>el===document.activeElement),true);});
  await stable('native-own-send-while-reading',async()=>{await by('发送消息').click();await page.getByText('这句话留在输入框里。',{exact:true}).first().waitFor();});
  await by('回到最新消息').click();await page.waitForTimeout(200);
  const bottom=await metrics();assert.ok(bottom.height-bottom.client-bottom.top<=2);
  checks.push('Native typing, action menu, attached skill editing/cancel, book Escape, and send preserve the visible reading anchor; explicit latest scrolls down.');
  await shot('native-kp-chat.png');
  await role('我来当调查员');
  await input.fill('调查员草稿还在这里。');
  await by('发言操作').click();await by('附加检定').click();await page.getByLabel('附加检定项目',{exact:true}).fill('聆听');await by('取消附加检定').click();
  assert.equal(await input.inputValue(),'调查员草稿还在这里。');
  await shot('native-investigator-chat.png');
  checks.push('The same final native EXE switches to investigator and preserves the investigator draft after local attached-check editing/cancel.');
  assert.deepEqual(errors,[]);
  fs.writeFileSync(path.join(__dirname,'native-results.json'),JSON.stringify({ok:true,startedAt,completedAt:new Date().toISOString(),binarySha256:receipt.process.binarySha256,runId:receipt.runId,nativeOrigin:page.url(),checks,observations,errors,limits:['Local isolated native release EXE only; no installer execution, public deployment, cross-machine or model calls.','No ordinary-close/restart claim.']},null,2));
}
main().then(()=>process.exit(0)).catch(async error=>{
  if(page){await shot('native-failure.png').catch(()=>{});fs.writeFileSync(path.join(__dirname,'native-failure-body.txt'),await page.locator('body').innerText().catch(()=>''));}
  fs.writeFileSync(path.join(__dirname,'native-results.json'),JSON.stringify({ok:false,startedAt,completedAt:new Date().toISOString(),checks,observations,errors,message:error.message,runId:receipt.runId,binarySha256:receipt.process?.binarySha256},null,2));
  console.error(error.message);process.exit(1);
});
