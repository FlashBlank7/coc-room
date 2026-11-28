import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { listLocalRecordArchives, readLocalRecordArchive, type LocalRecordArchive, type LocalRecordArchiveSummary } from "../../lib/local-record-archives";
import { downloadTextInBrowser } from "../../lib/browser-download";
import { Button } from "../ui/Button";

export function LocalRecordArchives() {
  const [archives, setArchives] = useState<LocalRecordArchiveSummary[]>([]);
  const [selected, setSelected] = useState<LocalRecordArchive>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = async () => {
    setError("");
    try { setArchives(await listLocalRecordArchives()); }
    catch { setError("暂时无法读取本机归档，请重试。"); }
  };
  useEffect(() => { void load(); }, []);
  const open = async (id: string) => {
    setBusy(true); setError("");
    try { setSelected(await readLocalRecordArchive(id)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "归档打开失败，请重试。"); }
    finally { setBusy(false); }
  };
  const download = async (format: "html" | "md") => {
    if (!selected) return;
    setBusy(true); setError("");
    try {
      const filename = `${selected.roomName.replace(/[<>:"/\\|?*]/g, "-")}-${selected.createdAt.slice(0, 10)}.${format}`;
      const content = format === "html" ? selected.html : selected.markdown;
      if (window.__TAURI_INTERNALS__) {
        const path = await save({ defaultPath: filename, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
        if (path) await writeTextFile(path, content);
      } else downloadTextInBrowser(filename, content, format === "html" ? "text/html;charset=utf-8" : "text/markdown;charset=utf-8");
    } catch { setError("下载未完成，归档仍在本机，可以重试。"); }
    finally { setBusy(false); }
  };
  return <section aria-labelledby="local-record-archives" className="grid gap-3">
    <div><h2 id="local-record-archives" className="font-serif text-2xl">已归档记录</h2><p className="mt-1 text-xs leading-5 text-zinc-500">无需账号、无需连接房间。归档保留你当时有权查看的内容，不随后续跑团变化；仅存于当前设备和浏览器，清除网站数据会移除，请下载备份。</p></div>
    {error && <div role="alert" className="text-sm text-red-200">{error} <Button variant="ghost" onClick={() => void load()}>重新读取</Button></div>}
    {archives.length === 0 && !error && <p className="rounded-xl border border-dashed border-zinc-800 p-4 text-sm text-zinc-500">还没有归档。在房间的「记录」页选择「归档到本机」，之后从这里直接打开。</p>}
    {archives.map(archive => <article key={archive.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/65 p-4">
      <div><h3 className="font-medium">{archive.roomName}</h3><p className="mt-1 text-xs text-zinc-500">席位：{archive.seatName} · {new Date(archive.createdAt).toLocaleString()} · {archive.eventCount} 条可见事件</p></div>
      <Button variant="secondary" disabled={busy} onClick={() => void open(archive.id)}>阅读归档</Button>
    </article>)}
    {selected && <div role="dialog" aria-modal="true" aria-label={`归档：${selected.roomName}`} className="fixed inset-0 z-50 flex flex-col bg-zinc-950 p-3 sm:p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-serif text-xl">{selected.roomName}</h2><p className="text-xs text-zinc-400">归档席位：{selected.seatName} · 分享前请确认本席位的私密内容可以交给接收者。</p></div><div className="flex flex-wrap gap-2"><Button variant="secondary" disabled={busy} onClick={() => void download("html")}>下载 HTML</Button><Button variant="secondary" disabled={busy} onClick={() => void download("md")}>下载 Markdown</Button><Button onClick={() => setSelected(undefined)}>关闭归档</Button></div></div>
      {error && <p role="alert" className="mb-2 text-sm text-red-200">{error}</p>}
      <iframe title="归档记录正文" sandbox="" srcDoc={selected.html} className="min-h-0 flex-1 rounded-lg border border-zinc-700 bg-white" />
    </div>}
  </section>;
}
