import { createHash } from "node:crypto";
import { asModulePackageV1View, modulePackageV2Schema } from "@coc-room/protocol";
import { describe, expect, it } from "vitest";
import { miniModule } from "../test/scenarios/mini-investigation";
import { cleanSourceMarkersForDisplay, coalesceSourceReferences, displayModuleTitle, resolvePdfPage, resolveVerifiedSourceTextMap, tokenizeSourceForReader } from "./module-source-slicer";

const sourceId = "src-book";
const doc = { id: sourceId, name: "旅馆.pdf", mediaType: "text/plain" as const };
const raw = " \r\n😀e\u0301夜雨\r\n ";
const digest = createHash("sha256").update(raw).digest("hex");
const metadata = { ...doc, utf16Length: raw.length, normalizedTextSha256: digest, fileSha256: digest };
const v1 = { ...miniModule, sourceDocuments: [doc] };
const refs = (text: string, ...spans: [number, number][]) => coalesceSourceReferences(
  spans.map(([start, end]) => ({ sourceId, start, end })), new Map([[sourceId, text]]),
);

describe("source identity", () => {
  it("keeps legacy single-source code units intact and rejects ambiguous packages", () => {
    expect(resolveVerifiedSourceTextMap(v1, raw).get(sourceId)).toBe(raw);
    expect(resolveVerifiedSourceTextMap(v1, "").size).toBe(0);
    expect(resolveVerifiedSourceTextMap(undefined, raw).size).toBe(0);
    expect(resolveVerifiedSourceTextMap({ ...v1, sourceDocuments: [doc, { ...doc, id: "other" }] }, raw).size).toBe(0);
  });

  it("verifies the V2 blueprint even when its compatibility view only exposes contentHash", () => {
    const view = asModulePackageV1View(modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: "book", revision: 1, metadata: miniModule.metadata, overview: "", extensions: {},
      sourceDocuments: [metadata], passages: [{ passageId: "opening", sourceId, utf16Start: 0, utf16End: raw.length,
        pageNumber: 9, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      chapters: [], scenes: [], locations: [], locationEdges: [], items: [], checks: [], npcs: [], pregenCharacters: [],
      clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    }));
    const verified = resolveVerifiedSourceTextMap(view, raw);
    expect(verified.get(sourceId)).toBe(raw);
    const [passage] = coalesceSourceReferences([{ sourceId, start: 3, end: 5 }], verified);
    expect(passage?.pageLabel).toBe("第 9 页");
    expect(resolvePdfPage(raw, passage)).toBe(9);
    expect(resolveVerifiedSourceTextMap(view, raw.trim()).size).toBe(0);
    expect(resolveVerifiedSourceTextMap(view, raw.replace("夜", "小")).size).toBe(0);
  });

  it("matches only the right direct metadata, including length and digest independently", () => {
    const docs = [metadata, { ...metadata, id: "bad-length", utf16Length: raw.length - 1 },
      { ...metadata, id: "bad-digest", normalizedTextSha256: "a".repeat(64) }];
    expect([...resolveVerifiedSourceTextMap({ ...v1, sourceDocuments: docs }, raw)]).toEqual([[sourceId, raw]]);
  });
});

