"""Numeric receipts and equivalent prices. Never publish prompts or story text."""
from pathlib import Path
import csv
import hashlib
import json
import statistics
ROOT=Path(__file__).resolve().parents[2]
QA=ROOT/'qa/keeper-radical-study';PRIVATE=ROOT/'.tmp/keeper-radical-study'
CASES=['split-interview','partial-reunion','departure-revival','resolved-san-combat','conditional-ending']
ROWS=[];CELLS=[]
def read(path): return json.loads(path.read_text(encoding='utf8'))
def equivalent(u,c,o): return (u*2+c*.10+o*10)/1_000_000
for arm in ['standard','a','b']:
    for rep in [1,2]:
        for case in CASES:
            cell=PRIVATE/'arms'/f'{arm}-r{rep}'/case
            if not (cell/'cell.json').exists():continue
            try: state=read(cell/'cell.json')
            except json.JSONDecodeError: continue
            records=[]
            for path in sorted((cell/'attempts').glob('*/call.json')):
                try: call=read(path)
                except json.JSONDecodeError: continue
                if call.get('status')=='running':continue
                receipt_path=path.parent/'native-receipt.jsonl'
                if not receipt_path.exists():continue
                receipts=[json.loads(line) for line in receipt_path.read_text(encoding='utf8').splitlines()]
                if not receipts:continue
                assert len(receipts)==1
                native=receipts[0]
                inp,cache,out=[native.get(k) for k in ['input_tokens','cached_input_tokens','output_tokens']]
                uncache=inp-cache if inp is not None and cache is not None else None
                known=all(v is not None for v in [uncache,cache,out])
                validation=read(path.parent/'validation.json') if (path.parent/'validation.json').exists() else {}
                attempt_info=next((a for a in state.get('attempts',[]) if a['attempt']==call['attempt']),{})
                row={k:call.get(k) for k in ['arm','rep','case','attempt','ordinal','route','startedAt','requestedModel','requestedReasoningEffort',
                    'promptBytes','promptSha256','developerInstructionBytes','developerInstructionSha256','outputSchemaBytes','outputSchemaSha256','modelSeconds','status']}
                if row['outputSchemaBytes'] is None:
                    row['outputSchemaBytes']=(path.parent/'output-schema.json').stat().st_size
                row.update(inputTokens=inp,cachedInputTokens=cache,uncachedInputTokens=uncache,outputTokens=out,
                    preparedArtifactBytes=(path.parent/'private-prepared.json').stat().st_size,
                    preparedArtifactSha256=hashlib.sha256((path.parent/'private-prepared.json').read_bytes()).hexdigest(),
                    nativeCallId=native.get('call_id'),nativeThreadId=native.get('native_thread_id'),
                    reasoningTokens=native.get('reasoning_tokens'),usageSource=native.get('usage_source'),
                    actualModel=native.get('actual_model'),actualServiceTier=native.get('service_tier'),actualBill=None,
                    nativeToolCompletedEvents=native.get('native_tool_completed_events'),nativeToolStartedEvents=native.get('native_tool_started_events'),nativeCompletedEvents=native.get('native_completed_events'),
                    equivalentUsd=equivalent(uncache,cache,out) if known else None,
                    structuralPassed=validation.get('structuralValidation',{}).get('passed'),
                    explicitEscalation=attempt_info.get('explicitEscalation'),
                    cliErrorType=call.get('errorType'), cliReturnCode=call.get('returnCode'), nativeRefusalSignal=None,
                    nativeReceiptSha256=hashlib.sha256(receipt_path.read_bytes()).hexdigest())
                ROWS.append(row);records.append(row)
            count=len(records)
            if not count:continue
            def total(key):
                values=[r[key] for r in records];return sum(values) if all(v is not None for v in values) else None
            entry={'arm':arm,'rep':rep,'case':case,'finished':state.get('finished',False),'calls':count,
                   'canonicalContextSha256':state.get('canonicalContextSha256'),
                   'firstPassed':records[0]['structuralPassed'],'finalPassed':state.get('finalPassed'),
                   'firstRoute':records[0]['route'],'modelSeconds':total('modelSeconds'),'preparationSeconds':state.get('totalPreparationSeconds'),
                   'explicitEscalations':sum(r['explicitEscalation'] is True for r in records),
                   'inputTokens':total('inputTokens'),'cachedInputTokens':total('cachedInputTokens'),'uncachedInputTokens':total('uncachedInputTokens'),
                   'outputTokens':total('outputTokens'),'equivalentUsd':total('equivalentUsd'),'actualBill':None}
            CELLS.append(entry)
