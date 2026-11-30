import type { AudienceV2, RoomEventProposalV2, RoomEventV2, RoomWorldStateV2 } from "@coc-room/protocol";

const privateHeading = /^(?:(?:仅|僅)(?:对|對|给|給)?([^：:\n]{1,80})[：:]|【[^【】｜|\n]{1,60}[｜|]([^【】\n]{1,80})】)/u;

/** Restrict explicitly labelled Keeper paragraphs before sending them to any seat. */
export function addressedKeeperParagraphs(world: RoomWorldStateV2,
  proposal: Extract<RoomEventProposalV2, {type: "chat.message"}>): RoomEventProposalV2[] {
  const lines = proposal.payload.message.split("\n");
  if (!lines.some(line => privateHeading.test(line.trimStart()))) return [proposal];
  const recipients = [...world.tableSeats.values()].filter(s => s.gameRole === "investigator" && s.occupantSeatId && s.characterId);
  const groups: { audience: AudienceV2; lines: string[] }[] = [];
  let audience = proposal.audience;
  for (const line of lines) {
    const heading = privateHeading.exec(line.trimStart());
    if (heading) {
      const names = (heading[1] ?? heading[2])!.split(/[、,，]/u).map(name => name.trim());
      const seats = names.map(name => {
        const matches = recipients.filter(s => world.latestCharacters.get(s.characterId!)?.name === name);
        if (matches.length !== 1) throw new Error("私密段落的收件人无法唯一确定");
        return matches[0]!.occupantSeatId!;
      });
      const allowed = proposal.audience;
      if (allowed.kind === "host" || (allowed.kind === "seats" && seats.some(s => !allowed.seatIds.includes(s))))
        throw new Error("私密段落的收件人超出了原本授权的范围");
      audience = {kind: "seats", seatIds:[...new Set(seats)]};
    }
    if (!groups.length || heading) groups.push({audience, lines:[]});
    groups.at(-1)!.lines.push(line);
  }
  return groups.filter(g => g.lines.some(line => line.trim())).map(g => ({...proposal, audience:g.audience,
    payload:{...proposal.payload, message:g.lines.join("\n").trim()}}));
}

// A blank line separates passages. A label ending in a colon isn't part of
// the quotation. Only a complete passage with at least two lines is protected.
function multilinePassages(message: string): string[] {
  return message.replace(/\r\n/g, "\n").split(/\n[ \t]*\n/u).flatMap(paragraph => {
    const lines = paragraph.trim().split("\n");
    if (/[:：]\s*$/u.test(lines[0] ?? "")) lines.shift();
    return lines.length >= 2 ? [lines.join("\n")] : [];
  });
}

interface PassageReaders {
  seats: Set<string>;
  public: boolean;
  deliveries: Set<string>;
}

function grant(readers: PassageReaders, audience: AudienceV2, witnesses?: readonly string[]) {
  if (audience.kind === "room" && !witnesses) readers.public = true;
  const seats = audience.kind === "seats" ? audience.seatIds : audience.kind === "room" ? witnesses ?? [] : [];
  for (const seat of seats) if (!witnesses || witnesses.includes(seat)) readers.seats.add(seat);
}

/** Preflight the complete batch before the room commits anything. A textual
 * promise or a prior public Keeper echo grants no additional readers. */
export function validateKeeperPassageAudience(world: RoomWorldStateV2, events: readonly RoomEventV2[],
  proposals: readonly RoomEventProposalV2[]): void {
  const messages = proposals.filter((p): p is Extract<RoomEventProposalV2, {type: "chat.message"}> =>
    p.type === "chat.message" && p.payload.message.includes("\n"));
  if (!messages.length) return;
  const outgoing = messages.map(p => p.payload.message.replace(/\r\n/g, "\n"));
  const known = new Map<string, PassageReaders>();
  function register(message: string, audience: AudienceV2, eventId?: string, witnesses?: readonly string[]) {
    if (audience.kind !== "seats") return;
    if (eventId) for (const [block, readers] of known) {
      if (message.includes(block) && audience.seatIds.every(id => readers.seats.has(id))) readers.deliveries.add(eventId);
    }
    for (const block of multilinePassages(message)) {
      if (known.has(block) || !outgoing.some(text => text.includes(block))) continue;
      const readers: PassageReaders = {seats: new Set(), public: false, deliveries: new Set(eventId ? [eventId] : [])};
      grant(readers, audience, witnesses);
      known.set(block, readers);
    }
  }
  for (const event of events) {
    const witnesses = world.tableStory.witnessesByEvent.get(event.eventId);
    if (event.type === "audience.expanded" && event.payload.target.kind === "event") {
      // The notice can be narrower than the explicit grant to the source event.
      for (const readers of known.values()) if (readers.deliveries.has(event.payload.target.eventId)) grant(readers, event.payload.audience);
    }
    if (event.type !== "chat.message") continue;
    const text = event.payload.message.replace(/\r\n/g, "\n");
    if (event.sender.gameRole === "keeper") {
      register(text, event.audience, event.eventId, witnesses);
      continue;
    }
    if (event.sender.gameRole !== "investigator" || event.payload.persona || !text.includes("\n")) continue;
    if (event.payload.whisperTo && event.audience.kind === "room") continue;
    if (world.tableStory.departureSpeakers.get(event.eventId)?.includes(event.sender.seatId)) continue;
    for (const [block, readers] of known) {
      if (!readers.seats.has(event.sender.seatId) || !text.includes(block)) continue;
      grant(readers, event.audience, witnesses);
      readers.deliveries.add(event.eventId);
    }
  }
  for (const [index, proposal] of messages.entries()) {
    const text = outgoing[index]!;
    for (const [block, readers] of known) {
      if (readers.public || !text.includes(block)) continue;
      const audience = proposal.audience;
      if (audience.kind === "room" || (audience.kind === "seats" && audience.seatIds.some(id => !readers.seats.has(id)))) {
        throw Error("本轮尚未发布。定向发送过的多行原文只能发给已有接收者或实际收到全文的席位。请将该原文单独定向给获准席位，其他现场叙述可另行公开。");
      }
    }
    register(text, proposal.audience);
  }
}
