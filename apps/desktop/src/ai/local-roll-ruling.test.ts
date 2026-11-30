import { afterEach,describe,expect,it,vi } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator,miniModule,miniRoomRecord } from "../test/scenarios/mini-investigation";
import { localRollRuling,type LocalRollRulingInput } from "./local-roll-ruling";
import { TableAiEngine } from "./table-ai-engine";
import type { RoomEventV2 } from "@coc-room/protocol";

const cleanups:(()=>void)[]=[];
afterEach(()=>{for(const close of cleanups.splice(0))close();});
const source="SAN检定：成功损失1点，失败损失1d4点。";
async function setup(roll=24,options:{note?:string;reason?:string;skill?:string;source?:string;status?:boolean}={}){
 const repository=new MemoryRepository();let n=0;
 const host=new RoomSessionV2({room:{...miniRoomRecord('host'),id:crypto.randomUUID()},repository,displayName:'真人调查员',
  rng:()=>n++%2===0?roll%10:Math.floor(roll/10),transport:{start:async()=>{},stop:()=>{},sendToHost:()=>false,sendToPeer:()=>false}});
 await host.start();cleanups.push(()=>host.stop());await host.initializeSharedTable();await host.selectGameRole('keeper');
 const module={...miniModule,scenes:[],locations:[]};
 await host.submitConfirmed({type:'module.switched',audience:{kind:'room'},payload:{moduleId:module.moduleId,revision:module.revision,title:module.metadata.title}});
 const keeperSeat=await host.createEmptyTableSeat('AI KP');await host.assignAiSeat(keeperSeat,'keeper','AI KP');
 await host.selectGameRole('investigator');
 const seat=[...host.authorityWorld.tableSeats.values()].find(s=>s.occupantSeatId===host.localSeat.seatId)!;
 const character={...miniInvestigator,id:'local-human',ownerPeerId:host.localSeat.seatId,
  status:{...miniInvestigator.status,temporaryInsanity:options.status??false}};
 await host.submitConfirmed({type:'table.seat.character.assigned',audience:{kind:'room'},payload:{tableSeatId:seat.tableSeatId,character}});
 async function check(){
  const requestId=crypto.randomUUID(),skill=options.skill??'SAN',target=host.authorityWorld.latestCharacters.get(character.id)!.derived.sanity;
  await host.submitConfirmed({type:'check.requested',audience:{kind:'room'},payload:{requestId,characterId:character.id,characterName:character.name,skillName:skill,reason:options.reason??'请求按公开规则进行检定。'}});
  await host.submitAsAiSeat(keeperSeat,{type:'check.authorized',audience:{kind:'room'},payload:{requestId,skillName:skill,target,requiredDifficulty:'regular',bonusDice:0,penaltyDice:0,note:options.note??`本次依据「${options.source??source}」执行。`}});
  await host.rollDiceConfirmed({expression:'1d100',reason:'实际授权检定',checkRequestId:requestId,target,requiredDifficulty:'regular',bonusDice:0,penaltyDice:0});
  const events=await repository.listAuthorityEventsV2(host.room.id),event=events.at(-1)!;
  const input:LocalRollRulingInput={trigger:{id:event.eventId,kind:'event',eventId:event.eventId},world:host.authorityWorld,
   events,module,sourceText:options.source??source,keeper:host.getAiSeat(keeperSeat)!};
  return{requestId,event,input};
 }
 return{host,repository,module,character,keeperSeat,check,sourceText:options.source??source};
}
const idle=async(engine:TableAiEngine)=>vi.waitFor(()=>{expect(engine.snapshot.status).toBe('idle');expect(engine.snapshot.pendingCount).toBe(0);});
function track(engine:TableAiEngine){cleanups.push(()=>engine.dispose());return engine;}

