const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('F:/CodexData/tmp/job-browser/node_modules/playwright');
(async () => {
  const receipt = JSON.parse(fs.readFileSync(path.join(__dirname, 'native-receipt.json'), 'utf8').replace(/^\uFEFF/, ''));
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${receipt.cdpPort}`);
  const page = browser.contexts().flatMap(c => c.pages()).find(p => /tauri\.localhost/.test(p.url()));
  page.on('dialog', async dialog => { console.log('Local native close dialog:', dialog.type()); await dialog.accept(); });
  try {
    const result = await page.evaluate(async () => { await window.__TAURI_INTERNALS__.invoke('plugin:window|close', { label: 'main' }); return 'native-window-close-invoked'; });
    console.log(result);
  } catch (error) {
    if (!/closed|destroyed/i.test(error.message)) throw error;
    console.log('Native window target closed during ordinary close.');
  }
  fs.writeFileSync(path.join(__dirname, 'native-close-api.json'), JSON.stringify({ completedAt: new Date().toISOString(), normalTauriWindowCloseInvoked: true, pid: receipt.process.pid }, null, 2));
})().then(() => process.exit(0)).catch(error => { console.error(error.message); process.exit(1); });
