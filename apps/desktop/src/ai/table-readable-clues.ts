import type { RoomEventV2, RoomWorldStateV2, SeatV2 } from "@coc-room/protocol";
import { tableInvestigatorKnowledge } from "./table-investigator-knowledge";

const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const words = (text: string) => new Set([...fold(text).matchAll(/[a-z]{3,}|(?=([\p{Script=Han}]{2}))/gu)].map(m => m[1] ?? m[0]).filter(Boolean));
const generic = words("调查线索证词卡片原文笔记核对记录看看桌上现在先前已经这个那个什么请问告诉不能知道三楼门外门口等待同伴回来");

/** The only input is an actual seat projection. Selection cannot look up a
 * module, authority world, another seat, or a newer unseen card revision. */
export function readableClueEvidence(world: RoomWorldStateV2, projected: readonly RoomEventV2[], actor: SeatV2) {
  const known = tableInvestigatorKnowledge(world, projected, actor, true);
  const characterId = [...world.tableSeats.values()].find(s => s.occupantSeatId === actor.seatId)?.characterId;
  const own = known.messages.filter(m => m.isSelf).slice(-5).map(m => m.text);
  const recent = [...own, ...known.messages.filter(m => m.role === "keeper").slice(-3).map(m => m.text)].join("\n");
  const query = words(recent);
  for (const word of generic) query.delete(word);
  const candidates = (known.artifactEvidence ?? []).filter(card => card.body.trim()).map(card => {
    const tokens = words(card.title + "\n" + card.description + "\n" + card.body);
    const matches = [...query].filter(word => tokens.has(word));
    const held = Boolean(characterId && world.tableStory.holders.get(card.artifactId)?.has(characterId));
    return { card, matches, score: matches.length + (held ? 4 : 0), held };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || (b.card.observedSequence ?? 0) - (a.card.observedSequence ?? 0));
  const minimumScore = Math.max(2, (candidates[0]?.score ?? 0) / 2);
  let remaining = 900;
  const cards = [];
  for (const { card, matches, held } of candidates.filter(item => item.held || item.score >= minimumScore).slice(0, 2)) {
    if (remaining < 80) break;
    let start = 0;
    if (card.body.length > Math.min(650, remaining)) {
      // Offsets address the original body; never an NFKC-normalized surrogate.
      const literal = matches.map(word => card.body.indexOf(word)).filter(index => index >= 0).sort((a, b) => a - b)[0];
      if (literal !== undefined) start = Math.max(0, literal - 80);
    }
    const end = Math.min(card.body.length, start + Math.min(650, remaining));
    cards.push({ artifactId: card.artifactId, revision: card.revision, observedEventId: card.observedEventId,
      title: card.title, visibility: card.visibility, heldByThisCharacter: held,
      text: card.body.slice(start, end), representation: start === 0 && end === card.body.length ? "full-card-body" : "exact-card-excerpt",
      start, end, originalLength: card.body.length });
    remaining -= end - start;
  }
  return { sourceSemantics: "本席已经收到的卡片正文或标明范围的原文节选。证言卡的叙述是桌面摘要，不等于NPC逐字引语；卡内的不确定措辞仍适用。",
    cards };
}
