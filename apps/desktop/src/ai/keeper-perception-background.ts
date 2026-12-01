import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {RoomSessionV2} from '../network/RoomSessionV2';
import type {TableAiEngineOptions} from './table-ai-engine';
import {buildKeeperPerceptionRoutingInput,type KeeperPerceptionPlan} from './keeper-perception-delivery';

/** QA-only opt-in. The console is hidden, and the official app-server child
 * additionally uses CREATE_NO_WINDOW. No browser, keyboard or pointer APIs. */
export function backgroundPerceptionResolver(options:{root:string;privateDir:string;host:RoomSessionV2;python:string;maxRequests:number;
 record:(entry:Record<string,unknown>)=>Promise<unknown>}):NonNullable<TableAiEngineOptions['reviewedPerceptionPlan']>{
 if(!Number.isInteger(options.maxRequests)||options.maxRequests<1)throw Error('Explicit perception routing request limit must be a positive integer');
 const base=join(options.privateDir,'perception-routing');
 return async(request,output,events)=>{
  const tableSeatId=request.context.tableRole?.tableSeatId,actor=tableSeatId?options.host.getAiSeat(tableSeatId):undefined;
  if(!actor)throw Error('Perception resolver has no current Keeper assignment');
  await mkdir(base,{recursive:true});
  const prior=await readdir(base,{withFileTypes:true});if(prior.filter(e=>e.isDirectory()).length>=options.maxRequests)throw Error('Perception routing request limit reached; no automatic broadcast or extra retry');
  const folder=join(base,crypto.randomUUID());await mkdir(folder);
  const input=join(folder,'input.json'),destination=join(folder,'resolution');
  await writeFile(input,JSON.stringify(await buildKeeperPerceptionRoutingInput(options.host.authorityWorld,actor,events,output),null,2));
  let failure:unknown;
  try{
   const tempRoot = tmpdir();
   const cacheRoot = resolve(options.root, process.env.COC_ROOM_CACHE_DIR || process.env.XDG_CACHE_HOME || tempRoot);
   await promisify(execFile)(options.python,[join(options.root,'qa/keeper-economy-study/full-first/perception-auto.py'),'--input',input,'--output',destination],{
    // The Python transport owns bounded RPC waits and closes its child in
    // finally. Killing only its parent here could leave a paid child orphaned.
    cwd:options.root,windowsHide:true,maxBuffer:262144,env:{
     ...process.env,
     TEMP:tempRoot,TMP:tempRoot,TMPDIR:tempRoot,
     PYTHONUTF8:'1',
     PYTHONPYCACHEPREFIX:process.env.COC_ROOM_CACHE_DIR ? join(cacheRoot,'python-pycache') : process.env.PYTHONPYCACHEPREFIX || join(cacheRoot,'python-pycache'),
     XDG_CACHE_HOME:cacheRoot,
     npm_config_cache:process.env.COC_ROOM_CACHE_DIR ? join(cacheRoot,'npm') : process.env.npm_config_cache || join(cacheRoot,'npm')
    }});
  }catch(error){failure=error;}
  const receipt=await readFile(join(destination,'receipt.json'),'utf8').then(s=>JSON.parse(s),()=>null);
  await options.record({parentRequestId:request.requestId,afterSequence:options.host.authorityWorld.lastSequence,scope:'perception-routing-extra-call',receipt,launchFailed:!!failure});
  if(failure||!receipt?.compiledPlan)throw Error('Perception routing did not produce a complete source-bound plan; no fallback publication');
  return JSON.parse(await readFile(join(destination,'plan.json'),'utf8')) as KeeperPerceptionPlan;
 };
}
