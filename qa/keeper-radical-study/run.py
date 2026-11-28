"""Bounded real CLI experiment. Private inputs/outputs stay in ignored .tmp."""
from __future__ import annotations
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[2]
QA = ROOT / 'qa/keeper-radical-study'
PRIVATE = ROOT / '.tmp/keeper-radical-study'
sys.path.insert(0, str(ROOT / 'services/module-parser/src'))
sys.path.insert(0, str(QA))
from coc_module_parser.keeper_turn_provider import CodexKeeperTurnProvider, keeper_turn_output_schema, parse_keeper_turn_output
from coc_module_parser.keeper_skills import prepare_keeper_prompt, standard_keeper_instructions
from coc_module_parser.npc_provider import _codex_environment
from coc_module_parser.table_ai_usage import TableAiMeasurement

CASES = ['split-interview', 'partial-reunion', 'departure-revival', 'resolved-san-combat', 'conditional-ending']
ENV = {**os.environ, 'TEMP': 'F:/CodexData/tmp', 'TMP': 'F:/CodexData/tmp', 'TMPDIR': 'F:/CodexData/tmp',
       'PYTHONUTF8': '1', 'XDG_CACHE_HOME': 'F:/CodexData/user-cache', 'npm_config_cache': 'F:/CodexData/package-cache/npm'}
os.environ.update({key: ENV[key] for key in ['TEMP','TMP','TMPDIR','PYTHONUTF8','XDG_CACHE_HOME','npm_config_cache']})
os.environ.pop('COC_ROOM_KEEPER_METRICS_DIR', None)
LOCK = threading.Lock()

def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=lambda v: vars(v)), encoding='utf8')

def sha(value):
    return hashlib.sha256(value.encode('utf8')).hexdigest()

def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))

def log(value):
    with LOCK:
        print(json.dumps(value, ensure_ascii=False), flush=True)
        with (PRIVATE / 'schedule.jsonl').open('a', encoding='utf8') as stream:
            stream.write(json.dumps(value, ensure_ascii=False) + '\n')

def standard(context):
    return 'standard', prepare_keeper_prompt(context, compact=False)[0], standard_keeper_instructions(), keeper_turn_output_schema(), None

