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
        summary: "当前网页不能调用本机 Codex。",
        detail: "仍可正常联机，或改用桌面应用整理模组。",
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
          summary: "Codex 尚未就绪。请完成安装和登录后重新检测。",
          detail: "请先安装 Codex，或安装并登录 OpenAI 的 VS Code 扩展，然后重新检测。",
        });
      } else if (!status.compatible) {
        setCodexFeedback({
          kind: "error",
          summary: "Codex 需要更新后才能使用。",
          detail: "更新 Codex 后，请重新检测。",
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
          summary: `Codex 已可使用${status.version ? ` · ${status.version}` : ""}`,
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
          ? "本次直连测试通过。"
          : "本次中继连接测试通过。",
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
    if (!window.confirm("确定清空此网站保存在浏览器中的所有房间、记录、模组、角色、附件和入房信息吗？删除后无法在这里恢复。桌面应用的数据不受影响。")) return;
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
          <p className="mt-2 text-sm leading-6 text-zinc-400">{isBrowserTrial ? "试玩使用当前站点的联机服务，可以在这里检查连接。" : "在这里设置 AI 服务和联机方式。"}</p>
        </header>
        <Panel className="grid gap-5">
          {isBrowserTrial ? (
            <p className="text-sm leading-6 text-zinc-400">试玩内置已准备好的模组与角色卡，实时 AI 暂未开放。</p>
          ) : <>
          <fieldset aria-label="AI 服务设置" className="grid gap-5" disabled={savingAi}>
          <legend className="mb-2 text-base font-semibold">AI 服务设置</legend>
          {!localAiAvailable && (
            <div role="status" aria-label="本地 AI 在当前网页不可用" className="rounded-lg border border-sky-900/70 bg-sky-950/20 p-4 text-sm leading-6 text-sky-100">
              <p className="font-medium">当前网页不能直接使用本机 Codex。</p>
              <p className="mt-1 text-xs text-sky-100/70">仍可正常联机。加入房间后，可以申请由房主生成角色草稿。</p>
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
          <Field label="AI 每轮阅读的资料" hint="精简模式按当前行动选取主持资料，也可同时精简 AI 队友的阅读内容。">
            <select
              aria-label="AI 每轮阅读的资料"
              value={keeperInputMode}
              onChange={(event) => setKeeperInputMode(event.target.value as KeeperInputMode)}
              className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm text-ink outline-none focus:border-brass"
            >
              <option value="standard">标准</option>
              <option value="compact">精简主持资料（实验）</option>
              <option value="economy">同时精简 AI 队友记录（实验）</option>
            </select>
          </Field>
          {parserProvider === "codex" ? (
            <div className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-300"><Bot className="h-4 w-4 text-brass" />Codex 是否可以使用</div>
              <p className="text-xs leading-5 text-zinc-500">检测通过后，可用 Codex 整理模组、生成角色草稿和辅助 NPC 发言。</p>
              <div className="flex items-center gap-3">
                <Button variant="secondary" disabled={checkingCodex || !localAiAvailable} onClick={() => void checkCodex()}><RefreshCw className="mr-2 h-4 w-4" />{checkingCodex ? "检测中…" : "检测 Codex"}</Button>
              </div>
              {!localAiAvailable && <p className="text-xs leading-5 text-zinc-500">当前网页无法检测本机 Codex 的安装和登录状态。</p>}
              {codexFeedback && (
                <div
                  role={codexFeedback.kind === "success" ? "status" : "alert"}
                  className={`rounded-md border p-3 text-sm ${codexFeedback.kind === "success"
                    ? "border-emerald-900/70 bg-emerald-950/20 text-emerald-300"
                    : "border-amber-900/70 bg-amber-950/20 text-amber-200"}`}
                >
                  <p>{codexFeedback.summary}</p>
                  {codexFeedback.detail && <details className="mt-1 text-xs leading-5 text-zinc-400">
                    <summary className="cursor-pointer">查看详情与操作说明</summary>
                    <p>{codexFeedback.detail}</p>
                  </details>}
                </div>
              )}
              <details className="rounded-md border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs text-zinc-500">
                <summary className="cursor-pointer text-zinc-400">高级设置与隐私说明</summary>
                <div className="mt-3 grid gap-3">
                  <Field label="Codex 模型（可选）" hint="留空使用 Codex 当前默认模型；通常不需要填写。">
                    <Input value={codexModel} onChange={(event) => setCodexModel(event.target.value)} placeholder="使用 Codex 默认模型" />
                  </Field>
                  <p className="leading-5">
                    {localAiRuntime === "web-bridge"
                      ? "使用 Codex 时，整理所需的内容会发送给 OpenAI。网页不会读取你的登录令牌。"
                      : localAiRuntime === "native"
                        ? "应用使用本机 Codex，整理所需的内容会发送给 OpenAI。应用不会读取或转发登录令牌。"
                        : "当前网页无法使用本机 Codex，可先保存模型偏好。"}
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
                  <p className="text-xs leading-5 text-zinc-500">此密钥可用于网页端 AI 车卡。模组整理和图片生成的可用方式，请以对应页面为准。</p>
                </>
              ) : (
                <>
                  <Field label="DeepSeek API Key" hint={hasKey ? "密钥已保存在 Windows 凭据管理器中，留空不会覆盖。" : "密钥保存在 Windows 凭据管理器中，不会写入角色或模组文件。"}>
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
              <Field label="联机服务器地址" hint="使用自建服务器时，请填写它的地址。">
                <Input aria-label="联机服务器地址" value={relayUrl} onChange={(event) => { setRelayUrlDraft(event.target.value); setRelayFeedback(undefined); }} />
              </Field>
              {isLoopbackRelayUrl(relayUrl) && <p className="text-xs text-amber-200">当前地址只能在这台电脑上使用。邀请其他设备前，请换用公网联机地址。</p>}
              <Button className="w-fit" variant="secondary" onClick={() => void saveRelaySettings()}><Save className="mr-2 h-4 w-4" />保存中继地址</Button>
              {relayFeedback && <p role={relayFeedback.kind === "error" ? "alert" : "status"} className="text-sm">{relayFeedback.summary}</p>}
            </fieldset>
          </details>
          </>}
          <details className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
            <summary className="cursor-pointer text-sm font-medium text-zinc-300">联机遇到问题？运行连接检查</summary>
            <div className="mt-4">
              <div className="mb-3 flex items-center gap-2 text-sm font-medium text-zinc-300">
                <RadioTower className="h-4 w-4 text-brass" />测试联机连接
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
                    {isLoopbackRelayUrl(diagnosticFeedback.testedUrl) ? "本机连接测试，尚未验证其他设备能否加入。" : "公网中继检查"} · {diagnosticFeedback.testedUrl}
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
              <p className="text-xs text-zinc-400">模组、角色和跑团记录保存在本机数据目录中，正常升级会保留。</p>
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
              <summary className="cursor-pointer text-sm font-medium text-amber-200">删除此网站保存的本机跑团资料</summary>
              <p className="mb-3 text-xs leading-5 text-amber-100/60">
                将清空此网站保存在浏览器中的所有房间、记录、模组、角色、附件和入房信息。删除后无法在这里恢复。桌面应用的数据不受影响。
              </p>
              <Button variant="danger" onClick={() => void clearBrowserDevelopmentData()}>
                <Trash2 className="mr-2 h-4 w-4" />删除全部本机跑团资料
              </Button>
            </details>
          )}
          {notice && <p role="status" className="text-sm text-emerald-400">{notice}</p>}
          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
          <details className="rounded-lg bg-zinc-950 p-4 text-xs leading-5 text-zinc-500">
            <summary className="cursor-pointer text-zinc-400"><KeyRound className="mr-2 inline h-4 w-4 text-brass" />联机隐私说明</summary>
            <p className="mt-3">直连通信经过加密。使用公共中继时，中继运营者可能读取转发的内容。当前版本尚未提供应用层端到端加密。</p>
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
    return "本次直连测试未通过。可以继续测试备用连接。";
  }
  if (/HTTP|fetch|network|中继节点|会合|Failed to fetch|连接被拒绝/iu.test(detail)) {
    return "没有连上中继服务。请检查网络和联机服务器地址，然后重试。";
  }
  return `${mode === "direct" ? "直连" : "备用连接"}检查没有完成，请稍后重试。`;
}