describe("presentation spans", () => {
  it("uses the last preceding physical page marker, never a vision marker or a broken surrogate", () => {
    const text = "序\n<!-- coc-room-pdf-page:9 -->\r\n😀開幕\n<!-- coc-room-pdf-page:21 -->\n<!-- coc-room-pdf-vision:7 -->[VISIBLE_TEXT]公寓管理人";
    const target = { sourceId, start: text.indexOf("😀"), end: text.length };
    expect(resolvePdfPage(text, target)).toBe(9);
    expect(resolvePdfPage(text, { ...target, start: target.start + 1 })).toBeUndefined();
    expect(resolvePdfPage(text, { ...target, start: 0, end: 1 })).toBeUndefined();
    expect(resolvePdfPage(text, { ...target, start: text.indexOf("公寓") })).toBe(21);
    expect(resolvePdfPage(text, { ...target, pageNumber: 23 })).toBe(23);
    expect(refs(text, [target.start, text.length]).map(item => item.pageNumber)).toEqual([9, 21]);
  });

  it("scrubs packaged excerpts only when the original cannot be located", () => {
    const excerpt = "<!-- coc-room-pdf-page:1 -->src-001 · 字符 20–80\n询问 v2_npc_001。";
    const ref = Object.freeze({ sourceId, start: 20, end: 80, excerpt });
    const [missing] = coalesceSourceReferences([ref], new Map());
    expect(missing).toMatchObject({ start: 20, end: 80, canLocate: false, excerpt: "询问 相关条目。" });
    const texts = new Map([[sourceId, "甲".repeat(100)]]);
    expect(coalesceSourceReferences([ref], texts)[0]).toMatchObject({ canLocate: false, excerpt: missing?.excerpt });
    for (const label of ["src-001 · 字符 20–80", "v2_npc_001", "src-001 • 字符 20—80"]) {
      expect(coalesceSourceReferences([{ sourceId, excerpt: label }], texts)[0]?.excerpt).toBe("已关联模组原文片段");
    }
    expect(ref).toEqual({ sourceId, start: 20, end: 80, excerpt });
    expect(refs(excerpt, [0, excerpt.length])[0]?.excerpt).toBe("src-001 · 字符 20–80\n询问 v2_npc_001。");
  });

  it("keeps conflicting quotes unlocatable without losing whole-passage anchors", () => {
    const span = { sourceId, start: 0, end: 2 };
    const texts = new Map([[sourceId, "甲乙丙丁"]]);
    expect(coalesceSourceReferences([{ ...span, excerpt: "丙丁" }], texts)[0]).toMatchObject({ canLocate: false, excerpt: "丙丁" });
    expect(coalesceSourceReferences([span], texts)[0]).toMatchObject({ canLocate: true, excerpt: "甲乙" });
    const raw = "[VISIBLE_TEXT]甲\r\n  乙[/VISIBLE_TEXT]";
    expect(coalesceSourceReferences([{ ...span, end: raw.length, excerpt: "甲 乙" }], new Map([[sourceId, raw]]))[0]?.canLocate).toBe(true);
  });

  it.each(["", ":1", ":appendix"])("hides PDF wrappers and preserves raw reader offsets for suffix %s", suffix => {
    const text = `<!-- coc-room-pdf-page${suffix} -->\r\n<!-- coc-room-pdf-vision${suffix} -->\r\n😀正文`;
    expect(cleanSourceMarkersForDisplay(text)).toBe("😀正文");
    const tokens = tokenizeSourceForReader(text);
    expect(tokens.map(t => t.text).join("").trim()).toBe(suffix === ":1" ? "── 第 1 页 ──\r\n\r\n😀正文" : "😀正文");
    expect(tokens.at(-1)).toMatchObject({ start: text.indexOf("😀"), end: text.length, text: "😀正文" });
    const inline = "甲" + text.replaceAll("\r\n", "");
    const parts = tokenizeSourceForReader(inline);
    expect(parts.map(t => t.text).join("")).toBe("甲😀正文");
    expect(parts.at(-1)?.start).toBe(inline.indexOf("😀"));
  });

  it("sorts a copy and joins the three actual offsets across newlines", () => {
    const text = "序".repeat(19970) + ["甲", "乙", "丙"].map(s => s.repeat(22)).join("\n");
    const input = Object.freeze([20016, 19970, 19993].map(start => Object.freeze({ sourceId, start, end: start + 22, excerpt: "" })));
    expect(coalesceSourceReferences(input, new Map([[sourceId, text]]))).toEqual([
      expect.objectContaining({ start: 19970, end: 20038, excerpt: text.slice(19970), canLocate: true }),
    ]);
    expect(input[0]?.start).toBe(20016);
  });

  it("merges touching and overlapping ranges but respects intervening prose, long gaps and source identity", () => {
    const text = "甲乙丙丁间戊" + " ".repeat(40) + "己";
    expect(refs(text, [1, 3], [0, 2], [3, 4], [5, 6], [46, 47]).map(r => r.excerpt)).toEqual(["甲乙丙丁", "戊", "己"]);
    expect(coalesceSourceReferences([sourceId, "other"].map(id => ({ sourceId: id, start: 0, end: 1 })), new Map())).toHaveLength(2);
  });

  it("splits at page boundaries, strips wrappers and retains human page labels", () => {
    const text = "<!-- coc-room-pdf-page:7 -->\n旅馆\n<!-- coc-room-pdf-page:8 -->\n<!-- coc-room-pdf-vision:8 -->\n[VISIBLE_TEXT]\n客房\n[VISUAL_DESCRIPTION]\n黑猫";
    const items = refs(text, [0, text.length], [text.indexOf("旅馆"), text.indexOf("客房") + 2]);
    expect(items.map(r => r.pageLabel)).toEqual(["第 7 页", "第 8 页"]);
    expect(items[0]?.excerpt).toBe("旅馆");
    expect(items[1]?.excerpt).toMatch(/^客房\s+黑猫$/u);
    expect(refs(text, [text.indexOf("旅馆"), text.indexOf("旅馆") + 2], [text.indexOf("客房"), text.length])).toHaveLength(2);
  });

  it("rejects broken UTF-16 boundaries and out-of-bounds spans without guessing", () => {
    expect(refs("甲😀乙", [0, 2], [2, 3], [0, 8], [-1, 1], [1, 1]).every(r => !r.canLocate && !r.excerpt)).toBe(true);
    expect(refs("甲😀乙", [1, 3])[0]?.excerpt).toBe("😀");
  });
});

