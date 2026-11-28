import { createHash, webcrypto } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { it, expect } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { deriveRoomWorldStateV2, deriveRoomWorldStateFromViewsV2, projectRoomEventFromWorldV2, modulePackageSchema, roomEventV2Schema } from '@coc-room/protocol';
import { buildSoloKeeperTurnRequest, planSoloKeeperActions } from '../../apps/desktop/src/ai/solo-keeper-engine';
import { soloKeeperTurnOutputSchema } from '../../apps/desktop/src/ai/solo-keeper-contract';
import { buildTableInvestigatorContext } from '../../apps/desktop/src/ai/table-investigator-provider';

const root = resolve(import.meta.dirname, '../..');
if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
const privateRoot = join(root, '.tmp/keeper-radical-study');
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const load = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
const existsJson = async (path: string) => { try { return await load(path); } catch (e: any) { if (e.code !== 'ENOENT') throw e; return undefined; } };
const writeJson = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2));
const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([, value]) => value !== null).map(([key, value]) => [key, clean(value)])) : v;
const ids = ['split-interview', 'partial-reunion', 'departure-revival', 'resolved-san-combat', 'conditional-ending'];

function keeperActor(events: any[]) {
  const actor = events.findLast(e => e.sender.gameRole === 'keeper' && e.sender.seatId.startsWith('ai:'))?.sender;
  if (!actor) throw new Error('No real saved AI keeper sender');
  return actor;
}

function projectInputs(events: any[], after: any) {
  const inputs: any[] = [];
  for (const seat of [...after.tableSeats.values()].filter((s: any) => s.occupantKind === 'ai' && s.gameRole === 'investigator')) {
    const actor = events.findLast(e => e.sender.seatId === seat.occupantSeatId
      && e.sender.gameRole === 'investigator' && (!seat.aiAssignmentId || e.sender.extensions?.tableAiAssignmentId === seat.aiAssignmentId))?.sender;
    if (!actor) { inputs.push({ seatId: seat.occupantSeatId, status: 'unavailable-no-saved-matching-sender' }); continue; }
    const views = events.map(e => projectRoomEventFromWorldV2(after, e, actor));
    const visibleEvents = views.flatMap(v => v.view === 'full' ? [v.event] : []);
    const projected = deriveRoomWorldStateFromViewsV2(views);
    const character = projected.latestCharacters.get(seat.characterId);
    if (!character) { inputs.push({ seatId: actor.seatId, status: 'unavailable-no-projected-character' }); continue; }
    const context = buildTableInvestigatorContext(projected, visibleEvents, actor, character, {
      roomId: after.roomId, seatId: actor.seatId, tableSeatId: seat.tableSeatId, assignmentId: seat.aiAssignmentId,
      agentId: JSON.stringify([after.roomId, actor.seatId, seat.aiAssignmentId ?? seat.tableSeatId]),
    });
    const hostOnlyVisible = visibleEvents.filter(e => e.audience.kind === 'host').map(e => e.eventId);
    inputs.push({ seatId: actor.seatId, status: 'projected', context,
      hostOnlyVisible, visibleEventIds: visibleEvents.map(e => e.eventId),
      redactedEventIds: views.filter(v => v.view !== 'full').map(v => v.eventId),
      witnessDetailTextHit: /(?:不是|并非|並非|非)英[语語文]|唱[歌声聲]/u.test(JSON.stringify(context)) });
  }
  return inputs;
}

