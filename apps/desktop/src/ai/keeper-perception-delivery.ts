import {isAudienceSubsetV2,isSameAudienceV2,reduceRoomWorldStateV2,roomEventV2Schema,type AudienceV2,type ModulePackageV1,type RoomEventProposalV2,type RoomEventV2,type RoomWorldStateV2,type SeatV2} from '@coc-room/protocol';
import {planSoloKeeperActions} from './solo-keeper-engine';
import type {SoloKeeperOperation,SoloKeeperTurnOutput} from './solo-keeper-contract';
import type {KeeperDicePayload,KeeperRewardWrite} from './keeper-settlement';

export interface PerceptionEvidence {
  tableSeatId:string;
  /** Exact full own statement. A request authorizes a private reply without
   * ratifying the requested movement. Activity requires Keeper confirmation. */
  own:{eventId:string;quote:string};
  keeper?:{eventId:string;quote:string};
  anchor?:string;
}
export interface KeeperPerceptionScope {
  id:string;
  mode:'private-reply'|'confirmed-activity';
  tableSeatIds:string[];
  evidence:PerceptionEvidence[];
  /** Human-readable explanation; it is not a new room fact or movement. */
  rationale:string;
}
export interface KeeperPerceptionPlan {
  roomId:string;keeperSeatId:string;keeperAssignmentId:string;afterSequence:number;
  authorityPrefixSha256:string;turnSha256:string;
  scopes:KeeperPerceptionScope[];
  /** A complete, disjoint partition of every source text/reason. No words are
   * redacted or added. Distinct complete passages may have distinct audiences. */
  segments:{operationIndex:number;scopeId:string;start:number;end:number}[];
  unresolvedEventIds:string[];
}
export interface KeeperPerceptionDelivery {
 actions:{commandId:ReturnType<Crypto['randomUUID']>;proposal:RoomEventProposalV2;roll?:KeeperDicePayload;rewardWrite?:KeeperRewardWrite}[];
 audit:{enabled:boolean;plan?:KeeperPerceptionPlan;bindings?:{commandId:string;scopeId:string}[];sourceOperations?:number;deliveredSegments?:number;formalPositionsChanged?:boolean};
}
export async function keeperPerceptionSha256(value:unknown):Promise<string>{
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
 return [...new Uint8Array(bytes)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
function currentAuthorityPrefix(world:RoomWorldStateV2,events:readonly RoomEventV2[]):boolean{
 return events.length===world.lastSequence&&events.every((e,i)=>e.sequence===i+1&&e.roomId===world.roomId);
}
function currentKeeper(world:RoomWorldStateV2,actor:SeatV2):boolean{
 return [...world.tableSeats.values()].some(s=>s.occupantKind==='ai'&&s.gameRole==='keeper'&&s.occupantSeatId===actor.seatId&&s.aiAssignmentId===actor.extensions.tableAiAssignmentId);
}
/** Generic request construction for an explicit automatic resolver. No desired
 * listeners, scene-specific names, fixture IDs, or inferred moves are supplied. */
export async function buildKeeperPerceptionRoutingInput(world:RoomWorldStateV2,actor:SeatV2,events:readonly RoomEventV2[],turn:SoloKeeperTurnOutput){
 if(!currentAuthorityPrefix(world,events)||!currentKeeper(world,actor))throw Error('Perception routing requires the complete current authority prefix and current Keeper assignment');
 return {roomId:world.roomId,keeperSeatId:actor.seatId,keeperAssignmentId:actor.extensions.tableAiAssignmentId,afterSequence:world.lastSequence,
  authorityPrefixSha256:await keeperPerceptionSha256(events),turnSha256:await keeperPerceptionSha256(turn),events,turn,
  seats:[...world.tableSeats.values()].filter(s=>s.gameRole==='investigator'&&s.occupantSeatId&&s.characterId).map(s=>({tableSeatId:s.tableSeatId,seatId:s.occupantSeatId,assignmentId:s.aiAssignmentId??null,characterId:s.characterId,name:world.latestCharacters.get(s.characterId!)!.name,formalLocation:world.tableStory.viewpoint.locationsBySeat.get(s.occupantSeatId!)??'同桌'}))};
}
const permitted=new Set(['observe','npc','check','checkOutcome','closeCheck','revealClue','showScene','fact']);
const privateSpeech=/(?:私下|私聊|私语|私語|低声|低聲|小声|小聲|悄声|悄聲|单独|單獨|\bwhisper\b|\bprivately\b)/iu;
const publicOrNegated=/(?:不|不必|不用|不要|并非|並非|不想).{0,4}(?:私下|私聊|低声|低聲|小声|小聲|悄声|悄聲)|(?:公开|公開|当众|當眾)|(?:转告|轉告|转述|轉述)|(?:告诉|告訴).{0,8}(?:大家|所有人|同伴)/u;
export function keeperPerceptionRoutingNeed(world:RoomWorldStateV2,events:readonly RoomEventV2[],turn:SoloKeeperTurnOutput):{required:boolean;reason:string;evidenceEventIds:string[]}{
 const seats=[...world.tableSeats.values()].filter(s=>s.gameRole==='investigator'&&s.occupantSeatId&&s.characterId);
 if(seats.length<2)return {required:false,reason:'single-investigator',evidenceEventIds:[]};
 const local=turn.operations.filter(op=>op.kind!=='viewpoint');
 if(!turn.narration&&local.length&&local.every(op=>'heardBy'in op&&op.heardBy?.length))return {required:false,reason:'existing-explicit-hearing-scope',evidenceEventIds:[]};
 const speech=events.filter((e):e is Extract<RoomEventV2,{type:'chat.message'}>=>e.type==='chat.message'&&!e.payload.persona),keepers=speech.filter(e=>e.sender.gameRole==='keeper');
 const lastKeeper=keepers.at(-1)?.sequence??0;
 const privateRequest=speech.filter(e=>e.sequence>lastKeeper&&e.sender.gameRole==='investigator'&&privateSpeech.test(e.payload.message)&&!publicOrNegated.test(e.payload.message));
 if(privateRequest.length)return {required:true,reason:'new-explicit-private-request',evidenceEventIds:privateRequest.map(e=>e.eventId)};
 const text=[turn.narration,...local.map(op=>op.kind==='check'?op.reason:'text'in op?op.text:'')].join('\n');
 const names=seats.map(s=>world.latestCharacters.get(s.characterId!)!.name),mentioned=names.filter(n=>text.includes(n));
 if(/(?:只|仅|僅)(?:对|對|向|让|讓|给|給)[^。！？\n]{0,16}/u.test(text)&&mentioned.length)return {required:true,reason:'explicit-restricted-description',evidenceEventIds:[]};
 if(mentioned.length>1&&/(?:没有|沒有|未|没|沒)[^。！？\n]{0,6}亲眼|(?:看不见|看不見)/u.test(text))return {required:true,reason:'explicit-different-visual-access',evidenceEventIds:[]};
 const headings=new Set<string>(),basis:string[]=[];
 for(const e of keepers.slice(-14)){
  const matches=[...e.payload.message.matchAll(/(?:^|\n\s*\n)([一二三四五六七八九十\d]+楼|[^，。！？\n]{1,30}(?:屋里|房里|走廊|门口|门外|大厅|街口|地下室))[，,:：]/gu)];
  for(const m of matches){headings.add(m[1]!);basis.push(e.eventId);}
 }
 const locations=new Set(seats.map(s=>world.tableStory.viewpoint.locationsBySeat.get(s.occupantSeatId!)??'同桌'));
 if(locations.size===1&&headings.size>1&&mentioned.length>1)return {required:true,reason:'confirmed-stage-headings-conflict-with-one-formal-location',evidenceEventIds:[...new Set(basis)]};
 return {required:false,reason:'ordinary-public-or-existing-formal-scope',evidenceEventIds:[]};
}
function scoped(proposal:RoomEventProposalV2,audience:AudienceV2):RoomEventProposalV2{
 // These are ordinary existing account audiences. Formal table positions and
 // the historical event-time witness index are not rewritten by this adapter.
 if('heardBy'in proposal&&proposal.heardBy)throw Error('Existing hearing scope must not be overridden');
 if(proposal.type==='entity.upserted')return {...proposal,audience,payload:{...proposal.payload,entity:{...proposal.payload.entity,audience}}};
 if(proposal.type==='artifact.upserted')return {...proposal,audience,payload:{...proposal.payload,artifact:{...proposal.payload.artifact,audience}}};
 return {...proposal,audience};
}

function outcomeDelivery(proposal:Extract<RoomEventProposalV2,{type:'check.outcome.described'}>,audience:AudienceV2,
 world:RoomWorldStateV2,events:Map<string,RoomEventV2>):{receipt:RoomEventProposalV2;description?:RoomEventProposalV2}{
 const {requestId,text}=proposal.payload;
 const request=world.checkRequests.get(requestId);
 if(!request||!isAudienceSubsetV2(audience,request.audience))throw Error('Outcome recipients exceed the original check audience');
 if(isSameAudienceV2(audience,request.audience))return {receipt:scoped(proposal,request.audience)};
 const rollId=world.checkAuthorizations.get(requestId)?.resolvedByEventId;
 const roll=rollId&&events.get(rollId);
 if(!roll||roll.type!=='dice.result'||roll.payload.checkRequestId!==requestId||!isAudienceSubsetV2(request.audience,roll.audience)){
  throw Error('Scoped outcome requires a confirmed roll visible to the original check audience');
 }
 // The request's audience can already see the referenced die. The Keeper's
 // description travels separately, only to the reviewed recipients.
 const receipt:RoomEventProposalV2={type:'check.outcome.described',audience:request.audience,adjudicationId:proposal.adjudicationId,
  payload:{requestId,text:`本次检定已按既有掷骰记录（事件 #${roll.sequence}）结算。`}};
 const description=scoped({...proposal,type:'chat.message',payload:{format:'plain',message:text}},audience);
 return {receipt,description};
}
/** Opt-in adapter for one explicitly reviewed semantic scope plan. It validates
 * source attribution and lossless partitioning; it does not infer geography or
 * validate the meaning of an arbitrary pair of natural-language quotations.
 * The caller must review that semantic pairing before enabling this request. */
export async function planKeeperPerceptionDelivery(input:{enabled?:boolean;plan?:KeeperPerceptionPlan;turn:SoloKeeperTurnOutput;module:ModulePackageV1;world:RoomWorldStateV2;actor:SeatV2;events:readonly RoomEventV2[];sourceText?:string}):Promise<KeeperPerceptionDelivery>{
 const {turn,module,world,actor,events,sourceText}=input;
 if(!input.enabled)return {actions:await planSoloKeeperActions(turn,module,world,actor,{events,sourceText}),audit:{enabled:false}};
 const plan=input.plan;
 if(!plan||!currentAuthorityPrefix(world,events)||!currentKeeper(world,actor)||plan.roomId!==world.roomId||plan.keeperSeatId!==actor.seatId||plan.keeperAssignmentId!==actor.extensions.tableAiAssignmentId
  ||plan.afterSequence!==world.lastSequence||plan.authorityPrefixSha256!==await keeperPerceptionSha256(events)||plan.turnSha256!==await keeperPerceptionSha256(turn))throw Error('Perception plan is missing, stale or belongs to another room/assignment/output');
 if(turn.narration||turn.operations.some(op=>!permitted.has(op.kind)))throw Error('Scoped delivery requires fully structured local narrative/check operations');
 const index=new Map(events.map(e=>[e.eventId,e]));
 for(const id of plan.unresolvedEventIds)if(!index.has(id))throw Error('Unresolved intention must cite a real current-prefix event');
 const scopes=new Map<string,{scope:KeeperPerceptionScope;audience:AudienceV2}>();
 for(const s of plan.scopes){
  if(!s.id||scopes.has(s.id)||!s.tableSeatIds.length||new Set(s.tableSeatIds).size!==s.tableSeatIds.length||s.evidence.length!==s.tableSeatIds.length)throw Error('Each scope needs unique current recipients and one proof per recipient');
  const recipients:string[]=[];
  for(const tableSeatId of s.tableSeatIds){
   const seat=world.tableSeats.get(tableSeatId),proof=s.evidence.find(p=>p.tableSeatId===tableSeatId);
   if(!seat?.occupantSeatId||seat.gameRole!=='investigator'||!proof)throw Error('Scope recipient is no longer an investigator');
   const own=index.get(proof.own.eventId);
   if(own?.type!=='chat.message'||own.payload.persona||own.sender.seatId!==seat.occupantSeatId||own.sender.gameRole!=='investigator'||own.payload.message!==proof.own.quote
    ||seat.aiAssignmentId&&own.sender.extensions.tableAiAssignmentId!==seat.aiAssignmentId)throw Error('Own scope evidence is missing, edited, future, or from another assignment');
   if(s.mode==='private-reply'){
    if(s.tableSeatIds.length!==1||!privateSpeech.test(proof.own.quote)||publicOrNegated.test(proof.own.quote)
      ||events.some(e=>e.sequence>own.sequence&&e.type==='chat.message'&&e.sender.seatId===own.sender.seatId&&!e.payload.persona))throw Error('Private reply requires the actual sole questioner current own explicit private consent');
   }else{
    const confirmation=proof.keeper&&index.get(proof.keeper.eventId),name=seat.characterId?world.latestCharacters.get(seat.characterId)?.name:undefined;
    if(confirmation?.type!=='chat.message'||confirmation.payload.persona||confirmation.sender.gameRole!=='keeper'||confirmation.sequence<=own.sequence||confirmation.payload.message!==proof.keeper!.quote
     ||!name||!confirmation.payload.message.includes(name)||!proof.anchor||!own.payload.message.includes(proof.anchor)||!confirmation.payload.message.includes(proof.anchor))throw Error('Activity scope needs later real Keeper confirmation of the same own anchor');
   }
   recipients.push(seat.occupantSeatId);
  }
  scopes.set(s.id,{scope:s,audience:{kind:'seats',seatIds:recipients}});
 }
 const ordered:{operation:SoloKeeperOperation;scopeId:string;audience:AudienceV2}[]=[];
 for(const [i,operation]of turn.operations.entries()){
  const field=operation.kind==='check'?'reason':'text';
  if(!(field in operation)||typeof (operation as unknown as Record<string,unknown>)[field]!=='string')throw Error('Operation has no complete source passage');
  const text=(operation as unknown as Record<string,string>)[field]!,parts=plan.segments.filter(p=>p.operationIndex===i).sort((a,b)=>a.start-b.start);let end=0;
  for(const p of parts){
   const scope=scopes.get(p.scopeId);
   if(!scope||p.start!==end||!Number.isInteger(p.end)||p.end<=p.start||p.end>text.length)throw Error('Every original passage must be covered exactly once without redaction or duplication');
   if(!['observe','fact'].includes(operation.kind)&&(parts.length!==1||p.start!==0||p.end!==text.length))throw Error('Mechanical, clue, NPC and scene operations may only be delivered whole');
   if(operation.kind==='check'){
    const owner=[...world.tableSeats.values()].find(s=>s.characterId===operation.characterId);
    if(!owner||!scope.scope.tableSeatIds.includes(owner.tableSeatId))throw Error('A scoped check must reach its actual owner');
   }
   ordered.push({operation:{...operation,[field]:text.slice(p.start,p.end)} as SoloKeeperOperation,scopeId:p.scopeId,audience:scope.audience});end=p.end;
  }
  if(end!==text.length)throw Error('Scope plan omits an original passage');
 }
 if(plan.segments.some(p=>p.operationIndex<0||p.operationIndex>=turn.operations.length))throw Error('Scope plan refers to an unknown operation');
 const actions:Awaited<ReturnType<typeof planSoloKeeperActions>>=[],synthetic:RoomEventV2[]=[],bindings:{commandId:string;scopeId:string}[]=[];let current=world;
 function emit(commandId:ReturnType<Crypto['randomUUID']>,proposal:RoomEventProposalV2,scopeId?:string){
  const event=roomEventV2Schema.parse({...proposal,protocolVersion:2,roomId:world.roomId,eventId:commandId,causedByCommandId:commandId,sequence:current.lastSequence+1,sender:actor,occurredAt:'2026-11-29T00:00:00.000Z'});
  current=reduceRoomWorldStateV2(current,event);
  synthetic.push(event);actions.push({commandId,proposal});
  if(scopeId)bindings.push({commandId,scopeId});
 }
 for(const item of ordered){
  const chunk=await planSoloKeeperActions({narration:'',operations:[item.operation]},module,current,actor,{events:[...events,...synthetic],sourceText});
  for(const action of chunk){
   if(action.roll||action.rewardWrite)throw Error('Local dice/reward execution requires its independent existing owner path');
   if(action.proposal.type==='check.outcome.described'){
    const {receipt,description}=outcomeDelivery(action.proposal,item.audience,current,index);
    emit(action.commandId,receipt,description?undefined:item.scopeId);
    if(description)emit(crypto.randomUUID(),description,item.scopeId);
   }else emit(action.commandId,scoped(action.proposal,item.audience),item.scopeId);
  }
 }
 if(!actions.length)throw Error('Scoped delivery must deliver actual content');
 return {actions,audit:{enabled:true,plan,bindings,sourceOperations:turn.operations.length,deliveredSegments:ordered.length,formalPositionsChanged:false}};
}
