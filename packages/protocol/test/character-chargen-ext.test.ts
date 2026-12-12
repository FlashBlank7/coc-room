import { describe, expect, it, vi } from "vitest";

import {
  ageAdjustmentV1Schema,
  applyCheckTableAction,
  characterRetirementV1Schema,
  characterTitleV1Schema,
  characterWeaponInstanceV1Schema,
  characterBriefingSchema,
  characteristicRollRecordV1Schema,
  CHARGEN_EXTENSION_NAMESPACE,
  coc7CharacterSchema,
  cocRoomChargenExtensionV1Schema,
  createPublicChargenPreviewDto,
  hasAtMostOneEquippedTitle,
  hasUniqueWeaponInstances,
  createRoomCommandV2,
  deriveRoomWorldStateFromViewsV2,
  HostEventSequencerV2,
  roomCommandV2Schema,
  sessionSkillSuccessKey,
  tableCheckTarget,
  type CheckDifficulty,
  type Coc7Character,
  type RoomEventProposalV2,
  type SeatV2,
  isRetiredCharacter,
  publicChargenPreviewDtoSchema,
  chargenPreviewMessageSchema,
  resolveFullSetRerollLimit,
  sanitizePublicChargenPreview,
  readChargenExtension,
  sessionSkillSuccessV1Schema,
  settlementCausalOpV1Schema,
  settlementRecordV1Schema,
  SKILL_SUCCESS_DEGREE_RANK,
  UNARMED_WEAPON_INSTANCE_ID,
  writeChargenExtension,
  type CharacterWeaponInstanceV1,
  type CocRoomChargenExtensionV1,
  type PublicChargenPreviewDto,
} from "../src";
import { CHARACTER } from "./fixtures";

const time = "2026-12-01T12:00:00.000Z";
const weapon = (instanceId = "weapon-1"): CharacterWeaponInstanceV1 => ({
  instanceId,
  ref: { packId: "core", entryId: "revolver", revision: "1.0" },
  snapshot: {
    name: ".38 revolver", category: "handgun", skillKey: "firearms-handgun", skillId: "skill-handgun",
    damage: "1d10", range: "15m", attacksPerRound: "1(3)", capacity: 6, ammo: 5,
    malfunction: 100, era: "1920s", source: "private pack provenance", notes: "private weapon annotation",
  },
});
const title = () => ({ id: "title-1", label: "Survivor", sourceTitle: "The Haunting", sourceTier: "official" as const, grantKind: "settlement" as const, equipped: true, moduleId: "haunting", moduleRevision: 3, settlementId: "settlement-1", earnedAt: time });
const roll = () => ({ attemptId: "attempt-1", characteristic: "str" as const, formula: "3d6*5", dice: [3, 4, 5], total: 60, source: "table_witnessed" as const, roomDiceEventId: "event-1", rolledAt: time, rerollIndex: 0, swappedWith: "con" as const });
const settlement = () => ({
  id: "settlement-1", sessionId: "session-1", settledAt: time, moduleId: "haunting", moduleTitle: "The Haunting", moduleRevision: 3,
  baseline: { sanity: 95, skills: { "skill-library-use": 89 } },
  operations: [
    { opId: "growth", kind: "skill_growth" as const, skillId: "skill-library-use", beforeValue: 89, delta: 3, roll: 99 },
    { opId: "mastery", kind: "mastery_san_reward" as const, dependsOnOpId: "growth", beforeValue: 95, delta: 9, maxCap: 99 },
    { opId: "loss", kind: "san_delta" as const, beforeValue: 99, delta: -5 },
  ],
});
function fullExtension(): CocRoomChargenExtensionV1 {
  return {
    version: 1,
    identity: { gender: "female", concept: "Curious reporter" },
    occupationRef: { packId: "core", profileId: "reporter", revision: "1", era: "1920s", source: "core rules", formulaInputs: ["edu"] },
    weapons: [weapon()], titles: [title()],
    baseCharacteristics: { str: 60, con: 55, luck: 60 }, characteristicMethod: "classic_dice", characteristicRolls: [roll()],
    ageAdjustment: { baseAge: 28, appliedAge: 16, eduChecks: [{ d100: 80, improved: true, gain: 3 }], deductions: { STR: 5 }, luckReroll: { first: 40, second: 60, chosen: 60 } },
    applicableRuleSuggestions: [{ ruleId: "age", basisHash: "hash-1", decision: "applied", decidedAt: time }],
    sessionSkillSuccesses: { "session-1:skill-library-use": { skillId: "skill-library-use", skillName: "Library Use", highestDegree: "extreme", sessionId: "session-1", eventId: "event-1", recordedAt: time } },
    settlementHistory: [settlement()],
    retirement: { kind: "retired", retiredAt: time, sessionId: "session-1", moduleTitle: "The Haunting", epitaph: "Finally at peace", finalHp: 7, finalSanity: 94 },
    sourceCardRef: { libraryCardId: CHARACTER.id, preSessionSnapshotId: "snapshot-1" },
  };
}
function withExtension(extension: unknown) {
  return { ...structuredClone(CHARACTER), extensions: { "other.namespace": { preserved: true }, [CHARGEN_EXTENSION_NAMESPACE]: extension } };
}
const preview = (): PublicChargenPreviewDto => ({
  seatId: "seat-1", draftId: "draft-1", seq: 1, mode: "classic_dice", stepIndex: 2, stepLabel: "Attributes", rollSetNumber: 1,
  name: "Reporter", occupation: "Journalist", age: 28, characteristics: { str: 60, con: 55 },
  publicBackstory: "Seeking the truth", recentRoll: roll(),
});

