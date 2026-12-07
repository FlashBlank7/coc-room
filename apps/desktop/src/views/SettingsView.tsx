import { useEffect, useState } from "react";
import { Bot, KeyRound, RadioTower, RefreshCw, Save, Trash2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { deleteDeepseekKey, getCodexStatus, hasDeepseekKey, saveDeepseekKey } from "../lib/module-parser";
import { clearWebDevelopmentData, getRepository } from "../data/repository";
import { isBrowserTrial, useAppStore, type DeepseekTeammateModel, type KeeperInputMode, type ModuleParserProvider } from "../store/app-store";
import { Button } from "../components/ui/Button";
import { Field, Input } from "../components/ui/Field";
import { Panel } from "../components/ui/Panel";
import { isLoopbackRelayUrl, validateRelayOrigin } from "../lib/relay-url";
import { runNetworkDiagnostic, type NetworkDiagnosticMode } from "../lib/network-diagnostic";
import { clearWebDevelopmentAssetData } from "../lib/asset-store";
import { clearWebDevelopmentSeatCredentialData } from "../lib/seat-credentials";
import { canExecuteLocalAi, getLocalAiRuntime } from "../lib/runtime-capabilities";

interface DiagnosticFeedback {
  kind: "success" | "error";
  summary: string;
  detail: string;
  testedUrl?: string;
  inputUrl: string;
}

interface CodexFeedback {
  kind: "success" | "error";
  summary: string;
  detail?: string;
}

interface CodexExecutableConfig {
  discoveredPath?: string | null;
  overridePath?: string | null;
}

interface DesktopStorageInfo {
  dataDir: string;
  databaseFile: string;
}

const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

export function SettingsView() {
  const localAiRuntime = getLocalAiRuntime();
  const isWebDevelopment = localAiRuntime !== "native";
  const localAiAvailable = canExecuteLocalAi(localAiRuntime);
  const savedRelayUrl = useAppStore((state) => state.relayUrl);
  const savedParserProvider = useAppStore((state) => state.parserProvider);
  const savedCodexModel = useAppStore((state) => state.codexModel);
  const savedDeepseekModel = useAppStore((state) => state.deepseekModel);
  const savedKeeperInputMode = useAppStore((state) => state.keeperInputMode);
  const savedDeepseekTeammateModel = useAppStore((state) => state.deepseekTeammateModel);
  const setRelayUrl = useAppStore((state) => state.setRelayUrl);
  const commitParserProvider = useAppStore((state) => state.setParserProvider);
  const commitCodexModel = useAppStore((state) => state.setCodexModel);
  const commitDeepseekModel = useAppStore((state) => state.setDeepseekModel);
  const commitKeeperInputMode = useAppStore((state) => state.setKeeperInputMode);
  const commitDeepseekTeammateModel = useAppStore((state) => state.setDeepseekTeammateModel);
  const [relayUrl, setRelayUrlDraft] = useState(savedRelayUrl);
  const [parserProvider, setParserProvider] = useState<ModuleParserProvider>(savedParserProvider);
  const [codexModel, setCodexModel] = useState(savedCodexModel);
  const [deepseekModel, setDeepseekModel] = useState(savedDeepseekModel);
  const [keeperInputMode, setKeeperInputMode] = useState<KeeperInputMode>(savedKeeperInputMode);
  const [deepseekTeammateModel, setDeepseekTeammateModel] = useState<DeepseekTeammateModel>(savedDeepseekTeammateModel);
  const [key, setKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [browserKey, setBrowserKey] = useState("");
  const [hasBrowserKey, setHasBrowserKey] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [savingAi, setSavingAi] = useState(false);
  const [savingRelay, setSavingRelay] = useState(false);
  const [relayFeedback, setRelayFeedback] = useState<CodexFeedback>();
  const [diagnosticMode, setDiagnosticMode] = useState<NetworkDiagnosticMode>();
  const [diagnosticFeedback, setDiagnosticFeedback] = useState<DiagnosticFeedback>();
  const [codexFeedback, setCodexFeedback] = useState<CodexFeedback>();
  const [checkingCodex, setCheckingCodex] = useState(false);
  const [codexExecutable, setCodexExecutable] = useState<CodexExecutableConfig>();
  const [codexPath, setCodexPath] = useState("");
  const [pathBusy, setPathBusy] = useState(false);
  const [pathFeedback, setPathFeedback] = useState<CodexFeedback>();
  const [storageInfo, setStorageInfo] = useState<DesktopStorageInfo>();
  const [storageError, setStorageError] = useState<string>();
  const [openingStorage, setOpeningStorage] = useState(false);

  useEffect(() => {
    if (isWebDevelopment) return;
    let active = true;
    void invoke<CodexExecutableConfig>("get_codex_executable_config").then((config) => {
      if (!active) return;
      setCodexExecutable(config);
      setCodexPath(config.overridePath ?? "");
    }).catch((cause) => {
      if (active) setPathFeedback({ kind: "error", summary: "无法读取 Codex 路径设置。", detail: errorMessage(cause) });
    });
    void invoke<DesktopStorageInfo>("get_desktop_storage_info", { openInExplorer: false }).then((info) => {
      if (active) setStorageInfo(info);
    }).catch((cause) => {
      if (active) setStorageError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [isWebDevelopment]);
  useEffect(() => {
    if (!localAiAvailable) {
      setHasKey(false);
      return;
    }
    void hasDeepseekKey().then(setHasKey).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [localAiAvailable]);
  useEffect(() => {
    // The deployed web page has no bridge/keyring; its DeepSeek key lives in
    // this browser's local settings and is sent only to api.deepseek.com.
    void getRepository()
      .then((repository) => repository.getSetting("deepseekApiKey"))
      .then((stored) => setHasBrowserKey(Boolean(stored?.trim())))
      .catch(() => undefined);
  }, []);
  useEffect(() => setParserProvider(savedParserProvider), [savedParserProvider]);
  useEffect(() => setRelayUrlDraft(savedRelayUrl), [savedRelayUrl]);
  useEffect(() => setCodexModel(savedCodexModel), [savedCodexModel]);
  useEffect(() => setDeepseekModel(savedDeepseekModel), [savedDeepseekModel]);
  useEffect(() => setKeeperInputMode(savedKeeperInputMode), [savedKeeperInputMode]);
  useEffect(() => setDeepseekTeammateModel(savedDeepseekTeammateModel), [savedDeepseekTeammateModel]);

  const saveAiSettings = async () => {
    if (savingAi) return;
    setSavingAi(true);
    try {
      const normalizedCodexModel = codexModel.trim();
      const normalizedDeepseekModel = deepseekModel.trim();
      if (normalizedCodexModel && !/^[A-Za-z0-9._-]{1,100}$/.test(normalizedCodexModel)) throw new Error("Codex 模型名只能包含字母、数字、点、下划线或连字符");
      if (parserProvider === "deepseek" && !/^[A-Za-z0-9._-]{1,100}$/.test(normalizedDeepseekModel)) throw new Error("DeepSeek 模型名只能包含字母、数字、点、下划线或连字符");
      const repository = await getRepository();
      // Persist credentials first. A failed keyring write must not change the
      // active provider or leave the repository set to the unusable provider.
      if (!isWebDevelopment && parserProvider === "deepseek" && key.trim()) {
        await saveDeepseekKey(key.trim());
        setKey("");
        setHasKey(true);
      }
      if (isWebDevelopment && browserKey.trim()) {
        await repository.setSetting("deepseekApiKey", browserKey.trim());
        setBrowserKey("");
        setHasBrowserKey(true);
      }
      await repository.setSetting("codexModel", normalizedCodexModel);
      await repository.setSetting("deepseekModel", normalizedDeepseekModel);
      await repository.setSetting("keeperInputMode", keeperInputMode);
      await repository.setSetting("deepseekTeammateModel", deepseekTeammateModel);
      await repository.setSetting("moduleParserProvider", parserProvider);
      commitParserProvider(parserProvider);
      commitCodexModel(normalizedCodexModel);
      commitDeepseekModel(normalizedDeepseekModel);
      commitKeeperInputMode(keeperInputMode);
      commitDeepseekTeammateModel(deepseekTeammateModel);
      setError(undefined);
      setNotice("AI 服务设置已保存");
    } catch (cause) {
      setNotice(undefined);
      setError(errorMessage(cause));
    } finally {
      setSavingAi(false);
    }
  };

  const saveRelaySettings = async () => {
    if (savingRelay) return;
    setSavingRelay(true);
    try {
      const normalized = validateRelayOrigin(relayUrl);
      await (await getRepository()).setSetting("relayUrl", normalized);
      setRelayUrl(normalized);
      setRelayUrlDraft(normalized);
      setRelayFeedback({ kind: "success", summary: "联机中继地址已保存。" });
    } catch (cause) {
      setRelayFeedback({ kind: "error", summary: errorMessage(cause) });
    } finally {
      setSavingRelay(false);
    }
  };

  const saveCodexPath = async (path: string | null) => {
    if (isWebDevelopment || pathBusy) return;
    setPathBusy(true);
    setPathFeedback(undefined);
    try {
      const config = await invoke<CodexExecutableConfig>("set_codex_executable_override", { path });
      setCodexExecutable(config);
      setCodexPath(config.overridePath ?? "");
      setCodexFeedback(undefined);
      setPathFeedback({ kind: "success", summary: path ? "已保存 Codex 路径。" : "已恢复自动查找。" });
    } catch (cause) {
      setPathFeedback({ kind: "error", summary: "未能保存 Codex 路径。", detail: errorMessage(cause) });
    } finally {
      setPathBusy(false);
    }
  };

  const openDataDirectory = async () => {
    if (isWebDevelopment || openingStorage) return;
    setOpeningStorage(true);
    setStorageError(undefined);
    try {
      setStorageInfo(await invoke<DesktopStorageInfo>("get_desktop_storage_info", { openInExplorer: true }));
    } catch (cause) {
      setStorageError(errorMessage(cause));
    } finally {
      setOpeningStorage(false);
    }
  };

  const checkCodex = async () => {
    if (!localAiAvailable) {
      setCodexFeedback({
        kind: "error",
        summary: "这个网页会话没有本地 AI 执行能力。",
        detail: "它仍可用于联机与界面调试。需要在本机整理模组时，请打开带安全桥的 KP 开发页。",
      });
      return;
    }
    setCheckingCodex(true);
    setCodexFeedback(undefined);
    try {
      const status = await getCodexStatus();
      if (!isWebDevelopment && (status.discoveredPath !== undefined || status.overridePath !== undefined)) {
        setCodexExecutable((config) => ({
          discoveredPath: status.discoveredPath !== undefined ? status.discoveredPath : config?.discoveredPath,
          overridePath: status.overridePath !== undefined ? status.overridePath : config?.overridePath,
        }));
      }
      if (!status.installed) {
        setCodexFeedback({
          kind: "error",
          summary: "这台电脑还不能使用 Codex。",
          detail: "请先安装 Codex，或安装并登录 OpenAI 的 VS Code 扩展，然后重新检测。",
        });
      } else if (!status.compatible) {
        setCodexFeedback({
          kind: "error",
          summary: "Codex 需要更新后才能使用。",
          detail: "当前程序没有通过兼容性检查；更新 Codex 后重新检测。",
        });
      } else if (!status.authenticated) {
        setCodexFeedback({
          kind: "error",
          summary: "Codex 已安装，但还没有登录。",
          detail: "请在终端运行 codex login，完成后回到这里重新检测。",
        });
      } else {
        setCodexFeedback({
          kind: "success",
          summary: `文字整理与草稿功能已就绪${status.version ? ` · ${status.version}` : ""}`,
        });
      }
    } catch (cause) {
      setCodexFeedback({
        kind: "error",
        summary: "没有完成 Codex 检测，请稍后重试。",
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setCheckingCodex(false);
    }
  };

  const removeKey = async () => {
    if (savingAi) return;
    setKey("");
    setBrowserKey("");
    setSavingAi(true);
    try {
      if (isWebDevelopment) {
        await (await getRepository()).setSetting("deepseekApiKey", "");
        setHasBrowserKey(false);
      } else {
        await deleteDeepseekKey();
        setHasKey(false);
      }
      setError(undefined);
      setNotice(isWebDevelopment ? "已删除此浏览器保存的 DeepSeek Key" : "API Key 已从凭据管理器移除");
    } catch (cause) {
      setNotice(undefined);
      setError(errorMessage(cause));
    } finally {
      setSavingAi(false);
    }
  };

  const runDiagnostic = async (mode: NetworkDiagnosticMode) => {
    setDiagnosticMode(mode);
    setDiagnosticFeedback(undefined);
    let testedUrl: string | undefined;
    try {
      testedUrl = validateRelayOrigin(relayUrl);
      const result = await runNetworkDiagnostic(testedUrl, mode);
      setDiagnosticFeedback({
        kind: "success",
        testedUrl,
        inputUrl: relayUrl,
        summary: mode === "direct"
          ? "直连可用。跑团时会优先使用这条连接。"
          : "备用连接可用。直连失败时仍可继续联机。",
        detail: `本次完整传输了 ${formatDataSize(result.payloadBytes)}，用时 ${formatDuration(result.durationMs)}。`,
      });
    } catch (cause) {
      const detail = errorMessage(cause);
      setDiagnosticFeedback({
        kind: "error",
        testedUrl,
        inputUrl: relayUrl,
        summary: testedUrl ? humanizeDiagnosticFailure(detail, mode) : "地址无效，未运行连接检查。",
        detail,
      });
    } finally {
      setDiagnosticMode(undefined);
    }
  };

  const diagnosticStale = diagnosticFeedback && relayUrl !== diagnosticFeedback.inputUrl;
  const pathControlsDisabled = pathBusy || (!codexExecutable && !pathFeedback);

  const clearBrowserDevelopmentData = async () => {
    if (window.__TAURI_INTERNALS__) return;
    if (!window.confirm("确认清空这个浏览器源中的 CoC Room 开发数据？房间、记录、模组、角色、资源和开发席位凭据都会删除，桌面端 SQLite 不受影响。")) return;
    setNotice(undefined);
    setError(undefined);
    try {
      await clearWebDevelopmentData();
      await clearWebDevelopmentAssetData();
      await clearWebDevelopmentSeatCredentialData();
      window.location.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return (
    <div className="h-full overflow-y-auto p-8">
      <div className="mx-auto max-w-2xl">
        <header className="mb-6">
          <p className="text-xs uppercase tracking-[.3em] text-brass">偏好与故障排查</p>
          <h1 className="mt-2 font-serif text-3xl">设置</h1>
          <p className="mt-2 text-sm leading-6 text-zinc-400">{isBrowserTrial ? "试玩使用当前站点的联机服务，可以在这里检查连接。" : "通常不需要来这里。更换 AI 文字服务或联机遇到问题时再调整。"}</p>
        </header>
        <Panel className="grid gap-5">
          {isBrowserTrial ? (
            <p className="text-sm leading-6 text-zinc-400">试玩内置已准备好的模组与角色卡，实时 AI 暂未开放。</p>
          ) : <>
          <fieldset aria-label="AI 服务设置" className="grid gap-5" disabled={savingAi}>
          <legend className="mb-2 text-base font-semibold">AI 服务设置</legend>
          {!localAiAvailable && (
            <div role="status" aria-label="本地 AI 在当前网页不可用" className="rounded-lg border border-sky-900/70 bg-sky-950/20 p-4 text-sm leading-6 text-sky-100">
              <p className="font-medium">当前页面可以联机和调试界面，但不能直接运行本机 AI。</p>
              <p className="mt-1 text-xs text-sky-100/70">双端联调时这是玩家页的预期安全边界；KP 页或 <code className="select-all text-sky-200">pnpm dev</code> 启动的页面才会连接本地安全桥。玩家在房间里申请角色草稿时，仍可由 KP 代为执行。</p>
            </div>
          )}
          <Field label="AI 文字服务" hint="同一选择用于模组整理、角色草稿和 NPC 文字辅助；只有你主动改成 DeepSeek 时才会调用 DeepSeek。">
            <select
              aria-label="AI 文字服务"
              value={parserProvider}
              onChange={(event) => setParserProvider(event.target.value as ModuleParserProvider)}
              className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm text-ink outline-none focus:border-brass"
            >
              <option value="codex">使用已登录的 Codex（推荐）</option>
              <option value="deepseek">使用 DeepSeek</option>
            </select>
          </Field>
          <Field label="AI KP 输入" hint="省量模式按当前行动选取主持资料，也会精简 AI 队友每轮阅读的记录。">
            <select
              aria-label="AI KP 输入"
              value={keeperInputMode}
              onChange={(event) => setKeeperInputMode(event.target.value as KeeperInputMode)}
              className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm text-ink outline-none focus:border-brass"
            >
              <option value="standard">标准</option>
              <option value="compact">精简（实验）</option>
              <option value="economy">整桌省量（实验）</option>
            </select>
          </Field>
          {parserProvider === "codex" ? (
            <div className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-300"><Bot className="h-4 w-4 text-brass" />Codex 是否可以使用</div>
              <p className="text-xs leading-5 text-zinc-500">这项准备状态也会影响角色草稿和 NPC 文字辅助；各入口仍在对应页面，跑团时不用回到设置。检测不会要求你把登录凭据粘贴进应用。</p>
              <div className="flex items-center gap-3">
                <Button variant="secondary" disabled={checkingCodex || !localAiAvailable} onClick={() => void checkCodex()}><RefreshCw className="mr-2 h-4 w-4" />{checkingCodex ? "检测中…" : "检测 Codex"}</Button>
              </div>
              {!localAiAvailable && <p className="text-xs leading-5 text-zinc-500">当前页面未连接本地安全桥，因此不会伪装成“Codex 未安装”或尝试读取登录状态。</p>}
              {codexFeedback && (
                <div
                  role={codexFeedback.kind === "success" ? "status" : "alert"}
                  className={`rounded-md border p-3 text-sm ${codexFeedback.kind === "success"
                    ? "border-emerald-900/70 bg-emerald-950/20 text-emerald-300"
                    : "border-amber-900/70 bg-amber-950/20 text-amber-200"}`}
                >
                  <p>{codexFeedback.summary}</p>
                  {codexFeedback.detail && <p className="mt-1 text-xs leading-5 text-zinc-400">{codexFeedback.detail}</p>}
                </div>
              )}
              <details className="rounded-md border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs text-zinc-500">
                <summary className="cursor-pointer text-zinc-400">高级：指定模型与查看数据流向</summary>
                <div className="mt-3 grid gap-3">
                  <Field label="Codex 模型（可选）" hint="留空使用 Codex 当前默认模型；通常不需要填写。">
                    <Input value={codexModel} onChange={(event) => setCodexModel(event.target.value)} placeholder="使用 Codex 默认模型" />
                  </Field>
                  <p className="leading-5">
                    {localAiRuntime === "web-bridge"
                      ? "网页把固定的解析任务交给当前本地开发进程，再复用 Codex CLI 登录。模组正文会发送到 OpenAI，但网页拿不到登录令牌。"
                      : localAiRuntime === "native"
                        ? "应用只启动本机发现的 Codex CLI，不读取或转发登录令牌。模组正文会发送到 OpenAI。"
                        : "当前页面没有本地 AI 执行通道；这里保存的只是下次在 KP/桌面环境使用的偏好。"}
                  </p>
                </div>
              </details>
            </div>
          ) : (
            <div className="grid gap-4 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
              <Field label="DeepSeek 模型">
                <Input value={deepseekModel} onChange={(event) => setDeepseekModel(event.target.value)} />
              </Field>
              <Field label="AI 调查员队友" hint="只影响同桌 AI 调查员的后续发言；KP 继续使用上面的模型。">
                <select
                  aria-label="AI 调查员队友"
                  value={deepseekTeammateModel}
                  onChange={(event) => setDeepseekTeammateModel(event.target.value as DeepseekTeammateModel)}
                  className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm text-ink outline-none focus:border-brass"
                >
                  <option value="follow">跟随当前模型</option>
                  <option value="deepseek-flash">使用 DeepSeek Flash</option>
                </select>
              </Field>
              {isWebDevelopment ? (
                <>
                  <Field label="DeepSeek API Key" hint={hasBrowserKey ? "已保存在此浏览器；留空不会覆盖。" : "只保存在此浏览器的本地数据里，调用时直接发给 api.deepseek.com，不经过任何中转服务器。"}>
                    <Input type="password" autoComplete="off" value={browserKey} onChange={(event) => setBrowserKey(event.target.value)} placeholder={hasBrowserKey ? "••••••••••••" : "sk-…"} />
                  </Field>
                  {hasBrowserKey && <Button variant="danger" className="w-fit" onClick={() => void removeKey()}><Trash2 className="mr-2 h-4 w-4" />删除 Key</Button>}
                  <p className="text-xs leading-5 text-zinc-500">网页端车卡会用这把 Key 从浏览器直连 DeepSeek；图片生成与模组解析仍需本机 Codex（KP 开发页）。</p>
                </>
              ) : (
                <>
                  <Field label="DeepSeek API Key" hint={hasKey ? "已安全保存到 Windows Credential Manager；留空不会覆盖。" : "不会写入 SQLite、日志或命令行。"}>
                    <Input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} placeholder={hasKey ? "••••••••••••" : "sk-…"} />
                  </Field>
                  {hasKey && <Button variant="danger" className="w-fit" onClick={() => void removeKey()}><Trash2 className="mr-2 h-4 w-4" />删除 Key</Button>}
                </>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void saveAiSettings()}><Save className="mr-2 h-4 w-4" />保存 AI 设置</Button>
          </div>
          </fieldset>
          {!isWebDevelopment && (
            <details className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
              <summary className="cursor-pointer text-sm font-medium text-zinc-300">Codex 可执行文件</summary>
              <div className="mt-3 grid gap-3">
                <p className="break-all text-xs text-zinc-400">自动发现路径：{codexExecutable?.discoveredPath ?? (codexExecutable ? "未找到" : "尚未读取")}</p>
                <p className="break-all text-xs text-zinc-400">当前自定义路径：{codexExecutable?.overridePath ?? "无"}</p>
                <Field label="自定义 codex.exe 路径" hint="请填写可执行文件的完整路径。留空保存会恢复自动查找。">
                  <Input aria-label="自定义 codex.exe 路径" value={codexPath} disabled={pathControlsDisabled} onChange={(event) => setCodexPath(event.target.value)} />
                </Field>
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" disabled={pathControlsDisabled} onClick={() => void saveCodexPath(codexPath.trim() || null)}>保存路径</Button>
                  <Button variant="ghost" disabled={pathControlsDisabled} onClick={() => void saveCodexPath(null)}>恢复自动查找</Button>
                </div>
                {pathFeedback && <p role={pathFeedback.kind === "error" ? "alert" : "status"} className="break-words text-sm">{pathFeedback.summary} {pathFeedback.detail}</p>}
              </div>
            </details>
          )}
          <details className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
            <summary className="cursor-pointer text-sm font-medium text-zinc-300">房间连接设置（通常不用改）</summary>
            <fieldset aria-label="联机中继设置" className="mt-4 grid gap-3" disabled={savingRelay}>
              <Field label="公网信令/中继节点" hint="只有自建服务器或开发调试时才需要修改。">
                <Input aria-label="公网信令/中继节点" value={relayUrl} onChange={(event) => { setRelayUrlDraft(event.target.value); setRelayFeedback(undefined); }} />
              </Field>
              {isLoopbackRelayUrl(relayUrl) && <p className="text-xs text-amber-200">这是本机回环地址，只能在这台电脑上使用。邀请异地朋友需要公网 HTTPS 中继。</p>}
              <Button className="w-fit" variant="secondary" onClick={() => void saveRelaySettings()}><Save className="mr-2 h-4 w-4" />保存中继地址</Button>
              {relayFeedback && <p role={relayFeedback.kind === "error" ? "alert" : "status"} className="text-sm">{relayFeedback.summary}</p>}
            </fieldset>
          </details>
          </>}
          <details className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
            <summary className="cursor-pointer text-sm font-medium text-zinc-300">联机遇到问题？运行连接检查</summary>
            <div className="mt-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-medium text-zinc-300">
                <RadioTower className="h-4 w-4 text-brass" />检查这台电脑的联机路径
              </div>
              <p className="mb-3 text-xs leading-5 text-zinc-500">会创建一个临时测试房间并发送测试内容，不会写入跑团记录。</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" disabled={diagnosticMode !== undefined} onClick={() => void runDiagnostic("direct")}>
                  {diagnosticMode === "direct" ? "直连检测中…" : "检测直连"}
                </Button>
                <Button variant="secondary" disabled={diagnosticMode !== undefined} onClick={() => void runDiagnostic("relay")}>
                  {diagnosticMode === "relay" ? "备用连接检测中…" : "检测备用连接"}
                </Button>
              </div>
              {diagnosticFeedback && (
                <div
                  role={diagnosticFeedback.kind === "success" ? "status" : "alert"}
                  className={`mt-4 rounded-md border p-3 text-sm ${diagnosticFeedback.kind === "success"
                    ? "border-emerald-900/70 bg-emerald-950/20 text-emerald-300"
                    : "border-red-900/70 bg-red-950/20 text-red-300"}`}
                >
                  <p>{diagnosticFeedback.summary}</p>
                  {diagnosticFeedback.testedUrl && <p className="mt-1 break-all text-xs">
                    {isLoopbackRelayUrl(diagnosticFeedback.testedUrl) ? "本机回环联调检查（不含跨机公网验证）" : "公网中继检查"} · {diagnosticFeedback.testedUrl}
                  </p>}
                  {diagnosticStale && <p className="mt-1 text-xs text-amber-200">中继地址已编辑，以上是旧结果。请对当前地址重新检查。</p>}
                  <details className="mt-2 text-xs text-zinc-400">
                    <summary className="cursor-pointer">查看本次检查详情</summary>
                    <p className="mt-2 whitespace-pre-wrap break-words">{diagnosticFeedback.detail}</p>
                  </details>
                </div>
              )}
            </div>
          </details>
          {!isWebDevelopment && (
            <section aria-label="桌面数据目录" className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 text-sm">
              <h2 className="font-medium text-zinc-300">桌面数据目录</h2>
              <p className="text-xs text-zinc-400">模组、资源与 SQLite 数据使用本机 AppData，不在程序安装目录内，正常升级会保留。</p>
              {storageInfo && <>
                <p className="break-all text-xs">数据目录：{storageInfo.dataDir}</p>
                <p className="break-all text-xs">SQLite 数据库：{storageInfo.databaseFile}</p>
              </>}
              <Button variant="secondary" className="w-fit" disabled={openingStorage} onClick={() => void openDataDirectory()}>打开数据目录</Button>
              {storageError && <p role="alert" className="break-words text-xs text-red-300">{storageError}</p>}
            </section>
          )}
          {isWebDevelopment && (
            <details className="rounded-lg border border-amber-900/70 bg-amber-950/20 p-4">
              <summary className="cursor-pointer text-sm font-medium text-amber-200">开发调试：重置网页数据</summary>
              <p className="mb-3 text-xs leading-5 text-amber-100/60">
                当前网页里的房间、记录、模组、角色和资源都会删除；桌面端数据不受影响。
              </p>
              <Button variant="danger" onClick={() => void clearBrowserDevelopmentData()}>
                <Trash2 className="mr-2 h-4 w-4" />清空网页开发数据
              </Button>
            </details>
          )}
          {notice && <p role="status" className="text-sm text-emerald-400">{notice}</p>}
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <details className="rounded-lg bg-zinc-950 p-4 text-xs leading-5 text-zinc-500">
            <summary className="cursor-pointer text-zinc-400"><KeyRound className="mr-2 inline h-4 w-4 text-brass" />联机隐私说明</summary>
            <p className="mt-3">直连内容会加密传输；直连失败改用公共备用节点时，节点运营者理论上可以读取经过它转发的正文。当前版本尚未提供应用层端到端加密。</p>
          </details>
        </Panel>
      </div>
    </div>
  );
}

function formatDataSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  return `${(bytes / 1_024).toFixed(bytes < 10 * 1_024 ? 1 : 0)} KB`;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return "不到 1 秒";
  return `约 ${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)} 秒`;
}

function humanizeDiagnosticFailure(detail: string, mode: NetworkDiagnosticMode): string {
  if (mode === "direct" && /WebRTC|DataChannel|直连|ICE/iu.test(detail)) {
    return "这台电脑目前无法直连。房间仍可使用备用连接，请继续检测备用连接。";
  }
  if (/HTTP|fetch|network|中继节点|会合|Failed to fetch|连接被拒绝/iu.test(detail)) {
    return "没有连上备用节点。请检查网络和上面的节点地址，然后重试。";
  }
  return `${mode === "direct" ? "直连" : "备用连接"}检查没有完成，请稍后重试。`;
}
