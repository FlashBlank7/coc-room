import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { it, expect } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { deriveRoomWorldStateV2, deriveRoomWorldStateFromViewsV2, projectRoomEventFromWorldV2, modulePackageSchema, roomEventV2Schema } from '@coc-room/protocol';
// Aliases select a frozen tracked implementation, not rewritten test doubles.
import { buildSoloKeeperTurnRequest, planSoloKeeperActions } from '@study-engine';
import { soloKeeperTurnOutputSchema } from '@study-contract';
import { draftSoloKeeperTurn } from '@study-provider';
import { buildTableInvestigatorContext } from '@study-investigator';

const root = resolve(import.meta.dirname, '../..');
const out = join(root, '.tmp/keeper-cost-study');
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const read = async (p: string) => JSON.parse(await readFile(join(root, p), 'utf8'));
const lines = async (p: string) => (await readFile(join(root, p), 'utf8')).trim().split(/\r?\n/).map(v => JSON.parse(v));
const clean = (v: any): any => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([,v]) => v !== null).map(([k,v]) => [k, clean(v)])) : v;

async function validateAndInspect(turn: any, module: any, world: any, actor: any, events: any[], sourceText: string, sample: string, path: string) {
  const actions = await planSoloKeeperActions(turn, module, world, actor, { events, sourceText });
  const info: any = { passed: true, plannedActions: actions.length };
  if (sample !== 'departure-revival' && actions.every((a: any) => !a.roll && a.proposal)) {
    const staged = actions.map((action: any, index: number) => roomEventV2Schema.parse({ ...action.proposal,
      protocolVersion: 2, roomId: world.roomId, eventId: crypto.randomUUID(), sequence: world.lastSequence + index + 1,
      sender: actor, occurredAt: new Date().toISOString(), causedByCommandId: action.commandId }));
    const all = [...events, ...staged];
    const after = deriveRoomWorldStateV2(all);
    const pins: any[] = [];
    for (const seat of [...after.tableSeats.values()].filter((s: any) => s.occupantKind === 'ai' && s.gameRole === 'investigator')) {
      const originalActor = events.find(e => e.sender.seatId === seat.occupantSeatId)?.sender;
      if (!originalActor) throw new Error('Historical AI seat sender missing');
      const member = { ...originalActor, gameRole: 'investigator' as const };
      const views = all.map(e => projectRoomEventFromWorldV2(after, e, member));
      const projected = deriveRoomWorldStateFromViewsV2(views);
      const visible = views.flatMap(v => v.view === 'full' ? [v.event] : []);
      const character = projected.latestCharacters.get(seat.characterId)!;
      const pin = buildTableInvestigatorContext(projected, visible, member, character);
      pins.push({ seatId: seat.occupantSeatId, context: pin });
    }
    await writeFile(join(path, 'private-projected-investigator-inputs.json'), JSON.stringify(pins));
    info.privacyProjection = { aiSeats: pins.length, witnessDetailAbsent: pins.every(pin => !/(?:不是|非|不是英|并非|並非)英[语語文]|唱[歌声聲]/u.test(JSON.stringify(pin.context))) };
  }
  return info;
}