describe("zero-drift reader", () => {
  it("covers the complete buffer, keeping hidden lines and CRLF in the coordinate space", () => {
    const text = "\r\n<!-- coc-room-pdf-page:2 -->\r\n😀雨夜\r\n<!-- coc-room-pdf-vision:2 -->\n[VISIBLE_TEXT]\n文字\n[VISUAL_DESCRIPTION]\n插图\n";
    const tokens = tokenizeSourceForReader(text);
    let offset = 0;
    for (const token of tokens) {
      expect(token.start).toBe(offset);
      expect(token.end).toBeGreaterThan(token.start);
      if (token.kind === "text") expect(text.slice(token.start, token.end)).toBe(token.text);
      offset = token.end;
    }
    expect(offset).toBe(text.length);
    expect(tokens.map(t => t.text).join("")).toMatch(/── 第 2 页 ──\s+😀雨夜\s+文字\s+插图/u);
    expect(tokenizeSourceForReader("")).toEqual([]);
  });

  it("reflows continuous CJK without rewriting the original character positions", () => {
    const prose = "前天深夜发生了一起诡异的凶杀案。本\n地的警察已经焦头烂额，整座城镇的\r\n居民都在谈论这个案子，不时猜测凶手究竟是谁。";
    const text = "<!-- coc-room-pdf-page:1 -->\n" + prose;
    const tokens = tokenizeSourceForReader(text);
    expect(tokens.map(t => t.text).join("")).toBe("── 第 1 页 ──\n" + prose.replace(/\r?\n/gu, ""));
    expect(tokens.at(-1)?.start).toBe(text.indexOf("居民"));
  });

  it("preserves author line breaks in plain Markdown, TXT and vision-only text", () => {
    const prose = "前天深夜发生了一起诡异的凶杀案。本\n地的警察已经焦头烂额，整座城镇的居民都在谈论这个案子。";
    for (const text of [prose, "# 事件\n" + prose, "[VISIBLE_TEXT]\n" + prose + "\n[/VISIBLE_TEXT]"]) {
      expect(tokenizeSourceForReader(text).filter(t => t.kind === "break").map(t => t.text)).toEqual(text.match(/\n/gu));
    }
  });

  it("keeps PDF metadata key-value lines separate from surrounding prose", () => {
    const prose = "调查员沿着旅馆中的长廊查看遗留在地上的脚印";
    const metadata = ["时代及地点：现代日本的一座偏远村庄", "预计长度 这一场调查大约需要六到八小时",
      "推荐人数 三到四名调查员一起进行探索", "建议总属性 调查员按照规则创建全部角色",
      "属性上下限 每项属性都需要符合规则要求", "推荐技能 侦查以及图书馆使用将会有所帮助",
      "难度 这个模组适合已经有经验的调查员", "公示信息 调查员来到村庄寻找失踪的朋友",
      "作者备注：调查员可以按照情况决定调查路线", "时代及地点 现代日本的一座偏远村庄"];
    for (const line of metadata) {
      const text = "<!-- coc-room-pdf-page:1 -->\n" + prose + "\n" + line + "\n" + prose;
      expect(tokenizeSourceForReader(text).map(token => token.text).join("")).toBe("── 第 1 页 ──\n" + prose + "\n" + line + "\n" + prose);
    }
  });

  it("retains paragraph, diary, list, heading, quotation, stat and table boundaries", () => {
    const prose = "居民走进旅馆时听见有人在楼上缓慢地";
    const visible = (text: string) => tokenizeSourceForReader("<!-- coc-room-pdf-page:1 -->\n" + text).map(t => t.text).join("").replace(/^── 第 1 页 ──\n/u, "");
    for (const next of ["1976 年 10 月 28 日 雨", "10 月 29 日 雷雨夜 杰森被害", "10 月 15 日 阴", "10月15日阴",
      "第一章 开始", "模组背景：", "# 开始", "一、开端", "1 嘴 咬合", "1. 调查", "• 小屋", "“听见了吗？”", "STR 210",
      "力量 210", "姓名 | 数值", "  脚步声", "\n脚步声"]) {
      expect(visible(prose + "\n" + next)).toBe(prose + "\n" + next);
      if (!next.startsWith("\n")) expect(visible(next + prose + "\n脚步声")).toBe(next + prose + "\n脚步声");
    }
    for (const end of "。！？…；：”") expect(visible(prose + end + "\n脚步声")).toContain("\n");
    expect(visible("雨夜\n脚步声")).toBe("雨夜\n脚步声");
    for (const heading of ["十月十五日 晴", "一九七六年十月二十八日 雷雨夜", "第二天", "第五幕", "时间轴", "时间线", "事件时间线", "前言", "简介", "背景", "导入", "故事发展", "结局", "奖励", "警告", "目录", "怪物一览", "其他材料", "附录一", "调查员决定先查看旅馆的阁楼"]) {
      const text = prose + "\n" + heading + "\n" + prose;
      expect(visible(text)).toBe(text);
    }
  });
});

