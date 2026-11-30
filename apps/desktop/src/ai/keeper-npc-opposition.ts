import { isKeeperV2, npcAttackDeclarationV2, npcAttackSettlementV2, npcOppositionIdV2, npcRollBasisMatchesV2, validateNpcRollGrantV2, type ModulePackageV1, type NpcRollAuthorizationV2, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
const compact = (value: string) => value.toLowerCase().replace(/[納軀殼夢體龍馬與話]/gu, c => ({ 納: "纳", 軀: "躯", 殼: "壳", 夢: "梦", 體: "体", 龍: "龙", 馬: "马", 與: "与", 話: "话" }[c]!)).replace(/[^\p{L}\p{N}]/gu, "");
const norm = (value: string) => compact(value).replaceAll("閃", "闪").replaceAll("鬥", "斗").replaceAll("毆", "殴").replaceAll("戰", "战").replaceAll("對", "对");
function aliases(world: RoomWorldStateV2, module: ModulePackageV1, npc: ModulePackageV1["npcs"][number]) {
  const entity = [...world.entities.values()].find(e => e.kind === "npc" && e.data.soloModuleNpcId === npc.id && e.audience.kind === "room");
  const values = [npc.name, npc.name.split(/[，,]/u)[0]!];
  if (entity && !/^(?:来访者|來訪者|NPC|怪物|对方|對方|躯体|軀體|那具躯体)$/iu.test(entity.name)) values.push(entity.name);
  if (entity && npc.name.includes("的")) values.push(npc.name.split("的")[0]!);
  if (entity && /躯|軀|尸|屍|殼|壳/u.test(npc.name)) {
    const bodies = module.npcs.filter(n => n.character && /躯|軀|尸|屍|殼|壳/u.test(n.name)
      && [...world.entities.values()].some(e => e.kind === "npc" && e.audience.kind === "room" && e.data.soloModuleNpcId === n.id));
    if (bodies.length === 1) values.push("那具躯体", "躯体");
  }
  return [...new Set(values.map(compact).filter(s => s.length >= 2))];
}
function explicitlyIdentifies(world: RoomWorldStateV2, module: ModulePackageV1, npc: ModulePackageV1["npcs"][number], text: string, skill: string, target: number) {
  return text.split(/[。！？\n；;]/u).some(sentence => {
    const name = compact(sentence);
    return aliases(world, module, npc).some(a => name.includes(a)) && npcRollBasisMatchesV2(sentence + " 1d100", skill, target)
      && !module.npcs.some(other => other.character && other.id !== npc.id && aliases(world, module, other).some(a => name.includes(a)));
  });
}
function statisticEvidence(module: ModulePackageV1, npcName: string, source: string, key: string, target: number) {
  const lines = source.split(/\r?\n/u); let offset = 0;
  const headings = module.npcs.map(n => compact(n.name));
  for (const line of lines) {
    const start = source.indexOf(line, offset); offset = start + line.length + 1;
    // A prose mention must never open an NPC statistics block.
    if (compact(line) !== compact(npcName)) continue;
    let end = Math.min(source.length, start + 2_600);
    let cursor = offset;
    let sawStats = false;
    for (const next of source.slice(offset, end).split(/\r?\n/u)) {
      const at = source.indexOf(next, cursor); cursor = at + next.length + 1;
      const statHeader = /^\s*(?:STR|力量)\s*[:：]?\s*[0-9]+/iu.test(next);
      if (statHeader && sawStats || /^\s*\[PDF physical page /u.test(next) || next.trim() && headings.some(name => name !== compact(npcName) && compact(next) === name)) { end = at; break; }
      sawStats ||= statHeader;
    }
    const pattern = key === "斗殴"
      ? `^[ \\t]*(?:[战戰][斗鬥]|[斗鬥][殴毆])[ \\t]*[:：]?[ \\t]*${target}[％%](?:[ \\t]*[（(]${Math.floor(target / 2)}[/／]${Math.floor(target / 5)}[）)])?(?![ \\t]*[（(])`
      : `${key === "POW" ? "POW" : "(?:閃避|闪避)"}\\s*[:：]?\\s*${target}(?![0-9])`;
    const match = new RegExp(pattern, "ium").exec(source.slice(start, end));
    if (match) return { sourceQuote: match[0], sourceStart: start + match.index, sourceEnd: start + match.index + match[0].length };
  }
  return undefined;
}

function meleeStatistic(module: ModulePackageV1, npc: ModulePackageV1["npcs"][number], source: string) {
  const skills = Object.entries(npc.character?.skills ?? {}).filter(([skill]) => ["斗殴", "战斗"].includes(norm(skill)));
  if (skills.length !== 1) return;
  const target = skills[0]![1];
  if (!Number.isInteger(target) || target < 1 || target > 100) return;
  const proof = statisticEvidence(module, npc.name, source, "斗殴", target);
  return proof && {target, proof};
}

/** Private aid for selecting the same actor on the next Keeper turn. It
 * describes a public declaration, and has no power to request a die. */
export function pendingNpcMeleeContext(world: RoomWorldStateV2, module: ModulePackageV1, source = "") {
  if (!source || world.activeModule?.moduleId !== module.moduleId || world.activeModule.revision !== module.revision) return;
  const records = world.tableStory.npcRollBasisEvents;
  const boundary = records.get("melee-interruption")?.sequence ?? 0;
  for (const row of [...records.values()].reverse()) {
    if (!row.npcId || row.sequence <= boundary) continue;
    const targets = [...world.latestCharacters.values()].filter(c => npcAttackDeclarationV2(row.text, c.name));
    if (!targets.length) continue;
    if (targets.length !== 1 || [...world.tableStory.npcRollAuthorizations.values()].some(g => g.attack?.declarationEventId === row.eventId)) return;
    const npc = module.npcs.find(n => n.id === row.npcId);
    const stat = npc && meleeStatistic(module, npc, source);
    if (npc && stat) return { npcId:npc.id, name:npc.name, opponent:targets[0]!.name, skill:"斗殴", sourceQuote:stat.proof.sourceQuote, declaration:row.text };
    return;
  }
}

function currentMeleeAttack(world: RoomWorldStateV2, module: ModulePackageV1, history: readonly RoomEventV2[], source: string): NpcRollAuthorizationV2 | undefined {
  // Only the defender's newly committed die opens an attack roll. Later table
  // dialogue, reminders, and old manual dice cannot start another attack.
  const die = history.at(-1);
  if (die?.type !== "dice.result" || !die.payload.checkRequestId || die.sequence !== world.lastSequence) return;
  const request = world.checkRequests.get(die.payload.checkRequestId);
  if (!request?.requestEventId || !request.characterName || !request.adjudicationId || request.audience.kind !== "room"
    || !["斗殴", "战斗", "闪避"].includes(norm(request.skillName))) return;
  const evidence = [...world.tableStory.npcRollBasisEvents.values()].reverse();
  const settlements = evidence.filter(e => e.adjudicationId === request.adjudicationId && e.npcId && npcAttackSettlementV2(e.text));
  if (settlements.length !== 1) return;
  const basis = settlements[0]!;
  const npc = module.npcs.find(n => n.id === basis.npcId);
  const entity = [...world.entities.values()].find(e => e.kind === "npc" && e.audience.kind === "room" && e.data.soloModuleNpcId === npc?.id);
  if (!npc?.character || !entity) return;
  const stat = meleeStatistic(module, npc, source);
  if (!stat || !npcAttackSettlementV2(basis.text, stat.target)) return;
  const {target, proof} = stat;
  const declaration = evidence.find(e => e.npcId === npc.id && e.sequence < basis.sequence && npcAttackDeclarationV2(e.text, request.characterName!));
  const choice = evidence.find(e => e.defense && e.senderSeatId === request.requesterSeatId && e.sequence < (request.requestedSequence ?? 0));
  if (!declaration || !choice?.defense || choice.sequence <= declaration.sequence) return;
  const name = aliases(world, module, npc).filter(a => [basis.text, declaration.text, request.reason].every(s => compact(s).includes(a))).sort((a,b) => b.length - a.length)[0];
  if (!name || history.some(e => {
    if (e.sequence <= declaration.sequence || e.sequence >= die.sequence || e.eventId === basis.eventId || e.eventId === choice.eventId) return false;
    if (e.type === "chat.message") return e.sequence > choice.sequence && e.adjudicationId !== request.adjudicationId;
    if (e.type === "check.requested" || e.type === "check.authorized") return e.payload.requestId !== request.requestId;
    return true;
  })) return;
  const grant: NpcRollAuthorizationV2 = {
    authorizationId: npcOppositionIdV2(npc.id, "斗殴", [request.requestId]), moduleId: module.moduleId, revision: module.revision,
    npcId: npc.id, npcName: entity.name, skill: "斗殴", target, opposedEventId: request.requestEventId, requestIds: [request.requestId],
    basisEventId: basis.eventId, ...proof, attack: { declarationEventId: declaration.eventId, choiceEventId: choice.eventId, defense: choice.defense, opponentName: name },
  };
  try { validateNpcRollGrantV2(world, grant); return grant; } catch { return; }
}

/** Read-only, source-bound menu. No model-selected target and no dice are created here. */
export function selectNpcRollAuthorizations(world: RoomWorldStateV2, module: ModulePackageV1, events: readonly RoomEventV2[], sourceText = ""): NpcRollAuthorizationV2[] {
  if (!sourceText || world.activeModule?.moduleId !== module.moduleId || world.activeModule.revision !== module.revision) return [];
  const history = events.filter(e => e.roomId === world.roomId && e.sequence <= world.lastSequence);
  const moduleStart = [...history].reverse().find(e => e.type === "module.switched")?.sequence ?? 0;
  const attack = currentMeleeAttack(world, module, history, sourceText);
  const rows: NpcRollAuthorizationV2[] = attack ? [attack] : [];
  for (const npc of module.npcs) {
    if (!npc.character) continue;
    const publicNpc = [...world.entities.values()].find(e => e.kind === "npc" && e.audience.kind === "room" && e.data.soloModuleNpcId === npc.id);
    if (!publicNpc) continue;
    for (const skill of ["意志", "闪避"] as const) {
      const target = skill === "意志" ? npc.character.characteristics.POW : Object.entries(npc.character.skills).find(([name]) => norm(name) === "闪避")?.[1];
      if (!Number.isInteger(target) || target! < 1 || target! > 100) continue;
      const proof = statisticEvidence(module, npc.name, sourceText, skill === "意志" ? "POW" : "閃避", target!);
      if (!proof) continue;
      const lastReceipt = Math.max(0, ...[...world.tableStory.npcRollReceipts.values()].filter(r => r.npcId === npc.id && r.skill === skill).map(r => r.sequence));
      const possibleBasis = [...history].reverse().filter(e => e.sequence > Math.max(moduleStart, lastReceipt) && e.type === "chat.message" && e.audience.kind === "room" && !e.heardBy && isKeeperV2(e.sender)
        && npcRollBasisMatchesV2(e.payload.message, skill, target!)
        && /代掷|代擲|主持|对方|對方|躯体|軀體|NPC|那具/iu.test(e.payload.message)
        && explicitlyIdentifies(world, module, npc, e.payload.message, skill, target!));
      let basis = possibleBasis[0]; if (!basis) continue;
      const candidates = [...world.checkRequests.values()].filter(request => {
        const auth = world.checkAuthorizations.get(request.requestId);
        const bound = [...world.tableStory.npcRollAuthorizations.values()].some(g => g.requestIds.includes(request.requestId));
        return auth?.resolvedByEventId && !bound && request.audience.kind === "room" && !world.checkClosures.has(request.requestId) && (request.requestedSequence ?? 0) > moduleStart
          && (skill === "意志" ? ["意志", "pow"].includes(norm(request.skillName)) : /斗殴|战斗/.test(norm(request.skillName)))
          && /对抗|對抗|尖啸|尖嘯|躯体|軀體|NPC|绊倒|絆倒|战技|戰技/iu.test(request.reason);
      }).sort((a, b) => (b.requestedSequence ?? 0) - (a.requestedSequence ?? 0));
      const seed = candidates[0]; if (!seed) continue;
      const seedEvent = history.find(e => e.eventId === seed.requestEventId); if (!seedEvent) continue;
      let group: typeof candidates;
      if (seed.adjudicationId) {
        basis = possibleBasis.find(e => e.adjudicationId === seed.adjudicationId && e.sender.seatId === seedEvent.sender.seatId);
        if (!basis) continue;
        group = candidates.filter(r => r.adjudicationId === seed.adjudicationId);
      } else {
        // Legacy requests get only one contiguous request/authorization batch.
        // Never take "latest for each person" across a later encounter.
        let left = history.indexOf(seedEvent), right = left;
        const batchEvent = (e: RoomEventV2) => (e.type === "check.requested" || e.type === "check.authorized") && e.sender.seatId === seedEvent.sender.seatId;
        while (left > 0 && batchEvent(history[left - 1]!)) left--;
        while (right + 1 < history.length && batchEvent(history[right + 1]!)) right++;
        const ids = new Set(history.slice(left, right + 1).flatMap(e => e.type === "check.requested" ? [e.payload.requestId] : []));
        group = candidates.filter(r => ids.has(r.requestId));
        if (group.length !== ids.size) continue;
        const first = Math.min(...group.map(r => r.requestedSequence ?? 0));
        const last = Math.max(...group.map(r => r.requestedSequence ?? 0));
        basis = possibleBasis.find(e => (e.sequence === first - 1 || e.sequence > last) && e.sender.seatId === seedEvent.sender.seatId);
        if (!basis) continue;
      }
      if (skill === "闪避" && group.length !== 1) continue;
      if (!group.length || group.length > 8 || group.some(r => !r.requestEventId)) continue;
      const count = basis.type === "chat.message" && /三人|三名|3人|3名/u.test(basis.payload.message) ? 3 : basis.type === "chat.message" && /两人|兩人|两名|兩名|2人|2名/u.test(basis.payload.message) ? 2 : undefined;
      if (count && group.length !== count) continue;
      const batchEnd = Math.max(...group.map(r => r.requestedSequence ?? 0));
      const groupIds = new Set(group.map(r => r.requestId));
      if (history.some(e => {
        if (e.sequence <= batchEnd || e.eventId === basis.eventId) return false;
        if (seed.adjudicationId && e.adjudicationId === seed.adjudicationId && e.type === "table.action" && e.payload.action.kind === "story.incident") return /另一|新一轮|新一輪|离开|離開|进入|進入|攻击|攻擊/u.test(e.payload.action.text);
        if (e.type === "check.authorized" || e.type === "check.outcome.described") return !groupIds.has(e.payload.requestId);
        if (e.type === "dice.result") return !e.payload.checkRequestId || !groupIds.has(e.payload.checkRequestId);
        if (e.type === "chat.message") return !/(?:骰|检定|檢定|等待|等结果|等結果|对抗|對抗)/u.test(e.payload.message) || /(?:走到|走进|走進|离开|離開|攻击|攻擊|新一轮|新一輪|另一)/u.test(e.payload.message);
        return true;
      })) continue;
      // A legacy free die in this current window may already be the opposition.
      // Never borrow it by guess, and never offer a second roll over it.
      const firstSequence = Math.min(basis.sequence, ...group.map(r => r.requestedSequence ?? basis.sequence));
      if (history.some(e => e.sequence > firstSequence && e.type === "dice.result" && !e.payload.checkRequestId && !e.payload.tableCheckId && !e.payload.npcAuthorizationId)) continue;
      const requestIds = group.map(r => r.requestId).sort();
      rows.push({ authorizationId: npcOppositionIdV2(npc.id, skill, requestIds), moduleId: module.moduleId, revision: module.revision, npcId: npc.id,
        npcName: publicNpc.name.trim() || "对方", skill, target: target!, opposedEventId: [...group].sort((a, b) => (a.requestedSequence ?? 0) - (b.requestedSequence ?? 0))[0]!.requestEventId!, requestIds, basisEventId: basis.eventId, ...proof });
    }
  }
  // An ambiguous numeric target shared by several NPCs is not identity evidence.
  const existing = [...world.tableStory.npcRollAuthorizations.values()].filter(g => g.moduleId === module.moduleId && g.revision === module.revision && g.authorizedSequence === world.lastSequence && !world.tableStory.npcRollReceipts.has(g.authorizationId)
    && sourceText.slice(g.sourceStart, g.sourceEnd) === g.sourceQuote && g.requestIds.every(id => world.checkRequests.has(id) && !world.checkClosures.has(id)));
  return [...existing, ...rows.filter(row => rows.filter(other => other.basisEventId === row.basisEventId && other.skill === row.skill && other.target === row.target).length === 1)];
}