it('builds exact historical inputs and validates returned real turns using selected production planner', async () => {
  const variant = process.env.COC_COST_VARIANT || 'new';
  await mkdir(join(out, variant), { recursive: true });
  const archive = unzipSync(await readFile(join(root, 'local-modules/死去的房客-跑团辅助-待核对.cocmod')));
  const module = modulePackageSchema.parse(JSON.parse(strFromU8(archive['module.json']!)));
  const sourceText = await readFile(join(root, '.tmp/keeper-real-20261128/source.txt'), 'utf8');
  const prefix = (await lines('.tmp/coop-field/live-20261128-three/authority-events.jsonl')).filter(e => e.sequence <= 58);
  const extra = await read('.tmp/ai-knowledge-study/room/2026-11-28T14-24-23-088Z/events.json');
  const merged = [...prefix, ...extra];
  // Locate the exact saved own-speaker lines by content; never fabricate events.
  const split = extra.find((e: any) => e.type === 'chat.message' && e.payload.message.startsWith('我留在马德拉太太'));
  const reunion = extra.find((e: any) => e.type === 'chat.message' && e.payload.message.startsWith('我起身道谢，自己回到'));
  expect(split).toBeDefined(); expect(reunion).toBeDefined();
  const depart = (await lines('qa/keeper-real-module-20261128/runs/31f88e75-727f-4b4c-8527-d9fcc7e82a85/events.jsonl')).filter(e => e.sequence <= 130);
  const cases = [
    { id: 'split-interview', events: merged.filter((e: any) => e.sequence <= split.sequence) },
    { id: 'partial-reunion', events: merged.filter((e: any) => e.sequence <= reunion.sequence) },
    { id: 'departure-revival', events: depart },
  ];
  for (const sample of cases) {
    const events = roomEventV2Schema.array().parse(sample.events);
    const last = events.at(-1)!;
    const world = deriveRoomWorldStateV2(events);
    const actor = events.find(e => e.sender.gameRole === 'keeper' && e.sender.seatId.startsWith('ai:'))!.sender;
    let req = buildSoloKeeperTurnRequest({ module, sourceText, provider: 'codex', model: 'gpt-6.2-sol' },
      crypto.randomUUID(), { id: last.eventId, kind: 'event', eventId: last.eventId }, world, events);
    req.context.tableRole = { seatId: actor.seatId, displayName: actor.displayName, mode: 'multiplayer' };
    const path = join(out, variant, sample.id);
    await mkdir(path, { recursive: true });
    try { req = JSON.parse(await readFile(join(path, 'request.json'), 'utf8')); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    let wire: any;
    await draftSoloKeeperTurn(req, new AbortController().signal, { native: false, runWeb: async (_route: string, payload: any) => {
      wire = payload;
      throw new Error('Capture only: no model called while preparing frozen paired inputs');
    } }).catch(() => undefined);
    expect(wire).toBeDefined();
    await writeFile(join(path, 'request.json'), JSON.stringify(req));
    await writeFile(join(path, 'wire.json'), JSON.stringify(wire));
    await writeFile(join(path, 'historical-events.json'), JSON.stringify(events));
    const meta: any = { sample: sample.id, variant, lastSequence: last.sequence, lastEventId: last.eventId,
      worldSharedTable: world.sharedTable, investigatorSeatCount: [...world.tableSeats.values()].filter((s: any) => s.gameRole === 'investigator').length,
      prefixSha256: hash(JSON.stringify(events)), moduleSha256: hash(JSON.stringify(module)), sourceSha256: hash(sourceText),
      contextBytes: Buffer.byteLength(JSON.stringify(req.context)), wireContextBytes: Buffer.byteLength(wire.context), wireContextSha256: hash(wire.context), fieldsBytes: Object.fromEntries(Object.entries(req.context).map(([k,v]) => [k, Buffer.byteLength(JSON.stringify(v))])) };
    if (variant === 'revised' || variant === 'scoped') {
      const original = JSON.parse(await readFile(join(out, 'old', sample.id, 'request.json'), 'utf8'));
      meta.derivedContextDifferences = [...new Set([...Object.keys(original.context), ...Object.keys(req.context)])].flatMap(key =>
        JSON.stringify(original.context[key]) === JSON.stringify(req.context[key]) ? [] : [{ field: key,
          oldSha256: hash(JSON.stringify(original.context[key]) ?? ''), revisedSha256: hash(JSON.stringify(req.context[key]) ?? ''),
          oldBytes: Buffer.byteLength(JSON.stringify(original.context[key]) ?? ''), revisedBytes: Buffer.byteLength(JSON.stringify(req.context[key]) ?? '') }]);
      expect(req.context.trigger).toEqual(original.context.trigger);
      expect(req.context.tableRole).toEqual(original.context.tableRole);
    }
    try {
      const raw = JSON.parse(await readFile(join(path, 'result.json'), 'utf8'));
      if (raw.turn) {
        const turn = soloKeeperTurnOutputSchema.parse(clean(raw.turn));
        try {
          meta.structuralValidation = await validateAndInspect(turn, module, world, actor, events, sourceText, sample.id, path);
        } catch (error) {
          meta.structuralValidation = { passed: false, error: String(error) };
          const correctionPath = join(path, 'correction');
          await mkdir(correctionPath, { recursive: true });
          let correctionRequest: any = { ...req, requestId: crypto.randomUUID(), context: { ...req.context,
            correction: { reason: (error instanceof Error ? error.message : String(error)).slice(0, 2000), previousOutput: turn } } };
          try { correctionRequest = JSON.parse(await readFile(join(correctionPath, 'request.json'), 'utf8')); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
          let correctionWire: any;
          await draftSoloKeeperTurn(correctionRequest, new AbortController().signal, { native: false, runWeb: async (_route: string, payload: any) => {
            correctionWire = payload; throw new Error('Capture only');
          } }).catch(() => undefined);
          expect(correctionWire).toBeDefined();
          await writeFile(join(correctionPath, 'request.json'), JSON.stringify(correctionRequest));
          await writeFile(join(correctionPath, 'wire.json'), JSON.stringify(correctionWire));
          try {
            const corrected = JSON.parse(await readFile(join(correctionPath, 'result.json'), 'utf8'));
            if (!corrected.turn) meta.correctionStructuralValidation = { passed: false, error: corrected.error };
            else try {
              meta.correctionStructuralValidation = await validateAndInspect(soloKeeperTurnOutputSchema.parse(clean(corrected.turn)), module, world, actor, events, sourceText, sample.id, correctionPath);
            } catch (error) { meta.correctionStructuralValidation = { passed: false, error: String(error) }; }
          } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        }
      } else {
        meta.structuralValidation = { passed: false, error: raw.error, stage: 'provider' };
        // A provider rejection never returned a turn to TableAiEngine. Its
        // ordinary Continue path retries fresh, without invented previousOutput.
        const correctionPath = join(path, 'correction');
        await mkdir(correctionPath, { recursive: true });
        let retry = { ...req, requestId: crypto.randomUUID() };
        try { retry = JSON.parse(await readFile(join(correctionPath, 'request.json'), 'utf8')); } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
        let retryWire: any;
        await draftSoloKeeperTurn(retry, new AbortController().signal, { native: false, runWeb: async (_route: string, payload: any) => {
          retryWire = payload; throw new Error('Capture only');
        } }).catch(() => undefined);
        await writeFile(join(correctionPath, 'request.json'), JSON.stringify(retry));
        await writeFile(join(correctionPath, 'wire.json'), JSON.stringify(retryWire));
        meta.retryKind = 'ordinary-continue-after-provider-rejection-without-correction';
        try {
          const retried = JSON.parse(await readFile(join(correctionPath, 'result.json'), 'utf8'));
          if (!retried.turn) meta.correctionStructuralValidation = { passed: false, error: retried.error, stage: 'provider' };
          else try {
            meta.correctionStructuralValidation = await validateAndInspect(soloKeeperTurnOutputSchema.parse(clean(retried.turn)), module, world, actor, events, sourceText, sample.id, correctionPath);
          } catch (error) { meta.correctionStructuralValidation = { passed: false, error: String(error) }; }
        } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
      }
    } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    await writeFile(join(path, 'input-metadata.json'), JSON.stringify(meta, null, 2));
    console.info(JSON.stringify(meta));
  }
});
