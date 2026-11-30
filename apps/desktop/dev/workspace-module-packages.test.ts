import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listWorkspaceModulePackages, readWorkspaceModulePackage } from "./workspace-module-packages";

describe("workspace module packages", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "coc-room-packages-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("lists only top-level packages, preserves Chinese names and prefers the complete package", async () => {
    expect(await listWorkspaceModulePackages(root)).toEqual([]);
    const directory = join(root, "local-modules");
    await mkdir(join(directory, "nested"), { recursive: true });
    await writeFile(join(directory, "寒月.cocmod.json"), "{}");
    await writeFile(join(directory, "寒月.cocmod"), "archive bytes");
    await writeFile(join(directory, "原文.pdf"), "private source");
    await writeFile(join(directory, "nested", "隐藏.cocmod"), "nested");
    const packages = await listWorkspaceModulePackages(root);
    expect(packages.map((item) => item.name)).toEqual(["寒月.cocmod", "寒月.cocmod.json"]);
    expect(packages[0]).toEqual({ id: expect.stringMatching(/^[a-f0-9]{64}$/u), name: "寒月.cocmod", format: "cocmod", byteLength: 13 });
    expect((await readWorkspaceModulePackage(root, packages[0]!.id)).toString()).toBe("archive bytes");
    expect(JSON.stringify(packages)).not.toContain(root);
  });

  it("rejects filenames and traversal as IDs, and refuses stale IDs", async () => {
    for (const id of ["../secret.cocmod", "寒月.cocmod", "C:\\secret.cocmod", null]) {
      await expect(readWorkspaceModulePackage(root, id)).rejects.toThrow("标识无效");
    }
    await expect(readWorkspaceModulePackage(root, "a".repeat(64))).rejects.toThrow("已移走");
  });

  it("excludes oversized JSON, empty files, directories and hard-linked files", async () => {
    const directory = join(root, "local-modules");
    await mkdir(join(directory, "folder.cocmod"), { recursive: true });
    await writeFile(join(directory, "empty.cocmod"), "");
    await writeFile(join(directory, "large.cocmod.json"), "{}");
    await truncate(join(directory, "large.cocmod.json"), 16 * 1024 * 1024 + 1);
    await writeFile(join(root, "outside.cocmod"), "private");
    await link(join(root, "outside.cocmod"), join(directory, "linked.cocmod"));
    expect(await listWorkspaceModulePackages(root)).toEqual([]);
  });

  it("refuses a local-modules directory linked outside the workspace", async () => {
    const outside = join(root, "elsewhere");
    await mkdir(outside);
    await writeFile(join(outside, "private.cocmod"), "private");
    await symlink(outside, join(root, "local-modules"), process.platform === "win32" ? "junction" : "dir");
    await expect(listWorkspaceModulePackages(root)).rejects.toThrow("普通目录");
  });
});
