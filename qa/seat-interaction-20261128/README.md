# 席位点击与外观：真实浏览器验收

2026-11-28，在 `http://127.0.0.1:19803` 与本机中继 `8787` 上运行。两个独立 Edge 浏览器上下文分别创建 / 加入同一房间；桌面 1450×1040，移动端 390×844。基线沿用 [旧席位截图](../shared-table-20261128/seats.png)，新流程不使用旧的展开式管理入口。

基于工作树 HEAD `682a0957` 及本轮未提交改动，源码 SHA-256 见 `source-fingerprints.json`。最后验收为 2026-11-28 01:51 UTC。`acceptance.cjs` 与 `gallery-demo.cjs` 最后运行均通过，见 `results.json` / `demo-results.json`，未捕获页面运行异常。完成的实际操作包括：

- qq / qaq 入座后点击自己的顶部席位，弹窗内选择调查员 / KP；Tab 焦点保留、Escape 关闭并返回触发按钮。
- 默认现场只有一份座位列表；邀请朋友、本桌模组与检定演出设置从房间菜单打开独立上下文；KP 可从画布与导演台进入对应工具。
- 其他真人座位不提供分工与图片修改；创建者以调查员身份添加空位、设置 / 移除 AI KP 与 AI 调查员，另一端同步看到变化。
- 主端通过文件输入上传头像与封面，加入端自行上传自己的封面，两端图片中心像素一致。图片导入会统一编码为 WebP，因此与原 PNG 允许 3 色阶差异；跨端比较使用精确相等。
- 已加载图片在浏览器离线模式中仍可显示，恢复在线并刷新 / 重新进入后保留。取下自定义图片后，从角色库选择带合成立绘的角色，另一端与刷新后均显示角色立绘。
- 移动端座位列表高 120px，可水平滚动（516px 内容 / 318px 可视宽）；页面无横向溢出，聊天输入框留在视口内。两端先后切换 KP 并在桌面、移动端检查骰子位置：桌面 y=275 ≥ 标签栏底部 263；移动端 y=267 ≥ 标签栏底部 255，图片与标签均不被覆盖。

## 截图

- [席位近景](10-seat-portraits.png) 直接截取桌上座位列表，显示两个成员的头像与各自设置的背景图。

- `01-desktop-own-role-dialog.png`：新入座分工弹窗。
- `02-desktop-clean-stage.png`：默认现场与角色立绘回退。
- `03-mobile-own-seat-dialog.png`：移动端分工弹窗。
- `04-desktop-appearance-dialog.png`：受控 PNG 外观上传入口。
- `05-desktop-seat-gallery.png`：双向上传后的受控图片席位。
- `06-mobile-clean-gallery.png`：三席位的移动端水平画廊与聊天区。
- `07-illustrated-desktop-gallery.png`：真实应用中的插画席位演示。
- `08-illustrated-appearance-dialog.png`：朋友自己的外观管理。
- `09-illustrated-mobile-gallery.png`：插画画廊、移动端骰子停靠与聊天输入区。

插画演示的林若岚 / 宋知秋分别使用仓库自带 `apps/desktop/public/portrait-styles/anime.webp` / `watercolor.webp`。两端分别上传各自图片，四张显示图片的采样像素跨端完全一致。受控 PNG 独立保留为 `fixture-avatar.png`、`fixture-cover.png`、`fixture-peer-cover.png`、`fixture-portrait.png`。

## 运行

使用 `environment.json` 中的 F 盘 Node 24；TEMP / TMP / TMPDIR 为 `F:/CodexData/tmp`，npm 缓存 `F:/CodexData/package-cache`，XDG 缓存 `F:/CodexData/user-cache`。

```powershell
& 'F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe' qa/seat-interaction-20261128/acceptance.cjs
& 'F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe' qa/seat-interaction-20261128/gallery-demo.cjs
```

浏览器验证使用两份脚本、两份结果 JSON、环境和源码指纹、十张截图与四张受控 PNG。邀请串只在测试进程中使用。

验证范围为同一台机器的隔离网页上下文与真实本机中继，不涵盖跨机、公网部署或安装包。AI 只验证席位配置，没有选择模组或调用真实模型。离线验证使用浏览器离线开关，不等于物理断网或中继进程故障测试。

本次席位交互由 Astra（gpt-6-astra，ultra）梳理交互与验收条件，Sol（gpt-6.1-sol，high）参与席位实现、资源协议和双浏览器操作。服务端实际服务层级、token 数与费用均无回执。

Windows 桌面版的隔离启动、图片导入和重开记录见[桌面验收](native-README.md)。本次构建的 x64 安装包为 45,029,938 字节，SHA-256 为 `97d4adbdfa1c9c599c4af74676473e0830737a9a01b63342c57f4ecf6965d98c`。前端及网络测试通过 848 项，配置为可选的测试跳过 18 项；协议测试通过 121 项。
