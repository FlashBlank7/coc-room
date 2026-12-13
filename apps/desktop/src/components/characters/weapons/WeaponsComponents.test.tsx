// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRoomWorldStateV2, rollDice, type CharacterCheckEffect, type CharacterWeaponInstanceV1, type Coc7Character,
  type Coc7Skill, type RoomEventV2, type RoomEventViewV2, type TableCheck,
} from "@coc-room/protocol";
import { createRulesCatalogs } from "../../../lib/rules/cocrules-pack";
import { createWeaponInstanceFromCatalog, weaponCatalog } from "../../../lib/rules/weapon-catalog";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { DiceInboxV2 } from "../../room/v2/DiceInboxV2";
import { DirectCheckComposer } from "../../room/v2/DirectCheckComposer";
import { TableCheckComposer, type TableCheckComposerHandle } from "../../room/v2/TableCheckComposer";
import { TableCheckCard } from "../../room/v2/TableCheckPanel";
import { CarriedWeaponsList } from "./CarriedWeaponsList";
import { WEAPON_DRAG_MIME, WeaponCatalogPanel } from "./WeaponCatalogPanel";

afterEach(cleanup);

const brawl: Coc7Skill = { id: "brawl", name: "格斗", specialization: "斗殴", value: 25, baseValue: 25, checked: false };
const pistol: Coc7Skill = { id: "firearms-handgun", name: "射击", specialization: "手枪", value: 65, baseValue: 20, checked: false };
const date = "2026-12-01T00:00:00.000Z";
function character(weapons: CharacterWeaponInstanceV1[] = [], str = 75, siz = 60): Coc7Character {
  return {
    schemaVersion: 1, id: "investigator", ownerPeerId: "player", name: "森川", playerName: "玩家",
    occupation: "私家侦探", age: 28, residence: "", birthplace: "",
    characteristics: { str, siz, dex: 50, con: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
    derived: { hitPoints: 7, maxHitPoints: 11, magicPoints: 10, maxMagicPoints: 10, sanity: 50, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" },
    skills: [brawl, pistol], inventory: [], notes: "", updatedAt: date,
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "",
      injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
    extensions: { "coc-room.chargen": { version: 1, weapons } },
  };
}

function transfer() {
  const entries = new Map<string, string>();
  return {
    get types() { return [...entries.keys()]; },
    getData: (type: string) => entries.get(type) ?? "",
    setData: (type: string, data: string) => entries.set(type, data),
    effectAllowed: "", dropEffect: "",
  };
}

function catalogEditor({ onChange }: { onChange?: (weapons: CharacterWeaponInstanceV1[]) => void } = {}) {
  function Editor() {
    const [catalogs, setCatalogs] = useState(createRulesCatalogs);
    const [weapons, setWeapons] = useState<CharacterWeaponInstanceV1[]>([]);
    const change = (next: CharacterWeaponInstanceV1[]) => { setWeapons(next); onChange?.(next); };
    return <>
      <WeaponCatalogPanel catalogs={catalogs} onCatalogsChange={setCatalogs} skills={[brawl, pistol]} occupationProfileId="private_investigator"
        onAdd={weapon => change([...weapons, weapon])} />
      <CarriedWeaponsList character={character(weapons)} mode="edit" catalog={catalogs.weapons} onChange={change} />
    </>;
  }
  render(<Editor />);
  return { catalog: within(screen.getByRole("region", { name: "预设武器库" })), carried: screen.getByRole("region", { name: "随身武器" }) };
}

describe("character weapons", () => {
  it("filters the catalog and adds by click and the typed drag payload", () => {
    const onChange = vi.fn();
    const { catalog, carried } = catalogEditor({ onChange });
    expect(catalog.getAllByRole("listitem").length).toBeGreaterThanOrEqual(36);
    expect(catalog.getAllByText("职业常用").length).toBeGreaterThan(0);
    fireEvent.click(catalog.getByRole("button", { name: "手枪" }));
    fireEvent.change(catalog.getByLabelText("武器年代"), { target: { value: "1920s" } });
    expect(catalog.queryByRole("button", { name: "带上9mm 自动手枪" })).toBeNull();
    fireEvent.change(catalog.getByLabelText("搜索武器"), { target: { value: ".32 自动" } });
    const add = catalog.getByRole("button", { name: "带上.32 自动手枪" });
    fireEvent.click(add);
    expect(onChange.mock.lastCall?.[0][0].snapshot.skillId).toBe(pistol.id);
    expect(within(carried).getByText("射击（手枪） 65%")).toBeTruthy();

    const drag = transfer();
    fireEvent.dragStart(add.closest("li")!, { dataTransfer: drag });
    expect(drag.getData(WEAPON_DRAG_MIME)).toBe("handgun-32");
    expect(fireEvent.dragOver(carried, { dataTransfer: drag })).toBe(false);
    expect(carried.classList.contains("border-brass")).toBe(true);
    fireEvent.drop(carried, { dataTransfer: drag });
    const instances = onChange.mock.lastCall?.[0] as CharacterWeaponInstanceV1[];
    expect(instances.map(item => item.snapshot.name)).toEqual(["徒手格斗", ".32 自动手枪", ".32 自动手枪"]);
    expect(new Set(instances.map(item => item.instanceId)).size).toBe(3);
    expect(carried.classList.contains("border-brass")).toBe(false);
  });

  it("imports a rules pack, preserves the weapon reference, and rejects a duplicate", async () => {
    const onChange = vi.fn();
    const { catalog, carried } = catalogEditor({ onChange });
    const source = weaponCatalog.find(item => item.id === "small-knife")!;
    const entry = { ...source, id: "foam-stick", packId: "training-pack", revision: "2", name: "训练泡沫棍", recommendedForOccupations: [] };
    const file = new File([JSON.stringify({ packId: entry.packId, version: entry.revision, name: "训练包", weapons: [entry], occupations: [], officialModules: [] })], "training.cocrules");
    fireEvent.change(catalog.getByLabelText(".cocrules 规则包文件"), { target: { files: [file] } });
    await catalog.findByText(/已导入《训练包》2/);
    const drag = transfer();
    fireEvent.dragStart(catalog.getByRole("button", { name: "带上训练泡沫棍" }).closest("li")!, { dataTransfer: drag });
    fireEvent.drop(carried, { dataTransfer: drag });
    expect(onChange.mock.lastCall?.[0][1].ref).toEqual({ packId: entry.packId, entryId: entry.id, revision: entry.revision });
    fireEvent.change(catalog.getByLabelText(".cocrules 规则包文件"), { target: { files: [file] } });
    expect((await catalog.findByRole("alert")).textContent).toContain("暂时无法导入这份规则文件");
    expect(within(carried).getByRole("article", { name: entry.name })).toBeTruthy();
  });

  it("keeps unarmed unique and resolves DB, half DB, and missing skills from the current card", () => {
    const unarmed = createWeaponInstanceFromCatalog("weapon-unarmed", brawl.id);
    const knife = createWeaponInstanceFromCatalog("small-knife", brawl.id);
    const stone = createWeaponInstanceFromCatalog("thrown-rock", "deleted-skill");
    const missingButSameName = { ...stone, snapshot: { ...stone.snapshot, skillKey: brawl.id } };
    const props = { mode: "edit" as const, onChange: vi.fn(), weapons: [unarmed, unarmed, knife, missingButSameName] };
    const view = render(<CarriedWeaponsList character={character()} {...props} />);
    expect(screen.getAllByRole("article", { name: "徒手格斗" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "移除徒手格斗" })).toBeNull();
    expect(screen.getByText("伤害 1D4+1D4")).toBeTruthy();
    expect(screen.getByText("伤害 1D4+1D2")).toBeTruthy();
    expect(screen.getByText(/尚未选择对应技能/)).toBeTruthy();
    expect(screen.getAllByText(/当前为技能基础值/)).toHaveLength(2);
    view.rerender(<CarriedWeaponsList character={character([], 35, 40)} {...props} />);
    expect(screen.getAllByText("伤害 1D4-1")).toHaveLength(2);
    view.rerender(<CarriedWeaponsList character={character([], 55, 55)} {...props} />);
    expect(screen.getAllByText("伤害 1D4")).toHaveLength(2);
  });

  it("validates custom entry, edits notes, and leaves descriptive damage as text", () => {
    const { catalog, carried } = catalogEditor();
    fireEvent.click(catalog.getByRole("button", { name: "+ 自定义武器" }));
    fireEvent.click(catalog.getByRole("button", { name: "带上自定义武器" }));
    expect(catalog.getByRole("alert")).toBeTruthy();
    fireEvent.change(catalog.getByLabelText("武器名称"), { target: { value: "练习道具" } });
    fireEvent.change(catalog.getByLabelText("伤害"), { target: { value: "由 KP 裁定" } });
    fireEvent.click(catalog.getByRole("button", { name: "带上自定义武器" }));
    const item = within(within(carried).getByRole("article", { name: "练习道具" }));
    expect(item.getByText("伤害 由 KP 裁定")).toBeTruthy();
    fireEvent.click(item.getByRole("button", { name: "编辑武器" }));
    fireEvent.change(item.getByLabelText("备注"), { target: { value: "练习房规" } });
    fireEvent.click(item.getByRole("button", { name: "保存改动" }));
    expect(item.getByText("练习房规")).toBeTruthy();
  });

  it("blocks empty attacks, sends damage separately, and reloads from the current room revision", async () => {
    const loaded = createWeaponInstanceFromCatalog("revolver-357", pistol.id);
    const empty = { ...loaded, snapshot: { ...loaded.snapshot, ammo: 0 } };
    const card = character([empty]);
    const latest = { ...card, derived: { ...card.derived, hitPoints: 3 } };
    const onAttack = vi.fn();
    const rollDiceConfirmed = vi.fn().mockResolvedValue("dice");
    const submitConfirmed = vi.fn().mockResolvedValue("ack");
    const world = { ...createRoomWorldStateV2("room"), latestCharacters: new Map([[latest.id, latest]]), characterRevisions: new Map([[latest.id, 23]]) };
    const session = { world, submitConfirmed, rollDiceConfirmed } as unknown as RoomSessionV2;
    const view = render(<CarriedWeaponsList character={card} mode="table" onAttack={onAttack} session={session} />);
    const gun = within(screen.getByRole("article", { name: loaded.snapshot.name }));
    expect(gun.getByText("需要装弹")).toBeTruthy();
    expect(gun.getByRole("button", { name: "攻击" })).toHaveProperty("disabled", true);
    fireEvent.click(gun.getByRole("button", { name: "伤害" }));
    expect(rollDiceConfirmed).toHaveBeenCalledWith({ expression: "1d8+1d4", reason: `${loaded.snapshot.name} · 伤害`, bonusDice: 0, penaltyDice: 0 });
    await waitFor(() => expect(gun.getByRole("button", { name: "装弹" })).toHaveProperty("disabled", false));
    expect(submitConfirmed).not.toHaveBeenCalled();
    fireEvent.click(gun.getByRole("button", { name: "装弹" }));
    expect(submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "character.updated", payload: expect.objectContaining({
      expectedCharacterRevision: 23,
      character: expect.objectContaining({ derived: latest.derived, extensions: { "coc-room.chargen": { version: 1, weapons: [loaded] } } }),
    }) }));
    await waitFor(() => expect(gun.getByRole("button", { name: "装弹" })).toHaveProperty("disabled", false));
    view.rerender(<CarriedWeaponsList character={character([loaded])} mode="table" onAttack={onAttack} session={session} />);
    await act(async () => { fireEvent.click(gun.getByRole("button", { name: "攻击" })); });
    expect(onAttack).toHaveBeenCalledWith({ characterId: card.id, skill: pistol.name, skillId: pistol.id, difficulty: "regular",
      weaponInstanceId: loaded.instanceId, weaponName: loaded.snapshot.name, malfunctionThreshold: loaded.snapshot.malfunction });
  });
});