describe("strict chargen v1 schemas", () => {
  it("accepts all supported fields and legacy cards without migration", () => {
    expect(cocRoomChargenExtensionV1Schema.parse(fullExtension())).toEqual(fullExtension());
    expect(readChargenExtension(CHARACTER)).toEqual({ version: 1 });
    expect(CHARACTER.extensions).toEqual({});
    expect(coc7CharacterSchema.parse(CHARACTER)).toEqual(CHARACTER);
  });

  it("keeps every extension field optional and rejects unknown fields at each strict schema boundary", () => {
    expect(cocRoomChargenExtensionV1Schema.parse({ version: 1 })).toEqual({ version: 1 });
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, future: true }).success).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, identity: { gender: "f", secretHook: "private" } }).success).toBe(false);
    expect(characterWeaponInstanceV1Schema.safeParse({ ...weapon(), future: true }).success).toBe(false);
    expect(characterTitleV1Schema.safeParse({ ...title(), moduleRevision: "3" }).success).toBe(false);
    expect(characterWeaponInstanceV1Schema.safeParse({ ...weapon(), ref: { packId: "core", entryId: "revolver" } }).success).toBe(false);
  });

  it.each([
    [null, null, true], [null, 0, false], [6, null, false], [6, 0, true], [6, 6, true],
    [6, 7, false], [6, -1, false], [0, 0, true], [-1, 0, false], [6.5, 1, false],
  ])("checks weapon capacity %s and ammo %s", (capacity, ammo, accepted) => {
    const candidate = weapon();
    expect(characterWeaponInstanceV1Schema.safeParse({ ...candidate, snapshot: { ...candidate.snapshot, capacity, ammo } }).success).toBe(accepted);
  });

  it("requires unique instance IDs, including the reserved unarmed ID", () => {
    const unarmed = weapon(UNARMED_WEAPON_INSTANCE_ID);
    expect(hasUniqueWeaponInstances([unarmed, weapon()])).toBe(true);
    expect(hasUniqueWeaponInstances([unarmed, unarmed])).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, weapons: [unarmed, unarmed] }).success).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, weapons: [weapon(), weapon()] }).success).toBe(false);
  });

  it("allows at most one equipped title and enforces unique title IDs", () => {
    const second = { ...title(), id: "title-2" };
    expect(hasAtMostOneEquippedTitle([title(), { ...second, equipped: false }])).toBe(true);
    expect(hasAtMostOneEquippedTitle([title(), second])).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, titles: [title(), second] }).success).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, titles: [title(), { ...title(), equipped: false }] }).success).toBe(false);
  });

  it("validates characteristic rolls, age snapshots, suggestions and skill ledger entries", () => {
    expect(characteristicRollRecordV1Schema.parse(roll())).toEqual(roll());
    expect(characteristicRollRecordV1Schema.safeParse({ ...roll(), dice: [0] }).success).toBe(false);
    expect(characteristicRollRecordV1Schema.safeParse({ ...roll(), rerollIndex: -1 }).success).toBe(false);
    expect(ageAdjustmentV1Schema.safeParse({ ...fullExtension().ageAdjustment, luckReroll: { first: 40, second: 60, chosen: 40 } }).success).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, baseCharacteristics: { str: 101 } }).success).toBe(false);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, applicableRuleSuggestions: [{ ruleId: "age", basisHash: "hash", decision: "unknown" }] }).success).toBe(false);
    const success = fullExtension().sessionSkillSuccesses!["session-1:skill-library-use"]!;
    expect(sessionSkillSuccessV1Schema.parse(success)).toEqual(success);
    expect(cocRoomChargenExtensionV1Schema.safeParse({ version: 1, sessionSkillSuccesses: { a: success, b: success } }).success).toBe(false);
    expect(sessionSkillSuccessV1Schema.safeParse({ ...success, highestDegree: "failure" }).success).toBe(false);
    expect(SKILL_SUCCESS_DEGREE_RANK.critical).toBeGreaterThan(SKILL_SUCCESS_DEGREE_RANK.extreme);
    expect(SKILL_SUCCESS_DEGREE_RANK.extreme).toBeGreaterThan(SKILL_SUCCESS_DEGREE_RANK.hard);
    expect(SKILL_SUCCESS_DEGREE_RANK.hard).toBeGreaterThan(SKILL_SUCCESS_DEGREE_RANK.regular);
  });

  it("retains ordered causal settlement operations and enforces their dependencies", () => {
    expect(settlementRecordV1Schema.parse(settlement())).toEqual(settlement());
    const value = settlement();
    expect(settlementRecordV1Schema.safeParse({ ...value, operations: [value.operations[1], value.operations[0]] }).success).toBe(false);
    expect(settlementRecordV1Schema.safeParse({ ...value, operations: [value.operations[0], value.operations[0]] }).success).toBe(false);
    expect(settlementCausalOpV1Schema.safeParse({ opId: "x", kind: "skill_growth", delta: 3 }).success).toBe(false);
    expect(settlementCausalOpV1Schema.safeParse({ opId: "x", kind: "san_delta" }).success).toBe(false);
    expect(settlementCausalOpV1Schema.parse({ opId: "x", kind: "san_set", setValue: 30, reverted: true })).toMatchObject({ setValue: 30 });
    expect(settlementCausalOpV1Schema.parse({ opId: "x", kind: "skill_set", skillId: "skill-1", setValue: 30 })).toMatchObject({ setValue: 30 });
  });

  it.each(["deceased", "permanently_insane", "retired"] as const)("recognizes retirement kind %s", (kind) => {
    const retirement = { kind, retiredAt: time };
    expect(characterRetirementV1Schema.parse(retirement)).toEqual(retirement);
    expect(isRetiredCharacter(withExtension({ version: 1, retirement }))).toBe(true);
    expect(isRetiredCharacter(withExtension({ version: 1, retirement, weapons: "malformed" }))).toBe(true);
    expect(isRetiredCharacter(withExtension({ version: 1, retirement: { ...retirement, retiredAt: "invalid" } }))).toBe(false);
    expect(isRetiredCharacter(CHARACTER)).toBe(false);
    expect(isRetiredCharacter(withExtension({ version: 2, retirement }))).toBe(false);
  });
});

