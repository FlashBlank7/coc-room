import type { ModulePackageV1 } from "@coc-room/protocol";

/** Public source identity must not expose a parser ID that may itself contain hidden prose. */
export async function moduleLocationReferenceId(module: Pick<ModulePackageV1, "moduleId" | "revision">, id: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([module.moduleId, module.revision, id]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "module-location-" + Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}