describe("weapon checks in the room", () => {
  const gun = createWeaponInstanceFromCatalog("handgun-32", pistol.id);
  const card = character([gun]);
  const world = { ...createRoomWorldStateV2("room"), latestCharacters: new Map([[card.id, card]]) };
  const binding = { skillId: pistol.id, weaponInstanceId: gun.instanceId };
  const attack = { ...binding, characterId: card.id, skill: pistol.name, difficulty: "hard" as const,
    weaponName: gun.snapshot.name, malfunctionThreshold: gun.snapshot.malfunction };
  const mockSession = (host = false) => {
    const submitConfirmed = vi.fn().mockResolvedValue("ack");
    const session = { isHost: host, localSeat: { seatId: host ? "keeper" : "player", role: host ? "host" : "player" }, submitConfirmed, world } as unknown as RoomSessionV2;
    return { session, submitConfirmed };
  };

  it("opens an attack from the chat attachment and submits stable bindings for player approval", async () => {
    const { session, submitConfirmed } = mockSession();
    const ref = createRef<TableCheckComposerHandle>();
    render(<TableCheckComposer ref={ref} world={world} session={session} message="射向桌下的怪物" />);
    act(() => ref.current?.attach());
    const disclosure = screen.getByText("从随身武器发起攻击").closest("details")!;
    act(() => { disclosure.open = true; fireEvent(disclosure, new Event("toggle")); });
    const weapon = within(screen.getByRole("article", { name: gun.snapshot.name }));
    await act(async () => { fireEvent.click(weapon.getByRole("button", { name: "攻击" })); });
    expect(screen.getByLabelText("附加检定项目")).toHaveProperty("readOnly", true);
    await act(async () => { expect(await ref.current?.submitAttached()).toBe(true); });
    expect(submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "check.requested", payload: expect.objectContaining({
      ...binding, characterId: card.id, proposedTarget: pistol.value, reason: `${gun.snapshot.name} · 攻击\n射向桌下的怪物`,
    }) }));
  });

  it("pins the requested investigator and uses the same binding on direct KP approval", async () => {
    const { session, submitConfirmed } = mockSession(true);
    render(<DirectCheckComposer world={world} session={session} preset={attack} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "请调查员掷骰" })); });
    expect(submitConfirmed).toHaveBeenNthCalledWith(1, expect.objectContaining({ type: "check.requested", payload: expect.objectContaining({ ...binding, characterId: card.id }) }));
    expect(submitConfirmed).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: "check.authorized", payload: expect.objectContaining({ ...binding, target: pistol.value, requiredDifficulty: "hard" }) }));
  });

  it("lets KP select an attack with the ordinary direct-check controls", async () => {
    const { session, submitConfirmed } = mockSession(true);
    render(<DirectCheckComposer world={world} session={session} presentation="embedded" />);
    fireEvent.change(screen.getByLabelText("武器攻击"), { target: { value: gun.instanceId } });
    expect(screen.getByLabelText("直接检定数值")).toHaveProperty("value", String(pistol.value));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "请调查员掷骰" })); });
    expect(submitConfirmed).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: "check.authorized", payload: expect.objectContaining(binding) }));
  });

  it("shows authoritative fault and growth receipts and itemizes compound damage", () => {
    const { session } = mockSession();
    const effect: CharacterCheckEffect = { characterId: card.id, sessionId: "room", skillId: pistol.id, skillName: pistol.name,
      weaponAttack: { instanceId: gun.instanceId, ammoAfter: 7, malfunctioned: true } };
    const participant = { seatId: card.ownerPeerId, characterId: card.id, characterName: card.name, target: pistol.value,
      difficulty: "regular" as const, bonusDice: 0, penaltyDice: 0, ...binding };
    const check: TableCheck = {
      id: "combat", skill: pistol.name, reason: `${gun.snapshot.name} · 攻击`, createdAt: date,
      participants: [participant, { ...participant, seatId: "other-seat", characterId: "other-card", characterName: "方平", weaponInstanceId: undefined }],
      readySeatIds: [], choices: {},
      order: [participant.seatId], phase: "complete", effects: [], rolls: [
        { eventId: "jammed", seatId: participant.seatId, total: 99, success: false, outcome: "failure", characterEffect: effect },
        { eventId: "improved", seatId: participant.seatId, total: 30, success: true, outcome: "hard", characterEffect: { ...effect, weaponAttack: undefined, highestDegree: "hard" } },
        { eventId: "no-upgrade", seatId: participant.seatId, total: 45, success: true, outcome: "regular" },
        { eventId: "skipped", seatId: participant.seatId, total: 100, success: false, outcome: "略过", skipped: true },
      ],
    };
    const active = { ...world, tableChecks: { ...world.tableChecks, checks: new Map([[check.id, check]]) } };
    render(<TableCheckCard session={session} world={active} checkId={check.id} />);
    expect(screen.getAllByText("⚠️ 卡壳 / 故障")).toHaveLength(1);
    expect(screen.getAllByText("✨ 本局最高战绩：困难成功（结团可申请成长）")).toHaveLength(1);
    expect(card.skills.find(skill => skill.id === pistol.id)?.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "打开多人检定台 · 查看掷骰结果" }));
    const stage = within(screen.getByRole("dialog", { name: `多人检定台：${pistol.name}` }));
    expect(stage.getByText("⚠️ 卡壳 / 故障")).toBeTruthy();
    expect(stage.getByText("✨ 本局最高战绩：困难成功（结团可申请成长）")).toBeTruthy();
    fireEvent.click(stage.getByRole("button", { name: "关闭检定台，回到聊天" }));

    const diceView = (sequence: number, payload: Extract<RoomEventV2, { type: "dice.result" }>["payload"]): RoomEventViewV2 => ({
      view: "full", event: { protocolVersion: 2, type: "dice.result", eventId: crypto.randomUUID(), roomId: "room", sequence, occurredAt: date,
        sender: { seatId: participant.seatId, displayName: card.name, role: "player", extensions: {} }, audience: { kind: "room" }, payload },
    });
    render(<DiceInboxV2 views={[
      diceView(1, { result: rollDice("1d100", { target: 65, rng: () => 9 }), reason: "攻击", characterEffect: effect }),
      diceView(2, { result: rollDice("1d8+1d4-1", { rng: max => max - 1 }), reason: "伤害" }),
    ]} />);
    const inbox = within(screen.getByRole("region", { name: "骰子收件箱" }));
    expect(inbox.getByText("⚠️ 卡壳 / 故障")).toBeTruthy();
    expect(inbox.getByLabelText("分组骰点").textContent?.trim()).toBe("1D8 [8] + 1D4 [4] − 1 = 11");
  });
});
