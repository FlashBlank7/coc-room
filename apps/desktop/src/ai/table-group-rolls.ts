import { DEFAULT_TABLE_LOCATION, type RoomEventProposalV2, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";

export interface GroupRollWait { requestIds: string[]; lastCommandId: string }

/** Bind the Keeper's explicit decision to collect independent rolls to the
 * actual planned requests. Different locations or individual rulings stay live. */
export function groupRollWait(output: SoloKeeperTurnOutput, plans: readonly { commandId: string; proposal?: RoomEventProposalV2 }[],
  world: RoomWorldStateV2, collectMatchingSanity = false): GroupRollWait | undefined {
  const checks = output.operations.filter(op => op.kind === "check");
  const first = checks[0], last = plans.at(-1);
  if (!first || !last || checks.length < 2) return;
  // Simultaneous publicly authorized SAN checks can differ only in the
  // addressee at the start of an otherwise identical statement of stakes.
  const reasonWithoutAddressee = (check: typeof first) => {
    const name = world.latestCharacters.get(check.characterId)?.name;
    if (!name || !check.reason.startsWith(name)) return check.reason;
    const rest = check.reason.slice(name.length);
    return /^[，,：:]\s*/u.test(rest) ? rest.replace(/^[，,：:]\s*/u, "") : check.reason;
  };
  const reason = reasonWithoutAddressee(first);
  const sameExposure = collectMatchingSanity && reason.length > 0 && first.skill === "SAN" &&
    output.operations.every(op => ["observe", "fact", "check"].includes(op.kind)) &&
    checks.every(op => op.failureConsequence === first.failureConsequence && op.difficulty === first.difficulty && op.bonusDice === first.bonusDice &&
      op.penaltyDice === first.penaltyDice && reasonWithoutAddressee(op) === reason);
  if (!checks.every(op => (sameExposure || (op.collectTogether && op.reason === first.reason)) && op.skill === first.skill
    && op.perceivedAt === first.perceivedAt && !op.heardBy)
    || new Set(checks.map(op => op.characterId)).size !== checks.length) return;
  const seats = [...world.tableSeats.values()];
  const places = new Set<string>();
  for (const check of checks) {
    const owners = seats.filter(seat => seat.characterId === check.characterId && seat.occupantSeatId && seat.gameRole === "investigator");
    if (owners.length !== 1) return;
    const place = world.tableStory.viewpoint.locationsBySeat.get(owners[0]!.occupantSeatId!) ?? DEFAULT_TABLE_LOCATION;
    if (check.perceivedAt && check.perceivedAt !== place) return;
    places.add(place);
  }
  if (places.size !== 1) return;
  const declared = new Map<string, string>();
  for (const { proposal } of plans) {
    if (proposal?.type === "check.requested") declared.set(proposal.payload.characterId, proposal.payload.requestId);
  }
  const requestIds: string[] = [];
  for (const op of checks) {
    const id = declared.get(op.characterId) ?? op.requestId;
    if (!id || (!declared.has(op.characterId) && world.checkRequests.get(id)?.characterId !== op.characterId)
      || !plans.some(p => p.proposal?.type === "check.authorized" && p.proposal.payload.requestId === id)) return;
    requestIds.push(id);
  }
  return { requestIds, lastCommandId: last.commandId };
}

/** Only a strict subset of newly received dice can wait. Any words, new scene,
 * closed check, unrelated roll or other change goes back to the Keeper. */
export function awaitingGroupDice(group: GroupRollWait, world: RoomWorldStateV2, events: readonly RoomEventV2[]): boolean {
  const cutoff = events.find(event => event.causedByCommandId === group.lastCommandId)?.sequence;
  if (cutoff === undefined) return false;
  const changes = events.filter(event => event.sequence > cutoff);
  if (!changes.length || !changes.every(event => event.type === "dice.result" && event.payload.checkRequestId
    && group.requestIds.includes(event.payload.checkRequestId))) return false;
  const rolls = group.requestIds.map(id => world.checkAuthorizations.get(id));
  return rolls.every(Boolean) && group.requestIds.every(id => !world.checkClosures.has(id))
    && rolls.some(roll => !roll!.resolvedByEventId) && rolls.some(roll => roll!.resolvedByEventId);
}