TOTALS=[]
for arm in ['standard','a','b']:
    values=[c for c in CELLS if c['arm']==arm]
    if not values:continue
    def total(key):
        data=[v[key] for v in values];return sum(data) if all(v is not None for v in data) else None
    TOTALS.append({'arm':arm,'cells':len(values),'finishedCells':sum(bool(v['finished']) for v in values),
        'calls':total('calls'),'firstPassed':sum(v['firstPassed'] is True for v in values),'finalPassed':sum(v['finalPassed'] is True for v in values),
        'explicitEscalations':total('explicitEscalations'),
        'directStandardCells':sum(v['firstRoute'].startswith('direct-standard/') for v in values),
        'localDialogueCells':sum(v['firstRoute']=='local-dialogue' for v in values),
        **{k:total(k) for k in ['inputTokens','cachedInputTokens','uncachedInputTokens','outputTokens','modelSeconds','preparationSeconds','equivalentUsd']},
        'medianCellModelSeconds':statistics.median(v['modelSeconds'] for v in values),
        'actualBill':None})
if TOTALS and TOTALS[0]['arm']=='standard' and TOTALS[0]['finishedCells']==10:
    standard=TOTALS[0]
    for row in TOTALS:
        if row['finishedCells']==10:
            row['inputReductionPercent']=100*(1-row['inputTokens']/standard['inputTokens'])
            row['equivalentCostReductionPercent']=100*(1-row['equivalentUsd']/standard['equivalentUsd'])
report={'pricing':{'currency':'USD','perMillionUncachedInput':2,'perMillionCachedInput':.10,'perMillionOutput':10,
    'source':'https://developers.openai.com/api/docs/models/gpt-6.2-sol','verifiedDate':'2026-11-29',
    'convention':'Standard API short-context equivalent only; excludes unreported cache writes and actual CLI tier/bill. No real API or DeepSeek charges inferred.'},
    'scope':{'requestedModel':'gpt-6.2-sol','requestedReasoningEffort':'low','maxConcurrentModelRequests':2,'maxCallsPerCell':2,
             'cliRequestsAttempted':len(ROWS), 'nativeCompletedTurns':sum(r.get('nativeCompletedEvents') or 0 for r in ROWS),
             'nativeOrInfrastructureErrors':sum(r['status']=='error' for r in ROWS),
             'allObservedInputsBelow272K':all(r['inputTokens'] is None or r['inputTokens']<=272_000 for r in ROWS)},
    'totals':TOTALS,'cells':CELLS,'calls':ROWS,'qualitativeAcceptance':'separate registered blind assessment; no automatic quality verdict',
    'preparationTimingScope':'Recorded prepare_request duration includes local routing and input construction together; excludes model and offline planner. No invented separate substage timing.'}
BYCASE=[]
for case in CASES:
    for arm in ['standard','a','b']:
        values=[c for c in CELLS if c['arm']==arm and c['case']==case and c['finished']]
        if not values:continue
        BYCASE.append({'case':case,'arm':arm,'finishedRepetitions':len(values),'calls':sum(c['calls'] for c in values),
            **{key:sum(c[key] for c in values) if all(c[key] is not None for c in values) else None
               for key in ['inputTokens','cachedInputTokens','uncachedInputTokens','outputTokens','modelSeconds','preparationSeconds','equivalentUsd']},
            'medianCellModelSeconds':statistics.median(c['modelSeconds'] for c in values),
            'firstPassed':sum(c['firstPassed'] is True for c in values),'finalPassed':sum(c['finalPassed'] is True for c in values)})
report['byCase']=BYCASE
(QA/'numeric-summary.json').write_text(json.dumps(report,indent=2),encoding='utf8')
for name,rows in [('cells.csv',CELLS),('calls.csv',ROWS),('by-case.csv',BYCASE)]:
    if not rows:continue
    with (QA/name).open('w',encoding='utf8',newline='') as stream:
        writer=csv.DictWriter(stream,fieldnames=list(dict.fromkeys(k for row in rows for k in row)));writer.writeheader();writer.writerows(rows)
md=['| arm | cells | calls | input | cached | output | equivalent USD | preparation seconds | model seconds sum | cell median seconds | first / final structural |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|']
for r in TOTALS:
    prep=f"{r['preparationSeconds']:.6f}" if r['preparationSeconds'] is not None else 'pending'
    md.append(f"| {r['arm']} | {r['finishedCells']}/10 | {r['calls']} | {r['inputTokens']} | {r['cachedInputTokens']} | {r['outputTokens']} | {r['equivalentUsd']:.6f} | {prep} | {r['modelSeconds']:.3f} | {r['medianCellModelSeconds']:.3f} | {r['firstPassed']} / {r['finalPassed']} |")
md+=['','USD equivalent = (uncached input × 2 + cached input × 0.10 + output × 10) / 1,000,000. Actual bill/cache-write/tier = unknown.',
     '[Price source](https://developers.openai.com/api/docs/models/gpt-6.2-sol) · [All native numeric receipts](numeric-summary.json) · [Cells](cells.csv) · [Calls](calls.csv) · [By case](by-case.csv)']
(QA/'numeric-summary.md').write_text('\n'.join(md)+'\n',encoding='utf8')
print(json.dumps({'totals':TOTALS,'cliRequestsAttempted':report['scope']['cliRequestsAttempted'],'nativeCompletedTurns':report['scope']['nativeCompletedTurns']},indent=2))
