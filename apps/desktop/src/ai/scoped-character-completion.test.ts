import { describe, expect, it, vi } from "vitest";
import { coc7CharacterSchema, createRoomWorldStateV2, readChargenExtension, writeChargenExtension, type Coc7Character, type SeatV2 } from "@coc-room/protocol";
import { miniInvestigator, miniModule } from "../test/scenarios/mini-investigation";
import { auditSkillAllocation, skillPointBudgets } from "../lib/character-skill-allocation";
import { createWeaponInstanceFromCatalog, weaponCatalog } from "../lib/rules/weapon-catalog";
import { occupationCatalog } from "../lib/rules/occupation-catalog";
import { applyAgeRulesFromBase } from "../lib/rules/chargen-rules-engine";
import characterDraftContract from "./character-draft-contract.json";
import { generateBrowserDeepSeekCharacterAssist, generateBrowserDeepSeekCharacterDraft } from "./browser-deepseek-character-draft";
import { RoomAiJobCoordinator, type CharacterDraftExecutionRequest } from "./room-ai-job-coordinator";
import { TauriCharacterDraftExecutor } from "./tauri-character-draft-executor";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import type { RoomWireMessage } from "../network/RoomTransport";
import {
  applyScopedAiPreview, completionScopeSchema, extractRoomPublicScenarioContext, generateSingleFieldBackstoryCandidate,
  InfeasibleOccupationError, isScopedAiCompletionCurrent, mergeScopedAiCandidate, publicScenarioContextSchema, RULE_ADJUSTMENT_BANNER,
  scopedAiCompletionRequestSchema, StaleScopedAiCompletionError, summarizeSessionTitleCandidates,
  type ScopedAiCompletionMask, type ScopedAiCompletionRequest,
} from "./scoped-character-completion";

const none: ScopedAiCompletionMask = { identity: false, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false };
const all: ScopedAiCompletionMask = { identity: true, characteristics: true, occupationAndSkills: true, weaponsAndGear: true, backstory: true };

const browserRequest = { prompt: "", randomMode: true, playerName: "测试玩家", ownerSeatId: "test-seat", apiKey: "test" };
const reply = (output: unknown) => Response.json({ status: "completed", output_text: JSON.stringify(output) });
describe("browser scoped provider boundary", () => {
  const valid = { name: "遥", age: 16, characteristics: miniInvestigator.characteristics,
    background: { ideologyAndBeliefs: "追寻事实", significantPeople: "姐姐", treasuredPossessions: "旧钢笔" } };
  it("repairs a missing core field once and includes both catalogs and validation feedback", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(reply({ ...valid, background: { ...valid.background, significantPeople: "  " } }))
      .mockResolvedValueOnce(reply(valid));
    await expect(generateBrowserDeepSeekCharacterDraft({ ...browserRequest, completionScope: all, fetchImpl }))
      .resolves.toMatchObject({ age: 16, background: valid.background });
    const inputs = fetchImpl.mock.calls.map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).input));
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ weaponCatalogIds: characterDraftContract.weaponIds, occupationProfileIds: characterDraftContract.occupationProfileIds });
    expect(inputs[1].validationFeedback).toContain("significantPeople");
  });
  it("stops after a second invalid candidate", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => reply({ ...valid, weaponIds: ["unknown-id"] }));
    await expect(generateBrowserDeepSeekCharacterDraft({ ...browserRequest, completionScope: all, fetchImpl })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each([401, 408, 500, "network", "cancel", "incomplete"] as const)("does not retry %s", async failure => {
    const abort = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (failure === "network") throw new TypeError("offline");
      if (failure === "cancel") { abort.abort(); throw abort.signal.reason; }
      if (failure === "incomplete") return Response.json({ status: "incomplete" });
      return new Response("", { status: failure });
    });
    await expect(generateBrowserDeepSeekCharacterDraft({ ...browserRequest, completionScope: all, fetchImpl, signal: abort.signal })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("sends only the public title input to the model", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(reply({ titles: ["提灯者", "归来人", "听潮者"] }));
    const actionInput = { moduleTitle: "鬼屋", publicEnding: "平安归来", publicFacts: [], characterName: "遥", occupation: "学生", publicHighlights: [] };
    await generateBrowserDeepSeekCharacterAssist({ prompt: "", playerName: "private-account-name", ownerSeatId: "local-seat",
      apiKey: "test", action: "session-titles", actionInput, fetchImpl });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
    expect(JSON.parse(body.input)).toEqual({ taskAction: "session-titles", actionInput });
  });
});

