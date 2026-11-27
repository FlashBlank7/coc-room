import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

export interface WorkspaceModulePackage {
  id: string;
  name: string;
  format: "cocmod" | "legacy-json";
  byteLength: number;
}

export class WorkspaceModulePackageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const MAX_PACKAGES = 500;
const packageId = (name: string) => createHash("sha256").update(name, "utf8").digest("hex");
const maximumBytes = (format: WorkspaceModulePackage["format"]) => (format === "cocmod" ? 512 : 16) * 1024 * 1024;

function packageFormat(name: string): WorkspaceModulePackage["format"] | undefined {
  if (/[\\/\u0000-\u001f]/u.test(name)) return undefined;
  return /\.cocmod$/iu.test(name) ? "cocmod" : /\.cocmod\.json$/iu.test(name) ? "legacy-json" : undefined;
}

async function packageDirectory(workspaceRoot: string): Promise<string | undefined> {
  const directory = join(await realpath(workspaceRoot), "local-modules");
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== directory) {
      throw new WorkspaceModulePackageError(403, "UNSAFE_PACKAGE_DIRECTORY", "本机模组目录必须是工作区内的普通目录");
    }
    return directory;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Metadata only: package contents are never opened during directory listing. */
export async function listWorkspaceModulePackages(workspaceRoot: string): Promise<WorkspaceModulePackage[]> {
  const directory = await packageDirectory(workspaceRoot);
  if (!directory) return [];
  const packages: WorkspaceModulePackage[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const format = packageFormat(entry.name);
    if (!format || !entry.isFile() || entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || info.size < 1 || info.size > maximumBytes(format)) continue;
    if (await realpath(path) !== path) continue;
    packages.push({ id: packageId(entry.name), name: entry.name, format, byteLength: info.size });
    if (packages.length > MAX_PACKAGES) throw new WorkspaceModulePackageError(413, "TOO_MANY_PACKAGES", "本机模组目录最多支持 500 份包");
  }
  return packages.sort((left, right) => {
    const leftBase = left.name.replace(/\.cocmod(?:\.json)?$/iu, "");
    const rightBase = right.name.replace(/\.cocmod(?:\.json)?$/iu, "");
    return leftBase.localeCompare(rightBase, "zh-CN") || Number(left.format !== "cocmod") - Number(right.format !== "cocmod");
  });
}

/** Accepts an opaque listing ID, never a filename or path supplied by the page. */
export async function readWorkspaceModulePackage(workspaceRoot: string, id: unknown): Promise<Buffer> {
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/u.test(id)) {
    throw new WorkspaceModulePackageError(400, "INVALID_PACKAGE_ID", "本机模组包标识无效");
  }
  const entry = (await listWorkspaceModulePackages(workspaceRoot)).find((item) => item.id === id);
  const directory = await packageDirectory(workspaceRoot);
  if (!entry || !directory) throw new WorkspaceModulePackageError(404, "PACKAGE_NOT_FOUND", "模组包已移走或不符合大小限制，请刷新列表");
  const path = join(directory, entry.name);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    const linkInfo = await lstat(path);
    if (!info.isFile() || linkInfo.isSymbolicLink() || info.nlink > 1 || info.size !== entry.byteLength
      || info.dev !== linkInfo.dev || info.ino !== linkInfo.ino || await realpath(path) !== path) {
      throw new WorkspaceModulePackageError(409, "PACKAGE_CHANGED", "模组包已变化，请刷新列表后重试");
    }
    // Read the approved size only, so a concurrently growing file cannot force
    // an unbounded readFile allocation. Check the handle again before delivery.
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== bytes.length || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      throw new WorkspaceModulePackageError(409, "PACKAGE_CHANGED", "模组包已变化，请刷新列表后重试");
    }
    return bytes;
  } finally { await handle.close(); }
}
