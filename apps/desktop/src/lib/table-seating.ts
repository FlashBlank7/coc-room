import { coc7CharacterSchema, deriveRoomWorldStateFromViewsV2, isRetiredCharacter, readChargenExtension, writeChargenExtension, type Coc7Character, type RoomEventViewV2, type RoomWorldStateV2, type TableSeatV2, type CharacterBriefingV1 } from "@coc-room/protocol";
import type { LocalRepository, PersonalCharacterV2 } from "../data/repository";
import { allocateExistingSkillValues, applyOccupationProfile, enableSkillAllocation, occupationProfiles } from "./character-skill-allocation";

/** Keep old rooms usable; once positions exist, only cards placed at the table are active. */
export function tableCharacters(world: RoomWorldStateV2): Coc7Character[] {
  if (!world.tableSeats?.size) return [...world.latestCharacters.values()];
  return [...world.tableSeats.values()].flatMap((seat) => {
    if (world.sharedTable && seat.gameRole !== "investigator") return [];
    const card = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
    return card ? [card] : [];
  });
}

export function cardForTable(character: Coc7Character, seat: TableSeatV2, world: RoomWorldStateV2, forceCopy = false): Coc7Character {
  if (isRetiredCharacter(character)) throw new Error("退场角色不能直接入座，请先以此卡为模板新建角色。");
  const ownerPeerId = seat.occupantSeatId ?? seat.keeperSeatId;
  const existing = world.latestCharacters.get(character.id);
  const elsewhere = [...world.tableSeats.values()].some((item) => item.tableSeatId !== seat.tableSeatId && item.characterId === character.id);
  // Reconnecting or bringing the same card back must never restore a library snapshot's resources.
  if (existing && !elsewhere && existing.ownerPeerId === ownerPeerId) {
    if (isRetiredCharacter(existing)) throw new Error("退场角色不能直接入座，请先以此卡为模板新建角色。");
    return coc7CharacterSchema.parse(existing);
  }
  return coc7CharacterSchema.parse({ ...character,
    id: forceCopy || elsewhere || (existing && existing.ownerPeerId !== ownerPeerId) ? crypto.randomUUID() : character.id,
    ownerPeerId, updatedAt: new Date().toISOString(),
  });
}

/** A room copy keeps a stable link to the personal card; private archives stay local. */
export function libraryCardForTable(record: PersonalCharacterV2, seat: TableSeatV2, world: RoomWorldStateV2): Coc7Character {
  const ownerPeerId = seat.occupantSeatId ?? seat.keeperSeatId;
  const previous = [...world.latestCharacters.values()].filter(character => character.ownerPeerId === ownerPeerId
    && !isRetiredCharacter(character) && readChargenExtension(character)?.sourceCardRef?.libraryCardId === record.characterId
    && ![...world.tableSeats.values()].some(other => other.tableSeatId !== seat.tableSeatId && other.characterId === character.id))
    .sort((left, right) => Number(right.id === seat.characterId) - Number(left.id === seat.characterId)
      || (world.characterRevisions?.get(right.id) ?? 0) - (world.characterRevisions?.get(left.id) ?? 0))[0];
  if (previous) return cardForTable(previous, seat, world);
  const character = cardForTable(record.character, seat, world, true);
  const existing = world.latestCharacters.get(character.id);
  if (existing && readChargenExtension(existing)?.sourceCardRef?.libraryCardId === record.characterId) return character;
  return writeChargenExtension(character, extension => ({ ...extension,
    sourceCardRef: { libraryCardId: record.characterId, preSessionSnapshotId: crypto.randomUUID() },
  }));
}

/** Reconstruct the actual entry card, including spent resources before a module switch. */
export function sessionEntryCharacters(views: readonly RoomEventViewV2[], sessionId: string): Map<string, Coc7Character> {
  const ordered = [...views].sort((left, right) => (left.view === "full" ? left.event.sequence : left.sequence)
    - (right.view === "full" ? right.event.sequence : right.sequence));
  const start = ordered.findIndex(view => (view.view === "full" ? view.event.eventId : view.eventId) === sessionId);
  const usesSeats = ordered.some(view => view.view === "full"
    && (view.event.type === "table.opened" || view.event.type === "table.seat.character.assigned"));
  const entries = new Map<string, Coc7Character>();
  if (start >= 0) {
    const atStart = deriveRoomWorldStateFromViewsV2(ordered.slice(0, start + 1));
    if (!usesSeats || atStart.tableSeats.size) {
      for (const character of tableCharacters(atStart)) entries.set(character.id, structuredClone(character));
    }
  }
  for (const view of ordered.slice(Math.max(0, start + 1))) {
    if (view.view !== "full") continue;
    const event = view.event;
    const character = event.type === "table.seat.character.assigned" ? event.payload.character
      : !usesSeats && event.type === "character.updated" ? event.payload.character : undefined;
    if (character && !entries.has(character.id)) entries.set(character.id, structuredClone(character));
  }
  return entries;
}