describe("non-destructive chargen accessors", () => {
  it("preserves nested unknown keys and namespaces without mutating the original card", () => {
    const raw = {
      ...fullExtension(), futureRoot: { enabled: true }, identity: { gender: "female", futureIdentity: { value: 1 } },
      weapons: [
        { ...weapon("weapon-a"), futureWeapon: "a", ref: { ...weapon().ref!, futureRef: "r" }, snapshot: { ...weapon().snapshot, futureSnapshot: { damageType: "magic" } } },
        { ...weapon("weapon-b"), futureWeapon: "b" },
      ],
      titles: [{ ...title(), futureTitle: true }],
      ageAdjustment: { ...fullExtension().ageAdjustment!, eduChecks: [{ d100: 80, improved: true, gain: 3, futureCheck: "check" }], futureAge: "age" },
      settlementHistory: [{ ...settlement(), operations: settlement().operations.map((op) => ({ ...op, futureOperation: op.opId })), futureSettlement: true }],
    };
    const character = withExtension(raw);
    const original = structuredClone(character);
    const known = readChargenExtension(character)!;
    expect(known.identity).toEqual({ gender: "female" });
    expect(cocRoomChargenExtensionV1Schema.safeParse(known).success).toBe(true);
    const updated = writeChargenExtension(character, (value) => ({
      ...value, identity: { ...value.identity, concept: "Edited" },
      weapons: [value.weapons![1]!, { ...value.weapons![0]!, snapshot: { ...value.weapons![0]!.snapshot, ammo: 4 } }],
    }));
    expect(character).toEqual(original);
    expect(updated.extensions["other.namespace"]).toEqual({ preserved: true });
    const saved = updated.extensions[CHARGEN_EXTENSION_NAMESPACE] as typeof raw;
    expect(saved.futureRoot).toEqual({ enabled: true });
    expect(saved.identity).toMatchObject({ concept: "Edited", futureIdentity: { value: 1 } });
    expect(saved.weapons[0]).toMatchObject({ instanceId: "weapon-b", futureWeapon: "b" });
    expect(saved.weapons[1]).toMatchObject({ instanceId: "weapon-a", futureWeapon: "a", ref: { futureRef: "r" }, snapshot: { ammo: 4, futureSnapshot: { damageType: "magic" } } });
    expect(saved.titles[0]).toMatchObject({ futureTitle: true });
    expect(saved.ageAdjustment.eduChecks[0]).toMatchObject({ futureCheck: "check" });
    expect(saved.settlementHistory[0]).toMatchObject({ futureSettlement: true });
    expect(saved.settlementHistory[0]!.operations[0]).toMatchObject({ futureOperation: "growth" });
    expect(coc7CharacterSchema.parse(updated)).toEqual(updated);
    expect(coc7CharacterSchema.parse(JSON.parse(JSON.stringify(updated)))).toEqual(updated);
  });

  it("preserves unknown data on removal and insertion of identifiable array items", () => {
    const card = withExtension({ version: 1, weapons: [{ ...weapon("a"), future: "a" }, { ...weapon("b"), future: "b" }] });
    const updated = writeChargenExtension(card, (value) => ({ ...value, weapons: [value.weapons![1]!, weapon("c")] }));
    expect((updated.extensions[CHARGEN_EXTENSION_NAMESPACE] as { weapons: unknown[] }).weapons).toEqual([{ ...weapon("b"), future: "b" }, weapon("c")]);
  });

  it("allows explicitly deleting a known optional field", () => {
    const card = withExtension({ version: 1, identity: { gender: "female", concept: "old", future: true } });
    const updated = writeChargenExtension(card, (value) => ({ ...value, identity: { gender: value.identity!.gender } }));
    expect(updated.extensions[CHARGEN_EXTENSION_NAMESPACE]).toEqual({ version: 1, identity: { gender: "female", future: true } });
  });

  it("retains independent age dice through the classic/quick-fire editor reset shape", () => {
    const base = structuredClone(CHARACTER.characteristics);
    const ageAdjustment = { baseAge: 40, appliedAge: 40, eduChecks: [{ d100: 95, improved: true, gain: 4 }],
      deductions: { STR: 3, CON: 2, APP: 5 }, luckReroll: { first: base.luck, second: 90, chosen: 90 } };
    const original = withExtension({ version: 1, baseCharacteristics: base, ageAdjustment: {
      ...ageAdjustment, eduChecks: [{ ...ageAdjustment.eduChecks[0], futureCheck: true }], futureAge: "keep",
    }, futureRoot: "keep" });
    const edit = (changes: Partial<Coc7Character["characteristics"]>, method: "manual" | "quick_fire" = "manual") => {
      const characteristics = { ...base, ...changes };
      return writeChargenExtension({ ...original, characteristics }, extension => ({ ...extension,
        characteristicMethod: method, baseCharacteristics: characteristics, ageAdjustment: undefined,
        ...(method === "manual" ? { characteristicRolls: [{ attemptId: "manual", characteristic: "pow", formula: "manual", dice: [], total: characteristics.pow, source: "manual", rolledAt: time }] } : {}),
      }));
    };
    for (const method of ["manual", "quick_fire"] as const) {
      const edited = edit({ pow: 50 }, method);
      expect(readChargenExtension(edited)?.ageAdjustment).toEqual(ageAdjustment);
      expect(edited.extensions[CHARGEN_EXTENSION_NAMESPACE]).toMatchObject({ futureRoot: "keep", ageAdjustment: { futureAge: "keep", eduChecks: [{ futureCheck: true }] } });
    }
    expect(readChargenExtension(edit({ edu: 70 }))?.ageAdjustment).toMatchObject({ eduChecks: [], luckReroll: ageAdjustment.luckReroll });
    expect(readChargenExtension(edit({ luck: 40 }))?.ageAdjustment?.luckReroll).toBeUndefined();
    expect(readChargenExtension(edit({ str: 0 }))?.ageAdjustment).toMatchObject({ eduChecks: ageAdjustment.eduChecks, deductions: { CON: 2, APP: 5 } });
    expect(readChargenExtension(edit({ str: 0 }))?.ageAdjustment?.deductions.STR).toBeUndefined();
    expect(readChargenExtension(original)?.ageAdjustment).toEqual(ageAdjustment);
    const deleted = writeChargenExtension(original, extension => ({ ...extension, ageAdjustment: undefined }));
    expect(readChargenExtension(deleted)?.ageAdjustment).toBeUndefined();
    const omitted = writeChargenExtension(original, extension => { const { ageAdjustment: _age, ...rest } = extension; return { ...rest, baseCharacteristics: { ...base, pow: 50 } }; });
    expect(readChargenExtension(omitted)?.ageAdjustment).toBeUndefined();
  });

  it("keeps future extension versions verbatim and never invokes the updater", () => {
    const card = withExtension({ version: 2, identity: { newFormat: true } });
    const updater = vi.fn((): CocRoomChargenExtensionV1 => ({ version: 1 }));
    expect(readChargenExtension(card)).toBeUndefined();
    expect(writeChargenExtension(card, updater)).toBe(card);
    expect(updater).not.toHaveBeenCalled();
  });

  it.each([null, "invalid", {}, { version: 0 }, { version: 1, weapons: "invalid" }])("refuses malformed known extension %j", (raw) => {
    const card = withExtension(raw);
    expect(readChargenExtension(card)).toBeUndefined();
    expect(() => writeChargenExtension(card, () => ({ version: 1 }))).toThrow("Cannot update");
    expect(card.extensions[CHARGEN_EXTENSION_NAMESPACE]).toEqual(raw);
  });

  it("validates updates before returning a card", () => {
    expect(() => writeChargenExtension(CHARACTER, (value) => ({ ...value, weapons: [weapon(), weapon()] }))).toThrow();
    const saved = writeChargenExtension(CHARACTER, (value) => ({ ...value, identity: { concept: "New investigator" } }));
    expect(readChargenExtension(saved)?.identity?.concept).toBe("New investigator");
    expect(CHARACTER.extensions).toEqual({});
  });
});

