import { cleanSourceMarkersForDisplay, extractModuleV2Blueprint, resolveModuleDisplayText, validateUtf16SpanInText, type ModulePackageV1, type SourceReferenceV1 } from "@coc-room/protocol";
export { cleanSourceMarkersForDisplay, moduleEntityDisplayNames } from "@coc-room/protocol";
import { sha256HexUtf8 } from "../ai/module-retrieval/hybrid-graph-rag";

export interface ModuleSourceJumpTarget {
  readonly sourceId: string;
  readonly start: number;
  readonly end: number;
  readonly label?: string;
  readonly pageNumber?: number;
  readonly excerpt?: string;
}

export function resolveVerifiedSourceTextMap(
  modulePackage: ModulePackageV1 | undefined,
  rawSourceText: string | undefined,
): ReadonlyMap<string, string> {
  const verified = new Map<string, string>();
  if (!modulePackage || !rawSourceText) return verified;
  // V2 兼容视图的蓝图按对象身份保存，必须在展开、裁剪包之前取出。
  const blueprint = extractModuleV2Blueprint(modulePackage);
  const docs = blueprint?.sourceDocuments ?? modulePackage.sourceDocuments;
  const hasMetadata = docs.some(doc => "utf16Length" in doc || "normalizedTextSha256" in doc);
  if (!hasMetadata) {
    if (docs.length === 1) verified.set(docs[0]!.id, rawSourceText);
    return verified;
  }
  let digest: string | undefined;
  for (const doc of docs) {
    if (!("utf16Length" in doc) || doc.utf16Length !== rawSourceText.length) continue;
    if ("normalizedTextSha256" in doc) {
      digest ??= sha256HexUtf8(rawSourceText);
      if (typeof doc.normalizedTextSha256 !== "string" || doc.normalizedTextSha256.toLowerCase() !== digest) continue;
    } else if (docs.length !== 1) continue;
    verified.set(doc.id, rawSourceText);
  }
  // 少数 V2 原文没有页标，只有段落带页码。同页段落之间不插入分隔。
  if (blueprint && verified.size && !rawSourceText.includes("coc-room-pdf-page:")) {
    const index = new Map<string, PageBoundary[]>();
    for (const passage of blueprint.passages) {
      if (!verified.has(passage.sourceId) || !validateUtf16SpanInText(rawSourceText, passage.utf16Start, passage.utf16End).ok) continue;
      const list = index.get(passage.sourceId) ?? [];
      list.push({ start: passage.utf16Start, end: passage.utf16Start, page: passage.pageNumber });
      index.set(passage.sourceId, list);
    }
    for (const [id, list] of index) {
      list.sort((a, b) => a.start - b.start);
      index.set(id, list.filter((row, i) => list[i - 1]?.page !== row.page));
    }
    pagesByMap.set(verified, index);
  }
  return verified;
}

export interface ReaderToken {
  readonly kind: "text" | "page" | "hidden" | "break";
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly page?: number;
}

const pageLine = /^<!--\s*coc-room-pdf-page:(\d+)\s*-->$/u;