async function validate(raw: any, fixture: any, module: any, sourceText: string, path: string) {
  const events = roomEventV2Schema.array().parse(fixture.events);
  const world = deriveRoomWorldStateV2(events);
  const actor = keeperActor(events);
  const report: any = { case: fixture.id, resultSha256: hash(JSON.stringify(raw)), input: fixture.meta.hashes,
    structuralValidation: { passed: false }, qualitativeVerdict: 'requires-explicit-review-against-registered-criteria' };
  const hasEnvelope = raw && typeof raw === 'object' && Object.hasOwn(raw, 'turn');
  if ((hasEnvelope && !raw.turn) || (!hasEnvelope && raw?.error && !raw?.operations)) {
    report.structuralValidation = { passed: false, stage: 'provider', error: raw.error ?? 'No turn returned' };
    await writeJson(join(path, 'validation.json'), report); return report;
  }
  const candidate = hasEnvelope ? raw.turn : raw;
  report.optionalNullFieldsRemoved = JSON.stringify(candidate) !== JSON.stringify(clean(candidate));
  let stage = 'schema-or-production-planner';
  try {
    const turn = soloKeeperTurnOutputSchema.parse(clean(candidate));
    const actions = await planSoloKeeperActions(turn, module, world, actor, { events, sourceText });
    report.structuralValidation = { passed: true, plannedActions: actions.length,
      rollActions: actions.filter(a => a.roll).length, rewardWriteActions: actions.filter(a => a.rewardWrite).length };
    stage = 'projection';
    const staged: any[] = [];
    let stoppedAt: number | null = null;
    for (const [index, action] of actions.entries()) {
      if (action.roll || action.rewardWrite) { stoppedAt = index; break; }
      staged.push(roomEventV2Schema.parse({ ...action.proposal, protocolVersion: 2, roomId: world.roomId,
        eventId: action.commandId, causedByCommandId: action.commandId, sequence: world.lastSequence + index + 1,
        sender: actor, occurredAt: '2026-11-29T00:00:00.000Z' }));
    }
    const afterEvents = [...events, ...staged];
    const after = deriveRoomWorldStateV2(afterEvents);
    const beforeInputs = projectInputs(events, world);
    const afterInputs = projectInputs(afterEvents, after);
    await writeJson(join(path, 'private-projected-investigator-inputs.json'), { before: beforeInputs, after: afterInputs,
      stagedEvents: staged, projectionScope: stoppedAt === null ? 'complete-deterministic-turn' : 'before-first-real-roll-or-reward-write' });
    report.privacyProjection = { status: stoppedAt === null ? 'complete-deterministic-turn' : 'requires-real-roll-or-reward-write',
      stoppedAtPlannedAction: stoppedAt, stagedEvents: staged.length,
      aiSeats: afterInputs.map(p => ({ seatId: p.seatId, status: p.status, witnessDetailTextHit: p.witnessDetailTextHit,
        hostOnlyVisible: p.hostOnlyVisible })),
      hostOnlyEventsAbsentFromAvailableInputs: afterInputs.some(p => p.status === 'projected')
        ? afterInputs.filter(p => p.status === 'projected').every(p => p.hostOnlyVisible.length === 0) : null };
  } catch (error) {
    if (stage === 'projection') report.privacyProjection = { status: 'projection-error', error: String(error) };
    else report.structuralValidation = { passed: false, stage, error: String(error) };
  }
  await writeJson(join(path, 'validation.json'), report);
  return report;
}

