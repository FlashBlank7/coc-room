import type { CSSProperties, ReactNode } from "react";
import {
  extractModuleV2Blueprint,
  getModuleOriginalSource,
  getModuleParserStamp,
  getModuleSessionZero,
  type ModulePackageV1,
} from "@coc-room/protocol";

export interface ModuleBookshelfGridProps {
  modules: readonly ModulePackageV1[];
  selectedModuleId?: string;
  disabled?: boolean;
  onImport: () => void;
  onOpen: (pkg: ModulePackageV1) => void;
  onStart?: (pkg: ModulePackageV1) => void;
  onRerun?: (pkg: ModulePackageV1) => void;
  canRerun: (pkg: ModulePackageV1) => boolean;
  renderDetails: (pkg: ModulePackageV1) => ReactNode;
}

const coverColors = [
  ["#162b28", "#0b1715"],
  ["#342029", "#1b1119"],
  ["#23283b", "#121725"],
  ["#392e22", "#1c1914"],
] as const;

function coverStyle(moduleId: string): CSSProperties {
  const index = Array.from(moduleId).reduce((value, char) => value + (char.codePointAt(0) ?? 0), 0) % coverColors.length;
  const [light, dark] = coverColors[index] ?? coverColors[0];
  return {
    background: `radial-gradient(ellipse at 75% 5%, ${light}, transparent 75%), repeating-linear-gradient(90deg, #ffffff02 0 1px, transparent 1px 4px), linear-gradient(115deg, ${light}, ${dark})`,
    boxShadow: "inset 7px 0 8px #0008, inset -2px 0 0 #c6a66b38, 5px 7px 0 -2px #0b0b0a, 6px 8px 0 -2px #a3855138, 0 14px 25px #0005",
  };
}

// 原创线绘只负责封面装饰，不向用户展示内部实体编号或主持私密内容。
function ArchiveEmblem({ large = false }: { large?: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 200 132" fill="none" className={large ? "h-44 w-64 max-w-full" : "h-24 w-40"}>
      <path d="M100 10 158 66 100 122 42 66Z" stroke="currentColor" strokeOpacity=".25" />
      <path d="M100 25 143 66 100 107 57 66Z" stroke="currentColor" strokeOpacity=".4" />
      <circle cx="100" cy="66" r="39" stroke="currentColor" strokeOpacity=".22" />
      <path d="M56 66c22-27 66-27 88 0-22 27-66 27-88 0Z" stroke="currentColor" />
      <circle cx="100" cy="66" r="12" stroke="currentColor" />
      <circle cx="100" cy="66" r="4" fill="currentColor" />
      <path d="M100 3v12m0 102v12M32 66h15m106 0h15M59 25l8 8m66 66 8 8m0-82-8 8m-66 66-8 8" stroke="currentColor" strokeOpacity=".6" />
      <path d="m23 39 2 5 5 2-5 2-2 5-2-5-5-2 5-2Zm151 44 2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" fill="currentColor" fillOpacity=".6" />
      <path d="M15 110h49m72 0h49M15 22h49m72 0h49" stroke="currentColor" strokeOpacity=".2" />
    </svg>
  );
}