describe("public chargen preview whitelist", () => {
  it("selects dice-only top-level and nested fields without traversing private UI state", () => {
    const snapshot = { ...weapon().snapshot, privateNotes: "snapshot secret", secretHook: "snapshot hook" };
    Object.defineProperty(snapshot, "uiState", { enumerable: true, get: () => { throw new Error("must not read unknown fields"); } });
    const input = {
      ...preview(), weapons: [{ ...weapon(), snapshot, privateNotes: "weapon secret", secretHook: "weapon hook" }],
      privateNotes: "private notes", secretHook: "pregen secret", extensions: { secretHook: "extension secret" },
      characteristics: { str: 60, con: 55, privateNotes: "characteristic secret", unknownFunction: () => {} },
      recentRoll: { ...roll(), privateNotes: "roll secret", secretHook: "roll hook" },
      nonCloneableUiState: () => {},
    };
    Object.defineProperty(input, "unknownGetter", { enumerable: true, get: () => { throw new Error("must not traverse input"); } });
    for (const key of ["name", "occupation", "age", "weapons", "publicBackstory", "stepLabel"]) {
      Object.defineProperty(input, key, { enumerable: true, get: () => { throw new Error(`must not read removed field ${key}`); } });
    }
    const dto = createPublicChargenPreviewDto(input);
    expect(dto).toEqual({
      seatId: "seat-1", draftId: "draft-1", seq: 1, mode: "classic_dice", stepIndex: 2, stepLabel: "年龄调整", rollSetNumber: 1,
      characteristics: { str: 60, con: 55 }, recentRoll: { ...roll(), formula: "3D6×5" },
    });
    expect(publicChargenPreviewDtoSchema.parse(dto)).toEqual(dto);
    expect(JSON.stringify(dto)).not.toMatch(/secret|private|provenance|annotation|nonCloneable|unknownGetter/);
    expect(dto === input).toBe(false);
    expect(dto.recentRoll?.dice).not.toBe(input.recentRoll.dice);
  });

  it("rejects secret fields on the wire and validates the retained public data", () => {
    const dto = sanitizePublicChargenPreview(preview());
    for (const [field, value] of Object.entries({ privateNotes: "secret", name: "Draft name", occupation: "Journalist", age: 28,
      weapons: [weapon()], publicBackstory: "private concept", background: { privateNotes: "secret" }, extensions: {} })) {
      expect(publicChargenPreviewDtoSchema.safeParse({ ...dto, [field]: value }).success).toBe(false);
    }
    expect(publicChargenPreviewDtoSchema.safeParse({ ...dto, stepLabel: "secret draft text" }).success).toBe(false);
    expect(publicChargenPreviewDtoSchema.safeParse({ ...dto, characteristics: { str: 60, privateNotes: "secret" } }).success).toBe(false);
    expect(publicChargenPreviewDtoSchema.safeParse({ ...dto, recentRoll: { ...dto.recentRoll, privateNotes: "secret" } }).success).toBe(false);
    expect(() => createPublicChargenPreviewDto({ ...preview(), seq: -1 })).toThrow();
    expect(() => createPublicChargenPreviewDto({ ...preview(), characteristics: { str: 101 } })).toThrow();
    expect(() => createPublicChargenPreviewDto({ ...preview(), characteristics: { str: "60" } })).toThrow();
    expect(() => createPublicChargenPreviewDto({ ...preview(), recentRoll: { ...roll(), total: 65 } })).toThrow();
    expect(() => createPublicChargenPreviewDto({ ...preview(), recentRoll: { ...roll(), dice: [0, 6, 6] } })).toThrow();
    expect(() => createPublicChargenPreviewDto(null)).toThrow();
  });

  it("normalizes labels and formulas, excludes manual rolls, and keeps roll-set numbers positive", () => {
    const manual = { ...roll(), source: "manual", formula: "private description", dice: [] };
    const sanitized = sanitizePublicChargenPreview({ ...preview(), displayName: "Player", rollSetNumber: 2, recentRoll: manual });
    expect(sanitized).toMatchObject({ displayName: "Player", rollSetNumber: 2, stepLabel: "年龄调整" });
    expect(sanitized).not.toHaveProperty("recentRoll");
    expect(sanitizePublicChargenPreview({ ...preview(), recentRoll: { ...roll(), formula: "private draft text" } }).recentRoll?.formula).toBe("3D6×5");
    expect(sanitizePublicChargenPreview({ ...preview(), stepIndex: 99 }).stepLabel).toBe("车卡中");
    for (const rollSetNumber of [0, -1, 1.5, "2"]) {
      expect(() => sanitizePublicChargenPreview({ ...preview(), rollSetNumber })).toThrow();
    }
    const { rollSetNumber: _number, ...withoutNumber } = sanitized;
    expect(publicChargenPreviewDtoSchema.parse(withoutNumber).rollSetNumber).toBe(1);
  });

  it("enforces the dice whitelist inside the relay envelope and preserves legacy input typing", () => {
    const legacy: PublicChargenPreviewDto = preview();
    const dto = sanitizePublicChargenPreview(legacy);
    const message = {
      kind: "chargen.preview", seatId: dto.seatId, tableSeatId: "chair", seatEpoch: 0,
      connectionId: "00000000-0000-4000-8000-000000000001", revision: 1, expiresAt: time, preview: dto,
    };
    expect(chargenPreviewMessageSchema.parse(message).preview?.rollSetNumber).toBe(1);
    expect(chargenPreviewMessageSchema.safeParse({ ...message, preview: { ...dto, publicBackstory: "secret" } }).success).toBe(false);
    expect(chargenPreviewMessageSchema.safeParse({ ...message, preview: { ...dto, seatId: "other-seat" } }).success).toBe(false);
  });
});

