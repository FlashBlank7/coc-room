import { asModulePackageV1View, buildOriginalSourceExtension, extractModuleV2Blueprint, modulePackageV2Schema,
  type ModulePackageV1 } from "@coc-room/protocol";
import { verifyOriginalSource, type ModuleOriginalSource } from "../data/module-source-store";

// 桌面解析器只能重读规范文本；文本摘要与 PDF 原始字节摘要属于不同身份，不能互相代替。
export async function bindReparsedPdfSource(pkg: ModulePackageV1, normalizedText: string,
  source: ModuleOriginalSource): Promise<ModulePackageV1> {
  const { original } = await verifyOriginalSource(source);
  const blueprint = extractModuleV2Blueprint(pkg);
  if (!blueprint) return asModulePackageV1View({ ...pkg,
    extensions: { ...pkg.extensions, ...buildOriginalSourceExtension(original) } });
  // 单个 PDF 的文本重跑只能产生一个来源。多来源不能凭文件名猜测绑定对象。
  if (blueprint.sourceDocuments.length !== 1) throw new Error("重跑后的原文来源不唯一，请重新选择 PDF 原件整理。");
  const doc = blueprint.sourceDocuments[0]!;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizedText)));
  const digest = Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
  if (doc.normalizedTextSha256.toLowerCase() !== digest || doc.utf16Length !== normalizedText.length) {
    throw new Error("重跑后的原文摘要不一致，请保留原版并重新整理。");
  }
  return asModulePackageV1View(modulePackageV2Schema.parse({ ...blueprint,
    sourceDocuments: [{ ...doc, name: original.fileName, mediaType: original.mimeType, fileSha256: original.sha256 }],
    extensions: { ...blueprint.extensions, ...buildOriginalSourceExtension(original) },
  }));
}
