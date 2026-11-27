import { useRef, useState } from "react";
import { Button } from "../ui/Button";

interface PackageEntry {
  id: string;
  name: string;
  format: "cocmod" | "legacy-json";
  byteLength: number;
}

const BRIDGE_PREFIX = "/__coc_room_local_ai/v1";
const MAX_LIST_BYTES = 1024 * 1024;
const maximumBytes = (format: PackageEntry["format"]) => (format === "cocmod" ? 512 : 16) * 1024 * 1024;

function sessionToken(): string | undefined {
  const token = document.querySelector<HTMLMetaElement>('meta[name="coc-room-local-ai-token"]')?.content;
  return token && /^[A-Za-z0-9_-]{43}$/u.test(token) ? token : undefined;
}

async function bridgeRequest(route: "workspace-module-packages" | "workspace-module-package", body: object): Promise<Response> {
  const token = sessionToken();
  if (!token) throw new Error("本机开发会话已失效，请刷新网页");
  const response = await fetch(`${BRIDGE_PREFIX}/${route}`, {
    method: "POST", mode: "same-origin", credentials: "omit", cache: "no-store",
    redirect: "error", referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json", "x-coc-room-local-ai": token },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("无法读取本机模组包，请刷新列表后重试");
  return response;
}

async function boundedBlob(response: Response, limit: number): Promise<Blob> {
  if (!response.body) throw new Error("本机模组包内容为空");
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new Error("本机模组包超过大小限制"); }
      chunks.push(value.slice());
    }
  } finally { reader.releaseLock(); }
  return new Blob(chunks);
}

function validatePackages(value: unknown): PackageEntry[] {
  const packages = (value as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(packages) || packages.length > 500) throw new Error("本机模组列表无效");
  return packages.map((item: PackageEntry) => {
    if (!item || typeof item.id !== "string" || !/^[a-f0-9]{64}$/u.test(item.id)
      || typeof item.name !== "string" || !item.name || /[\\/\u0000-\u001f]/u.test(item.name)
      || (item.format !== "cocmod" && item.format !== "legacy-json")
      || !(item.format === "cocmod" ? /\.cocmod$/iu : /\.cocmod\.json$/iu).test(item.name)
      || !Number.isSafeInteger(item.byteLength) || item.byteLength < 1 || item.byteLength > maximumBytes(item.format)) {
      throw new Error("本机模组列表无效");
    }
    return item;
  });
}

/** Mounted only in the keeper library. Production/trial/player pages have no capability. */
export function WorkspaceModulePackages({ onImport, disabled = false }: {
  onImport: (file: File) => Promise<void> | void;
  disabled?: boolean;
}) {
  const [packages, setPackages] = useState<PackageEntry[]>();
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState<string>();
  const [error, setError] = useState<string>();
  const busy = useRef(false);
  if (!import.meta.env.DEV || window.__TAURI_INTERNALS__ || !sessionToken()) return null;

  const refresh = async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    setError(undefined);
    try {
      const response = await bridgeRequest("workspace-module-packages", {});
      setPackages(validatePackages(JSON.parse(await (await boundedBlob(response, MAX_LIST_BYTES)).text())));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "无法读取本机模组列表"); }
    finally { setLoading(false); busy.current = false; }
  };

  const importPackage = async (entry: PackageEntry) => {
    if (disabled || busy.current) return;
    busy.current = true;
    setImporting(entry.id);
    setError(undefined);
    try {
      const blob = await boundedBlob(await bridgeRequest("workspace-module-package", { id: entry.id }), maximumBytes(entry.format));
      if (blob.size !== entry.byteLength) throw new Error("模组包已变化，请刷新列表后重试");
      await onImport(new File([blob], entry.name, { type: entry.format === "cocmod" ? "application/octet-stream" : "application/json" }));
    } catch (cause) { setError(cause instanceof Error ? cause.message : "本机模组导入失败"); }
    finally { setImporting(undefined); busy.current = false; }
  };

  return <details className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3" onToggle={(event) => {
    if (event.currentTarget.open && packages === undefined) void refresh();
  }}>
    <summary className="cursor-pointer text-sm text-brass">本机现成模组包</summary>
    <div className="mt-3 grid gap-3">
      <p className="text-xs leading-5 text-zinc-400">来自本机工作区的 local-modules；点选后导入模组库。完整包优先列出，旧版 JSON 也可选择。</p>
      <p className="text-xs leading-5 text-zinc-500">此目录入口仅供本机开发页使用，需要本机安全桥。已有包文件可直接使用“导入已整理的模组包”，无需安全桥或 AI 密钥。</p>
      <div><Button variant="secondary" className="h-7 px-2 text-xs" disabled={loading || !!importing} onClick={() => void refresh()}>{loading ? "读取列表中…" : "刷新列表"}</Button></div>
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {packages?.length === 0 && <p className="text-xs text-zinc-400">本机目录暂无可导入的 .cocmod 或 .cocmod.json 包。</p>}
      {packages && packages.length > 0 && <ul className="grid gap-2">{packages.map((entry) => <li key={entry.id} className="flex flex-wrap items-center gap-2 rounded border border-zinc-800 p-2">
        <div className="min-w-0 flex-1"><p className="break-all text-sm text-zinc-200">{entry.name}</p><p className="mt-1 text-xs text-zinc-500">{entry.format === "cocmod" ? "完整 .cocmod 包" : "旧版 JSON 包"} · {(entry.byteLength / 1024).toFixed(1)} KiB</p></div>
        <Button variant="secondary" className="h-7 px-2 text-xs" disabled={disabled || loading || !!importing} onClick={() => void importPackage(entry)} aria-label={`导入 ${entry.name}`}>{importing === entry.id ? "正在导入…" : "导入"}</Button>
      </li>)}</ul>}
      <p className="text-[11px] text-zinc-500">完整包上限 512 MiB，旧版 JSON 上限 16 MiB。目录只读取顶层普通文件。</p>
    </div>
  </details>;
}