describe("full-set reroll briefing policy", () => {
  it("defaults unconfigured tables to one while preserving explicit legacy limits", () => {
    expect(resolveFullSetRerollLimit()).toBe(1);
    expect(resolveFullSetRerollLimit({})).toBe(1);
    for (const limit of [-1, 0, 2, 10]) {
      expect(resolveFullSetRerollLimit({ allowAttributeRerolls: limit })).toBe(limit);
      expect(resolveFullSetRerollLimit({ allowFullSetRerolls: limit })).toBe(limit);
    }
    expect(resolveFullSetRerollLimit({ allowAttributeRerolls: -1, allowFullSetRerolls: 0 })).toBe(0);
    expect(resolveFullSetRerollLimit({ allowAttributeRerolls: 0, allowFullSetRerolls: 1 })).toBe(1);
  });

  it("stores only explicit full-set limits and validates the supported limit range", () => {
    const legacy = { text: "Public guidance", recommendedSkills: [] };
    expect(characterBriefingSchema.parse(legacy)).toEqual(legacy);
    for (const allowFullSetRerolls of [-1, 0, 1, 10]) {
      expect(characterBriefingSchema.parse({ ...legacy, allowFullSetRerolls })).toEqual({ ...legacy, allowFullSetRerolls });
    }
    for (const allowFullSetRerolls of [-2, 11, 1.5, "1"]) {
      expect(characterBriefingSchema.safeParse({ ...legacy, allowFullSetRerolls }).success).toBe(false);
    }
  });
});

const audience = { kind: "room" } as const;
const kp: SeatV2 = { seatId: "kp", role: "host", displayName: "Keeper", extensions: {} };
const investigator: SeatV2 = { seatId: CHARACTER.ownerPeerId, role: "player", displayName: "Player", extensions: {} };
const gameId = "room-ledger";

function game(ammo = 1) {
  const random: number[] = [];
  const rng = vi.fn(() => random.shift() ?? 0);
  const authority = new HostEventSequencerV2(gameId, { rng, clock: () => new Date(time) });
  const commit = (proposal: RoomEventProposalV2, from = kp) =>
    authority.commitCommand(createRoomCommandV2(gameId, from, proposal), from).event;
  const baseWeapon = weapon();
  const skill = { ...CHARACTER.skills[0]!, id: "skill-handgun", name: "Handgun" };
  const card = writeChargenExtension({ ...CHARACTER, skills: [skill] }, ext => ({
    ...ext, weapons: [{ ...baseWeapon, snapshot: { ...baseWeapon.snapshot, ammo, malfunction: 96 } }],
  }));
  const assign = (character: Coc7Character | null, conditions: { expectedSeatEpoch?: number; expectedCharacterRevision?: number } = {}) =>
    commit({ type: "table.seat.character.assigned", audience, payload: { tableSeatId: "chair", character, ...conditions } }, investigator);
  const update = (character: Coc7Character, conditions: { expectedSeatEpoch?: number; expectedCharacterRevision?: number } = {}) =>
    commit({ type: "character.updated", audience, payload: { character, ...conditions } }, investigator);
  commit({ type: "table.seat.updated", audience, payload: { tableSeatId: "chair", name: "Chair" } });
  commit({ type: "table.seat.claimed", audience, payload: { tableSeatId: "chair" } }, investigator);
  assign(card);
  const live = () => authority.world.latestCharacters.get(card.id)!;
  const ext = () => readChargenExtension(live())!;
  const request = (id: string, armed: boolean, difficulty: CheckDifficulty = "regular", skillName = skill.name) => {
    commit({ type: "check.requested", audience, payload: { requestId: id, characterId: card.id, characterName: card.name,
      skillName, reason: "check", ...(armed ? { skillId: skill.id, weaponInstanceId: baseWeapon.instanceId } : {}) } }, investigator);
    commit({ type: "check.authorized", audience, payload: { requestId: id, target: 70, requiredDifficulty: difficulty, bonusDice: 0, penaltyDice: 0, note: "" } });
  };
  const dice = (binding: { checkRequestId?: string; tableCheckId?: string }, difficulty: CheckDifficulty = "regular") =>
    roomCommandV2Schema.parse({ protocolVersion: 2, roomId: gameId, commandId: crypto.randomUUID(), sender: investigator, sentAt: time,
      type: "dice.roll", audience, payload: { expression: "1d100", target: 70, requiredDifficulty: difficulty,
        bonusDice: 0, penaltyDice: 0, reason: "check", ...binding } });
  const forceRoll = (total: number) => random.push(total % 10, Math.floor(total / 10) % 10);
  const table = (id: string, armed = true, skillName = skill.name) => commit({ type: "table.action", audience, payload: { action: {
    kind: "checkTable.create", id, skill: skillName, reason: "check", participants: [{
      seatId: investigator.seatId, characterId: card.id, characterName: card.name, difficulty: "regular", target: 70, bonusDice: 0, penaltyDice: 0,
      ...(armed ? { weaponInstanceId: baseWeapon.instanceId, skillId: skill.id } : {}),
    }],
  } } });
  return { authority, rng, commit, assign, update, request, table, dice, forceRoll, card, live, ext };
}

