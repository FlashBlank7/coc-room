import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";
import type { KeeperRetrieval } from "./keeper-scene-context";

type ObjectValue = Record<string, unknown>;
type Table = { columns: string[]; rows: unknown[][] };
const object = (value: unknown): value is ObjectValue => !!value && typeof value === "object" && !Array.isArray(value);

/** Self-contained field tables, not semantic summaries. Explicit null values
 * fall back to objects because null cells represent absent optional fields. */
function table(values: ObjectValue[]): Table | undefined {
  if (!values.length || values.some(value => Object.values(value).some(cell => cell === null))) return undefined;
  const columns = [...new Set(values.flatMap(value => Object.keys(value)))];
  const rows = values.map(value => columns.map(key => value[key] ?? null));
  const result = { columns, rows };
  return JSON.stringify(result).length < JSON.stringify(values).length ? result : undefined;
}

/** Union only proven identical source overlap. Page and reason boundaries stay
 * separate, so lexical candidates never acquire global/source-reference status. */
export function coalesceKeeperEvidence(evidence: KeeperRetrieval["evidence"]): KeeperRetrieval["evidence"] {
  const output: KeeperRetrieval["evidence"] = [];
  for (const next of [...evidence].sort((a, b) => a.start - b.start)) {
    const previous = output.at(-1);
    const overlap = previous ? previous.end - next.start : -1;
    if (previous && previous.sourceId !== null && previous.sourceId === next.sourceId && previous.page === next.page && previous.reason === next.reason
      && overlap >= 0 && previous.text.length === previous.end - previous.start && next.text.length === next.end - next.start
      && previous.text.slice(next.start - previous.start, Math.min(previous.end, next.end) - previous.start) === next.text.slice(0, Math.min(overlap, next.text.length))) {
      if (next.end > previous.end) {
        previous.text += next.text.slice(overlap);
        previous.end = next.end;
      }
    } else output.push({ ...next });
  }
  return output;
}

function completedChecks(world: ObjectValue, recent: unknown[]): void {
  const keys = ["checkRequests", "checkAuthorizations", "checkClosures", "checkOutcomes"] as const;
  const labels = ["request", "authorization", "closure", "outcome"];
  if (!keys.every(key => Array.isArray(world[key]))) return;
  if (keys.some(key => !(world[key] as unknown[]).every(object))) return;
  const collections = keys.map(key => (world[key] as unknown[]).filter(object));
  if (collections.some(values => values.some(value => typeof value.requestId !== "string") || new Set(values.map(value => value.requestId)).size !== values.length)) return;
  const maps = collections.map(values => new Map(values.map(value => [value.requestId, value])));
  const linkedRecent = new Set(recent.filter(object).flatMap(event => {
    const payload = event.payload;
    return object(payload) ? [payload.requestId, payload.checkRequestId].filter(value => typeof value === "string") : [];
  }));
  const finished = collections[0]!.filter(request => typeof request.requestId === "string" && !linkedRecent.has(request.requestId)
    && (maps[2]!.has(request.requestId) || typeof maps[1]!.get(request.requestId)?.resolvedByEventId === "string" && maps[3]!.has(request.requestId)));
  const rows = finished.map(request => {
    const row: ObjectValue = { requestId: request.requestId };
    maps.forEach((map, i) => {
      const value = map.get(request.requestId);
      if (value) for (const [key, cell] of Object.entries(value)) if (key !== "requestId") row[`${labels[i]}.${key}`] = cell;
    });
    return row;
  });
  const packed = table(rows);
  // A short ledger is clearer in its original form and often smaller too.
  if (!packed) return;
  const finishedIds = new Set(finished.map(request => request.requestId));
  const before = JSON.stringify(collections.map(values => values.filter(value => finishedIds.has(value.requestId)))).length;
  if (JSON.stringify(packed).length >= before) return;
  world.completedChecks = packed;
  keys.forEach((key, i) => { world[key] = collections[i]!.filter(value => !finishedIds.has(value.requestId)); });
}

/** Final provider-only representation. The room, player projections, archives,
 * action planner and full typed request remain untouched. No extra model call. */
export function compactKeeperPromptContext(context: SoloKeeperTurnRequest["context"]): ObjectValue {
  // Strip undefined exactly as normal request serialization already does; never
  // mutate shared module objects, world maps, or a correction's previous output.
  const wire = JSON.parse(JSON.stringify(context)) as ObjectValue;
  if (!object(wire.module) || !object(wire.world) || !Array.isArray(wire.recentPublicEvents)) return wire;
  const module = wire.module;
  if (object(module.metadata) && typeof module.overview === "string" && module.metadata.summary === module.overview) {
    // Keep the prose once at its normal overview location. Metadata isn't used
    // as a second independent source or as an additional scenario assertion.
    delete module.metadata.summary;
  }
  const originalRecent = wire.recentPublicEvents;
  completedChecks(wire.world, originalRecent);
  wire.recentPublicEvents = originalRecent.map(value => {
    if (!object(value)) return value;
    // Shared request already names the room; protocol, command id and empty
    // transport extension bags do not establish any fictional action.
    const { protocolVersion: _protocol, roomId: _room, causedByCommandId: _command, ...event } = value;
    if (object(event.audience) && event.audience.kind === "room") delete event.audience;
    if (object(event.sender) && object(event.sender.extensions) && !Object.keys(event.sender.extensions).length) {
      const { extensions: _extensions, ...sender } = event.sender;
      event.sender = sender;
    }
    return event;
  });
  if (object(wire.retrieval)) {
    const retrieval = wire.retrieval;
    if (Array.isArray(retrieval.evidence)) retrieval.evidence = coalesceKeeperEvidence(retrieval.evidence as KeeperRetrieval["evidence"]);
    for (const key of ["catalog", "record"]) {
      const values = retrieval[key];
      if (Array.isArray(values) && values.every(object)) {
        const packed = table(values);
        if (packed) retrieval[key] = [packed];
      }
    }
  }
  return wire;
}
