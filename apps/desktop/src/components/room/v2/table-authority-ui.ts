import type { RoomSessionV2 } from "../../../network/RoomSessionV2";

/** Legacy recordings and test doubles lack capabilities; shared tables never inherit creator privileges. */
export function sessionCanKeep(session: RoomSessionV2 | undefined): session is RoomSessionV2 & { readonly canKeep: true } {
  return session?.canKeep ?? (!session?.world?.sharedTable && Boolean(session?.isHost));
}