def validate(cell, case, node):
    env = {**ENV, 'COC_RADICAL_ARM_DIR': str(cell.parent), 'COC_RADICAL_CASES': case}
    began = time.perf_counter()
    completed = subprocess.run([node, 'apps/desktop/node_modules/vitest/vitest.mjs', 'run', '--config',
                                'qa/keeper-radical-study/vitest.config.mts'], cwd=ROOT, env=env,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf8', errors='replace',
                               timeout=120, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    (cell / 'private-validation.log').write_text(completed.stdout, encoding='utf8')
    if completed.returncode:
        raise RuntimeError('Offline production planner test failed to run; see private-validation.log')
    value = json.loads((cell / 'validation.json').read_text(encoding='utf8'))
    value['localValidationSeconds'] = time.perf_counter()-began
    return value

def generate(prepared, directory, metadata):
    route, prompt, instructions, schema, binding = prepared
    directory.mkdir(parents=True, exist_ok=True)
    if (directory / 'call.json').exists():
        raise RuntimeError('Real call already exists; refusing to overwrite or silently resample')
    provider = CodexKeeperTurnProvider(model='gpt-6.2-sol')
    provider._compact = False
    executable = provider._resolve_executable()
    schema_path, result_path = directory / 'output-schema.json', directory / 'raw-result.json'
    schema_path.write_text(compact(schema), encoding='utf8')
    write(directory / 'private-prepared.json', {'route':route,'prompt':prompt,'instructions':instructions,'schema':schema,'binding':binding})
    command = provider._command(executable, schema_path=schema_path, result_path=result_path, workdir=directory)
    command.insert(2, '--json')
    for index, value in enumerate(command):
        if value.startswith('developer_instructions='):
            command[index] = 'developer_instructions=' + json.dumps(instructions)
    command[-1:-1] = ['--config', 'model_reasoning_effort="low"']
    measurement = TableAiMeasurement(str(directory), filename='native-receipt.jsonl', scope='keeper_radical',
        provider='codex', model='gpt-6.2-sol', request_id=None, metadata=metadata)
    error, raw, code = None, None, None
    began = time.perf_counter()
    call = {**metadata, 'route':route, 'requestedModel':'gpt-6.2-sol','requestedReasoningEffort':'low',
            'startedAt':datetime.now(timezone.utc).isoformat(), 'promptBytes':len(prompt.encode('utf8')),
            'promptSha256':sha(prompt),'developerInstructionBytes':len(instructions.encode('utf8')),
            'developerInstructionSha256':sha(instructions),'outputSchemaSha256':sha(compact(schema)),
            'outputSchemaBytes':len(compact(schema).encode('utf8')), 'reasoningConfig':'model_reasoning_effort="low"',
            'tempDirectory':tempfile.gettempdir(), 'commandSha256':sha(compact(command)), 'actualCost':None}
    write(directory / 'call.json', {**call,'status':'running'})
    log({'event':'model-start', **metadata, 'route':route,'promptBytes':call['promptBytes']})
    try:
        completed = subprocess.run(command, input=prompt, cwd=directory, env=_codex_environment(),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf8', errors='replace', timeout=300,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name=='nt' else 0)
        code = completed.returncode
        (directory/'private-native-events.jsonl').write_text(completed.stdout,encoding='utf8')
        (directory/'private-stderr.txt').write_text(completed.stderr,encoding='utf8')
        measurement.codex_events(completed.stdout)
        if code:
            raise RuntimeError(f'CLI exited {code}')
        raw = result_path.read_text(encoding='utf8')
    except Exception as exc:
        error = exc
        if isinstance(exc, subprocess.TimeoutExpired):
            measurement.codex_events(exc.stdout)
    finally:
        measurement.finish(error)
    call.update(status='error' if error else 'returned', errorType=type(error).__name__ if error else None,
                error=str(error) if error else None, returnCode=code, modelSeconds=round(time.perf_counter()-began,6))
    write(directory/'call.json',call)
    log({'event':'model-finish',**metadata,'route':route,'status':call['status'],'modelSeconds':call['modelSeconds']})
    return raw, call

def run_cell(arm, rep, case, node, ordinal):
    cell = PRIVATE/'arms'/f'{arm}-r{rep}'/case
    cell.mkdir(parents=True,exist_ok=True)
    if (cell/'cell.json').exists():
        existing=json.loads((cell/'cell.json').read_text(encoding='utf8'))
        if existing.get('finished'):
            log({'event':'skip-finished','arm':arm,'rep':rep,'case':case}); return
        raise RuntimeError('Incomplete cell exists; inspect before resuming, never silently resample')
    context=json.loads((PRIVATE/'cases'/case/'request.json').read_text(encoding='utf8'))['context']
    state={'arm':arm,'rep':rep,'case':case,'ordinal':ordinal,'finished':False,'attempts':[],
           'canonicalContextSha256':sha(compact(context)), 'beginAt':datetime.now(timezone.utc).isoformat()}
    write(cell/'cell.json',state)
    for attempt in [1,2]:
        prep_began=time.perf_counter()
        if attempt==1:
            if arm=='standard':
                prepared=standard(context)
            else:
                from strategies import prepare_request
                prepared=prepare_request(arm,context)
        else:
            correction_context=json.loads(compact(context))
            previous=state['attempts'][-1]
            if previous.get('turn') and not previous['passed']:
                correction_context['correction']={'reason':previous['reason'][:2000],'previousOutput':previous['turn']}
            prepared=standard(correction_context)
        prep_seconds=time.perf_counter()-prep_began
        directory=cell/'attempts'/str(attempt)
        metadata={'arm':arm,'rep':rep,'case':case,'attempt':attempt,'ordinal':ordinal}
        raw,call=generate(prepared,directory,metadata)
        turn,reason=None,call.get('error')
        escalated=False
        if raw is not None:
            try:
                if prepared[0]=='standard' or prepared[0].startswith(('standard','direct-standard/')):
                    turn=parse_keeper_turn_output(raw).model_dump(by_alias=True)
                else:
                    from strategies import decode_result
                    turn=decode_result(prepared[0],raw,prepared[4])
                    if turn is None:
                        escalated=True;reason='explicit-standard-escalation'
            except Exception as error:
                reason=f'{type(error).__name__}: {error}'
        result={'turn':turn,'error':None if turn else reason or 'No canonical turn returned'}
        write(directory/'result.json',result);write(cell/'result.json',result)
        validation=validate(cell,case,node)
        write(directory/'validation.json',validation)
        passed=bool(validation.get('structuralValidation',{}).get('passed'))
        if turn and not passed:
            reason=validation['structuralValidation'].get('error','Production planner rejected turn')
        entry={'attempt':attempt,'route':prepared[0],'preparationSeconds':prep_seconds,'modelSeconds':call['modelSeconds'],
               'passed':passed,'explicitEscalation':escalated,'reason':reason,'turn':turn}
        state['attempts'].append(entry);write(cell/'cell.json',state)
        if passed: break
    state.update(finished=True,finalPassed=passed,totalModelSeconds=sum(a['modelSeconds'] for a in state['attempts']),
                 totalPreparationSeconds=sum(a['preparationSeconds'] for a in state['attempts']))
    write(cell/'cell.json',state)
    log({'event':'cell-finish','arm':arm,'rep':rep,'case':case,'attempts':len(state['attempts']),
         'finalPassed':passed,'modelSeconds':state['totalModelSeconds']})

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--bootstrap',action='store_true');parser.add_argument('--all',action='store_true')
    parser.add_argument('--node',required=True);args=parser.parse_args()
    PRIVATE.mkdir(parents=True,exist_ok=True)
    if not args.bootstrap and not args.all: parser.error('Choose --bootstrap or --all')
    jobs=[]
    if args.bootstrap:
        jobs=[('standard',1,CASES[0]),('standard',1,CASES[1])]
    else:
        for rep in [1,2]:
            for index,case in enumerate(CASES):
                order=['standard','a','b'];shift=(index+rep-1)%3;order=order[shift:]+order[:shift]
                jobs.extend((arm,rep,case) for arm in order)
    log({'event':'schedule-register','bootstrap':args.bootstrap,'concurrency':2,'jobs':jobs})
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        futures=[pool.submit(run_cell,arm,rep,case,args.node,i+1) for i,(arm,rep,case) in enumerate(jobs)]
        for future in concurrent.futures.as_completed(futures): future.result()

if __name__=='__main__': main()