describe("host compute approval on a shared table", () => {
  const hostSeat: SeatV2 = { seatId: "host", role: "host", displayName: "房主调查员", extensions: {} };
  const friend: SeatV2 = { seatId: "friend", role: "player", displayName: "朋友 KP", extensions: {} };
  function roomPair() {
    let world = { ...createRoomWorldStateV2("room"), sharedTable: true,
      members: new Map([[hostSeat.seatId, { seatId: hostSeat.seatId, gameRole: "investigator" }], [friend.seatId, { seatId: friend.seatId, gameRole: "keeper" }]]),
      activeModule: { moduleId: "haunting", revision: 2, title: "鬼屋" },
      characterBriefing: { moduleId: "haunting", moduleRevision: 2, text: "受邀调查老宅", recommendedSkills: [] } };
    let player: RoomAiJobCoordinator;
    const execute = vi.fn(async (request: CharacterDraftExecutionRequest): Promise<unknown> =>
      request.action === "backstory-field" ? { candidate: "姐姐的旧钢笔" } : candidate());
    const host = new RoomAiJobCoordinator({ session: { isHost: true, localSeat: hostSeat, get world() { return world; },
      sendAiJobStatusToSeat: (_seat: string, status: RoomWireMessage) => player.handleWireMessage(hostSeat, status),
    } as unknown as RoomSessionV2, provider: "codex", model: "", executor: { executeCharacterDraft: execute } });
    player = new RoomAiJobCoordinator({ session: { isHost: false, localSeat: friend, get world() { return world; },
      sendAiJobRequest: (message: RoomWireMessage) => host.handleWireMessage(friend, message),
    } as unknown as RoomSessionV2, provider: "deepseek", model: "ignored" });
    return { host, player, execute, leaveSeat: () => {
      world = { ...world, tableSeats: new Map([["new-seat", { tableSeatId: "new-seat", name: "新座位", keeperSeatId: hostSeat.seatId, occupantSeatId: friend.seatId }]]) };
    }, close: () => { host.shutdown(); player.shutdown(); } };
  }
  it.each(["unchanged", "edit", "switch-seat"] as const)("binds the approved completion to the originating editor and seat (%s)", async change => {
    const room = roomPair();
    const request = { draftId: "editor", baselineRevision: 4, mask: { ...all, characteristics: false }, prompt: "",
      roomScenarioPublicContext: { moduleTitle: "client-supplied-title" } };
    let revision = 4;
    try {
      const result = room.player.requestCharacterDraft("", "朋友", { request, lockedCharacteristics: miniInvestigator.characteristics,
        currentBinding: () => ({ ...request, baselineRevision: revision }) });
      expect(room.execute).not.toHaveBeenCalled();
      const [held] = room.host.listPendingApprovals();
      expect(held?.requesterSeatId).toBe(friend.seatId);
      if (change === "edit") revision++;
      if (change === "switch-seat") room.leaveSeat();
      expect(room.host.approveRequest(held!.jobId)).toBe(true);
      if (change === "unchanged") {
        await expect(result).resolves.toMatchObject({ ownerPeerId: friend.seatId });
        expect(room.execute.mock.calls[0]?.[0]).toMatchObject({ provider: "codex", completionScope: request.mask,
          randomMode: true, roomScenarioPublicContext: { moduleTitle: "鬼屋", briefingText: "受邀调查老宅" } });
      } else {
        await expect(result).rejects.toThrow(/变更|变化/);
        if (change === "switch-seat") expect(room.execute).not.toHaveBeenCalled();
      }
    } finally { room.close(); }
  });
  it("routes single-field work through the same host decision and delivers a candidate only", async () => {
    const room = roomPair();
    try {
      const generate = () => generateSingleFieldBackstoryCandidate({ field: "treasuredPossessions" }, action =>
        room.player.requestCharacterAssist(action, "朋友"));
      const denied = generate();
      expect(room.host.rejectRequest(room.host.listPendingApprovals()[0]!.jobId)).toBe(true);
      await expect(denied).rejects.toThrow("房主");
      expect(room.execute).not.toHaveBeenCalled();
      const approved = generate();
      room.host.approveRequest(room.host.listPendingApprovals()[0]!.jobId);
      await expect(approved).resolves.toBe("姐姐的旧钢笔");
      expect(room.execute.mock.calls[0]?.[0]).toMatchObject({ prompt: "", action: "backstory-field" });
    } finally { room.close(); }
  });
});
function candidate(): Coc7Character {
  return writeChargenExtension({ ...structuredClone(miniInvestigator), name: "白川遥", age: 16, occupation: "警探",
    background: { ...miniInvestigator.background, ideologyAndBeliefs: "真相值得追寻。", significantPeople: "带她入门的姐姐。", treasuredPossessions: "姐姐留下的钢笔。" },
    inventory: [{ id: "provider-inventory", name: "手电", quantity: 1, description: "便携手电", equipped: false }],
    extensions: { "coc-room.ai-draft": { weaponIds: ["revolver-38"], occupationProfileId: "police_detective" }, "provider.private": { secret: "must-not-copy" } },
  }, extension => ({ ...extension, identity: { gender: "女性" } }));
}

