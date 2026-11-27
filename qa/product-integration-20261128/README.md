# Product integration acceptance — 2026-11-28

This directory contains synthetic fixtures, observed results, and a readable browser verifier. No personal scenario, credential value, browser profile, history or database belongs in this evidence package.

`result.json` preserves the original combined migration/AI observation, with the absolute checkout path omitted. `fresh-origin-result.json` records a later run of the portable verifier against a new random-port origin and a newly created browser profile; `fresh-origin-conflict.png` is that run's library view. A skipped optional AI check is reported as skipped, never as passed.

## Evidence and scope

- `fixtures/portable-v3.cocmod` is a standalone synthetic migration backup. It contains revision 3, 569 source characters, and a real 604-byte WebP attachment. `expected.json`, `source.txt`, and `attachment.webp` support independent byte/content comparison.
- Browser import restores the full expected package, original source, original revision, and every attachment byte. Dropping the same file again preserves one version. The verifier creates a same-revision backup with changed source through the product's real package writer; the UI rejects it and keeps the previous library and attachment bytes. The browser is then completely closed/reopened and the content checked again.
- Drag/drop is exercised with browser DataTransfer events containing real file bytes. This is browser UI event testing, not a physical Windows Explorer gesture claim.
- `portable-library-conflict.png` shows the readable saved library after conflict rejection. The WebP includes an ICCP profile; keep these exact bytes for native compatibility checks.
- The earlier bridge-enabled run observed zero requests while reopening a saved room, browsing saved material, and refreshing/resuming, each over a 10-second window; opening Image Draft remained silent for 5 seconds. An explicit capability click sent one image-capabilities request. It did not generate an image.
- [room-transcript-readonly.md](room-transcript-readonly.md) explains the separate read-only HTML/Markdown, privacy and identity checks. Logs can be read elsewhere; they cannot restore a host identity or the old room database.

Native cross-runtime verification is separate from this browser record.

## Reproduce portable migration from a checkout

Requirements: Node.js 22+, pnpm dependencies installed in the checkout, Playwright, and either an installed Edge/Chrome channel or Playwright Chromium. No retained browser profile, saved room, AI key or running relay is needed for the default migration run. A desktop `dist` build is not required: the verifier starts Vite against current checkout source.

On this Windows workspace, set development temporary/cache locations on F before launching commands. The root below is an example configurable location, not a prerequisite path:

```powershell
$qaRoot = 'F:/CodexData/tmp/coc-room-acceptance'
$env:TEMP = "$qaRoot/temp"
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:npm_config_cache = "$qaRoot/npm-cache"
$env:npm_config_store_dir = "$qaRoot/pnpm-store"
$env:XDG_CACHE_HOME = "$qaRoot/cache"
$env:PLAYWRIGHT_BROWSERS_PATH = "$qaRoot/browsers"
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null

# Run at the checkout root, using Node 22+ on PATH.
pnpm install --frozen-lockfile

# Keep optional browser QA dependencies outside the checkout.
$qaDeps = "$qaRoot/deps"
npm install --prefix $qaDeps --no-save --package-lock=false playwright
$env:COC_QA_PLAYWRIGHT_MODULE = "$qaDeps/node_modules/playwright"

# Uses the installed Edge channel. The verifier chooses a free loopback port,
# starts a bridge-disabled Vite server, and creates a new isolated profile.
node qa/product-integration-20261128/verify.cjs `
  --browser-channel msedge `
  --profile-root "$qaRoot/profiles" `
  --output-dir "$qaRoot/output"
```

If Edge is unavailable, install Playwright Chromium with the local Playwright CLI, then omit `--browser-channel`. A browser executable can instead be selected with `--browser-executable`. No global package install or change to personal browser settings is needed.

The script stops the Vite process it started and closes its browser contexts. Fresh QA profiles remain under the chosen temporary profile root for inspection; they are not written into this repository. Outputs go to the selected output directory, rather than overwriting the historical evidence or fixtures. Temporary Vite logs may contain checkout paths; review them before copying into a submission.

Supported options, also available as `COC_QA_<UPPERCASE_NAME_WITH_UNDERSCORES>` environment variables:

| Option | Behavior |
| --- | --- |
| `--playwright-module PATH` | Resolve Playwright from an installed module/package directory; defaults to normal `require('playwright')`. |
| `--browser-channel NAME` | Use an installed channel, for example `msedge`. |
| `--browser-executable PATH` | Explicit executable; takes precedence over channel. |
| `--library-origin URL` | Use an existing loopback **development** server; otherwise Vite starts on a fresh random port. The verifier still creates a fresh profile. |
| `--profile-root DIR` | Parent directory for new isolated migration profiles; defaults to the runtime temporary directory. |
| `--output-dir DIR` | Generated report/screenshot/conflict fixture directory; defaults to a new temporary directory. |
| `--ai-profile DIR` + `--host-origin URL` | Opt into the additional saved-room/bridge observations described below. |
| `--observe-ms N`, `--expand-ms N` | Optional AI observation windows; defaults are 10000 and 5000 ms. Results record actual windows. |

Use `--help` for the compact option list. URL arguments must be loopback origins and must not embed credentials.

## Optional saved-room AI check

The original combined run used a deliberately isolated synthetic host room, which is not distributed as a browser profile. Consequently the default fresh migration run skips this additional section.

To reproduce it, start the project's dual-web launcher using caller-selected unused KP/player/relay ports. In a **dedicated QA profile**, create a synthetic V2 host room and save at least one synthetic module, return to the lobby, then close that browser. The profile must belong to the same KP origin; its lobby must show a `继续调查` action and its library a `查看资料` action. Keep that QA server/relay available and leave the KP local bridge enabled. Do not pass a personal Edge/Chrome profile or shared browsing directory.

Run the verifier with both `--ai-profile <dedicated-QA-profile>` and `--host-origin <that-KP-origin>`. The normal migration portion still uses a separate newly generated profile. The optional section checks the saved-room windows and clicks only the capability detection button; it never requests image generation. It records request paths/counts, not tokens or invitation contents. An absent preset is not a failed migration and does not require copying an old profile from this machine.

## Evidence hygiene

Only the original synthetic fixture and sanitized reports/screenshots should be committed. Do not add generated browser profiles, databases, Vite logs, machine-specific dependency directories, invitation strings or runtime capability tokens. Fixture field names such as `keeper` refer to fictional scenario content, not credentials. The historical AI report counts capability requests without exposing its bridge token. `evidence-hygiene.json` records a text/archive-entry pattern scan with zero credential-pattern matches; this is a scoped check, not a general proof that any future arbitrary document is free of secrets. Both included UI screenshots were also visually checked.
## Windows 桌面验证

在安装版 WebView2 的导入控件中打开同一份浏览器备份，在 SQLite 和托管资源目录中独立核对，再完全退出并重开。原文、完整模组对象、v3 和 604 字节的历史 WebP 附件全部一致。覆盖安装的另一条测试保留了一份旧版存档；导入同版本冲突的备份时，原存档及附件表保持原状。[原生检查结果与正式安装包哈希](windows-result.json)

在同一台 Windows 机器上使用独立应用标识的测试安装包，两次版本号均为 0.1.0。该检查覆盖实际进程、SQLite、磁盘资源和同版本替换。干净 Windows 首装、跨发行版本升级和资源管理器的实际拖放手势另行验收。
