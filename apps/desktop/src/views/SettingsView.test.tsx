// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getRepository } from "../data/repository";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store/app-store";
import { SettingsView } from "./SettingsView";

const { getCodexStatus, runNetworkDiagnostic, hasDeepseekKey, saveDeepseekKey, deleteDeepseekKey } = vi.hoisted(() => ({
  getCodexStatus: vi.fn(),
  runNetworkDiagnostic: vi.fn(),
  hasDeepseekKey: vi.fn(),
  saveDeepseekKey: vi.fn(),
  deleteDeepseekKey: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(),
}));

vi.mock("../lib/network-diagnostic", () => ({
  runNetworkDiagnostic,
}));

vi.mock("../lib/module-parser", () => ({
  hasDeepseekKey,
  saveDeepseekKey,
  deleteDeepseekKey,
  getCodexStatus,
}));

describe("SettingsView network diagnostics", () => {
  beforeEach(async () => {
    document.head.innerHTML = '<meta name="coc-room-local-ai-token" content="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">';
    runNetworkDiagnostic.mockReset().mockResolvedValue({
      mode: "relay",
      hostPath: "relay",
      playerPath: "relay",
      durationMs: 123,
      payloadBytes: 100_000,
    });
    getCodexStatus.mockReset().mockResolvedValue({
      installed: true,
      compatible: true,
      authenticated: true,
      version: "codex-cli test",
    });
    hasDeepseekKey.mockReset().mockResolvedValue(false);
    saveDeepseekKey.mockReset().mockResolvedValue(undefined);
    deleteDeepseekKey.mockReset().mockResolvedValue(undefined);
    vi.mocked(invoke).mockReset().mockImplementation(async (command) => (
      command === "get_desktop_storage_info" ? { dataDir: "F:/AppData/CoC Room", databaseFile: "F:/Config/CoC Room/coc-room.db" }
        : { overridePath: null, discoveredPath: "F:/Tools/codex.exe" }
    ));
    useAppStore.getState().setRelayUrl("http://127.0.0.1:8787");
    useAppStore.getState().setParserProvider("codex");
    useAppStore.getState().setCodexModel("");
    useAppStore.getState().setDeepseekModel("deepseek-v4-flash");
    useAppStore.getState().setKeeperInputMode("standard");
    useAppStore.getState().setDeepseekTeammateModel("follow");
    await (await getRepository()).setSetting("moduleParserProvider", "codex");
    await (await getRepository()).setSetting("deepseekApiKey", "");
  });

  afterEach(() => {
    cleanup();
    document.head.innerHTML = "";
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    vi.clearAllMocks();
  });

  it("keeps low-frequency network and development controls out of the default task", () => {
    render(<SettingsView />);

    const connectionCheck = screen.getByText("联机遇到问题？运行连接检查").closest("details") as HTMLDetailsElement;
    const developmentReset = screen.getByText("删除此网站保存的本机跑团资料").closest("details") as HTMLDetailsElement;
    expect(connectionCheck.open).toBe(false);
    expect(developmentReset.open).toBe(false);

    fireEvent.click(screen.getByText("联机遇到问题？运行连接检查"));
    expect(connectionCheck.open).toBe(true);
  });

  it("reports the forced relay check in player-facing language and keeps measurements secondary", async () => {
    render(<SettingsView />);

    fireEvent.click(screen.getByText("联机遇到问题？运行连接检查"));
    fireEvent.click(screen.getByRole("button", { name: "检测备用连接" }));

    await waitFor(() => expect(runNetworkDiagnostic).toHaveBeenCalledWith(
      "http://127.0.0.1:8787",
      "relay",
    ));
    const result = await screen.findByRole("status");
    expect(result).toHaveTextContent("本次中继连接测试通过。");
    expect(result).toHaveTextContent("本机连接测试，尚未验证其他设备能否加入。 · http://127.0.0.1:8787");
    expect(screen.queryByText(/100,000 字节/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("查看本次检查详情"));
    expect(screen.getByText(/98 KB/)).toHaveTextContent("不到 1 秒");
    fireEvent.click(screen.getByText("房间连接设置（通常不用改）"));
    fireEvent.change(screen.getByLabelText("联机服务器地址"), { target: { value: "https://other.example.test" } });
    expect(result).toHaveTextContent("以上是旧结果");
    expect(result).not.toHaveTextContent("https://other.example.test");
  });

  it("explains a failed direct check without requiring WebRTC knowledge", async () => {
    runNetworkDiagnostic.mockRejectedValueOnce(new Error("WebRTC DataChannel 未能建立: ICE timeout"));
    render(<SettingsView />);

    fireEvent.click(screen.getByText("联机遇到问题？运行连接检查"));
    fireEvent.click(screen.getByRole("button", { name: "检测直连" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("本次直连测试未通过。可以继续测试备用连接。");
    const detail = screen.getByText("查看本次检查详情").closest("details") as HTMLDetailsElement;
    expect(detail.open).toBe(false);
    fireEvent.click(screen.getByText("查看本次检查详情"));
    expect(detail.open).toBe(true);
    expect(alert).toHaveTextContent("WebRTC DataChannel 未能建立");
  });

  it("checks the local Codex installation without requesting an API key", async () => {
    render(<SettingsView />);

    fireEvent.click(screen.getByRole("button", { name: "检测 Codex" }));

    await waitFor(() => expect(getCodexStatus).toHaveBeenCalledOnce());
    expect(await screen.findByRole("status")).toHaveTextContent("Codex 已可使用");
    expect(screen.getByRole("status")).toHaveTextContent("codex-cli test");
    expect(screen.queryByLabelText("DeepSeek API Key")).toBeNull();
  });

  it("does not pretend the bridge-less player page can inspect host AI credentials", async () => {
    document.head.innerHTML = "";
    render(<SettingsView />);

    expect(screen.getByRole("status", { name: "本地 AI 在当前网页不可用" })).toHaveTextContent("当前网页不能直接使用本机 Codex。");
    expect(screen.getByRole("button", { name: "检测 Codex" })).toBeDisabled();
    expect(screen.getByText("当前网页无法检测本机 Codex 的安装和登录状态。")).toBeInTheDocument();
    expect(getCodexStatus).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("AI 文字服务"), { target: { value: "deepseek" } });
    // A bridge-less web page still cannot inspect host credentials, but it now
    // offers its own browser-stored key for direct DeepSeek calls.
    expect(screen.getByPlaceholderText("sk-…")).toBeInTheDocument();
    expect(screen.getByText(/只保存在此浏览器/)).toBeInTheDocument();
    expect(screen.queryByText("尚未检测到本机凭据")).not.toBeInTheDocument();
  });

  it("shows an unavailable Codex action next to the check instead of below the settings page", async () => {
    getCodexStatus.mockResolvedValueOnce({
      installed: true,
      compatible: true,
      authenticated: false,
      version: "codex-cli test",
    });
    render(<SettingsView />);

    const codexCard = screen.getByText("Codex 是否可以使用").parentElement!;
    expect(within(codexCard).getByText("检测通过后，可用 Codex 整理模组、生成角色草稿和辅助 NPC 发言。")).toBeInTheDocument();
    fireEvent.click(within(codexCard).getByRole("button", { name: "检测 Codex" }));

    const feedback = await within(codexCard).findByRole("alert");
    expect(feedback).toHaveTextContent("Codex 已安装，但还没有登录");
    expect(feedback).toHaveTextContent("codex login");
  });

  it("uses a provider draft until settings are saved", async () => {
    render(<SettingsView />);

    fireEvent.change(screen.getByLabelText("AI 文字服务"), {
      target: { value: "deepseek" },
    });
    expect(screen.getByPlaceholderText("sk-…")).toBeInTheDocument();
    expect(useAppStore.getState().parserProvider).toBe("codex");

    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));

    await waitFor(() => expect(useAppStore.getState().parserProvider).toBe("deepseek"));
    expect(await (await getRepository()).getSetting("moduleParserProvider")).toBe("deepseek");
  });

  it("defaults KP input to standard and saves the experimental compact choice with existing settings", async () => {
    const first = render(<SettingsView />);
    expect(screen.getByLabelText("AI 每轮阅读的资料")).toHaveValue("standard");
    fireEvent.change(screen.getByLabelText("AI 每轮阅读的资料"), { target: { value: "compact" } });
    expect(useAppStore.getState().keeperInputMode).toBe("standard");
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    await waitFor(() => expect(useAppStore.getState().keeperInputMode).toBe("compact"));
    expect(await (await getRepository()).getSetting("keeperInputMode")).toBe("compact");
    first.unmount();
    render(<SettingsView />);
    expect(screen.getByLabelText("AI 每轮阅读的资料")).toHaveValue("compact");
    fireEvent.change(screen.getByLabelText("AI 每轮阅读的资料"), { target: { value: "standard" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    await waitFor(() => expect(useAppStore.getState().keeperInputMode).toBe("standard"));
    expect(await (await getRepository()).getSetting("keeperInputMode")).toBe("standard");
  });

  it("offers the teammate model only for DeepSeek and saves it independently of the KP model", async () => {
    useAppStore.getState().setDeepseekModel("deepseek-v4-pro");
    const first = render(<SettingsView />);
    expect(screen.queryByLabelText("AI 调查员队友")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("AI 文字服务"), { target: { value: "deepseek" } });
    expect(screen.getByLabelText("AI 调查员队友")).toHaveValue("follow");
    fireEvent.change(screen.getByLabelText("AI 调查员队友"), { target: { value: "deepseek-flash" } });
    expect(useAppStore.getState().deepseekTeammateModel).toBe("follow");
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    await waitFor(() => expect(useAppStore.getState().deepseekTeammateModel).toBe("deepseek-flash"));
    expect(useAppStore.getState().deepseekModel).toBe("deepseek-v4-pro");
    expect(await (await getRepository()).getSetting("deepseekTeammateModel")).toBe("deepseek-flash");
    first.unmount();
    render(<SettingsView />);
    expect(screen.getByLabelText("AI 调查员队友")).toHaveValue("deepseek-flash");
    fireEvent.change(screen.getByLabelText("AI 调查员队友"), { target: { value: "follow" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    await waitFor(() => expect(useAppStore.getState().deepseekTeammateModel).toBe("follow"));
    expect(await (await getRepository()).getSetting("deepseekTeammateModel")).toBe("follow");
    expect(useAppStore.getState().deepseekModel).toBe("deepseek-v4-pro");
  });

  it("does not change the active relay while an edited address is still unsaved", async () => {
    render(<SettingsView />);

    fireEvent.click(screen.getByText("房间连接设置（通常不用改）"));
    fireEvent.change(screen.getByLabelText("联机服务器地址"), {
      target: { value: "https://relay.example.test/prefix/v1/rooms" },
    });
    expect(useAppStore.getState().relayUrl).toBe("http://127.0.0.1:8787");

    fireEvent.click(screen.getByRole("button", { name: "保存中继地址" }));

    await waitFor(() => expect(useAppStore.getState().relayUrl).toBe("https://relay.example.test/prefix"));
    expect(screen.getByLabelText("联机服务器地址")).toHaveValue("https://relay.example.test/prefix");
  });

  it("saves AI preferences while an independent relay draft is invalid", async () => {
    render(<SettingsView />);
    fireEvent.click(screen.getByText("房间连接设置（通常不用改）"));
    const relay = screen.getByLabelText("联机服务器地址");
    fireEvent.change(relay, { target: { value: "http://public.example.test" } });
    fireEvent.click(screen.getByRole("button", { name: "保存中继地址" }));
    expect(await screen.findByText(/公网中继必须使用 HTTPS/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("AI 文字服务"), { target: { value: "deepseek" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    await screen.findByText("AI 服务设置已保存");
    expect(await (await getRepository()).getSetting("moduleParserProvider")).toBe("deepseek");
    expect(useAppStore.getState().relayUrl).toBe("http://127.0.0.1:8787");
    expect(relay).toHaveValue("http://public.example.test");
  });

  it("keeps the saved AI provider unchanged after a native keyring error", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    saveDeepseekKey.mockRejectedValueOnce(new Error("凭据管理器不可用"));
    render(<SettingsView />);
    fireEvent.change(screen.getByLabelText("AI 文字服务"), { target: { value: "deepseek" } });
    fireEvent.change(screen.getByPlaceholderText("sk-…"), { target: { value: "sk-test" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 AI 设置" }));
    expect(await screen.findByText("凭据管理器不可用")).toBeInTheDocument();
    expect(useAppStore.getState().parserProvider).toBe("codex");
    expect(await (await getRepository()).getSetting("moduleParserProvider")).toBe("codex");
    expect(screen.getByPlaceholderText("sk-…")).toHaveValue("sk-test");
  });

  it.each(["web", "native"])("clears an unsaved %s key as soon as deletion is clicked", async (runtime) => {
    useAppStore.getState().setParserProvider("deepseek");
    if (runtime === "native") {
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
      hasDeepseekKey.mockResolvedValueOnce(true);
    } else {
      await (await getRepository()).setSetting("deepseekApiKey", "sk-existing");
    }
    render(<SettingsView />);
    const remove = await screen.findByRole("button", { name: "删除 Key" });
    const key = screen.getByPlaceholderText("••••••••••••");
    fireEvent.change(key, { target: { value: "sk-unsaved" } });
    fireEvent.click(remove);
    expect(key).toHaveValue("");
    await waitFor(() => expect(screen.queryByRole("button", { name: "删除 Key" })).toBeNull());
    if (runtime === "native") expect(deleteDeepseekKey).toHaveBeenCalledOnce();
    else expect(await (await getRepository()).getSetting("deepseekApiKey")).toBe("");
  });

  it("shows native storage paths and persists or clears the executable override through Tauri", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    render(<SettingsView />);
    expect(await screen.findByText(/F:\/Config\/CoC Room\/coc-room\.db/)).toBeInTheDocument();
    expect(screen.getByText(/F:\/AppData\/CoC Room/)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("get_desktop_storage_info", { openInExplorer: false });
    fireEvent.click(screen.getByRole("button", { name: "打开数据目录" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("get_desktop_storage_info", { openInExplorer: true }));

    fireEvent.click(screen.getByText("Codex 可执行文件", { exact: true }));
    expect(await screen.findByText(/自动发现路径：F:\/Tools\/codex\.exe/)).toBeInTheDocument();
    const path = screen.getByLabelText("自定义 codex.exe 路径");
    fireEvent.change(path, { target: { value: "  F:/Alternate/codex.exe  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存路径" }));
    await screen.findByText("已保存 Codex 路径。");
    expect(invoke).toHaveBeenCalledWith("set_codex_executable_override", { path: "F:/Alternate/codex.exe" });
    fireEvent.click(screen.getByRole("button", { name: "恢复自动查找" }));
    await screen.findByText("已恢复自动查找。");
    expect(invoke).toHaveBeenCalledWith("set_codex_executable_override", { path: null });
  });

  it("keeps the native Credential Manager input in the Tauri runtime", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    useAppStore.getState().setParserProvider("deepseek");
    render(<SettingsView />);

    expect(screen.getByPlaceholderText("sk-…")).toBeInTheDocument();
    expect(screen.queryByText("pnpm ai:key:set")).not.toBeInTheDocument();
  });
});