describe("display-only text", () => {
  it("removes PDF and vision wrappers and collapses blank lines without changing the original", () => {
    const original = "<!-- coc-room-pdf-page:1 -->\r\n<!-- coc-room-pdf-vision:1 -->\r\n[VISIBLE_TEXT]\r\n十月十五日 晴\r\n[/VISIBLE_TEXT]\r\n\r\n[VISUAL_DESCRIPTION]\r\n黑猫\r\n[/VISUAL_DESCRIPTION]";
    const display = cleanSourceMarkersForDisplay(original);
    expect(display).not.toMatch(/coc-room-pdf|VISIBLE_TEXT|VISUAL_DESCRIPTION/u);
    expect(display).toMatch(/^十月十五日 晴\s+黑猫$/u);
    expect(display).not.toMatch(/(?:\r?\n){3}/u);
    expect(original).toContain("<!-- coc-room-pdf-page:1 -->");
  });

  it("uses human names in generated titles and hides unresolved internal identifiers", () => {
    const names = new Map([["scene:opening", "启幕"], ["npc-eiya", "映夜太夫"]]);
    expect(displayModuleTitle("scene:opening：与 npc-eiya 会面", names)).toBe("启幕：与 映夜太夫 会面");
    expect(displayModuleTitle("npc:missing 的秘密", names)).toBe("相关资料 的秘密");
    expect(displayModuleTitle("npc-eiya2 的秘密", names)).toBe("相关资料 的秘密");
    expect(displayModuleTitle("v2_missing_718a 的秘密", names)).toBe("相关资料 的秘密");
  });
});
