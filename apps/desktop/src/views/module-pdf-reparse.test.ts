import { describe, expect, it } from "vitest";
import { asModulePackageV1View, extractModuleV2Blueprint, getModuleOriginalSource, modulePackageV2Schema } from "@coc-room/protocol";
import { sha256HexUtf8 } from "../ai/module-retrieval/hybrid-graph-rag";
import { prepareModuleSave, verifyOriginalSource } from "../data/module-source-store";
import { bindReparsedPdfSource } from "./module-pdf-reparse";

const text = "<!-- coc-room-pdf-page:3 -->\n密室中的脚印。";
const bytes = new TextEncoder().encode("%PDF-1.7\n% original binary\n%%EOF");
const original = { fileName: "原版.pdf", mimeType: "application/pdf" as const, bytes, pageCount: 5 };
function parsedSource(mediaType = "application/pdf") {
  const hash = sha256HexUtf8(text);
  return modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "pdf-reparse", revision: 2,
    metadata: { title: "原版", authors: [], language: "zh-CN", summary: "",
      createdAt: "2026-12-13T00:00:00.000Z", updatedAt: "2026-12-13T00:00:00.000Z" },
    overview: "", sourceDocuments: [{ id: "source", name: "原版.pdf", mediaType,
      fileSha256: hash, normalizedTextSha256: hash, utf16Length: text.length }],
    passages: [{ passageId: "p1", sourceId: "source", utf16Start: 0, utf16End: text.length,
      pageNumber: 3, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
    chapters: [], scenes: [], locations: [], locationEdges: [], items: [], npcs: [], checks: [], clues: [], handouts: [],
    pregenCharacters: [], sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] }, extensions: {},
  });
}

describe("stored PDF text reparse identity", () => {
  it.each(["application/pdf", "text/plain"])("preserves the binary identity separately from normalized text (%s)", async mediaType => {
    const parsed = parsedSource(mediaType);
    if (mediaType === "application/pdf") {
      await expect(prepareModuleSave({ package: parsed, sourceText: text, originalSource: original }))
        .rejects.toThrow("PDF 与 V2 文件摘要不一致");
    }
    const repaired = await bindReparsedPdfSource(asModulePackageV1View(parsed), text, original);
    const binary = await verifyOriginalSource(original);
    const blueprint = extractModuleV2Blueprint(repaired)!;
    expect(binary.original.sha256).not.toBe(sha256HexUtf8(text));
    expect(blueprint.sourceDocuments).toEqual([{ ...parsed.sourceDocuments[0],
      name: original.fileName, mediaType: original.mimeType, fileSha256: binary.original.sha256 }]);
    expect(blueprint.passages).toEqual(parsed.passages);
    expect(getModuleOriginalSource(repaired)).toEqual(binary.original);
    const save = await prepareModuleSave({ package: repaired, sourceText: text, originalSource: original });
    expect(save.upload?.bytes).toEqual(bytes);
    expect(modulePackageV2Schema.parse(save.stored.package).sourceDocuments[0]?.fileSha256).toBe(binary.original.sha256);
  });

  it("rejects changed PDF bytes, changed normalized text and ambiguous source mappings", async () => {
    const parsed = parsedSource();
    const pdf = await verifyOriginalSource(original);
    await expect(bindReparsedPdfSource(asModulePackageV1View(parsed), text,
      { ...original, sha256: pdf.original.sha256, bytes: new TextEncoder().encode("%PDF-altered") }))
      .rejects.toThrow("SHA-256 校验失败");
    await expect(bindReparsedPdfSource(asModulePackageV1View(parsed), text + "改写", original))
      .rejects.toThrow("原文摘要不一致");
    const multiple = modulePackageV2Schema.parse({ ...parsed,
      sourceDocuments: [...parsed.sourceDocuments, { ...parsed.sourceDocuments[0], id: "second" }] });
    await expect(bindReparsedPdfSource(asModulePackageV1View(multiple), text, original))
      .rejects.toThrow("原文来源不唯一");
  });
});
