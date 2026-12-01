import { useEffect, useRef, useState } from "react";
import {
  CHARGEN_EXTENSION_NAMESPACE, coc7CharacterSchema, readChargenExtension, rollDice, UNARMED_WEAPON_INSTANCE_ID, writeChargenExtension,
  type CharacterRetirementV1, type CharacterTitleV1, type Coc7Character, type RandomIntSource,
  type RoomWorldStateV2, type SettlementRecordV1, type TableSeatV2,
} from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { summarizeSessionTitleCandidates, type CharacterAssistExecutor } from "../../../ai/scoped-character-completion";
import { endOfSessionSanAlreadyAwarded, sessionSettlementId, settlementSanityCap } from "../../../ai/keeper-settlement";
import { deriveCoc7Stats } from "../../../lib/character-derivation";
import { cloneAsFreshInvestigator } from "../../../lib/rules/chargen-rules-engine";
import { resolveModuleSourceTier, type ModuleSourceTier } from "../../../lib/rules/official-modules";
import { appendSkillGrowthCheck, buildSessionSettlementPlaque, reconcileSettlementSanity, replaySettlementOps, revertAllGrowthOps, revertSettlementOp, sanitizeTeammateCommemorativeSnapshot } from "../../../lib/rules/session-growth-settlement";
import { weaponCatalog } from "../../../lib/rules/weapon-catalog";
import { TitleBadge } from "../../characters/badges/TitleBadge";
import { catalogWeaponForCharacter } from "../../characters/weapons/WeaponCatalogPanel";
import { Button } from "../../ui/Button";
import { sessionCanKeep } from "./table-authority-ui";

export interface SessionSettlementModalProps {
  session: RoomSessionV2;
  world: RoomWorldStateV2;
  sessionId: string;
  settlementId?: string;
  roomTitle?: string;
  formerParticipantIds?: readonly string[];
  module?: { moduleId?: string; revision?: number; title: string; sourceTier?: ModuleSourceTier };
  publicEnding: string;
  publicFacts?: readonly string[];
  sanRewardFormula?: string;
  disabled?: boolean;
  onClose(): void;
  onArchiveOwn?(before: Coc7Character, after: Coc7Character): Promise<void>;
  onCollectTeammate?(snapshot: Coc7Character): Promise<void>;
  onCloneFresh?(character: Coc7Character): Promise<void>;
  executeTitleAssist?: CharacterAssistExecutor;
  rng?: RandomIntSource;
}

const field = "rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-ink";
const steps = ["伤痕与理智", "技能成长", "战利品归档", "称号与纪念"];
const degreeLabel = { regular: "常规", hard: "困难", extreme: "极难", critical: "大成功" };
const characteristicLabels = { str: "力量", con: "体质", siz: "体型", dex: "敏捷", app: "外貌", int: "智力", pow: "意志", edu: "教育", luck: "幸运" };
const excludedSkill = /^(luck|san|sanity|credit|creditrating|cthulhumythos|幸运|理智值?|信用(?:评级)?|克苏鲁神话(?:学)?)$/u;
const eligibleSkill = (skill: Coc7Character["skills"][number]) => ![skill.id, skill.name].some(value => excludedSkill.test(value.normalize("NFKC").toLowerCase().replace(/^skill[-_:]/u, "").replace(/[\s_:-]+/gu, "")));
const lootWeaponCatalog = weaponCatalog.filter(weapon => weapon.id !== UNARMED_WEAPON_INSTANCE_ID);
type Participant = { character: Coc7Character; seat?: TableSeatV2 };
function lootId(roomId: string | undefined, itemId: string) {
  let first = 2166136261, second = 5381;
  for (const char of `${roomId}:${itemId}`) { first = Math.imul(first ^ char.charCodeAt(0), 16777619); second = Math.imul(second, 33) ^ char.charCodeAt(0); }
  return `loot-${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}`;
}
type LootReceipt = { kind: "item" | "tome" | "weapon"; line?: string };
function lootReceipts(card: Coc7Character): Record<string, LootReceipt> {
  const raw = card.extensions[CHARGEN_EXTENSION_NAMESPACE] as Record<string, unknown> | undefined;
  const value = raw?.settlementLoot;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, LootReceipt] => {
    const receipt = entry[1]; return Boolean(receipt && typeof receipt === "object" && ["item", "tome", "weapon"].includes(receipt.kind) && (receipt.line === undefined || typeof receipt.line === "string"));
  }));
}