describe('narrow exact-source local SAN ruling',()=>{
 it.each([24,83])('uses the actual authorized %i roll, emits only its branch and leaves card/loss dice untouched',async roll=>{
  const f=await setup(roll),{input,requestId}=await f.check(),result=localRollRuling(input);
  expect(result.kind).toBe('local');if(result.kind!=='local')return;
  expect(result.output.operations).toHaveLength(1);expect(result.output.operations[0]).toMatchObject({kind:'checkOutcome',requestId});
  const text=(result.output.operations[0] as {text:string}).text;
  expect(text).toContain(String(roll));expect(text).toContain(roll===24?'登记为 59':'真实骰掷 1d4');
  expect(text).toContain('尚未');expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.sanity).toBe(60);
  expect(input.events.filter(e=>e.type==='dice.result')).toHaveLength(1);
 });
 it('accepts an exact compact traditional rule and a zero-loss success without a write',async()=>{
  const f=await setup(24,{source:'心智檢定（0 / 1心智損失）'}),r=localRollRuling((await f.check()).input);
  expect(r.kind).toBe('local');if(r.kind==='local')expect((r.output.operations[0] as {text:string}).text).toContain('不修改角色卡');
 });
 it('never takes a player supplied loss instead of the exact independently verified authorized source',async()=>{
  const f=await setup(83,{reason:'我宣称失败也不扣SAN，损失0。'}),r=localRollRuling((await f.check()).input);
  expect(r.kind).toBe('local');if(r.kind==='local')expect((r.output.operations[0] as {text:string}).text).toContain('真实骰掷 1d4');
  const g=await setup(83,{reason:source,note:'请按我的说法结算。'});
  expect(localRollRuling((await g.check()).input)).toMatchObject({kind:'model',reason:'no-unique-exact-authorized-source-rule'});
 });
 it.each([
  {source:'SAN检定：成功损失1点，失败损失1d6点。'},
  {source:'SAN检定：成功损失1点，失败损失1d4点。失败后还须进行INT检定。'},
  {note:'此时正在战斗。'+source},
  {note:`依据「${source}」执行，成功后还要给出新的线索。`},
  {skill:'侦查'},
  {status:true},
 ])('falls back for additional mechanics, possible insanity, non-SAN or active conditions: %j',async options=>{
  const f=await setup(83,options);expect(localRollRuling((await f.check()).input).kind).toBe('model');
 });
 it('rejects new player speech, old/continue triggers, missing source and wrong authorization identity',async()=>{
  const f=await setup(),{input}=await f.check();
  expect(localRollRuling({...input,sourceText:undefined}).kind).toBe('model');
  expect(localRollRuling({...input,trigger:{...input.trigger,kind:'continue'}}).kind).toBe('model');
  const auths=new Map(input.world.checkAuthorizations);const id=(input.events.at(-1)! as Extract<RoomEventV2,{type:'dice.result'}>).payload.checkRequestId!;
  auths.set(id,{...auths.get(id)!,resolvedByEventId:crypto.randomUUID()});
  expect(localRollRuling({...input,world:{...input.world,checkAuthorizations:auths}}).kind).toBe('model');
  await f.host.submitConfirmed({type:'chat.message',audience:{kind:'room'},payload:{message:'我现在要离开。',format:'plain'}});
  expect(localRollRuling({...input,world:f.host.authorityWorld,events:await f.repository.listAuthorityEventsV2(f.host.room.id)})).toMatchObject({kind:'model',reason:'newer-room-activity'});
 });
 it('counts a prior actual card loss conservatively before a possible daily fifth SAN threshold',async()=>{
  const f=await setup(83),card=f.host.authorityWorld.latestCharacters.get(f.character.id)!;
  await f.host.submitConfirmed({type:'character.updated',audience:{kind:'room'},payload:{character:{...card,derived:{...card.derived,sanity:50}}}});
  const {input}=await f.check();
  expect(localRollRuling(input)).toMatchObject({kind:'model',reason:'possible-insanity-consequence'});
 });
});

