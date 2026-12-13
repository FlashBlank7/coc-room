import { useEffect, useId, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import {
  asModulePackageV1View,
  extractModuleV2Blueprint,
  modulePackageSchema,
  modulePackageV2Schema,
  ORIGINAL_SOURCE_EXTENSION_KEY,
  SESSION_ZERO_EXTENSION_KEY,
  type AnyModulePackage,
  type ModulePackageV1,
} from "@coc-room/protocol";

export interface ModuleSectionJsonEditorProps {
  modulePackage: ModulePackageV1;
  onChange: (next: ModulePackageV1) => void;
  disabled?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  initialDrafts?: Record<string, string>;
  onDraftsChange?: (drafts: Record<string, string>) => void;
}

type Path = readonly (string | number)[];
type Section = "overview" | "scenes" | "locations" | "npcs" | "pregens" | "clues" | "guide";
type Field = { label: string; path: Path };
type Draft = { text: string; baseline: string; error?: string };
const actionStyle = "rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-200 transition hover:border-brass/60 hover:text-brass disabled:pointer-events-none disabled:opacity-40";
const fields = (...pairs: [string, ...string[]][]): Field[] => pairs.map(([label, ...path]) => ({ label, path }));
const commonFields = {
  overview: fields(["整体脉络", "overview"], ["基本信息", "metadata"], ["Session-0 入场说明", "extensions", SESSION_ZERO_EXTENSION_KEY], ["章节", "chapters"]),
  scenes: fields(["场景", "scenes"]),
  locations: fields(["地点", "locations"], ["物品", "items"]),
  npcs: fields(["人物", "npcs"]),
  pregens: fields(["预设调查员", "pregenCharacters"]),
  clues: fields(["线索", "clues"], ["检定", "checks"], ["手记", "handouts"]),
  guide: fields(
    ["主持真相", "keeperGuide", "truth"], ["开场引子", "keeperGuide", "hook"], ["节奏", "keeperGuide", "pacing"],
    ["线索路线", "keeperGuide", "clueTrail"], ["时间线", "keeperGuide", "timeline"], ["主持结局", "keeperGuide", "endings"],
    ["准备：真相", "keeperGuide", "preparation", "truth"], ["准备：入场", "keeperGuide", "preparation", "hook"],
    ["准备：要点", "keeperGuide", "preparation", "essentials"], ["准备：玩家简报", "keeperGuide", "preparation", "playerBriefing"],
    ["准备：公开线索", "keeperGuide", "preparation", "publicClues"], ["准备：时间线", "keeperGuide", "preparation", "timeline"],
    ["准备：结局", "keeperGuide", "preparation", "endings"], ["准备：人物", "keeperGuide", "preparation", "cast"],
    ["准备：场景", "keeperGuide", "preparation", "scenes"], ["主持笔记", "keeperNotes"],
    ["全局提醒", "sentinelRules"], ["结局条件", "endings"],
  ),
} satisfies Record<Section, Field[]>;

function readAt(value: unknown, path: Path): unknown {
  for (const key of path) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
}

// 仅沿正在编辑的路径复制，原件、其他分区和第三方扩展不受本节修改影响。
function replaceAt(value: unknown, path: Path, next: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return next;
  const copy: Record<string | number, unknown> | unknown[] = Array.isArray(value)
    ? [...value] : { ...(value as Record<string, unknown> | undefined) };
  (copy as Record<string | number, unknown>)[key] = replaceAt(readAt(value, [key]), rest, next);
  return copy;
}

// 字符预算在序列化时执行，超长单项改用文件编辑，避免把整本模组挂进文本框。
function formatItem(value: unknown): string | undefined {
  let size = 0;
  try {
    return JSON.stringify(value ?? null, (key, item: unknown) => {
      size += key.length + (typeof item === "string" ? item.length : 8);
      if (size > 100_000) throw new Error("large-item");
      return item;
    }, 2);
  } catch {
    return undefined;
  }
}

function schemaError(issues: { path: (string | number)[]; message: string }[]): string {
  return `内容不符合模组格式：${issues.slice(0, 3).map(issue => `${issue.path.join(".") || "本项"}：${issue.message}`).join("；")}${issues.length > 3 ? `；另有 ${issues.length - 3} 处问题` : ""}`;
}

function syntaxError(error: unknown): string {
  return `JSON 语法有误，请检查引号、逗号和括号。${error instanceof Error ? ` ${error.message}` : ""}`;
}

function validate(value: unknown, v2: boolean) {
  return v2 ? modulePackageV2Schema.safeParse(value) : modulePackageSchema.safeParse(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object" || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key)
    && sameJson((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

export function ModuleSectionJsonEditor({ modulePackage, onChange, disabled = false, onDirtyChange, initialDrafts, onDraftsChange }: ModuleSectionJsonEditorProps) {
  const pkg = extractModuleV2Blueprint(modulePackage) ?? modulePackage;
  const v2 = pkg.schemaVersion === 2;
  const [section, setSection] = useState<Section>("overview");
  const [fieldIndex, setFieldIndex] = useState(0);
  const [page, setPage] = useState(0);
  // 父页可在离开编辑模式时保管草稿；只在挂载时恢复，不用旧快照覆盖正在键入的内容。
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    const restored: Record<string, Draft> = {};
    for (const [key, text] of Object.entries(initialDrafts ?? {})) {
      try {
        const path: unknown = JSON.parse(key);
        if (Array.isArray(path) && path.length > 0 && path.every(part => typeof part === "string" || typeof part === "number")) {
          const baseline = formatItem(readAt(pkg, path) ?? (path[0] === "extensions" ? {} : null));
          if (baseline !== undefined && baseline !== text) restored[key] = { text, baseline };
        }
      } catch { /* 旧的非分区草稿键不进入当前编辑器。 */ }
    }
    return restored;
  });
  const [fileError, setFileError] = useState<string>();
  const [status, setStatus] = useState("");
  const [importing, setImporting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const latest = useRef({ pkg, disabled, onChange });
  latest.current = { pkg, disabled, onChange };
  const identity = useRef(modulePackage.moduleId);
  const importSequence = useRef(0);
  const panelId = useId();
  const dirty = Object.keys(drafts).length > 0;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  const draftsCallback = useRef(onDraftsChange);
  draftsCallback.current = onDraftsChange;
  useEffect(() => { draftsCallback.current?.(Object.fromEntries(Object.entries(drafts).map(([key, draft]) => [key, draft.text]))); }, [drafts]);
  useEffect(() => {
    if (identity.current !== modulePackage.moduleId) {
      identity.current = modulePackage.moduleId;
      importSequence.current += 1;
      setDrafts({}); setSection("overview"); setFieldIndex(0); setPage(0); setFileError(undefined); setStatus(""); setImporting(false);
    }
  }, [modulePackage.moduleId]);
  useEffect(() => () => { importSequence.current += 1; }, []);

  let available = commonFields[section];
  if (v2 && section === "locations") available = [...available, ...fields(["地点连线", "locationEdges"])];
  if (!v2) available = available
    .filter(field => !["pregenCharacters", "sentinelRules", "endings"].includes(String(field.path[0])))
    .map(field => field.path[0] === "checks" ? { ...field, path: ["suggestedChecks"] } : field);
  const field = available[Math.min(fieldIndex, available.length - 1)];
  const collection = field ? readAt(pkg, field.path) : undefined;
  const isList = Array.isArray(collection);
  const index = isList ? Math.min(page, Math.max(0, collection.length - 1)) : 0;
  const path = field ? isList && collection.length > 0 ? [...field.path, index] : field.path : [];
  const key = JSON.stringify(path);
  // 缓存只依赖当前路径与当前值；键入时不会重新格式化，也不会进行全包校验。
  const formatted = useRef<{ value: unknown; key: string; text: string | undefined }>();
  const value = field ? readAt(pkg, path) : undefined;
  if (!formatted.current || formatted.current.value !== value || formatted.current.key !== key) {
    formatted.current = { value, key, text: field ? formatItem(value ?? (field.path[0] === "extensions" ? {} : null)) : undefined };
  }
  const baseline = formatted.current.text;
  const draft = drafts[key];
  const text = draft?.text ?? baseline ?? "";
  const editable = field !== undefined && baseline !== undefined;
  const busy = disabled || importing;
  const tabs: [Section, string][] = [
    ["overview", "概览与入场 Session-0"], ["scenes", `场景 (${pkg.scenes.length})`],
    ["locations", `地点 (${pkg.locations.length})`], ["npcs", `人物 (${pkg.npcs.length})`],
    ["pregens", `预设调查员 (${v2 ? pkg.pregenCharacters.length : 0})`],
    ["clues", "线索与检定"], ["guide", "主持导引"],
  ];

  function clearDraft() {
    setDrafts(previous => { const next = { ...previous }; delete next[key]; return next; });
    setStatus("");
  }

  function setDraftError(error: string) {
    setDrafts(previous => ({ ...previous, [key]: { text, baseline: draft?.baseline ?? baseline ?? "", error } }));
    setStatus("");
  }

  function apply() {
    if (busy || !draft || !field) return;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) { setDraftError(syntaxError(error)); return; }
    if (draft.baseline !== baseline) {
      setDraftError("这项资料已经在其他位置更新。请先复制你的修改，再放弃本节草稿并重新编辑。");
      return;
    }
    const result = validate(replaceAt(pkg, path, parsed), v2);
    if (!result.success) { setDraftError(schemaError(result.error.issues)); return; }
    const next = replaceAt(pkg, path, readAt(result.data, path)) as AnyModulePackage;
    onChange(asModulePackageV1View(next));
    clearDraft();
    setStatus("本节修改已应用到模组草稿；请继续保存模组。");
  }

  async function importFile(file: File) {
    if (busy || dirty) return;
    const sequence = ++importSequence.current;
    const original = pkg;
    setImporting(true); setFileError(undefined); setStatus("");
    try {
      const contents = await file.text();
      if (sequence !== importSequence.current || latest.current.pkg !== original || latest.current.disabled) return;
      let parsed: unknown;
      try { parsed = JSON.parse(contents); } catch (error) { setFileError(syntaxError(error)); return; }
      const result = validate(parsed, v2);
      if (!result.success) { setFileError(schemaError(result.error.issues)); return; }
      const next = result.data;
      if (next.moduleId !== original.moduleId || next.revision !== original.revision) {
        setFileError("导入文件必须保留本模组的编号和修订号。请从本页导出的文件继续修改。"); return;
      }
      // 文件编辑不能替换原件索引或篡改 PDF 摘要，避免资料与本机原件脱节。
      const protectedPaths: Path[] = [["sourceDocuments"], ["extensions", ORIGINAL_SOURCE_EXTENSION_KEY], ...(v2 ? [["passages"]] : [])];
      if (protectedPaths.some(protectedPath => !sameJson(readAt(original, protectedPath), readAt(next, protectedPath)))) {
        setFileError("导入文件更改了原件引用。请保留原始文件记录、原文索引和 PDF 摘要后重试。"); return;
      }
      latest.current.onChange(asModulePackageV1View(next));
      setDrafts({}); setStatus("完整 JSON 已导入到模组草稿；请继续保存模组。");
    } catch (error) {
      if (sequence === importSequence.current) setFileError(`无法读取 JSON 文件。${error instanceof Error ? error.message : "请重新选择文件。"}`);
    } finally {
      if (sequence === importSequence.current) setImporting(false);
    }
  }

  async function exportFile() {
    if (busy) return;
    try {
      const name = `${pkg.metadata.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_") || "module"}.json`;
      // 仅在主动导出时格式化全本，编辑器里不保留副本。
      if (window.__TAURI_INTERNALS__) {
        const path = await save({ defaultPath: name, filters: [{ name: "JSON", extensions: ["json"] }] });
        if (!path) return;
        await writeFile(path, new TextEncoder().encode(JSON.stringify(pkg, null, 2)));
      } else {
        const url = URL.createObjectURL(new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" }));
        const anchor = document.createElement("a");
        anchor.href = url; anchor.download = name;
        document.body.append(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      setFileError(undefined);
      setStatus("已导出完整模组 JSON。未应用的分区修改不会写入文件。");
    } catch { setFileError("无法导出 JSON 文件，请稍后重试。"); }
  }

  return <section aria-label="分区 JSON 编辑器" className="min-h-0 space-y-3 overflow-y-auto rounded-lg border border-zinc-800 p-3">
    <p className="text-sm text-zinc-400">每次编辑一项。应用修改后，再保存为新版本。导出的文件包含 KP 私密资料，请勿直接发给玩家。</p>
    <div role="tablist" aria-label="模组 JSON 分区" className="flex flex-wrap gap-2">
      {tabs.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={section === id} aria-controls={panelId}
        className={`rounded border px-3 py-2 text-sm ${section === id ? "border-amber-600 text-amber-200" : "border-zinc-700 text-zinc-300"}`}
        disabled={busy} onClick={() => { setSection(id); setFieldIndex(0); setPage(0); setStatus(""); }}>{label}</button>)}
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={actionStyle} disabled={busy} onClick={exportFile}>📥 导出完整 JSON 文件</button>
      <button type="button" className={actionStyle} disabled={busy || dirty} onClick={() => inputRef.current?.click()}>📤 导入完整 JSON 文件</button>
      <input ref={inputRef} aria-label="导入完整 JSON 文件" type="file" accept="application/json,.json" hidden disabled={busy || dirty}
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importFile(file); }} />
      {dirty && <span className="text-xs text-amber-300">有未应用的分区修改；导入前请先应用或放弃。</span>}
    </div>
    {fileError && <p role="alert" className="rounded border border-red-800 bg-red-950/40 p-2 text-sm text-red-200">{fileError}</p>}
    <div role="tabpanel" id={panelId} aria-label={tabs.find(([id]) => id === section)?.[1]} className="space-y-3">
      {field ? <>
        <label className="flex items-center gap-2 text-sm">编辑内容
          <select aria-label="编辑内容" className="min-w-0 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-zinc-100" disabled={busy} value={Math.min(fieldIndex, available.length - 1)} onChange={event => { setFieldIndex(Number(event.target.value)); setPage(0); setStatus(""); }}>
            {available.map((entry, i) => <option key={entry.path.join(".")} value={i}>{entry.label}</option>)}
          </select>
        </label>
        {isList && collection.length > 0 && <div className="flex items-center gap-3 text-sm">
          <button type="button" className={actionStyle} disabled={busy || index === 0} onClick={() => setPage(index - 1)}>上一项</button>
          <span>{field.label}：第 {index + 1} / {collection.length} 项</span>
          <button type="button" className={actionStyle} disabled={busy || index >= collection.length - 1} onClick={() => setPage(index + 1)}>下一项</button>
        </div>}
        {editable ? <textarea aria-label={`${field.label} JSON`} aria-invalid={Boolean(draft?.error)} aria-describedby={draft?.error ? `${panelId}-error` : undefined}
          spellCheck={false} rows={14} className="w-full resize-y rounded border border-zinc-700 bg-zinc-950 p-3 font-mono text-sm text-zinc-200" value={text} disabled={busy}
          onChange={event => {
            const nextText = event.target.value;
            setDrafts(previous => {
              const next = { ...previous };
              if (nextText === baseline) delete next[key];
              else next[key] = { text: nextText, baseline: previous[key]?.baseline ?? baseline ?? "" };
              return next;
            });
            setStatus("");
          }} onBlur={() => { if (draft) try { JSON.parse(text); } catch (error) { setDraftError(syntaxError(error)); } }} />
          : <p className="text-sm text-zinc-400">本项内容较长，请导出完整 JSON 文件编辑，再导入检查。其他分区仍可在这里编辑。</p>}
        {draft?.error && <p role="alert" id={`${panelId}-error`} className="rounded border border-red-800 bg-red-950/40 p-2 text-sm text-red-200">{draft.error}</p>}
        <div className="flex flex-wrap gap-3">
          <button type="button" className={actionStyle + " enabled:border-brass/60 enabled:bg-brass/10 enabled:text-brass"} disabled={busy || !draft || !editable} onClick={apply}>应用本节修改</button>
          <button type="button" className={actionStyle} disabled={busy || !draft} onClick={clearDraft}>放弃本节未保存修改</button>
        </div>
      </> : <p className="text-sm text-zinc-400">这份旧版模组没有预设调查员。其他分区可以继续编辑。</p>}
    </div>
    {status && <p role="status" className="text-sm text-emerald-300">{status}</p>}
  </section>;
}
