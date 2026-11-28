import { sessionCanKeep } from "./table-authority-ui";
import { useRef, useState } from "react";
import type { BoardItemV1, BoardPointV1, BoardV1, RoomEntityV2, RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";

/** Only already-public, revealed site instances may be entered from a canvas. */
export function canvasSceneTargetV2(world: RoomWorldStateV2, board?: BoardV1, item?: BoardItemV1): RoomEntityV2 | undefined {
  if (!board || board.archived || board.kind === "evidence" || board.audience.kind !== "room" || !item || item.audience.kind !== "room") return undefined;
  const current = board.items.find(({ itemId }) => itemId === item.itemId);
  if (!current || current.reference.kind !== "entity") return undefined;
  const entity = world.entities.get(current.reference.entityId);
  if (!entity || entity.audience.kind !== "room" || (entity.kind !== "scene" && entity.kind !== "location")) return undefined;
  if (board.fogMask && !board.fogMask.revealedRegions.some(({ points }) => containsPoint(current.position, points))) return undefined;
  return entity;
}

/** A single durable focus event also supplies the story announcement. */
export async function enterCanvasSceneV2(session: RoomSessionV2, boardId: string, itemId: string): Promise<void> {
  if (!sessionCanKeep(session)) throw new Error("只有 KP 可以确认进入地点");
  const board = session.world.boards.get(boardId);
  const item = board?.items.find((candidate) => candidate.itemId === itemId);
  const entity = canvasSceneTargetV2(session.world, board, item);
  if (!entity) throw new Error("请选择已经公开并揭开迷雾的地点或场景");
  if (session.world.activeSceneEntityId === entity.entityId) return;
  await session.submitConfirmed({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: entity.entityId, announcement: `${entity.name}调查` } });
}

export function CanvasSceneEntryV2({ world, session, board, item, readOnly = false, onError }: {
  readonly world: RoomWorldStateV2;
  readonly session: RoomSessionV2;
  readonly board: BoardV1;
  readonly item?: BoardItemV1;
  readonly readOnly?: boolean;
  readonly onError?: (message?: string) => void;
}) {
  const target = canvasSceneTargetV2(world, board, item);
  const [confirmingId, setConfirmingId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  if (!sessionCanKeep(session) || !target || readOnly) return null;
  const current = world.activeSceneEntityId === target.entityId;
  const confirm = async () => {
    if (operation.current || !item) return;
    operation.current = true;
    setBusy(true);
    onError?.(undefined);
    try { await enterCanvasSceneV2(session, board.boardId, item.itemId); setConfirmingId(undefined); }
    catch (error) { onError?.(error instanceof Error ? error.message : String(error)); }
    finally { operation.current = false; setBusy(false); }
  };
  return <section className="mt-2 rounded-lg border border-brass/40 bg-brass/5 p-3" aria-label="确认进入画面地点">
    <p className="text-xs text-zinc-300">已选地点：<b>{target.name}</b></p>
    {current ? <p role="status" className="mt-2 text-xs text-emerald-300">这里是当前调查场景</p>
      : confirmingId === target.entityId ? <div className="mt-2 grid gap-2">
        <p className="text-xs text-zinc-400">确认进入“{target.name}”？所有玩家的当前场景将切换，聊天中会显示“{target.name}调查”。</p>
        <div className="flex gap-2"><Button disabled={busy} onClick={() => void confirm()}>确认进入：{target.name}</Button><Button variant="ghost" disabled={busy} onClick={() => setConfirmingId(undefined)}>取消进入</Button></div>
      </div> : <Button className="mt-2" variant="secondary" onClick={() => setConfirmingId(target.entityId)}>进入调查：{target.name}</Button>}
  </section>;
}

function containsPoint(point: BoardPointV1, polygon: readonly BoardPointV1[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!, b = polygon[j]!;
    const cross = (point.x - a.x) * (b.y - a.y) - (point.y - a.y) * (b.x - a.x);
    if (Math.abs(cross) < 0.0001 && point.x >= Math.min(a.x, b.x) && point.x <= Math.max(a.x, b.x) && point.y >= Math.min(a.y, b.y) && point.y <= Math.max(a.y, b.y)) return true;
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