describe("scoped deterministic merge", () => {
  it("keeps locked attributes byte for byte for the sixteen-year-old prompt and surfaces age rules", () => {
    const baseline = structuredClone(miniInvestigator);
    const before = JSON.stringify(baseline);
    const mask = { ...all, characteristics: false };
    const request: ScopedAiCompletionRequest = { draftId: "editor-independent-id", baselineRevision: 0, mask, prompt: "帮我根据这个属性点车一个16岁女性" };
    const result = mergeScopedAiCandidate(baseline, candidate(), mask, { request, currentBinding: request });
    expect(JSON.stringify(result.character.characteristics)).toBe(JSON.stringify(baseline.characteristics));
    expect(result.character.characteristics).toBe(baseline.characteristics);
    expect(result.character).toMatchObject({ name: "白川遥", age: 16, occupation: "警探" });
    expect(readChargenExtension(result.character)?.identity?.gender).toBe("女性");
    expect(result.ruleAdjustmentBanner).toBe(RULE_ADJUSTMENT_BANNER);
    expect(result.ruleAdjustments.some(rule => rule.ruleId === "age-bracket")).toBe(true);
    expect(result.diff.some(entry => entry.section === "characteristics")).toBe(false);
    expect(result.character.derived).toBe(baseline.derived);
    expect(result.character.extensions["provider.private"]).toBeUndefined();
    expect(result.character.updatedAt).toBe(baseline.updatedAt);
    expect(JSON.stringify(baseline)).toBe(before);
  });

  it("preserves every locked scope and unrelated extension, status, notes and identity", () => {
    const baseline = writeChargenExtension({ ...structuredClone(miniInvestigator), notes: "手工备注", extensions: { "future.data": { retained: [1, 2] } } }, extension => ({ ...extension, identity: { gender: "手动", concept: "手工概念" }, titles: [{ id: "earned", label: "旧称号", sourceTitle: "旧团", sourceTier: "module", grantKind: "settlement", equipped: true }] }));
    const locked = mergeScopedAiCandidate(baseline, candidate(), none);
    expect(JSON.stringify(locked.character)).toBe(JSON.stringify(baseline));
    expect(locked.diff).toEqual([]);
    const merged = mergeScopedAiCandidate(baseline, candidate(), { ...none, weaponsAndGear: true });
    for (const field of ["characteristics", "skills", "creation", "background", "derived", "status", "notes", "name", "age", "occupation", "updatedAt"] as const) expect(merged.character[field]).toBe(baseline[field]);
    expect(readChargenExtension(merged.character)?.titles).toEqual(readChargenExtension(baseline)?.titles);
    expect(readChargenExtension(merged.character)?.identity).toEqual(readChargenExtension(baseline)?.identity);
    expect(merged.character.extensions["future.data"]).toEqual({ retained: [1, 2] });
    expect(merged.suggestions.join()).toContain("技能已锁定");
  });

  it("purchases weapon skills from real budgets, strips unknown IDs, and is deterministic", () => {
    const proposal = candidate();
    proposal.extensions["coc-room.ai-draft"] = { weaponIds: ["revolver-38", "invented-death-ray", "revolver-38"], occupationProfileId: "police_detective" };
    const mask = { ...none, occupationAndSkills: true, weaponsAndGear: true };
    const first = mergeScopedAiCandidate(miniInvestigator, proposal, mask);
    const second = mergeScopedAiCandidate(miniInvestigator, proposal, mask);
    expect(JSON.stringify(first.character)).toBe(JSON.stringify(second.character));
    expect(first.diff).toEqual(second.diff);
    expect(first.unknownWeaponIds).toEqual(["invented-death-ray"]);
    const weapons = readChargenExtension(first.character)!.weapons!;
    expect(weapons).toHaveLength(1);
    const handgun = first.character.skills.find(skill => skill.id === weapons[0]!.snapshot.skillId)!;
    expect(handgun.baseValue).toBe(20);
    expect(handgun.value).toBeGreaterThan(20);
    const allocation = first.character.creation!.allocations[handgun.id]!;
    expect(handgun.value).toBe(handgun.baseValue + allocation.occupation + allocation.interest);
    const audit = auditSkillAllocation(first.character);
    expect(audit.occupationSpent).toBeLessThanOrEqual(skillPointBudgets(first.character).occupation!);
    expect(audit.interestSpent).toBeLessThanOrEqual(skillPointBudgets(first.character).interest);
    expect(audit.issues).toEqual([]);
    expect(coc7CharacterSchema.safeParse(first.character).success).toBe(true);
  });

  it("allows zero weapons, prevents AI free catalog percentages and arbitrary custom budgets", () => {
    const proposal = candidate();
    proposal.extensions["coc-room.ai-draft"] = { weaponIds: [] };
    proposal.occupation = "自定义调查员";
    proposal.skills = [{ id: "ai-gun", name: "射击", specialization: "手枪", baseValue: 100, value: 100, checked: false }];
    proposal.creation = { occupationFormula: "custom", occupationBudget: 10_000, interestBudget: 10_000, occupationSkillIds: ["ai-gun"], allocations: { "ai-gun": { occupation: 0, interest: 0 } } };
    const result = mergeScopedAiCandidate(miniInvestigator, proposal, { ...none, occupationAndSkills: true, weaponsAndGear: true });
    expect(readChargenExtension(result.character)!.weapons).toEqual([]);
    expect(result.character.skills[0]!.baseValue).toBe(20);
    expect(skillPointBudgets(result.character)).toEqual({ occupation: miniInvestigator.characteristics.edu * 4, interest: miniInvestigator.characteristics.int * 2 });
  });

  it("preserves stable skill references when only one side of a weapon and skill pair is editable", () => {
    const trained = { id: "existing-handgun", name: "射击", specialization: "手枪", value: 60, baseValue: 20, checked: false };
    const baseline = writeChargenExtension({ ...miniInvestigator, skills: [...miniInvestigator.skills, trained] }, extension =>
      ({ ...extension, weapons: [createWeaponInstanceFromCatalog("revolver-38", trained.id)] }));
    const equipmentOnly = mergeScopedAiCandidate(baseline, { weaponIds: ["revolver-38"] }, { ...none, weaponsAndGear: true });
    expect(readChargenExtension(equipmentOnly.character)?.weapons?.[0]?.snapshot.skillId).toBe(trained.id);
    expect(equipmentOnly.character.skills).toBe(baseline.skills);
    expect(equipmentOnly.suggestions).toEqual([]);
    const skillsOnly = mergeScopedAiCandidate(baseline, { occupation: "记者", skills: [] }, { ...none, occupationAndSkills: true });
    expect(readChargenExtension(skillsOnly.character)?.weapons).toEqual(readChargenExtension(baseline)?.weapons);
    expect(skillsOnly.character.skills.find(skill => skill.id === trained.id)?.name).toBe("射击");
  });

  it("uses unique stable inventory IDs for repeated names", () => {
    const baseline = { ...miniInvestigator, inventory: [{ id: "manual-torch", name: "手电", quantity: 1, description: "", equipped: false }] };
    const proposal = candidate(); proposal.inventory.push({ ...proposal.inventory[0]!, id: "second" });
    const result = mergeScopedAiCandidate(baseline, proposal, { ...none, weaponsAndGear: true });
    expect(result.character.inventory[0]!.id).toBe("manual-torch");
    expect(new Set(result.character.inventory.map(item => item.id)).size).toBe(2);
  });

  it("preserves completed EDU checks and raw EDU when AI only changes an unrelated attribute", () => {
    const original = { ...miniInvestigator.characteristics, edu: 60 };
    const baseline = applyAgeRulesFromBase(writeChargenExtension({ ...miniInvestigator, age: 30, characteristics: original }, extension => ({
      ...extension, baseCharacteristics: original, ageAdjustment: { baseAge: 30, appliedAge: 30, eduChecks: [{ d100: 95, improved: true, gain: 6 }], deductions: {} },
      occupationRef: { packId: "coc-room.occupations", profileId: "doctor" },
    })), { allowRolls: false });
    const attrs = { ...baseline.characteristics, str: 75 };
    const before = JSON.stringify(baseline);
    const result = mergeScopedAiCandidate(baseline, { characteristics: attrs, occupation: "自定职业" }, { ...none, characteristics: true, occupationAndSkills: true });
    expect(result.character.characteristics).toEqual(attrs);
    expect(readChargenExtension(result.character)?.baseCharacteristics).toEqual({ ...original, str: 75 });
    expect(readChargenExtension(result.character)?.ageAdjustment?.eduChecks).toEqual(readChargenExtension(baseline)?.ageAdjustment?.eduChecks);
    expect(result.ruleAdjustments.some(rule => rule.ruleId === "age-bracket")).toBe(false);
    expect(readChargenExtension(result.character)?.occupationRef).toBeUndefined();
    expect(JSON.stringify(baseline)).toBe(before);
  });

  it("rejects an infeasible doctor occupation on locked EDU=1 before exposing an invalid preview", () => {
    const baseline = { ...miniInvestigator, characteristics: { ...miniInvestigator.characteristics, edu: 1 } };
    const before = JSON.stringify(baseline);
    try {
      mergeScopedAiCandidate(baseline, { occupation: "医生", occupationProfileId: "doctor" }, { ...none, occupationAndSkills: true });
      expect.unreachable("An impossible career must not produce a preview");
    } catch (error) {
      expect(error).toBeInstanceOf(InfeasibleOccupationError);
      expect(error).toMatchObject({ code: "infeasibleOccupation", occupation: "医生", minimumCreditRating: 30, allocatedCreditRating: 4 });
      expect((error as Error).message).toContain("信用评级下限");
    }
    expect(JSON.stringify(baseline)).toBe(before);
    expect(() => mergeScopedAiCandidate(baseline, { occupation: "医生", occupationProfileId: "doctor" }, none)).not.toThrow();
  });

  it("rejects missing core backstory fields, malformed candidates and unsupported future extension writes", () => {
    expect(() => mergeScopedAiCandidate(miniInvestigator, {}, { ...none, backstory: true })).toThrow("核心字段");
    expect(() => mergeScopedAiCandidate(miniInvestigator, { background: miniInvestigator.background }, { ...none, backstory: true })).toThrow("ideologyAndBeliefs");
    expect(() => mergeScopedAiCandidate(miniInvestigator, { name: "x", injected: true } as never, none)).toThrow();
    const future = { ...miniInvestigator, extensions: { "coc-room.chargen": { version: 2, future: true } } };
    expect(() => mergeScopedAiCandidate(future, candidate(), { ...none, weaponsAndGear: true })).toThrow("不支持");
    expect(mergeScopedAiCandidate(future, candidate(), none).character).toEqual(future);
  });
});