export function ModuleBookshelfGrid({ modules, selectedModuleId, disabled = false, onImport, onOpen, onStart, onRerun, canRerun, renderDetails }: ModuleBookshelfGridProps) {
  return (
    <section aria-label="模组书架（匣装剧本库）" className="min-w-0 rounded-2xl border border-amber-200/15 bg-[#11120f] text-[#e8dfcd] shadow-[0_16px_48px_#0003]">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-amber-200/10 bg-gradient-to-r from-amber-100/[0.04] to-transparent px-5 py-5 sm:px-7">
        <div>
          <p className="mb-1 text-[10px] tracking-[0.3em] text-[#a68b55]">THE KEEPER’S COLLECTION</p>
          <h2 className="font-serif text-xl font-semibold tracking-wider text-[#ead8ae]">模组书架 <span className="ml-1 text-xs font-normal tracking-normal text-[#a3977f]">匣装剧本库</span></h2>
          <p className="mt-2 text-xs leading-5 text-[#a79f8e]">{modules.length ? `已收藏 ${modules.length} 部模组 · 打开一部，准备下一场未知之旅。` : "把散落的故事收入书架，让下一场冒险从这里开始。"}</p>
        </div>
        {modules.length > 0 && <button type="button" onClick={onImport} disabled={disabled} className="rounded-lg border border-[#ac8b4d]/50 bg-[#ac8b4d]/10 px-4 py-2.5 text-xs font-medium text-[#e1c68c] transition-colors hover:bg-[#ac8b4d]/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-200 disabled:cursor-not-allowed disabled:opacity-40">＋ 导入模组 / PDF</button>}
      </header>

      {modules.length === 0 ? (
        <div className="relative isolate grid justify-items-center overflow-hidden px-6 py-12 text-center sm:py-16">
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_50%_35%,#b4984820,transparent_65%)]" />
          <div className="mb-5 text-[#b89a5b]"><ArchiveEmblem large /></div>
          <h3 className="font-serif text-xl tracking-widest text-[#e8d7af]">书架尚空，故事待启</h3>
          <p className="mt-3 max-w-sm text-sm leading-7 text-[#aaa18e]">导入一部模组或原版 PDF，<br />将线索、人物与秘密，装订成你的专属剧本匣。</p>
          <button type="button" onClick={onImport} disabled={disabled} className="mt-7 rounded-lg border border-[#d1b374]/70 bg-gradient-to-b from-[#c1a060] to-[#96773f] px-6 py-3 text-sm font-semibold text-[#18160f] shadow-[0_4px_20px_#ad873120] transition-colors hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-amber-200 disabled:cursor-not-allowed disabled:opacity-40">＋ 导入首部模组 / PDF</button>
          <p className="mt-4 text-xs text-[#827866]">支持已有模组包与原始剧本资料</p>
        </div>
      ) : (
        <div className="grid items-start gap-7 p-5 sm:p-7" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))" }}>
          {modules.map(pkg => {
            const stamp = getModuleParserStamp(pkg);
            const latest = /^v2\.3(?:[.\-+]|$)/iu.test(stamp?.parserEngineVersion ?? "");
            const blueprint = extractModuleV2Blueprint(pkg);
            const pregenCount = blueprint?.pregenCharacters.length ?? 0;
            const hasPdf = Boolean(getModuleOriginalSource(pkg) || stamp?.hasOriginalPdf);
            const introduction = getModuleSessionZero(pkg)?.eraSetting || pkg.metadata.summary;
            const engineLabel = stamp?.parserEngineVersion ?? (blueprint ? "v2.0" : "V1");
            return (
              <article key={pkg.moduleId} aria-label={`已保存模组：${pkg.metadata.title}`} aria-current={selectedModuleId === pkg.moduleId ? "true" : undefined} className={`min-w-0 rounded-xl border p-2.5 transition-colors ${selectedModuleId === pkg.moduleId ? "border-[#c3a163]/70 bg-[#c3a163]/[0.07]" : "border-transparent hover:border-amber-200/15 hover:bg-amber-200/[0.025]"}`}>
                <div className="relative min-h-[292px] overflow-hidden rounded-r-lg rounded-l-sm pl-7 pr-4 py-5" style={coverStyle(pkg.moduleId)}>
                  <div aria-hidden="true" className="absolute inset-y-0 left-0 w-4 border-r border-[#b99b61]/35 bg-black/20"><div className="absolute inset-x-0 top-8 h-1 border-y border-[#b99b61]/40" /><div className="absolute inset-x-0 bottom-8 h-1 border-y border-[#b99b61]/40" /></div>
                  <div aria-hidden="true" className="pointer-events-none absolute bottom-3 left-6 right-3 top-3 rounded-sm border border-[#b99b61]/35" />
                  <div aria-hidden="true" className="pointer-events-none absolute bottom-4 left-7 right-4 top-4 border border-[#b99b61]/10" />
                  <div className="relative flex min-h-[252px] flex-col items-center text-center">
                    <span className="text-[9px] tracking-[0.35em] text-[#baa26f]">CALL OF CTHULHU · 7TH</span>
                    <span className="mt-3 rounded-sm border border-[#bc9d5d]/40 px-3 py-1 text-[10px] tracking-[0.15em] text-[#d1bd8c]">第 {pkg.revision} 版</span>
                    <div className="my-2 text-[#b99b61]/80"><ArchiveEmblem /></div>
                    <h3 className="max-w-full break-words font-serif text-[22px] font-semibold leading-8 tracking-wider text-[#f0e2bd] [overflow-wrap:anywhere]">{pkg.metadata.title}</h3>
                    <p className="mt-auto pt-4 text-[9px] tracking-[0.25em] text-[#b7a47d]">调查档案 · 主持人藏本</p>
                  </div>
                </div>
                <div className="px-1 pt-5">
                  <span className={`inline-flex rounded border px-2 py-1 text-[10px] font-medium ${latest ? "border-[#8eaa6b]/35 bg-[#6d8d50]/10 text-[#c4d99a]" : "border-amber-600/30 bg-amber-800/10 text-[#d6b076]"}`}>{latest ? "引擎 v2.3 · 最新" : `旧版解析 · ${engineLabel}`}</span>
                  <p className="mt-3 line-clamp-2 min-h-10 break-words text-xs leading-5 text-[#b5ae9e]">{introduction || "故事已收入书架，打开备团资料开始阅读。"}</p>
                  <p className="mt-3 text-[11px] text-[#948b78]">{pkg.scenes.length} 场景 <span className="mx-1 opacity-50">·</span> {pkg.locations.length} 地点 <span className="mx-1 opacity-50">·</span> {pkg.npcs.length} 人物</p>
                  {(pregenCount > 0 || hasPdf) && <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1.5 text-[11px] text-[#c5b991]">{pregenCount > 0 && <span>🎭 含 {pregenCount} 张预设调查员卡</span>}{hasPdf && <span>📄 含原版 PDF</span>}</div>}
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button type="button" aria-label="查看资料" title="打开备团资料" disabled={disabled} onClick={() => onOpen(pkg)} className="min-w-0 flex-1 rounded-md border border-[#ae9156]/50 bg-[#b99b61]/10 px-2 py-2.5 text-xs font-medium text-[#e1cca1] transition-colors hover:bg-[#b99b61]/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-200 disabled:cursor-not-allowed disabled:opacity-40">📖 打开备团</button>
                    {onStart && <button type="button" aria-label={`用这份模组开新团：${pkg.metadata.title}`} disabled={disabled} onClick={() => onStart(pkg)} className="min-w-0 flex-1 rounded-md border border-[#7f9061]/40 bg-[#7f9061]/10 px-2 py-2.5 text-xs font-medium text-[#c5d3a9] transition-colors hover:bg-[#7f9061]/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-200 disabled:cursor-not-allowed disabled:opacity-40">🚀 以此开团</button>}
                  </div>
                  {!latest && onRerun && canRerun(pkg) && <button type="button" disabled={disabled} onClick={() => onRerun(pkg)} className="mt-3 rounded px-1 py-1 text-xs text-[#cfad72] underline decoration-[#8e7544]/50 underline-offset-4 hover:text-[#f0d499] focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-200 disabled:cursor-not-allowed disabled:opacity-40">↻ 用新版引擎重跑</button>}
                  <details aria-label={`${pkg.metadata.title}历史与管理`} className="mt-4 border-t border-amber-200/10 pt-3">
                    <summary className="cursor-pointer text-[11px] text-[#968c78] marker:text-[#8a7449] hover:text-[#d0bd96]">历史版本 · 备份导出 · 删除</summary>
                    <div className="mt-3 min-w-0">{renderDetails(pkg)}</div>
                  </details>
                </div>
              </article>
            );
          })}
        </div>
      )}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-200/10 px-5 py-4 text-[11px] text-[#8a806c] sm:px-7">
        <span>🌐 模组社区工坊 · 即将开放</span>
        <span className="text-[10px] tracking-wider text-[#6f6656]">每一册，都通往未知。</span>
      </footer>
    </section>
  );
}