// 只用已验证的 UTF-16 区间寻找页标。页内坐标须由 PDF 自己的文字层确定。
export function resolvePdfPage(sourceText: string | undefined, target?: ModuleSourceJumpTarget | null): number | undefined {
  if (!target) return undefined;
  if (target.pageNumber && Number.isSafeInteger(target.pageNumber) && target.pageNumber > 0) return target.pageNumber;
  if (!sourceText || !validateUtf16SpanInText(sourceText, target.start, target.end).ok) return undefined;
  let page: number | undefined;
  for (const marker of sourceText.matchAll(/<!--\s*coc-room-pdf-page:(\d+)\s*-->/gu)) {
    if (marker.index > target.start) break;
    const value = Number(marker[1]);
    page = Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  return page;
}
// 数字页码优先由 pageLine 生成页签，其余标记只占原文区间，不显示也不伪造页码。
const wrapper = /<!--\s*coc-room-pdf-(?:page|vision)(?::[^\s>-]+)?\s*-->|\[\/?(?:VISIBLE_TEXT|VISUAL_DESCRIPTION)\]/giu;
const structural = /^(?:[#>*•●◆▪▶「『“‘"【《—\-+]|第[一二三四五六七八九十百零〇两\d]+[章节幕部回卷篇场天日夜周]|[（(]?[一二三四五六七八九十百\d]+[)）.、．]|\d+\s+|(?:STR|CON|SIZ|DEX|APP|INT|POW|EDU|HP|MP|SAN|MOV|DB|力量|敏捷|体质|体型|意志|智力|教育|外貌)\s*[:：]?\s*\d)/iu;
const sectionHeading = /^(?:背景|调查员须知|守秘人须知|故事背景|模组背景|时间轴|时间线|事件时间线|前言|简介|导入|故事发展|人物介绍|调查地点|序章|尾声|结局|奖励|警告|目录|怪物一览|其他材料|附录[一二三四五六七八九十\d]*)(?:[：:\s]|$)/u;
const calendarLine = /^(?:[一二三四五六七八九十百千零〇\d]{2,4}\s*年|[一二三四五六七八九十零〇\d]{1,3}\s*月\s*[一二三四五六七八九十零〇\d]{1,3}\s*日|[一二三四五六七八九十零〇\d]{1,3}\s*日|\d{1,4}[-/.:：]\d{1,2}|星期[一二三四五六日天])/u;
// 元数据字段按行阅读；冒号键值或以空格分隔的常见模组字段不能作为正文软换行合并。
const metadataLine = /^(?:[^，。！？；\s]{1,10}[：:]|(?:时代及地点|预计长度|推荐人数|建议总属性|属性上下限|推荐技能|难度|公示信息)\s)/u;

function shortStandaloneLine(line: string): boolean {
  return line.length <= 14 && !/(?:[，,、]|并且|或者|然而|因为|所以|虽然|但是|以及|如果|并|且|和|与|或|而|但|及)$/u.test(line);
}

function continuousProse(previous: string, next: string): boolean {
  // PDF 软换行只在同缩进、接近满行的中文叙述间隐藏。日记、属性表和条目宁可保留硬换行。
  if (previous.match(/^\s*/u)?.[0] !== next.match(/^\s*/u)?.[0]) return false;
  const a = previous.trim(), b = next.trim();
  if (!/[\p{Script=Han}，、]$/u.test(a) || !/^\p{Script=Han}/u.test(b)) return false;
  if ([a, b].some(line => structural.test(line) || sectionHeading.test(line) || calendarLine.test(line) || metadataLine.test(line) || shortStandaloneLine(line) || /[|｜\t]|\s{2,}/u.test(line))) return false;
  // 短栏在句号后只剩一个汉字时，也可能从词中折行。
  return a.length >= 16 || (a.length >= 12 && /。\p{Script=Han}$/u.test(a));
}

export function tokenizeSourceForReader(sourceText: string): ReaderToken[] {
  // 直接用 JS UTF-16 下标切原串。CRLF、隐藏标记和软换行各占原区间，绝不按显示文本重算位置。
  const tokens: ReaderToken[] = [];
  // 普通 Markdown/TXT 的换行是作者结构，只有带页标的 PDF 抽取文本允许重排。
  const reflowPdf = /<!--\s*coc-room-pdf-page:\d+\s*-->/u.test(sourceText);
  for (const match of sourceText.matchAll(/([^\r\n]*)(\r\n|[\r\n]|$)/gu)) {
    if (!match[0]) break;
    const start = match.index!;
    const line = match[1]!;
    const end = start + line.length;
    const marker = line.trim();
    const page = pageLine.exec(marker);
    if (page) {
      tokens.push({ kind: "page", start, end, page: Number(page[1]), text: "── 第 " + page[1] + " 页 ──" });
    } else if (line) {
      const separator = tokens.at(-1);
      const previous = tokens.at(-2);
      if (reflowPdf && separator?.kind === "break" && separator.text !== "\r" && previous?.kind === "text" && continuousProse(previous.text, line)) {
        tokens[tokens.length - 1] = { ...separator, kind: "hidden", text: "" };
      }
      // 行内标记也要单独占位，否则后面的高亮区间会偏移。
      let cursor = start;
      for (const match of line.matchAll(wrapper)) {
        const offset = start + match.index;
        if (cursor < offset) tokens.push({ kind: "text", start: cursor, end: offset, text: sourceText.slice(cursor, offset) });
        cursor = offset + match[0].length;
        tokens.push({ kind: "hidden", start: offset, end: cursor, text: "" });
      }
      if (cursor < end) tokens.push({ kind: "text", start: cursor, end, text: sourceText.slice(cursor, end) });
    }
    if (match[2]) tokens.push({ kind: "break", start: end, end: end + match[2].length, text: match[2] });
  }
  return tokens;
}

export const cleanSourceExcerpt = cleanSourceMarkersForDisplay;
const normalizedQuote = (text: string) => cleanSourceExcerpt(text).replace(/\s+/gu, " ");

// 仅处理无法定位的随包引文，不能参与逐字比对或改变原文坐标。
function packagedExcerpt(excerpt: string | undefined): string {
  if (!excerpt) return "";
  const text = cleanSourceExcerpt(excerpt).replace(/\s*[·•]\s*字符\s*\d+\s*[–—-]\s*\d+/gu, "");
  const token = /\b(?:v2_[a-z0-9_-]{3,}|src-[a-z0-9_-]{3,})\b/giu;
  const readable = text.split(/\r?\n/u).map(line => {
    const prose = line.replace(token, "");
    return prose !== line && !/[\p{L}\p{N}]/u.test(prose) ? "" : line.replace(token, "相关条目");
  }).join("\n").trim();
  return readable || "已关联模组原文片段";
}

export function displayModuleTitle(text: string, names: ReadonlyMap<string, string>, fallback = "相关资料"): string {
  return resolveModuleDisplayText(text, names, fallback) || fallback;
}

// 每份已核对的原文只扫描一次页界，卡片共用索引，退出阅读后可随映射一起回收。
type PageBoundary = Pick<ReaderToken, "start" | "end" | "page">;
const pagesByMap = new WeakMap<ReadonlyMap<string, string>, Map<string, PageBoundary[]>>();
function pageIndex(texts: ReadonlyMap<string, string>, id: string, text: string) {
  let index = pagesByMap.get(texts);
  if (!index) pagesByMap.set(texts, index = new Map());
  let pages = index.get(id);
  if (!pages) {
    pages = text.includes("coc-room-pdf-page:") ? tokenizeSourceForReader(text).filter(t => t.kind === "page") : [];
    index.set(id, pages);
  }
  return pages;
}

export interface ReaderReference extends ModuleSourceJumpTarget {
  readonly pageLabel?: string;
  readonly canLocate: boolean;
}

type Citation = SourceReferenceV1 | { sourceId: string; excerpt: string };
export function coalesceSourceReferences(
  references: readonly Citation[],
  texts: ReadonlyMap<string, string>,
): ReaderReference[] {
  const groups = new Map<string, Citation[]>();
  for (const ref of references) {
    const group = groups.get(ref.sourceId) ?? [];
    group.push(ref);
    groups.set(ref.sourceId, group);
  }
  const result: ReaderReference[] = [];
  for (const [sourceId, group] of groups) {
    const text = texts.get(sourceId);
    const pages = text ? pageIndex(texts, sourceId, text) : [];
    const spans: SourceReferenceV1[] = [];
    const unresolved: Citation[] = [];
    for (const ref of group) {
      // 主持引导只有引文。重复出现时不能把第一处冒充为确定的出处。
      const start = "start" in ref ? ref.start : text && ref.excerpt ? text.indexOf(ref.excerpt) : -1;
      const end = "end" in ref ? ref.end : start + ref.excerpt.length;
      if (start < 0 || end <= start || (text !== undefined && !validateUtf16SpanInText(text, start, end).ok)
        || (!("start" in ref) && text?.indexOf(ref.excerpt, start + 1) !== -1)) {
        unresolved.push(ref);
        continue;
      }
      // 合并前核对逐字引文。冲突时只显示随包引文，整段锚点仍可直接切片。
      if (text && "start" in ref && ref.excerpt?.trim()) {
        const rawSlice = text.slice(start, end);
        if (rawSlice !== ref.excerpt && normalizedQuote(rawSlice) !== normalizedQuote(ref.excerpt)) {
          unresolved.push(ref);
          continue;
        }
      }
      spans.push({ sourceId, start, end, excerpt: ref.excerpt });
    }
    // 只排序展示副本。同页相交、相接或仅隔少量空白的连续引用合一，最终按页界拆开跨页引文。
    const merged: SourceReferenceV1[] = [];
    for (const span of spans.sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1);
      if (last && (span.start <= last.end || (text && span.start - last.end <= 16 && /^\s*$/u.test(text.slice(last.end, span.start))))) {
        last.end = Math.max(last.end, span.end);
        if (!text && span.excerpt && last.excerpt !== span.excerpt) last.excerpt = [last.excerpt, span.excerpt].filter(Boolean).join("\n");
      } else merged.push(span);
    }
    let pageIndexInSource = 0;
    let page: number | undefined;
    for (const span of merged) {
      let start = Math.max(span.start, pages[pageIndexInSource - 1]?.end ?? 0);
      const append = (end: number) => {
        if (end <= start) return;
        const excerpt = text ? cleanSourceExcerpt(text.slice(start, end)) : packagedExcerpt(span.excerpt);
        if (text && !excerpt) return;
        result.push({ sourceId, start, end, excerpt, pageNumber: page,
          pageLabel: page === undefined ? undefined : "第 " + page + " 页", canLocate: Boolean(text) });
      };
      while (pageIndexInSource < pages.length) {
        const divider = pages[pageIndexInSource]!;
        if (divider.start >= span.end) break;
        pageIndexInSource++;
        if (divider.start > start) append(divider.start);
        start = Math.max(start, divider.end);
        page = divider.page;
      }
      append(span.end);
    }
    for (const ref of unresolved) {
      result.push({ sourceId, start: 0, end: 0, excerpt: packagedExcerpt(ref.excerpt), canLocate: false });
    }
  }
  return result;
}