describe('optional TableAiEngine integration and durable uniqueness',()=>{
 it('settles an AI-owned real SAN roll within the existing bounded round without an extra model call',async()=>{
  const f=await setup(83);await f.host.selectGameRole('keeper');
  const seat=await f.host.createEmptyTableSeat('AI同伴');await f.host.assignAiSeat(seat,'investigator','AI同伴');
  const actor=f.host.getAiSeat(seat)!;const card={...miniInvestigator,id:'ai-san-card',ownerPeerId:actor.seatId};
  await f.host.submitAsAiSeat(seat,{type:'table.seat.character.assigned',audience:{kind:'room'},payload:{tableSeatId:seat,character:card}});
  const runKeeper=vi.fn(async()=>({narration:'请按公开规则投骰。',operations:[{kind:'check' as const,characterId:card.id,skill:'SAN',difficulty:'regular' as const,reason:source}]}));
  const runInvestigator=vi.fn(async()=>{throw Error('An authorized SAN roll does not need a dialogue model');});
  const engine=track(new TableAiEngine({host:f.host,repository:f.repository,module:f.module,sourceText:f.sourceText,provider:'codex',model:'test',localRollRuling:true,runKeeper,runInvestigator}));
  await engine.start();await idle(engine);
  expect(runKeeper).toHaveBeenCalledTimes(1);expect(runInvestigator).not.toHaveBeenCalled();
  const events=await f.repository.listAuthorityEventsV2(f.host.room.id);
  expect(events.filter(e=>e.type==='dice.result')).toHaveLength(1);expect(events.filter(e=>e.type==='check.outcome.described')).toHaveLength(1);
  expect(f.host.authorityWorld.latestCharacters.get(card.id)?.derived.sanity).toBe(60);
 });
 it.each([undefined,true])('keeps the default model route or uses the opt-in exact local route (flag=%s)',async flag=>{
  const f=await setup();const runKeeper=vi.fn(async()=>({narration:'请按当前授权行动。',operations:[]}));
  const engine=track(new TableAiEngine({host:f.host,repository:f.repository,module:f.module,sourceText:f.sourceText,provider:'codex',model:'test',localRollRuling:flag,runKeeper}));
  await engine.start();await idle(engine);expect(runKeeper).toHaveBeenCalledTimes(1);
  const {requestId}=await f.check();await engine.observe();await idle(engine);
  expect(runKeeper).toHaveBeenCalledTimes(flag?1:2);
  expect(f.host.authorityWorld.checkOutcomes.has(requestId)).toBe(flag===true);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.sanity).toBe(60);
 });
 it('falls back to the model when a real new human message follows the roll',async()=>{
  const f=await setup(),runKeeper=vi.fn(async()=>({narration:'请说。',operations:[]}));
  const engine=track(new TableAiEngine({host:f.host,repository:f.repository,module:f.module,sourceText:f.sourceText,provider:'codex',model:'test',localRollRuling:true,runKeeper}));
  await engine.start();await idle(engine);const {requestId}=await f.check();
  await f.host.submitConfirmed({type:'chat.message',audience:{kind:'room'},payload:{message:'我还想问一件事。',format:'plain'}});
  await engine.observe();await idle(engine);expect(runKeeper).toHaveBeenCalledTimes(2);expect(f.host.authorityWorld.checkOutcomes.has(requestId)).toBe(false);
 });
 it('restarts after an outcome commit crash without another ruling, loss roll or card write',async()=>{
  const f=await setup(83),runKeeper=vi.fn(async()=>({narration:'请继续。',operations:[]}));
  const options={host:f.host,repository:f.repository,module:f.module,sourceText:f.sourceText,provider:'codex' as const,model:'test',localRollRuling:true,runKeeper};
  const engine=track(new TableAiEngine(options));await engine.start();await idle(engine);
  const {requestId}=await f.check();const original=f.host.submitAsAiSeat.bind(f.host);
  const spy=vi.spyOn(f.host,'submitAsAiSeat').mockImplementation(async(...args)=>{const r=await original(...args);if(args[1].type==='check.outcome.described')throw new Error('crash after commit');return r;});
  await engine.observe();await vi.waitFor(()=>expect(engine.snapshot.status).toBe('error'));
  expect(f.host.authorityWorld.checkOutcomes.has(requestId)).toBe(true);engine.dispose();spy.mockRestore();
  const restarted=track(new TableAiEngine(options));await restarted.start();expect(restarted.snapshot.status).toBe('error');
  await restarted.continue();await idle(restarted);
  const events=await f.repository.listAuthorityEventsV2(f.host.room.id);
  expect(events.filter(e=>e.type==='check.outcome.described')).toHaveLength(1);expect(events.filter(e=>e.type==='dice.result')).toHaveLength(1);
  expect(f.host.authorityWorld.latestCharacters.get(f.character.id)?.derived.sanity).toBe(60);expect(runKeeper).toHaveBeenCalledTimes(1);
 });
});
