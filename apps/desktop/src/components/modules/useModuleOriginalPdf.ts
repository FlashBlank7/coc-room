import { useMemo } from "react";
import { getModuleOriginalSource, type ModulePackageV1 } from "@coc-room/protocol";
import { getRepository } from "../../data/repository";
import type { OriginalPdfSource } from "../module/PdfSourceViewer";

// 同一修订的并发打开共用读取；不在全局缓存整本 PDF 的二进制。
const pending = new Map<string, Promise<Uint8Array | undefined>>();
const readers = new Map<string, WeakRef<OriginalPdfSource>>();

export function useModuleOriginalPdf(modulePackage?: ModulePackageV1): OriginalPdfSource | undefined {
  const original = modulePackage && getModuleOriginalSource(modulePackage);
  const moduleId = modulePackage?.moduleId;
  const revision = modulePackage?.revision;
  return useMemo(() => {
    if (!moduleId || revision === undefined || !original) return undefined;
    const sha256 = original.sha256.toLowerCase();
    const key = JSON.stringify([moduleId, revision, sha256, original.fileName]);
    const cached = readers.get(key)?.deref();
    if (cached) return cached;
    let loaded: Promise<Uint8Array | undefined> | undefined;
    const source: OriginalPdfSource = {
      fileName: original.fileName,
      loadBytes: () => {
        // 仅在打开原件时读取；当前阅读入口重复打开时复用同一份字节。
        if (loaded) return loaded;
        loaded = pending.get(key);
        if (!loaded) {
          loaded = getRepository().then(repository => repository.loadModuleOriginalSource(moduleId, revision))
            .then(source => source?.sha256.toLowerCase() === sha256 ? source.bytes : undefined)
            .finally(() => pending.delete(key));
          pending.set(key, loaded);
        }
        const current = loaded;
        void current.catch(() => { if (loaded === current) loaded = undefined; });
        return current;
      },
    };
    // 弱引用让同修订的多个入口复用原件，同时允许关闭阅读后回收大文件。
    if (readers.size >= 100) readers.delete(readers.keys().next().value!);
    readers.set(key, new WeakRef(source));
    return source;
  }, [moduleId, revision, original?.sha256, original?.fileName]);
}