describe("binding and public context", () => {
  it("keeps provider contract catalog IDs synchronized with the actual rule catalogs", () => {
    expect([...characterDraftContract.weaponIds].sort()).toEqual(weaponCatalog.map(item => item.id).sort());
    expect([...characterDraftContract.occupationProfileIds].sort()).toEqual(occupationCatalog.map(item => item.id).sort());
  });
  it("accepts random empty prompts and revision zero, rejects negative/fraction revisions and private DTO fields", () => {
    const request = { draftId: "draft", baselineRevision: 0, mask: none, prompt: "", randomMode: true };
    expect(scopedAiCompletionRequestSchema.safeParse(request).success).toBe(true);
    for (const baselineRevision of [-1, 0.5]) expect(scopedAiCompletionRequestSchema.safeParse({ ...request, baselineRevision }).success).toBe(false);
    expect(completionScopeSchema.safeParse({ ...none, hidden: true }).success).toBe(false);
    expect(publicScenarioContextSchema.safeParse({ moduleTitle: "标题", secretHook: "secret" }).success).toBe(false);
  });

  it("rejects late responses after draft, revision or scope changes, including changed merge mask", () => {
    const request = { draftId: "editor", baselineRevision: 1, mask: none, prompt: "" };
    const preview = mergeScopedAiCandidate(miniInvestigator, candidate(), none, { request, currentBinding: request });
    expect(applyScopedAiPreview(preview, request)).toBe(preview.character);
    for (const current of [{ ...request, draftId: "other" }, { ...request, baselineRevision: 2 }, { ...request, mask: all }]) {
      expect(isScopedAiCompletionCurrent(request, current)).toBe(false);
      expect(() => applyScopedAiPreview(preview, current)).toThrow(StaleScopedAiCompletionError);
      expect(() => mergeScopedAiCandidate(miniInvestigator, candidate(), none, { request, currentBinding: current })).toThrow(StaleScopedAiCompletionError);
    }
    expect(() => mergeScopedAiCandidate(miniInvestigator, candidate(), all, { request, currentBinding: request })).toThrow(StaleScopedAiCompletionError);
    expect(() => mergeScopedAiCandidate(miniInvestigator, candidate(), none, { request })).toThrow(StaleScopedAiCompletionError);
  });

  it("extracts the actual active module and published briefing shapes, checking both bound id and revision", () => {
    const activeModule = { moduleId: "module-1", revision: 3, title: "鬼屋", era: "1920s", secretHook: "SECRET", truth: "PRIVATE" };
    const publishedBriefing = { moduleId: "module-1", moduleRevision: 3, text: "受邀调查老宅", recommendedSkills: [], secretHook: "PRIVATE" };
    const context = extractRoomPublicScenarioContext({ activeModule, publishedBriefing });
    expect(context).toEqual({ moduleId: "module-1", moduleRevision: "3", moduleTitle: "鬼屋", era: "1920s", briefingText: "受邀调查老宅" });
    expect(JSON.stringify(context)).not.toMatch(/SECRET|PRIVATE|secretHook|truth/);
    expect(extractRoomPublicScenarioContext({ activeModule, publishedBriefing: { ...publishedBriefing, moduleRevision: 2 } })?.briefingText).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule, publishedBriefing: { ...publishedBriefing, moduleId: "other" } })?.briefingText).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule, publishedBriefing: { ...publishedBriefing, published: false } })?.briefingText).toBeUndefined();
    for (const moduleRevision of [[3], { toString: () => "3" }, null, 0, -1, 3.5]) {
      expect(extractRoomPublicScenarioContext({ activeModule, publishedBriefing: { ...publishedBriefing, moduleRevision } })?.briefingText).toBeUndefined();
    }
    for (const briefing of [{ moduleId: "module-1", text: "missing revision" }, { moduleRevision: 3, text: "missing id" }]) {
      expect(extractRoomPublicScenarioContext({ activeModule, publishedBriefing: briefing })?.briefingText).toBeUndefined();
      expect(extractRoomPublicScenarioContext({ activeModule: { ...activeModule, publishedPlayerBriefing: briefing } })?.briefingText).toBeUndefined();
    }
    expect(extractRoomPublicScenarioContext({ activeModule: { title: "unbound" }, publishedBriefing })?.briefingText).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule: { moduleId: "module-1", title: "missing revision" }, publishedBriefing })?.briefingText).toBeUndefined();
  });

  it("uses a published general briefing before any module is mounted and retains it across module switches", () => {
    const publishedBriefing = { text: "在普罗维登斯的码头会合", recommendedSkills: [], published: true, keeperNotes: "PRIVATE" };
    expect(extractRoomPublicScenarioContext({ activeModule: null, publishedBriefing })).toEqual({ briefingText: publishedBriefing.text });
    expect(extractRoomPublicScenarioContext({ activeModule: { moduleId: "new", revision: 2 }, publishedBriefing }))
      .toEqual({ moduleId: "new", moduleRevision: "2", briefingText: publishedBriefing.text });
    expect(extractRoomPublicScenarioContext({ activeModule: null, publishedBriefing: { ...publishedBriefing, published: false } })).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule: { publishedPlayerBriefing: publishedBriefing } })).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule: null, publishedBriefing, connected: false })).toBeUndefined();
  });

  it("projects public package metadata using only fields supported by both provider contracts", () => {
    const context = extractRoomPublicScenarioContext({ activeModule: {
      moduleId: "module-1", revision: 3,
      metadata: { title: "公开模组", era: "1920s", publicIntro: "公开导言", originTier: "custom", summary: "PRIVATE_SUMMARY" },
      pregenDirectory: [{ id: "pregen-1", name: "公开角色", privateNotes: "PRIVATE_PREGEN" }],
      keeperGuide: { playerBriefing: { text: "UNPUBLISHED" } },
    } });
    expect(context).toEqual({ moduleId: "module-1", moduleRevision: "3", moduleTitle: "公开模组", era: "1920s", publicIntro: "公开导言" });
    expect(JSON.stringify(context)).not.toMatch(/PRIVATE|UNPUBLISHED|originTier|pregenDirectory/);
  });

  it("skips offline/no active module and never publishes package summaries or unpublished keeper preparation", () => {
    expect(extractRoomPublicScenarioContext({})).toBeUndefined();
    expect(extractRoomPublicScenarioContext({ activeModule: miniModule, connected: false })).toBeUndefined();
    const modulePackage = { ...miniModule, metadata: { ...miniModule.metadata, summary: "PRIVATE_SUMMARY" }, keeperGuide: { preparation: { playerBriefing: { text: "UNPUBLISHED" }, truth: { text: "PRIVATE_TRUTH" } } } };
    const context = extractRoomPublicScenarioContext({ activeModule: modulePackage });
    expect(context?.moduleTitle).toBe(miniModule.metadata.title);
    expect(JSON.stringify(context)).not.toMatch(/PRIVATE|UNPUBLISHED/);
  });
});