export function personalSessionSnapshot(record: PersonalCharacterV2, character: Coc7Character, sessionId: string) {
  const reference = readChargenExtension(character)?.sourceCardRef;
  const snapshots = record.preSessionSnapshots?.filter(snapshot => snapshot.sessionId === sessionId) ?? [];
  return snapshots.find(snapshot => snapshot.snapshotId === reference?.preSessionSnapshotId)
    ?? snapshots.find(snapshot => snapshot.snapshotId === `pre-session:${sessionId}:${character.id}`)
    ?? snapshots.find(snapshot => snapshot.character.id === character.id);
}

/** Save once at entry, before play or settlement changes the personal card. */
let sessionEntryArchiveQueue: Promise<unknown> = Promise.resolve();
export async function archivePersonalSessionEntry(repository: LocalRepository, record: PersonalCharacterV2,
  character: Coc7Character, sessionId: string): Promise<PersonalCharacterV2> {
  const save = async () => {
    const current = (await repository.listPersonalCharactersV2()).find(item => item.characterId === record.characterId) ?? record;
    if (personalSessionSnapshot(current, character, sessionId)) return current;
    const referenceId = readChargenExtension(character)?.sourceCardRef?.preSessionSnapshotId;
    const snapshotId = referenceId && !current.preSessionSnapshots?.some(snapshot => snapshot.snapshotId === referenceId)
      ? referenceId : `pre-session:${sessionId}:${character.id}`;
    const now = new Date().toISOString();
    const next = { ...current, revision: current.revision + 1, updatedAt: now,
      preSessionSnapshots: [...(current.preSessionSnapshots ?? []), { snapshotId, sessionId,
        character: { ...structuredClone(character), id: current.characterId }, privateNotes: record.privateNotes, savedAt: now }],
    };
    await repository.savePersonalCharacterV2(next);
    return next;
  };
  const pending = sessionEntryArchiveQueue.then(save, save);
  sessionEntryArchiveQueue = pending.catch(() => undefined);
  return pending;
}

export interface CharacterAssignmentConditions {
  expectedSeatEpoch?: number;
  expectedCharacterRevision?: number;
}

/** The outgoing card owns a replacement's revision; an empty seat checks its incoming card. */
export function characterAssignmentConditions(world: RoomWorldStateV2, seat: TableSeatV2, incomingCharacterId?: string): CharacterAssignmentConditions {
  // Detached/provisional projections have no sequencing metadata. Do not invent an epoch for them.
  // Every event-derived seat, including replayed legacy seats, has an authoritative epoch.
  if (!world.seatEpochs?.has(seat.tableSeatId)) return {};
  const characterId = seat.characterId ?? incomingCharacterId;
  return {
    expectedSeatEpoch: world.seatEpochs?.get(seat.tableSeatId) ?? 0,
    expectedCharacterRevision: characterId ? world.characterRevisions?.get(characterId) ?? 0 : 0,
  };
}

/** Recheck after repository/portrait awaits, before publishing an assignment. */
export function assertTableSeatUnchanged(seat: TableSeatV2, world: RoomWorldStateV2, conditions?: CharacterAssignmentConditions, incomingCharacterId?: string): TableSeatV2 {
  const current = world.tableSeats.get(seat.tableSeatId);
  const actual = current && characterAssignmentConditions(world, current, incomingCharacterId);
  if (!current || current.characterId !== seat.characterId || current.occupantSeatId !== seat.occupantSeatId
    || current.keeperSeatId !== seat.keeperSeatId || current.gameRole !== seat.gameRole || current.occupantKind !== seat.occupantKind
    || current.aiAssignmentId !== seat.aiAssignmentId || (conditions && (conditions.expectedSeatEpoch !== actual?.expectedSeatEpoch
      || conditions.expectedCharacterRevision !== actual?.expectedCharacterRevision))) {
    throw new Error("座位或角色状态已发生变化，请读取最新卡面后重试。已保存的角色仍保留在角色库。");
  }
  return current;
}

export function prepareGeneratedCharacter(character: Coc7Character, briefing?: CharacterBriefingV1): Coc7Character {
  let generated = coc7CharacterSchema.parse(character);
  if (briefing?.skillPointMode && !generated.creation) {
    generated = enableSkillAllocation(generated);
    const profile = occupationProfiles.find((item) => item.name === generated.occupation);
    if (profile) generated = allocateExistingSkillValues(applyOccupationProfile(generated, profile.name), briefing);
  }
  return generated;
}
