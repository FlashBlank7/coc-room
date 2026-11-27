/* Rebuild the local handover report. This does not start the application. */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function main() {
  const modules = process.env.COC_REPORT_NODE_MODULES;
  const mermaidPath = process.env.COC_REPORT_MERMAID;
  if (!modules || !mermaidPath) throw new Error('Set COC_REPORT_NODE_MODULES and COC_REPORT_MERMAID; see README.md.');
  const { chromium } = require(path.join(modules, 'playwright'));
  const { marked } = await import(pathToFileURL(path.join(modules, 'marked/lib/marked.esm.js')).href);
  const docs = path.dirname(__dirname);
  const md = fs.readFileSync(path.join(docs, 'developer-handover.md'), 'utf8');
  const diagrams = [...md.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)].map(m => m[1].trim());
  if (diagrams.length !== 7) throw new Error(`Expected 7 diagrams, found ${diagrams.length}`);
  const browser = await chromium.launch({ headless: true, ...(fs.existsSync(chromium.executablePath()) ? {} : { channel: 'msedge' }) });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  await page.setContent('<html><head><meta charset="utf-8"></head><body></body></html>');
  await page.addScriptTag({ path: mermaidPath });
  await page.evaluate(() => mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', theme: 'base',
    fontFamily: 'Microsoft YaHei, Segoe UI, sans-serif',
    themeVariables: { fontSize: '17px', primaryColor: '#edf3f8', primaryTextColor: '#142c40', primaryBorderColor: '#718ca2', lineColor: '#718ca2', secondaryColor: '#eef6f0', tertiaryColor: '#f6f7fa', clusterBkg: '#f6f8fb', clusterBorder: '#b6c5d1', edgeLabelBackground: '#ffffff', actorBkg: '#edf3f8', actorBorder: '#718ca2', actorTextColor: '#142c40', signalColor: '#334a60', signalTextColor: '#142c40', noteBkgColor: '#fff6de', noteBorderColor: '#cdbb8c' },
    flowchart: { htmlLabels: false, curve: 'linear', padding: 18, nodeSpacing: 28, rankSpacing: 48 },
    sequence: { useMaxWidth: true, wrap: true, actorMargin: 40, width: 150, messageMargin: 38 },
  }));
  const rendered = [];
  for (let i = 0; i < diagrams.length; i++) {
    const stem = `diagram-${String(i + 1).padStart(2, '0')}`;
    const svg = await page.evaluate(async ({ source, id }) => (await mermaid.render(id, source)).svg, { source: diagrams[i], id: `handover${i + 1}` });
    fs.writeFileSync(path.join(__dirname, `${stem}.mmd`), diagrams[i] + '\n');
    fs.writeFileSync(path.join(__dirname, `${stem}.svg`), svg);
    const vb = svg.match(/viewBox="([^"]+)"/)[1].split(/\s+/).map(Number);
    rendered.push({ stem, svg, width: vb[2], height: vb[3] });
    console.log(`${stem}: ${Math.round(vb[2])} x ${Math.round(vb[3])}`);
  }
  let diagramIndex = 0;
  const htmlReady = md.replace(/```mermaid\r?\n[\s\S]*?```/g, () => {
    const d = rendered[diagramIndex++];
    const minWidth = Math.min(d.width, 1000);
    const embedded = d.svg.replace('<svg ', `<svg style="min-width:${minWidth}px;max-width:${d.width}px!important" `);
    return `<figure id="figure-${diagramIndex}"><div class="figure-tools"><span>图 ${diagramIndex} · 可横向滚动查看宽图</span><a href="handover-assets/${d.stem}.svg" target="_blank">单独打开 / 放大</a><a href="handover-assets/${d.stem}.mmd">图源</a></div><div class="diagram-scroll">${embedded}</div></figure>\n`;
  });
  let body = marked.parse(htmlReady);
  const outline = [];
  let h = 0;
  body = body.replace(/<h2>([\s\S]*?)<\/h2>/g, (_, title) => {
    const id = `section-${++h}`;
    outline.push({ id, title: title.replace(/<[^>]*>/g, '') });
    return `<h2 id="${id}">${title}</h2>`;
  });
  body = body.replace(/<table>/g, '<div class="table-scroll"><table>').replace(/<\/table>/g, '</table></div>');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>coc-room 开发交接报告</title><style>
  :root{color-scheme:light;--ink:#193044;--muted:#587084;--line:#dce5ec;--accent:#17617b}*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:25px}body{margin:0;background:#f2f5f8;color:var(--ink);font:16px/1.85 'Segoe UI','Microsoft YaHei',sans-serif}a{color:var(--accent);text-underline-offset:3px}nav{position:fixed;inset:0 auto 0 0;width:245px;overflow:auto;background:#142d40;color:#e7f0f6;padding:30px 23px}nav .brand{font-size:23px;font-weight:700;letter-spacing:.5px}nav .meta{font-size:12px;color:#acbfcd;margin:9px 0 22px}nav a{display:block;color:#cbdbe6;text-decoration:none;font-size:13px;line-height:1.65;padding:8px 0;border-bottom:1px solid #294254}nav a:hover{color:#fff}main{max-width:1250px;margin:28px 32px 70px 277px;background:white;padding:40px 48px 60px;border:1px solid var(--line);border-radius:9px}h1{font-size:34px;line-height:1.35;letter-spacing:-.5px;margin:0 0 24px}h2{font-size:25px;line-height:1.5;margin:56px 0 20px;padding-top:22px;border-top:2px solid #dce5ec}h3{font-size:20px;margin:32px 0 16px;color:#244d67}p{margin:15px 0}strong{font-weight:650}li{margin:6px 0}ul,ol{padding-left:26px}code{font:13px/1.7 Consolas,'Microsoft YaHei',monospace;background:#edf2f6;padding:2px 5px;border-radius:4px;overflow-wrap:anywhere}pre{overflow:auto;background:#152e41;color:#eef5f9;border-radius:7px;padding:20px;font-size:13px}pre code{background:none;padding:0;color:inherit;white-space:pre;overflow-wrap:normal}.table-scroll{overflow:auto;margin:22px 0}table{border-collapse:collapse;width:100%;font-size:14px;line-height:1.75}th{background:#eaf1f6;color:#183b53;text-align:left;font-weight:650}td,th{padding:12px 14px;vertical-align:top;border:1px solid var(--line);min-width:105px}td{overflow-wrap:anywhere}tr:nth-child(even) td{background:#fafcfd}figure{margin:24px 0 30px;border:1px solid #d1dfe8;border-radius:8px;background:white;overflow:hidden}.figure-tools{display:flex;align-items:center;gap:18px;flex-wrap:wrap;background:#f0f5f8;padding:10px 16px;font-size:12px;color:var(--muted)}.figure-tools a{font-weight:600}.diagram-scroll{overflow:auto;padding:22px 18px}.diagram-scroll svg{display:block;margin:0 auto;height:auto;width:100%}footer{margin-top:45px;border-top:1px solid var(--line);padding-top:20px;font-size:13px;color:var(--muted)}@media(max-width:1050px){nav{position:static;width:auto;padding:20px 26px}nav a{display:inline-block;margin-right:18px;max-width:290px}nav .meta{margin:5px 0 14px}main{margin:20px;padding:30px 24px}}@media print{nav,.figure-tools{display:none}body{background:white;font-size:11px}main{max-width:none;margin:0;padding:0;border:0}h1{font-size:26px}h2{font-size:19px;break-after:avoid}h3{font-size:15px;break-after:avoid}figure{break-inside:avoid}.diagram-scroll{overflow:visible;padding:8px}.diagram-scroll svg{min-width:0!important}table{font-size:10px}td,th{padding:7px;min-width:0}pre{white-space:pre-wrap}a{color:inherit}p,li{orphans:3;widows:3}}
  </style></head><body><nav aria-label="目录"><div class="brand">coc-room</div><div class="meta">开发交接 · 2026-10-31<br>7 张图 · 代码导航 · 验证记录</div>${outline.map(o => `<a href="#${o.id}">${o.title}</a>`).join('')}<a href="developer-handover.md">Markdown 源文档</a></nav><main>${body}<footer>图形已内嵌，可离线阅读。源码链接指向本仓库文件；移动 HTML 时请保留 Markdown 与附件目录，或仅将本文件作为独立阅读版使用。</footer></main></body></html>`;
  const output = path.join(docs, 'developer-handover.html');
  fs.writeFileSync(output, html);
  await page.route(/^https?:/, route => route.abort());
  await page.goto(pathToFileURL(output).href);
  await page.evaluate(() => document.fonts.ready);
  const check = await page.evaluate(() => ({
    diagrams: document.querySelectorAll('figure svg').length,
    sections: document.querySelectorAll('h2').length,
    externalScripts: document.querySelectorAll('script[src]').length,
    pageOverflow: document.documentElement.scrollWidth > innerWidth,
    diagramBounds: [...document.querySelectorAll('figure svg')].map(svg => {
      const b = svg.getBoundingClientRect();
      const outside = [...svg.querySelectorAll('text')].filter(t => { const r = t.getBoundingClientRect(); return r.left < b.left - 3 || r.right > b.right + 3 || r.top < b.top - 3 || r.bottom > b.bottom + 3; }).map(t => t.textContent);
      return { width: Math.round(b.width), height: Math.round(b.height), outside };
    }),
  }));
  const broken = [...md.matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]).filter(s => !/^(https?:|#)/.test(s)).filter(s => !fs.existsSync(path.resolve(docs, s.split('#')[0])));
  check.brokenLocalLinks = broken;
  fs.writeFileSync(path.join(__dirname, 'verification/report-check.json'), JSON.stringify(check, null, 2));
  const qaDir = process.env.COC_REPORT_QA_DIR;
  if (qaDir) {
    fs.mkdirSync(qaDir, { recursive: true });
    await page.screenshot({ path: path.join(qaDir, 'overview.png') });
    for (const id of [1, 2, 3, 4, 5, 6, 7]) {
      await page.locator(`#figure-${id}`).screenshot({ path: path.join(qaDir, `figure-${id}.png`) });
    }
  }
  console.log(JSON.stringify(check, null, 2));
  await browser.close();
  if (check.diagrams !== 7 || check.pageOverflow || broken.length || check.diagramBounds.some(b => b.outside.length)) process.exitCode = 1;
}
main().catch(e => { console.error(e); process.exitCode = 1; });
