import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import type { RoomWorldStateV2 } from "@coc-room/protocol";

/** Legacy recordings and test doubles lack capabilities; shared tables never inherit creator privileges. */
export function sessionCanKeep(session: RoomSessionV2 | undefined): session is RoomSessionV2 & { readonly canKeep: true } {
  return session?.canKeep ?? (!session?.world?.sharedTable && Boolean(session?.isHost));
}

/** The reconstruction helpers belong to the human operator, never an AI seat. */
export function sessionCanUseHumanKeeperWorkbench(session: RoomSessionV2 | undefined, world?: RoomWorldStateV2): session is RoomSessionV2 & { readonly canKeep: true } {
  const actualWorld = world ?? session?.world;
  const canKeep = session?.canKeep ?? (!actualWorld?.sharedTable && Boolean(session?.isHost));
  if (!session || !canKeep) return false;
  const local = session.localSeat;
  if (local?.gameRole !== undefined && local.gameRole !== "keeper") return false;
  if (local?.seatId?.startsWith("ai:") || local?.extensions?.tableAiAssignmentId) return false;
  return ![...(actualWorld?.tableSeats?.values() ?? [])].some(seat => seat.occupantKind === "ai" && seat.occupantSeatId === local?.seatId);
}