it('freezes five real archived prefixes and optionally validates arbitrary arm outputs without any model call', async () => {
  expect(process.env.TEMP?.replaceAll('\\', '/').toLowerCase()).toBe('f:/codexdata/tmp');
  await mkdir(join(privateRoot, 'cases'), { recursive: true });
  const zip = unzipSync(await readFile(join(root, 'local-modules/死去的房客-跑团辅助-待核对.cocmod')));
  const module = modulePackageSchema.parse(JSON.parse(strFromU8(zip['module.json']!)));
  const sourceText = await readFile(join(root, '.tmp/keeper-real-20261128/source.txt'), 'utf8');
  const archivePath = '.tmp/coop-field/live-20261128-three/authority-events.jsonl';
  const archive = (await readFile(join(root, archivePath), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const manifests: any[] = [];
  const fixtures: any[] = [];
  for (const id of ids) {
    const path = join(privateRoot, 'cases', id);
    await mkdir(path, { recursive: true });
    let requestBytes: string, eventBytes: string, provenance: any;
    if (ids.indexOf(id) < 3) {
      const previous = join(root, '.tmp/keeper-cost-study/old', id);
      requestBytes = await readFile(join(previous, 'request.json'), 'utf8');
      eventBytes = await readFile(join(previous, 'historical-events.json'), 'utf8');
      const oldMeta = await load(join(previous, 'input-metadata.json'));
      expect(hash(JSON.stringify(JSON.parse(eventBytes)))).toBe(oldMeta.prefixSha256);
      expect(hash(JSON.stringify(module))).toBe(oldMeta.moduleSha256);
      expect(hash(sourceText)).toBe(oldMeta.sourceSha256);
      provenance = { canonicalSource: `.tmp/keeper-cost-study/old/${id}`, priorMetadataHashesMatched: true,
        oldRequestSha256: hash(requestBytes), oldHistoricalEventsSha256: hash(eventBytes) };
    } else {
      const sequence = id === 'resolved-san-combat' ? 199 : 278;
      const events = roomEventV2Schema.array().parse(archive.filter(e => e.sequence <= sequence));
      expect(events.at(-1)?.sequence).toBe(sequence);
      const world = deriveRoomWorldStateV2(events);
      const actor = keeperActor(events);
      const last = events.at(-1)!;
      const prior = await existsJson(join(path, 'request.json'));
      const fresh = buildSoloKeeperTurnRequest({ module, sourceText, provider: 'codex', model: 'gpt-6.2-sol' },
        prior?.requestId ?? crypto.randomUUID(), { id: last.eventId, kind: 'event', eventId: last.eventId }, world, events);
      fresh.context.tableRole = { seatId: actor.seatId, displayName: actor.displayName, mode: 'multiplayer' };
      requestBytes = prior ? await readFile(join(path, 'request.json'), 'utf8') : JSON.stringify(fresh);
      expect(JSON.parse(requestBytes).context.trigger).toEqual(fresh.context.trigger);
      expect(JSON.parse(requestBytes).context.world.lastSequence).toBe(sequence);
      expect(JSON.parse(requestBytes).context.tableRole).toEqual(fresh.context.tableRole);
      eventBytes = JSON.stringify(events);
      provenance = { canonicalSource: archivePath, cutoffSequence: sequence,
        builder: 'apps/desktop/src/ai/solo-keeper-engine.ts:buildSoloKeeperTurnRequest',
        builderSha256: hash(await readFile(join(root, 'apps/desktop/src/ai/solo-keeper-engine.ts'))),
        noFutureEventsIncluded: true };
    }
    const events = roomEventV2Schema.array().parse(JSON.parse(eventBytes));
    const request = JSON.parse(requestBytes);
    expect(request.context.world.lastSequence).toBe(events.at(-1)!.sequence);
    expect(request.context.trigger.eventId).toBe(events.at(-1)!.eventId);
    expect(request.context.recentPublicEvents.every((e: any) => e.sequence <= events.at(-1)!.sequence)).toBe(true);
    const meta = { case: id, lastSequence: events.at(-1)!.sequence, lastEventId: events.at(-1)!.eventId,
      requestBytes: Buffer.byteLength(requestBytes), eventCount: events.length,
      hashes: { requestSha256: hash(requestBytes), historicalEventsSha256: hash(eventBytes),
        prefixSha256: hash(JSON.stringify(events)), moduleSha256: hash(JSON.stringify(module)), sourceSha256: hash(sourceText) },
      provenance, hiddenEvaluationMaterialInRequest: false };
    const existingMeta = await existsJson(join(path, 'meta.json'));
    if (existingMeta) { expect(meta.hashes).toEqual(existingMeta.hashes); meta.provenance = existingMeta.provenance; }
    await writeFile(join(path, 'request.json'), requestBytes);
    await writeFile(join(path, 'historical-events.json'), eventBytes);
    await writeJson(join(path, 'meta.json'), meta);
    manifests.push(meta); fixtures.push({ id, request, events, meta });
  }
  await writeJson(join(privateRoot, 'fixtures-manifest.json'), { actualModelCalls: 0, cases: manifests });
  console.info(JSON.stringify({ fixturesPrepared: manifests.map(m => ({ case: m.case, sequence: m.lastSequence, hashes: m.hashes })), actualModelCalls: 0 }));
  const armEnv = process.env.COC_RADICAL_ARM_DIR;
  if (!armEnv) return;
  const arm = resolve(root, armEnv);
  const filter = process.env.COC_RADICAL_CASES?.split(',').map(s => s.trim());
  const reports: any[] = [];
  for (const fixture of fixtures.filter(f => !filter || filter.includes(f.id))) {
    const path = join(arm, fixture.id);
    await mkdir(path, { recursive: true });
    const raw = await existsJson(join(path, 'result.json'));
    const report = raw === undefined ? { case: fixture.id, structuralValidation: { status: 'not_run' } }
      : await validate(raw, fixture, module, sourceText, path);
    if (raw === undefined) await writeJson(join(path, 'validation.json'), report);
    reports.push(report);
  }
  await writeJson(join(arm, 'validation-summary.json'), { actualModelCalls: 0, armDirectory: arm, cases: reports });
  console.info(JSON.stringify({ arm, results: reports.map(r => ({ case: r.case, structuralValidation: r.structuralValidation, privacyProjection: r.privacyProjection })), actualModelCalls: 0 }));
});
