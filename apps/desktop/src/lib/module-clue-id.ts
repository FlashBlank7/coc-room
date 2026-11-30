import type { ModulePackageV1, RoomWorldStateV2 } from "@coc-room/protocol";

/** The same parsed clue gets the same room card on every publishing path.
 * The public identifier carries no spoiler-bearing source text. */
export async function moduleClueArtifactId(module: Pick<ModulePackageV1, "moduleId" | "revision">, id: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([module.moduleId, module.revision, id]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "module-clue-" + Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
}

export async function newModuleClueArtifactId(module: Pick<ModulePackageV1, "moduleId" | "revision">,
  id: string, artifacts: RoomWorldStateV2["artifacts"]) {
  const artifactId = await moduleClueArtifactId(module, id);
  const exists = artifacts.has(artifactId) || [...artifacts.values()].some(item => {
    const ref = item.extensions.sourceRef as { moduleId?: string; revision?: number; id?: string } | undefined;
    return item.kind === "clue" && ref?.moduleId === module.moduleId && ref.revision === module.revision && ref.id === id;
  });
  if (exists) throw new Error("该线索已经存在，请沿用已公开的卡片");
  return artifactId;
}