describe("candidate-only helpers", () => {
  it("discards a field candidate when another draft has the same original field value", async () => {
    let draftId = "first";
    const suggestion = await generateSingleFieldBackstoryCandidate({ field: "traits", currentValue: "" }, async () => {
      draftId = "second";
      return { candidate: "沉着" };
    }, { getCurrentValue: () => "", getCurrentBinding: () => ({ draftId, baselineRevision: 1 }) });
    expect(suggestion).toBeUndefined();
  });
  it.each(["web", "native"] as const)("forwards a typed title action over the existing %s character route", async channel => {
    const titles = ["余烬拾光人", "钟楼守夜者", "归路引灯人"];
    const messages = [{ type: "result", result: { titles } }];
    const invoke = vi.fn(async (_command: string, _args: Record<string, unknown>) => messages);
    const web = vi.fn(async (_route: string, _request: Record<string, unknown>, _signal: AbortSignal) => messages);
    if (channel === "native") vi.stubGlobal("__TAURI_INTERNALS__", {});
    const input = { moduleTitle: "鬼屋", publicEnding: "众人归来", publicFacts: [], characterName: "林默", occupation: "记者", publicHighlights: [] };
    try {
      const executor = new TauriCharacterDraftExecutor(invoke, web);
      const result = await summarizeSessionTitleCandidates(input, action => executor.executeCharacterDraft({
        jobId: crypto.randomUUID(), task: "character-draft", provider: "codex", model: "", playerName: "林", ownerSeatId: "local-seat", prompt: "", ...action,
      }, new AbortController().signal));
      expect(result.map(title => title.label)).toEqual(titles);
      const request = channel === "native" ? invoke.mock.calls[0]?.[1].request : web.mock.calls[0]?.[1];
      expect(request).toMatchObject({ taskAction: "session-titles", actionInput: input });
      if (channel === "native") expect(invoke.mock.calls[0]?.[0]).toBe("run_character_draft");
      else expect(web.mock.calls[0]?.[0]).toBe("character-draft");
    } finally { vi.unstubAllGlobals(); }
  });
  it("returns one field through a typed action and rejects a concurrent manual edit", async () => {
    let currentValue = "手写背景";
    const execute = vi.fn(async () => { currentValue = "修改后的手写背景"; return { candidate: "AI候选" }; });
    const result = await generateSingleFieldBackstoryCandidate({ field: "significantPeople", characterName: "林默", prompt: "简短一点" }, execute, { getCurrentValue: () => currentValue });
    expect(result).toBeUndefined();
    expect(currentValue).toBe("修改后的手写背景");
    expect(execute).toHaveBeenCalledWith({ action: "backstory-field", actionInput: { field: "significantPeople", characterName: "林默", prompt: "简短一点" } });
    expect(await generateSingleFieldBackstoryCandidate({ field: "significantPeople", currentValue: "原文" }, async () => ({ candidate: "姐姐" }), { getCurrentValue: () => "原文" })).toBe("姐姐");
  });

  it("binds exactly three distinct Chinese title candidates to the official settlement source", async () => {
    const input = { moduleTitle: "鬼屋", publicEnding: "大家平安走出老宅。", publicFacts: ["救出了同行者"], characterName: "林默", occupation: "记者", publicHighlights: ["冒险回去救人"] };
    const execute = vi.fn(async () => ({ titles: ["旧宅归客", "暗夜引路人", "最后的守望者"] }));
    const titles = await summarizeSessionTitleCandidates(input, execute);
    expect(titles).toHaveLength(3);
    expect(titles.every(title => title.sourceTitle === "鬼屋" && title.sourceTier === "official" && title.grantKind === "settlement" && !title.equipped)).toBe(true);
    expect(await summarizeSessionTitleCandidates(input, execute)).toEqual(titles);
    expect(execute).toHaveBeenCalledWith({ action: "session-titles", actionInput: input });
    await expect(summarizeSessionTitleCandidates(input, async () => ({ titles: ["同名", "同名", "其他"] }))).rejects.toThrow("不同");
    await expect(summarizeSessionTitleCandidates(input, async () => ({ titles: ["a", "b", "c"] }))).rejects.toThrow();
    await expect(summarizeSessionTitleCandidates({ ...input, secretHook: "private" } as never, execute)).rejects.toThrow();
    await expect(summarizeSessionTitleCandidates(input, async () => ({ titles: ["一", "二", "三"], private: "secret" }))).rejects.toThrow();
  });

  it("honors the selected revision's explicit origin without expanding the provider input", async () => {
    const input = { moduleTitle: "鬼屋", publicEnding: "归来", publicFacts: [], characterName: "林默", occupation: "记者", publicHighlights: [] };
    const execute = vi.fn(async () => ({ titles: ["旧宅归客", "暗夜引路人", "最后的守望者"] }));
    const titles = await summarizeSessionTitleCandidates(input, execute, { originTier: "custom" });
    expect(titles.every(title => title.sourceTier === "custom")).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ action: "session-titles", actionInput: input });
  });
});
