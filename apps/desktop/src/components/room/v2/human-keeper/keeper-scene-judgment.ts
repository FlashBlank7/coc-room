import { z } from "zod";
import { HUMAN_KEEPER_WORKBENCH_KEY_V2, type ModulePackageV1, type RoomArtifactV2, type RoomWorldStateV2 } from "@coc-room/protocol";

export const sceneJudgmentSchema = z.object({
  version: z.literal(1), moduleId: z.string().min(1), revision: z.number().int().positive(), sourceId: z.string().min(1),
  subject: z.string().trim().min(1).max(240), status: z.enum(["present", "removed", "changed", "sustained", "resolved", "conflict", "uncertain"]),
  basisEventIds: z.array(z.string().min(1)).max(50),
}).strict();
export type SceneJudgment = z.infer<typeof sceneJudgmentSchema>;
export const judgmentLabels: Record<SceneJudgment["status"], string> = { present: "确认在场", removed: "已移出", changed: "已改变", sustained: "条件仍持续 / 未解除", resolved: "条件已解除", conflict: "与现场事实冲突", uncertain: "待 KP 判断" };
export const JUDGMENT_KEY = HUMAN_KEEPER_WORKBENCH_KEY_V2;

export function sceneJudgments(module: ModulePackageV1, world: RoomWorldStateV2, sourceId?: string) {
  return [...world.artifacts.values()].flatMap(artifact => {
    if (artifact.kind !== "note" || artifact.archived || artifact.audience.kind !== "host") return [];
    const parsed = sceneJudgmentSchema.safeParse(artifact.extensions[JUDGMENT_KEY]);
    if (!parsed.success || parsed.data.moduleId !== module.moduleId || parsed.data.revision !== module.revision || parsed.data.sourceId !== sourceId) return [];
    return [{ artifactId: artifact.artifactId, ...parsed.data, note: artifact.body, basisEventIds: parsed.data.basisEventIds.filter(id => world.tableStory.facts.has(id)) }];
  });
}

export function createSceneJudgmentArtifact(value: SceneJudgment, note: string): RoomArtifactV2 {
  const marker = sceneJudgmentSchema.parse(value);
  if (!note.trim()) throw new Error("请写明判断依据；没有依据时请标记待定");
  return { schemaVersion: 2, artifactId: crypto.randomUUID(), revision: 1, kind: "note", title: `现场判断：${marker.subject}`, description: judgmentLabels[marker.status], body: note.trim(), attachments: [],
    audience: { kind: "host" }, locked: false, archived: false, extensions: { [JUDGMENT_KEY]: marker } };
}
