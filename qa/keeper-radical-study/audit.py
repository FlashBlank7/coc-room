"""Offline completeness, identical fixtures, bounded calls and native receipts."""
import hashlib
import json
from pathlib import Path
from datetime import datetime
ROOT=Path(__file__).resolve().parents[2];QA=ROOT/'qa/keeper-radical-study';PRIVATE=ROOT/'.tmp/keeper-radical-study'
report=json.loads((QA/'numeric-summary.json').read_text(encoding='utf8'))
cells=report['cells'];calls=report['calls'];checks={}
checks['thirtyFinishedCells']=len(cells)==30 and all(c['finished'] for c in cells)
checks['twoRepetitionsFiveCasesEachArm']=all(sum(c['arm']==a and c['rep']==r for c in cells)==5 for a in ['standard','a','b'] for r in [1,2])
checks['maxTwoCallsEachCell']=all(1<=c['calls']<=2 for c in cells)
checks['sameCanonicalContextAcrossArmsAndRepetitions']=all(len({c['canonicalContextSha256'] for c in cells if c['case']==case})==1 for case in {c['case'] for c in cells})
checks['explicitSameModelAndEffort']=all(c['requestedModel']=='gpt-6.2-sol' and c['requestedReasoningEffort']=='low' for c in calls)
checks['nativeCountsComplete']=all(isinstance(c[k],int) and c[k]>=0 for c in calls for k in ['inputTokens','cachedInputTokens','uncachedInputTokens','outputTokens'])
checks['cachedCountsWithinInput']=all(c['cachedInputTokens']<=c['inputTokens'] for c in calls)
checks['oneNativeCompletedTurnPerCall']=all(c['nativeCompletedEvents']==1 for c in calls)
checks['nativeNoCompletedTools']=all(c['nativeToolCompletedEvents']==0 for c in calls)
checks['nativeNoStartedTools']=all(c['nativeToolStartedEvents']==0 for c in calls)
checks['equivalentCostArithmetic']=all(abs(c['equivalentUsd']-(2*c['uncachedInputTokens']+.1*c['cachedInputTokens']+10*c['outputTokens'])/1e6)<1e-10 for c in calls)
manifest=json.loads((QA/'runner-source-manifest.json').read_text(encoding='utf8'))
checks['frozenSourcesUnchanged']=all(hashlib.sha256((ROOT/name).read_bytes()).hexdigest()==value for name,value in manifest.items())
intervals=[];receipt_counts=0
for path in (PRIVATE/'arms').glob('*/**/native-receipt.jsonl'):
    for line in path.read_text(encoding='utf8').splitlines():
        receipt=json.loads(line);receipt_counts+=1
        intervals.append((datetime.fromisoformat(receipt['started_at']),1))
        intervals.append((datetime.fromisoformat(receipt['finished_at']),-1))
current=maximum=0
for _,change in sorted(intervals,key=lambda item:(item[0],item[1])):
    current+=change;maximum=max(maximum,current)
checks['receiptCountMatchesCalls']=receipt_counts==len(calls)
checks['maxObservedConcurrentCallsAtMostTwo']=maximum<=2
result={'checks':checks,'passed':all(checks.values()),'cells':len(cells),'cliRequests':len(calls),
        'nativeCompletedTurns':report['scope']['nativeCompletedTurns'],'maxObservedConcurrentCalls':maximum,
        'actualModelCallsByThisAudit':0,'qualitativeQualityCertifiedByThisAudit':False}
(QA/'runner-audit.json').write_text(json.dumps(result,indent=2),encoding='utf8')
print(json.dumps(result,indent=2))
raise SystemExit(0 if result['passed'] else 1)