describe("character lifecycle at the room authority", () => {
  it.each([["Science", "Biology", "Physics", "Science ( Biology )"], ["科学", "生物学", "物理学", "科学（生物学）"]])("resolves qualified %s names from ordinary text inputs without guessing a bare specialization", (name, biology, physics, qualified) => {
    const g = game();
    const sciences = [
      { ...g.card.skills[0]!, id: "science-biology", name, specialization: biology, value: 70 },
      { ...g.card.skills[0]!, id: "science-physics", name, specialization: physics, value: 65 },
    ];
    g.update(writeChargenExtension({ ...g.card, skills: sciences }, extension => ({ ...extension, weapons: [] })));
    expect(tableCheckTarget(g.authority.world, g.card.id, qualified)).toBe(70);
    expect(tableCheckTarget(g.authority.world, g.card.id, name)).toBeUndefined();
    expect(tableCheckTarget(g.authority.world, g.card.id, qualified, "science-physics")).toBeUndefined();
    g.request("qualified-direct", false, "regular", qualified);
    g.forceRoll(1);
    expect(g.authority.commitCommand(g.dice({ checkRequestId: "qualified-direct" }), investigator).event)
      .toMatchObject({ payload: { characterEffect: { skillId: "science-biology", highestDegree: "critical" } } });
    expect(g.ext().sessionSkillSuccesses?.[sessionSkillSuccessKey(gameId, "science-physics")]).toBeUndefined();
    const switched = g.commit({ type: "module.switched", audience, payload: { moduleId: "next", title: "Next", revision: 1 } });
    g.table("qualified-table", false, qualified);
    g.forceRoll(1);
    expect(g.authority.commitCommand(g.dice({ tableCheckId: "qualified-table" }), investigator).event)
      .toMatchObject({ payload: { characterEffect: { skillId: "science-biology", highestDegree: "critical" } } });
    expect(g.ext().sessionSkillSuccesses?.[sessionSkillSuccessKey(switched.eventId, "science-biology")]?.highestDegree).toBe("critical");
  });

  it("permits historical unbound autonomous targets only while replaying", () => {
    const g = game();
    const skills = [{ ...g.card.skills[0]!, id: "science-a", name: "Science", specialization: "Biology" },
      { ...g.card.skills[0]!, id: "science-b", name: "Science", specialization: "Physics" }];
    g.update({ ...g.card, skills });
    const state = { ...g.authority.world.tableChecks, autonomousChecks: true };
    const action = { kind: "checkTable.create", id: "legacy-ambiguous", skill: "Science", reason: "historic", participants: [{
      seatId: investigator.seatId, characterId: g.card.id, characterName: g.card.name,
      target: skills[0]!.value, difficulty: "regular", bonusDice: 0, penaltyDice: 0,
    }] } as const;
    const context = { seatId: investigator.seatId, role: "player" as const, occurredAt: time, world: g.authority.world };
    expect(() => applyCheckTableAction(state, { ...action, participants: [...action.participants] }, context)).toThrow("玩家自主检定");
    expect(applyCheckTableAction(state, { ...action, participants: [...action.participants] }, { ...context, replay: true }).checks.has(action.id)).toBe(true);
  });

  it("retains an ordinary specialization ID through request, approval, table creation and critical resolution", () => {
    const g = game();
    const sciences = [
      { ...g.card.skills[0]!, id: "science-biology", name: "Science", specialization: "Biology", value: 70 },
      { ...g.card.skills[0]!, id: "science-physics", name: "Science", specialization: "Physics", value: 70 },
    ];
    g.update(writeChargenExtension({ ...g.card, skills: sciences }, ext => ({ ...ext, weapons: [] })));
    expect(tableCheckTarget(g.authority.world, g.card.id, "Science")).toBeUndefined();
    expect(tableCheckTarget(g.authority.world, g.card.id, "Science", "science-physics")).toBe(70);
    expect(tableCheckTarget(g.authority.world, g.card.id, "science-biology")).toBe(70);
    g.commit({ type: "check.requested", audience, payload: { requestId: "biology", characterId: g.card.id,
      characterName: g.card.name, skillName: "Science", skillId: "science-biology", reason: "Analyze evidence" } }, investigator);
    g.commit({ type: "check.authorized", audience, payload: { requestId: "biology", target: 70,
      requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "Approved" } });
    expect(g.authority.world.checkAuthorizations.get("biology")?.skillId).toBe("science-biology");
    g.forceRoll(1);
    const direct = g.authority.commitCommand(g.dice({ checkRequestId: "biology" }), investigator);
    expect(direct.event).toMatchObject({ payload: { characterEffect: { skillId: "science-biology", highestDegree: "critical" } } });
    expect(g.ext().sessionSkillSuccesses?.[sessionSkillSuccessKey(gameId, "science-physics")]).toBeUndefined();
    g.commit({ type: "table.action", audience, payload: { action: { kind: "checkTable.create", id: "physics", skill: "Science", reason: "Analyze motion",
      participants: [{ seatId: investigator.seatId, characterId: g.card.id, characterName: g.card.name, skillId: "science-physics",
        target: 70, difficulty: "regular", bonusDice: 0, penaltyDice: 0 }] } } });
    expect(g.authority.world.tableChecks.checks.get("physics")?.participants[0]?.skillId).toBe("science-physics");
    g.forceRoll(1);
    const table = g.authority.commitCommand(g.dice({ tableCheckId: "physics" }), investigator);
    expect(table.event).toMatchObject({ payload: { characterEffect: { skillId: "science-physics", highestDegree: "critical" } } });
    expect(Object.values(g.ext().sessionSkillSuccesses!).map(row => row.skillId).sort()).toEqual(["science-biology", "science-physics"]);
    const replay = new HostEventSequencerV2(gameId, { initialEvents: JSON.parse(JSON.stringify(g.authority.eventsAfter(0))) });
    expect(replay.world.latestCharacters).toEqual(g.authority.world.latestCharacters);
    expect(deriveRoomWorldStateFromViewsV2(g.authority.viewsAfter(investigator, 0)).latestCharacters).toEqual(g.authority.world.latestCharacters);
  });

  it("compares the achieved degree only after meeting the required difficulty and keeps one best result per session", () => {
    const g = game();
    const key = sessionSkillSuccessKey(gameId, "skill-handgun");
    for (const [id, total, difficulty, expected] of [
      ["miss-extreme", 23, "extreme", undefined], ["regular", 51, "regular", "regular"],
      ["hard", 23, "regular", "hard"], ["weaker", 67, "regular", "hard"],
      ["extreme", 12, "hard", "extreme"], ["critical", 1, "extreme", "critical"],
    ] as const) {
      g.request(id, false, difficulty);
      g.forceRoll(total);
      const { event } = g.authority.commitCommand(g.dice({ checkRequestId: id }, difficulty), investigator);
      expect(g.ext().sessionSkillSuccesses?.[key]?.highestDegree).toBe(expected);
      if (id === "hard") expect(g.ext().sessionSkillSuccesses?.[key]?.eventId).toBe(event.eventId);
    }
    expect(Object.keys(g.ext().sessionSkillSuccesses!)).toEqual([key]);
    expect(g.live().skills[0]?.checked).toBe(false);
    const switched = g.commit({ type: "module.switched", audience, payload: { moduleId: "next", title: "Second session", revision: 1 } });
    g.table("new-session", false);
    g.forceRoll(45);
    g.authority.commitCommand(g.dice({ tableCheckId: "new-session" }), investigator);
    expect(g.ext().sessionSkillSuccesses?.[sessionSkillSuccessKey(switched.eventId, "skill-handgun")]?.highestDegree).toBe("regular");
    expect(Object.keys(g.ext().sessionSkillSuccesses!)).toHaveLength(2);
  });

  it.each(["Luck", "理智值", "Credit Rating", "克苏鲁神话学"])("excludes %s even when modeled as a successful real skill", name => {
    const g = game();
    g.update({ ...g.card, skills: [{ ...g.card.skills[0]!, name }] });
    g.table("excluded", false, name);
    g.forceRoll(1);
    g.authority.commitCommand(g.dice({ tableCheckId: "excluded" }), investigator);
    expect(g.ext().sessionSkillSuccesses).toBeUndefined();
  });

  it("charges exactly the last round on a miss, flags the malfunction, and rejects a competing authorized shot before RNG", () => {
    const g = game();
    g.request("one", true);
    g.table("two");
    const first = g.dice({ checkRequestId: "one" });
    const other = g.dice({ tableCheckId: "two" });
    g.authority.preflightCommand(other, investigator);
    g.forceRoll(96);
    const fired = g.authority.commitCommand(first, investigator);
    expect(fired.event).toMatchObject({ payload: { characterEffect: { weaponAttack: { instanceId: "weapon-1", ammoAfter: 0, malfunctioned: true } } } });
    expect(g.ext().weapons![0]!.snapshot.ammo).toBe(0);
    expect(g.ext().sessionSkillSuccesses).toBeUndefined();
    expect(g.authority.world.characterRevisions.get(g.card.id)).toBe(fired.event.sequence);
    expect(g.authority.world.checkAuthorizations.get("one")?.characterEffect?.weaponAttack?.malfunctioned).toBe(true);
    expect(() => g.update({ ...g.card, updatedAt: time })).toThrow(/revision/);
    expect(g.authority.commitCommand(first, investigator)).toMatchObject({ duplicate: true, event: fired.event });
    const sequence = g.authority.lastSequence;
    expect(() => g.authority.commitCommand(other, investigator)).toThrow("装弹");
    expect(g.rng).toHaveBeenCalledTimes(2);
    expect(g.authority.lastSequence).toBe(sequence);
    expect(g.authority.world.tableChecks.checks.get("two")?.rolls).toEqual([]);
    const replay = new HostEventSequencerV2(gameId, { initialEvents: JSON.parse(JSON.stringify(g.authority.eventsAfter(0))) });
    expect(replay.world.latestCharacters).toEqual(g.authority.world.latestCharacters);
    expect(deriveRoomWorldStateFromViewsV2(replay.viewsAfter(investigator, 0)).characterRevisions).toEqual(replay.world.characterRevisions);
  });

  it("preserves ammo on skip, cancel and standalone damage, and combines success and ammo in one table result", () => {
    const g = game();
    g.table("skipped");
    g.commit({ type: "table.action", audience, payload: { action: { kind: "checkTable.skip", id: "skipped", note: "skip" } } });
    g.request("cancelled", true);
    g.commit({ type: "check.closed", audience, payload: { requestId: "cancelled", outcome: "cancelled", note: "cancel" } });
    const damage = roomCommandV2Schema.parse({ ...g.dice({}), payload: { expression: "1d8+1d4", reason: "Damage", bonusDice: 0, penaltyDice: 0 } });
    expect(g.authority.commitCommand(damage, investigator).event).toMatchObject({ payload: { result: { kind: "standard", total: 2 } } });
    expect(g.ext().weapons![0]!.snapshot.ammo).toBe(1);
    expect(() => g.table("wrong", true, "Luck")).toThrow("技能");
    g.table("fired");
    g.forceRoll(1);
    const { event } = g.authority.commitCommand(g.dice({ tableCheckId: "fired" }), investigator);
    expect(event).toMatchObject({ payload: { characterEffect: { highestDegree: "critical", weaponAttack: { ammoAfter: 0, malfunctioned: false } } } });
    expect(g.authority.world.tableChecks.checks.get("fired")?.rolls[0]?.characterEffect?.highestDegree).toBe("critical");
    expect(g.ext().weapons![0]!.snapshot.ammo).toBe(0);
    expect(g.live().skills[0]?.checked).toBe(false);
    expect(() => g.update(g.card)).toThrow(/ledger|revision/);
  });

  it("compares revisions for updates, swaps and removal, and detects a release/reclaim by the same person", () => {
    const g = game();
    const before = g.authority.world.characterRevisions.get(g.card.id)!;
    const epoch = g.authority.world.seatEpochs.get("chair")!;
    const wound = { ...g.card, derived: { ...g.card.derived, hitPoints: 2, magicPoints: 1, sanity: 12 } };
    g.update(wound, { expectedCharacterRevision: before, expectedSeatEpoch: epoch });
    for (const write of [() => g.update(g.card, { expectedCharacterRevision: before }), () => g.assign(null, { expectedCharacterRevision: before }),
      () => g.assign({ ...g.card, id: "replacement" }, { expectedCharacterRevision: before }), () => g.assign(g.card),
      () => g.update({ ...g.card, updatedAt: time })]) {
      expect(write).toThrow(/revision/);
    }
    g.commit({ type: "table.seat.released", audience, payload: { tableSeatId: "chair" } }, investigator);
    g.commit({ type: "table.seat.claimed", audience, payload: { tableSeatId: "chair" } }, investigator);
    expect(() => g.update(g.card, { expectedSeatEpoch: epoch })).toThrow(/epoch/);
    expect(() => g.assign(null, { expectedSeatEpoch: epoch })).toThrow(/epoch/);
    expect(g.live().derived).toEqual(wound.derived);
    expect(deriveRoomWorldStateFromViewsV2(g.authority.viewsAfter(investigator, 0)).latestCharacters.get(g.card.id)?.derived).toEqual(wound.derived);
    g.update({ ...g.live(), derived: g.card.derived }, {
      expectedCharacterRevision: g.authority.world.characterRevisions.get(g.card.id),
      expectedSeatEpoch: g.authority.world.seatEpochs.get("chair"),
    });
    expect(g.live().derived).toEqual(g.card.derived);
  });

  it("applies the public ammo receipt after a hidden shot without disclosing the private check", () => {
    const g = game(2);
    const targetAudience = { kind: "seats" as const, seatIds: [investigator.seatId] };
    g.commit({ type: "check.requested", audience: targetAudience, payload: { requestId: "private-shot", reason: "private action",
      characterId: g.card.id, characterName: g.card.name, skillName: "Handgun", weaponInstanceId: "weapon-1" } });
    g.commit({ type: "check.authorized", audience: targetAudience, payload: { requestId: "private-shot", target: 70, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "" } });
    g.forceRoll(93);
    g.authority.commitCommand(g.dice({ checkRequestId: "private-shot" }), investigator);
    g.table("public-shot");
    g.forceRoll(92);
    g.authority.commitCommand(g.dice({ tableCheckId: "public-shot" }), investigator);
    const views = g.authority.viewsAfter({ seatId: "other-player", role: "player" }, 0);
    expect(JSON.stringify(views)).not.toContain("private-shot");
    const viewer = deriveRoomWorldStateFromViewsV2(views);
    expect(readChargenExtension(viewer.latestCharacters.get(g.card.id)!)?.weapons?.[0]?.snapshot.ammo).toBe(0);
  });

  it("rejects retirement in an active seat, resurrection via either live write, and preserves historical replay", () => {
    const g = game();
    const retired = writeChargenExtension(g.card, ext => ({ ...ext, retirement: { kind: "deceased", retiredAt: time } }));
    expect(() => g.assign(retired)).toThrow("退场");
    expect(() => g.update(retired)).toThrow("退场");
    g.assign(null);
    g.update(retired);
    expect(() => g.update(g.card)).toThrow("退场");
    expect(() => g.assign(g.card)).toThrow("退场");
    expect(() => g.assign(retired)).toThrow("退场");
    const original = g.authority.eventsAfter(0).slice(0, 3);
    const historical = original.map(event => event.type === "table.seat.character.assigned"
      ? { ...event, payload: { ...event.payload, character: retired } } : event);
    const restored = new HostEventSequencerV2(gameId, { initialEvents: historical });
    expect(isRetiredCharacter(restored.world.latestCharacters.get(g.card.id)!)).toBe(true);
  });
});