function participants(world: RoomWorldStateV2, sessionId?: string): Participant[] {
  const seen = new Set<string>();
  const result: Participant[] = [];
  for (const seat of world.tableSeats.values()) {
    const character = seat.characterId && world.latestCharacters.get(seat.characterId);
    if (seat.gameRole !== "investigator" || !character || seen.has(character.id)) continue;
    seen.add(character.id); result.push({ seat, character });
  }
  if (!world.sharedTable && !result.length) for (const character of world.latestCharacters.values()) { seen.add(character.id); result.push({ character }); }
  for (const character of world.latestCharacters.values()) {
    if (!seen.has(character.id) && readChargenExtension(character)?.settlementHistory?.some(record => record.sessionId === sessionId)) {
      seen.add(character.id); result.push({ character });
    }
  }
  return result;
}

/** Four independently saved steps. Room state remains the authority; collection is a separate local action. */
export function SessionSettlementModal(props: SessionSettlementModalProps) {
  const { session, world, sessionId, module, onClose } = props;
  const sourceTitle = module?.title ?? `${props.roomTitle ?? "本桌"} · ${new Date().toISOString().slice(0, 10)}`;
  const sourceTier = module ? resolveModuleSourceTier(module.title, module.sourceTier) : "custom";
  const [selectedId, setSelectedId] = useState("");
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [formula, setFormula] = useState(props.sanRewardFormula ?? "");
  const [sanDelta, setSanDelta] = useState("-1");
  const [checked, setChecked] = useState<string[]>([]);
  const [difficulty, setDifficulty] = useState("all");
  const [scars, setScars] = useState("");
  const [phobias, setPhobias] = useState("");
  const [attributes, setAttributes] = useState<Coc7Character["characteristics"]>();
  const [retirement, setRetirement] = useState<CharacterRetirementV1["kind"] | "">("");
  const [epitaph, setEpitaph] = useState("");
  const [loot, setLoot] = useState<Record<string, { kind: "item" | "tome" | "weapon"; weaponId?: string }>>({});
  const [titleText, setTitleText] = useState("");
  const [candidates, setCandidates] = useState<CharacterTitleV1[]>([]);
  const pending = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLElement>(null);
  const live = useRef(world); live.current = world;
  const before = useRef(new Map<string, Coc7Character>());
  const formBase = useRef<Coc7Character>();
  const remembered = useRef(new Map<string, Participant>());
  // Retirement detaches the card in Step 1. Keep its opening loot binding for
  // Step 3 rather than deriving ownership from the now-empty investigator slot.
  const [openingLoot] = useState(() => new Map(participants(world, sessionId).flatMap(item => item.seat ? [[item.character.id, {
    tableSeatId: item.seat.tableSeatId,
    items: structuredClone(Object.values(world.tableInventory.items).filter(value => value.holder.kind === "seat" && value.holder.tableSeatId === item.seat!.tableSeatId)),
  }] as const] : [])));
  for (const item of participants(world, sessionId)) remembered.current.set(item.character.id, item);
  for (const id of props.formerParticipantIds ?? []) {
    const card = world.latestCharacters.get(id);
    if (card && !remembered.current.has(id)) remembered.current.set(id, { character: card });
  }
  const currentParticipants = [...remembered.current.values()].map(item => ({ character: world.latestCharacters.get(item.character.id) ?? item.character,
    seat: item.seat && world.tableSeats.get(item.seat.tableSeatId)?.characterId === item.character.id ? world.tableSeats.get(item.seat.tableSeatId) : undefined }));
  const participant = currentParticipants.find(item => item.character.id === selectedId) ?? currentParticipants[0];
  const character = participant?.character;
  const seat = participant?.seat;
  const keeper = sessionCanKeep(session);
  const own = Boolean(character && character.ownerPeerId === session.localSeat.seatId && (!seat || (seat.occupantKind === "human" && seat.occupantSeatId === session.localSeat.seatId)));
  const recordId = props.settlementId ?? sessionSettlementId(sessionId);
  const extension = character && readChargenExtension(character);
  const canEdit = Boolean(extension && (keeper || own));
  const locked = Boolean(props.disabled || busy || !canEdit);
  const record = extension?.settlementHistory?.find(item => item.id === recordId) ?? [...(extension?.settlementHistory ?? [])].reverse().find(item => item.sessionId === sessionId);

  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !pending.current) { event.preventDefault(); onClose(); }
      if (event.key !== "Tab") return;
      const nodes = Array.from(dialog.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []);
      const first = nodes[0], last = nodes.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", handle);
    return () => { document.removeEventListener("keydown", handle); if (previous instanceof HTMLElement) previous.focus(); };
  }, [onClose]);
  useEffect(() => {
    if (!character) return;
    if (!before.current.has(character.id)) before.current.set(character.id, structuredClone(character));
    formBase.current = structuredClone(character);
    setScars(character.background.injuriesAndScars); setPhobias(character.background.phobiasAndManias);
    setAttributes({ ...character.characteristics }); setRetirement(readChargenExtension(character)?.retirement?.kind ?? "");
    setEpitaph(readChargenExtension(character)?.retirement?.epitaph ?? "");
    setChecked([]); setLoot({}); setCandidates([]); setTitleText(""); setStatus("");
  }, [character?.id]);

  const run = async (work: () => Promise<void>) => {
    if (pending.current || props.disabled) return;
    pending.current = true; setBusy(true); setStatus("");
    try { await work(); } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
    finally { pending.current = false; setBusy(false); }
  };
  const authoritative = () => session.world ?? live.current;
  const assertCurrent = () => {
    if (!character || !canEdit) throw new Error("当前角色不可在此清算。");
    const latest = authoritative();
    const currentSeat = seat && latest.tableSeats.get(seat.tableSeatId);
    if ((latest.characterRevisions.get(character.id) ?? 0) !== (world.characterRevisions.get(character.id) ?? 0)
      || (seat && ((latest.seatEpochs.get(seat.tableSeatId) ?? 0) !== (world.seatEpochs.get(seat.tableSeatId) ?? 0) || currentSeat?.characterId !== character.id))) {
      throw new Error("角色或座位已经变化，请等待同步后重新结算。");
    }
    return latest.latestCharacters.get(character.id) ?? character;
  };
  const persist = async (next: Coc7Character) => {
    assertCurrent();
    const validated = coc7CharacterSchema.parse({ ...next, updatedAt: new Date().toISOString() });
    let currentWorld = world;
    let currentSeat = seat;
    if (seat && readChargenExtension(next)?.retirement) {
      // Retired cards cannot remain in an active investigator slot. If the second
      // write fails, the retained form can retry against the now-unseated card.
      await session.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: {
        tableSeatId: seat.tableSeatId, character: null,
        expectedCharacterId: next.id,
        expectedCharacterRevision: world.characterRevisions.get(next.id) ?? 0,
        expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0,
      } });
      // The ACK can arrive before the replica applies the detach and its revision.
      currentWorld = authoritative();
      for (let attempt = 0; currentWorld.tableSeats.get(seat.tableSeatId)?.characterId === next.id && attempt < 50; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        currentWorld = authoritative();
      }
      if ([...currentWorld.tableSeats.values()].some(value => value.characterId === next.id)) throw new Error("角色离席尚未同步；伤痕与退场草稿已保留，请稍后重试。");
      if (JSON.stringify(currentWorld.latestCharacters.get(next.id)) !== JSON.stringify(character)) throw new Error("离席期间角色已经变化；退场草稿已保留，请重新核对后保存。");
      currentSeat = undefined;
    }
    await session.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: {
      character: validated,
      expectedCharacterRevision: currentWorld.characterRevisions.get(next.id) ?? 0,
      ...(currentSeat ? { expectedSeatEpoch: currentWorld.seatEpochs.get(currentSeat.tableSeatId) ?? 0 } : {}),
    } });
    setStatus("已保存到房间；可继续结算或回退。");
  };
  const ledger = (card: Coc7Character): SettlementRecordV1 => {
    const history = readChargenExtension(card)?.settlementHistory ?? [];
    const saved = history.find(item => item.id === recordId) ?? [...history].reverse().find(item => item.sessionId === sessionId);
    let result: SettlementRecordV1 = saved ? structuredClone(saved) : {
      id: recordId, sessionId, settledAt: new Date().toISOString(),
      ...(module?.moduleId ? { moduleId: module.moduleId } : {}), ...(module?.revision ? { moduleRevision: module.revision } : {}),
      ...(module?.title ? { moduleTitle: module.title } : {}), baseline: { sanity: card.derived.sanity, skills: Object.fromEntries(card.skills.map(skill => [skill.id, skill.value])) }, operations: [],
    };
    // A later room SAN change is an independent cause, even if it was made outside this modal.
    result = reconcileSettlementSanity(result, card.derived.sanity, settlementSanityCap(card));
    const replay = replaySettlementOps(result.baseline, result.operations);
    for (const skill of card.skills) {
      if (!Object.hasOwn(result.baseline.skills, skill.id)) result.baseline.skills[skill.id] = skill.value;
      else if (replay.skills[skill.id] !== skill.value) result.operations.push({ opId: crypto.randomUUID(), kind: "skill_set", skillId: skill.id, beforeValue: replay.skills[skill.id], setValue: skill.value });
    }
    return result;
  };
  const withLedger = (card: Coc7Character, next: SettlementRecordV1) => {
    const values = replaySettlementOps(next.baseline, next.operations);
    return writeChargenExtension({ ...card, derived: { ...card.derived, sanity: values.sanity }, skills: card.skills.map(skill => ({ ...skill, value: values.skills[skill.id] ?? skill.value })) }, old => ({ ...old,
      settlementHistory: [...(old.settlementHistory ?? []).filter(item => item.id !== next.id), next],
    }));
  };
  const sanChange = async (kind: "san_reward" | "san_delta") => {
    const card = assertCurrent();
    if (kind === "san_reward" && endOfSessionSanAlreadyAwarded(card, world)) throw new Error("本局结团 SAN 奖励已领取。");
    const expression = formula.trim();
    const amount = kind === "san_delta" ? Number(sanDelta) : /^\d+$/u.test(expression) ? Number(expression) : rollDice(expression, { rng: props.rng }).total;
    if (!Number.isSafeInteger(amount) || Math.abs(amount) > 10000 || (kind === "san_reward" && amount < 0)) throw new Error("请输入有效的固定数值或奖励骰公式。");
    const next = ledger(card);
    next.operations.push({ opId: crypto.randomUUID(), kind, beforeValue: card.derived.sanity, delta: amount, ...(kind === "san_reward" ? { roll: amount } : {}), maxCap: settlementSanityCap(card) });
    await persist(withLedger(card, next));
  };
  const grow = async () => {
    const card = assertCurrent();
    let next = ledger(card);
    for (const skill of card.skills.filter(item => checked.includes(item.id) && eligibleSkill(item))) next = appendSkillGrowthCheck(next, skill, settlementSanityCap(card), props.rng, readChargenExtension(card)?.settlementHistory);
    await persist(withLedger(card, next)); setChecked([]);
  };
  const undo = async (opId?: string) => {
    const card = assertCurrent(), next = ledger(card);
    const result = opId ? revertSettlementOp(next.baseline, next.operations, opId) : revertAllGrowthOps(next.baseline, next.operations);
    await persist(withLedger(card, { ...next, operations: result.operations }));
  };
  const grant = async (title: CharacterTitleV1) => {
    const card = assertCurrent();
    const history = ledger(card);
    const existing = readChargenExtension(card)?.titles?.find(item => item.grantKind === "settlement" && item.settlementId === history.id);
    await persist(writeChargenExtension(withLedger(card, history), old => ({ ...old, titles: [
      ...(old.titles ?? []).filter(item => item.id !== title.id && !(item.grantKind === "settlement" && item.settlementId === history.id)).map(item => ({ ...item, equipped: false })),
      { ...title, id: existing?.id ?? title.id, sourceTitle, sourceTier, grantKind: "settlement", equipped: true,
        settlementId: history.id, earnedAt: new Date().toISOString(), ...(module?.moduleId ? { moduleId: module.moduleId } : {}), ...(module?.revision ? { moduleRevision: module.revision } : {}) },
    ] })));
    setTitleText(""); setCandidates([]);
  };
  const heldLoot = character && openingLoot.get(character.id);
  const heldItems = heldLoot?.items ?? [];
  const successes = Object.values(extension?.sessionSkillSuccesses ?? {}).filter(item => item.sessionId === sessionId && (difficulty === "all" || item.highestDegree !== "regular"));
  const growthSkills = character?.skills.filter(skill => eligibleSkill(skill) && successes.some(item => item.skillId === skill.id)) ?? [];

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3">
    <section ref={dialog} role="dialog" aria-modal="true" aria-label="结团清算" className="grid max-h-[92vh] w-full max-w-3xl gap-4 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-950 p-5 text-sm text-ink">
      <div className="flex items-center justify-between"><h2 className="text-lg text-brass">结团清算 · {module?.title ?? "本局"}</h2><Button ref={closeButton} variant="ghost" disabled={busy} onClick={onClose}>关闭清算</Button></div>
      <p className="whitespace-pre-wrap text-zinc-300">{props.publicEnding}</p>
      <label>结算调查员<select aria-label="结算调查员" className={field+" ml-2"} disabled={busy} value={character?.id ?? ""} onChange={event => setSelectedId(event.target.value)}>{currentParticipants.map(item => <option key={item.character.id} value={item.character.id}>{item.character.name}{item.seat?.occupantKind === "ai" ? "（AI）" : ""}</option>)}</select></label>
      <nav aria-label="结团步骤" className="flex flex-wrap gap-2">{steps.map((label, index) => <Button key={label} variant={step === index ? "primary" : "secondary"} disabled={busy} aria-current={step === index ? "step" : undefined} onClick={() => setStep(index)}>{index+1}. {label}</Button>)}</nav>
      {!character ? <p role="status">本桌还没有可结算的调查员。</p> : <>
        {!extension ? <p className="text-zinc-400">当前版本无法读取这张卡的车卡扩展。</p>
          : !canEdit && <p className="text-zinc-400">队友卡片仅供纪念查看。请由本人或 KP 结算。</p>}
        <p aria-label="当前理智" className="text-brass">{character.name} · SAN {character.derived.sanity} / {character.derived.maxSanity}</p>
        {step === 0 && <section aria-label="伤痕与理智" className="grid gap-3">
          <div className="flex flex-wrap items-end gap-2"><label>结团 SAN 奖励（公式或固定值）<input aria-label="结团 SAN 奖励" className={field+" block"} value={formula} readOnly={!keeper} onChange={event => setFormula(event.target.value)} disabled={locked} maxLength={160}/></label><Button disabled={locked || !formula.trim() || endOfSessionSanAlreadyAwarded(character, world)} onClick={() => void run(() => sanChange("san_reward"))}>领取结团 SAN 奖励</Button></div>
          {!formula.trim() && <p className="text-zinc-400">尚未指定结团奖励；由模组结局或 KP 提供公式后领取。</p>}
          {endOfSessionSanAlreadyAwarded(character, world) && <p>本局结团 SAN 奖励已领取，不能重复发放。</p>}
          <div className="flex flex-wrap items-end gap-2"><label>独立 SAN 调整<input aria-label="独立 SAN 调整" type="number" className={field+" block"} value={sanDelta} onChange={event => setSanDelta(event.target.value)} disabled={locked}/></label><Button disabled={locked || !sanDelta.trim()} variant="secondary" onClick={() => void run(() => sanChange("san_delta"))}>记录 SAN 调整</Button></div>
          <label>永久伤疤<textarea aria-label="永久伤疤" className={field+" block w-full"} disabled={locked} maxLength={4000} value={scars} onChange={event => setScars(event.target.value)}/></label>
          <label>恐惧症与躁狂症<textarea aria-label="恐惧症与躁狂症" className={field+" block w-full"} disabled={locked} maxLength={4000} value={phobias} onChange={event => setPhobias(event.target.value)}/></label>
          <fieldset className="grid grid-cols-3 gap-2"><legend>永久属性（经 KP 裁定）</legend>{attributes && Object.entries(characteristicLabels).map(([key, label]) => <label key={key}>{label}<input aria-label={`永久${label}`} type="number" min={0} max={100} className={field+" block w-full"} disabled={locked} value={attributes[key as keyof typeof attributes]} onChange={event => setAttributes({ ...attributes, [key]: Number(event.target.value) })}/></label>)}</fieldset>
          <label>角色去向<select aria-label="角色去向" className={field+" ml-2"} value={retirement} disabled={locked || Boolean(extension?.retirement)} onChange={event => setRetirement(event.target.value as typeof retirement)}><option value="">继续调查</option><option value="deceased">阵亡</option><option value="permanently_insane">永久疯狂</option><option value="retired">主动隐退</option></select></label>
          {retirement && <label>退场纪念语<textarea aria-label="退场纪念语" className={field+" block w-full"} disabled={locked} maxLength={4000} value={epitaph} onChange={event => setEpitaph(event.target.value)}/></label>}
          <Button disabled={locked || !attributes} onClick={() => void run(async () => {
            const card = assertCurrent();
            const basis = formBase.current ?? card, characteristics = { ...card.characteristics }, background = { ...card.background };
            for (const key of Object.keys(characteristics) as Array<keyof typeof characteristics>) {
              if (attributes![key] === basis.characteristics[key]) continue;
              if (characteristics[key] !== basis.characteristics[key] && characteristics[key] !== attributes![key]) throw new Error("房间属性已被另一处修改；草稿已保留，请重新核对。");
              characteristics[key] = attributes![key];
            }
            for (const [key, value] of [["injuriesAndScars", scars], ["phobiasAndManias", phobias]] as const) {
              if (value === basis.background[key]) continue;
              if (background[key] !== basis.background[key] && background[key] !== value) throw new Error("房间伤痕记录已被另一处修改；草稿已保留，请重新核对。");
              background[key] = value;
            }
            let next = withLedger({ ...card, characteristics, background }, ledger(card));
            next.derived = deriveCoc7Stats({ ...next, current: card.derived });
            if (retirement) next = writeChargenExtension(next, old => ({ ...old, retirement: { kind: retirement, retiredAt: old.retirement?.retiredAt ?? new Date().toISOString(), sessionId, moduleTitle: module?.title, epitaph, finalHp: next.derived.hitPoints, finalSanity: next.derived.sanity } }));
            await persist(next);
            formBase.current = structuredClone(next); setAttributes(next.characteristics); setScars(next.background.injuriesAndScars); setPhobias(next.background.phobiasAndManias);
          })}>保存伤痕与去向</Button>
          <Button variant="ghost" disabled={locked} onClick={() => { const card = assertCurrent(); formBase.current = structuredClone(card); setAttributes({ ...card.characteristics }); setScars(card.background.injuriesAndScars); setPhobias(card.background.phobiasAndManias); setRetirement(readChargenExtension(card)?.retirement?.kind ?? ""); setEpitaph(readChargenExtension(card)?.retirement?.epitaph ?? ""); }}>重新读取伤痕与属性</Button>
        </section>}
        {step === 1 && <section aria-label="技能成长" className="grid gap-3">
          <p>先与 KP 确认，再自行勾选允许成长的技能。每项只检定一次；1D100 大于技能值或达到 96–100 时，增长 1D10。</p>
          <label>成功难度筛选<select aria-label="成功难度筛选" className={field+" ml-2"} value={difficulty} onChange={event => setDifficulty(event.target.value)}><option value="all">全部成功过（含常规）</option><option value="hard">仅困难 / 极难 / 大成功</option></select></label>
          {growthSkills.map(skill => { const applied = record?.operations.some(op => op.kind === "skill_growth" && op.skillId === skill.id && !op.reverted); return <label key={skill.id} className="flex items-center gap-2"><input type="checkbox" disabled={locked || applied} checked={checked.includes(skill.id)} onChange={event => setChecked(event.target.checked ? [...checked, skill.id] : checked.filter(id => id !== skill.id))}/>{skill.name} {skill.value}% · 本局最高{degreeLabel[successes.find(item => item.skillId === skill.id)!.highestDegree]}{applied ? " · 已检定" : ""}</label>; })}
          {!growthSkills.length && <p>当前筛选下没有成功过的可成长技能。</p>}
          <div className="flex flex-wrap gap-2"><Button disabled={locked || !checked.length} onClick={() => void run(grow)}>检定所选技能</Button><Button variant="secondary" disabled={locked || !record?.operations.some(op => op.kind === "skill_growth" && !op.reverted)} onClick={() => void run(() => undo())}>重置全部成长</Button></div>
          <p className="text-xs text-zinc-400">首次达到 90% 奖励 2D6 SAN，上限为 99 − 克苏鲁神话；回退成长会一并回退其奖励，再回放独立 SAN 变化。</p>
        </section>}
        {step === 2 && <section aria-label="战利品归档" className="grid gap-3">
          <p>列出打开清算时由此调查员席位持有的公开物品；退场后仍可归档。选择永久保存的位置。</p>
          {heldItems.map(item => <div key={item.itemId} className="flex flex-wrap items-center gap-2"><label><input type="checkbox" disabled={locked} checked={Boolean(loot[item.itemId])} onChange={event => setLoot(old => { const next = { ...old }; if (event.target.checked) next[item.itemId] = { kind: "item" }; else delete next[item.itemId]; return next; })}/> {item.name}</label>{loot[item.itemId] && <><select aria-label={`${item.name}归档位置`} className={field} disabled={locked} value={loot[item.itemId]!.kind} onChange={event => setLoot({ ...loot, [item.itemId]: { kind: event.target.value as "item" | "weapon" | "tome" } })}><option value="item">永久物品栏</option><option value="tome">神话典籍与法术栏</option><option value="weapon">随身武器栏</option></select>{loot[item.itemId]!.kind === "weapon" && <select aria-label={`${item.name}武器规则`} className={field} disabled={locked} value={loot[item.itemId]!.weaponId ?? ""} onChange={event => setLoot({ ...loot, [item.itemId]: { kind: "weapon", weaponId: event.target.value } })}><option value="">选择武器规则…</option>{lootWeaponCatalog.map(weapon => <option key={weapon.id} value={weapon.id}>{weapon.name}</option>)}</select>}</>}</div>)}
          {!heldItems.length && <p>打开清算时，这个调查员席位没有持有房间物品。</p>}
          <Button disabled={locked || !Object.keys(loot).length || Object.values(loot).some(item => item.kind === "weapon" && !item.weaponId)} onClick={() => void run(async () => {
            const card = assertCurrent();
            let next = withLedger(card, ledger(card));
            const latest = authoritative();
            for (const [id, choice] of Object.entries(loot)) {
              const currentItem = latest.tableInventory.items[id], item = heldItems.find(value => value.itemId === id);
              const currentHolder = heldLoot && latest.tableSeats.get(heldLoot.tableSeatId)?.characterId;
              if (!heldLoot || !item || currentItem?.holder.kind !== "seat" || currentItem.holder.tableSeatId !== heldLoot.tableSeatId
                || (currentHolder !== card.id && !(readChargenExtension(card)?.retirement && !currentHolder))) throw new Error("物品持有人已变化，请重新选择。");
              const stableId = lootId(world.roomId, id), receipts = lootReceipts(next), previous = receipts[stableId];
              const existingWeapon = readChargenExtension(next)?.weapons?.find(value => value.instanceId === stableId);
              next = { ...next, inventory: next.inventory.filter(value => value.id !== stableId) };
              next = writeChargenExtension(next, old => ({ ...old, weapons: old.weapons?.filter(value => value.instanceId !== stableId) }));
              if (previous?.kind === "tome" && previous.line) {
                const journal = `\n${next.background.arcaneTomesSpellsAndArtifacts}\n`;
                next = { ...next, background: { ...next.background,
                  arcaneTomesSpellsAndArtifacts: journal.replace(`\n${previous.line}\n`, "\n").slice(1, -1) } };
              }
              const receipt: LootReceipt = { kind: choice.kind };
              if (choice.kind === "weapon") {
                const entry = lootWeaponCatalog.find(value => value.id === choice.weaponId);
                if (!entry) throw new Error("请选择有效的武器规则。");
                const weapon = existingWeapon?.ref?.entryId === entry.id ? existingWeapon : catalogWeaponForCharacter(entry, next.skills);
                const snapshot = { ...weapon.snapshot, name: item.name.slice(0, 160) };
                if (existingWeapon?.snapshot.ammo != null && snapshot.capacity != null) {
                  snapshot.ammo = Math.min(existingWeapon.snapshot.ammo, snapshot.capacity);
                }
                next = writeChargenExtension(next, old => ({ ...old, weapons: [...(old.weapons ?? []), { ...weapon, instanceId: stableId, snapshot }] }));
              } else if (choice.kind === "tome") {
                const line = `${item.name}：${item.description}`;
                const current = next.background.arcaneTomesSpellsAndArtifacts;
                if (!`\n${current}\n`.includes(`\n${line}\n`)) {
                  receipt.line = line;
                  next = { ...next, background: { ...next.background, arcaneTomesSpellsAndArtifacts: [current, line].filter(Boolean).join("\n") } };
                }
              } else next = { ...next, inventory: [...next.inventory, { id: stableId, name: item.name.slice(0, 160), description: item.description.slice(0, 4000), quantity: 1, equipped: false }] };
              receipts[stableId] = receipt;
              next = { ...next, extensions: { ...next.extensions, [CHARGEN_EXTENSION_NAMESPACE]: {
                ...(next.extensions[CHARGEN_EXTENSION_NAMESPACE] as Record<string, unknown>), settlementLoot: receipts,
              } } };
            }
            await persist(next); setLoot({});
          })}>保存所选战利品</Button>
        </section>}
        {step === 3 && <section aria-label="称号与纪念" className="grid gap-3">
          <div className="flex flex-wrap gap-2">{extension?.titles?.map(title => <TitleBadge key={title.id} title={title}/>)}</div>
          <label>手写结团称号<input aria-label="手写结团称号" className={field+" block w-full"} value={titleText} maxLength={160} disabled={locked} onChange={event => { setTitleText(event.target.value); setCandidates([]); }}/></label>
          <div className="flex flex-wrap gap-2"><Button disabled={locked || !titleText.trim()} onClick={() => void run(() => grant({ id: crypto.randomUUID(), label: titleText.trim(), sourceTitle, sourceTier, grantKind: "settlement", equipped: true }))}>授予手写称号</Button><Button variant="secondary" disabled={locked || !props.executeTitleAssist || !props.publicEnding.trim()} onClick={() => void run(async () => {
            const card = assertCurrent(), baselineTitle = titleText;
            const binding = world.characterRevisions.get(card.id) ?? 0;
            // The request is rebuilt with public primitives only; private card/module fields never enter it.
            const result = await summarizeSessionTitleCandidates({ moduleTitle: sourceTitle, publicEnding: props.publicEnding,
              publicFacts: [...(props.publicFacts ?? [])], characterName: card.name, occupation: card.occupation, publicHighlights: [] }, props.executeTitleAssist!);
            if ((authoritative().characterRevisions.get(card.id) ?? 0) !== binding) throw new Error("角色已变化，请重新生成称号。");
            if (baselineTitle === titleText) setCandidates(result.map(title => ({ ...title, sourceTier })));
          })}>✨ AI 总结本局称号</Button></div>
          {candidates.map(title => <div key={title.id} className="flex gap-2"><TitleBadge title={title}/><Button variant="secondary" disabled={locked} onClick={() => void run(() => grant(title))}>授予「{title.label}」</Button></div>)}
          <div className="rounded border border-zinc-800 p-3"><h3 className="text-brass">公开结团铭牌</h3>{currentParticipants.map(item => <p key={item.character.id}>{item.character.name} · {readChargenExtension(item.character)?.retirement ? "已退场" : "继续调查"}{readChargenExtension(item.character)?.titles?.find(title => title.equipped)?.label ? ` · ${readChargenExtension(item.character)!.titles!.find(title => title.equipped)!.label}` : ""}</p>)}</div>
          <div className="flex flex-wrap gap-2"><Button disabled={busy || props.disabled || !keeper} onClick={() => void run(async () => {
            const latest = authoritative(); const plaque = buildSessionSettlementPlaque("结团纪念", module?.title ?? "本局", currentParticipants.map(item => ({ ...item, character: latest.latestCharacters.get(item.character.id) ?? item.character })).map(item => item.seat ? { ...item.seat, character: item.character } : { tableSeatId: item.character.id, name: item.character.playerName, gameRole: "investigator" as const, occupantKind: "human" as const, characterId: item.character.id, character: item.character }));
            const artifactId = `${recordId}-plaque`, existing = latest.artifacts.get(artifactId);
            await session.submitConfirmed({ type: "artifact.upserted", audience: { kind: "room" }, payload: { artifact: { schemaVersion: 2, artifactId, revision: (existing?.revision ?? 0)+1, kind: "note", title: "公开结团铭牌", description: module?.title ?? "本局", body: JSON.stringify(plaque), attachments: [], audience: { kind: "room" }, locked: false, archived: false, extensions: {} } } }); setStatus("已发布公开结团铭牌。");
          })}>发布公开结团铭牌（KP）</Button>
          {own && props.onArchiveOwn && <Button disabled={busy || props.disabled} onClick={() => void run(async () => {
            let card = assertCurrent();
            const stored = readChargenExtension(card)?.settlementHistory?.find(item => item.sessionId === sessionId), reconciled = ledger(card);
            if (!stored || JSON.stringify(stored.operations) !== JSON.stringify(reconciled.operations) || JSON.stringify(stored.baseline) !== JSON.stringify(reconciled.baseline)) {
              const next = withLedger(card, reconciled); await persist(next); card = authoritative().latestCharacters.get(card.id) ?? next;
            }
            await props.onArchiveOwn!(structuredClone(before.current.get(card.id) ?? card), structuredClone(card)); setStatus("已存回我的角色库。后续修改可再次保存。");
          })}>存回我的角色库</Button>}
          {!own && props.onCollectTeammate && <Button variant="secondary" disabled={busy || props.disabled} onClick={() => void run(async () => { await props.onCollectTeammate!(sanitizeTeammateCommemorativeSnapshot(authoritative().latestCharacters.get(character.id) ?? character)); setStatus("已收藏脱敏纪念快照。"); })}>收藏队友纪念快照</Button>}
          {own && extension?.retirement && props.onCloneFresh && <Button variant="secondary" disabled={busy || props.disabled} onClick={() => void run(async () => { await props.onCloneFresh!(cloneAsFreshInvestigator(character)); setStatus("已以此卡为模板新建调查员，原退场档案保留。"); })}>以此卡为模板新建角色</Button>}</div>
        </section>}
        {Boolean(record?.operations.length) && <details><summary className="cursor-pointer text-brass">结算记录与单项回退</summary><ul className="mt-2 grid gap-2">{record!.operations.map(op => <li key={op.opId} className="flex flex-wrap items-center gap-2"><span>{op.kind === "skill_growth" ? `${character.skills.find(skill => skill.id === op.skillId)?.name ?? op.skillId}：1D100=${op.roll}，成长 +${op.delta}` : op.kind === "mastery_san_reward" ? `首次达到 90%：2D6 SAN +${op.delta}` : `${op.kind === "san_reward" ? "结团 SAN 奖励" : "SAN 调整"} ${op.delta ?? op.setValue}`}{op.reverted ? "（已回退）" : ""}</span>{!op.reverted && op.kind !== "mastery_san_reward" && !op.opId.startsWith("keeper-san-") && <Button variant="ghost" disabled={locked} onClick={() => void run(() => undo(op.opId))}>↩️ 回退此项</Button>}</li>)}</ul></details>}
      </>}
      {status && <p role="status" className="text-brass">{status}</p>}
      <div className="flex justify-between"><Button variant="secondary" disabled={busy || step === 0} onClick={() => setStep(step-1)}>上一步</Button><Button variant="secondary" disabled={busy || step === 3} onClick={() => setStep(step+1)}>下一步</Button></div>
    </section>
  </div>;
}
