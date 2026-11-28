"""Publish only native counts, hashes, validation outcomes, and study bounds."""
import json
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
PRIVATE = ROOT / '.tmp/keeper-cost-study'
PUBLIC = ROOT / 'qa/keeper-cost-study'
CASES = ['split-interview', 'partial-reunion', 'departure-revival']
VARIANTS = ['old', 'new']
for candidate in ['revised', 'scoped']:
    if all((PRIVATE / candidate / case / 'result.json').exists() for case in CASES):
        VARIANTS.append(candidate)
FIELDS = ['call_id', 'request_id', 'requested_model', 'actual_model', 'service_tier', 'started_at', 'finished_at', 'usage_source',
          'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_tokens', 'elapsed_seconds', 'status',
          'native_completed_events', 'native_error_events', 'native_tool_completed_events', 'native_tool_started_events']
rows = []
totals = {}
end_to_end = {}
for variant in VARIANTS:
    totals[variant] = dict(input=0, cached=0, output=0, wallSeconds=0, providerBytes=0, structuralPassed=0)
    for case in CASES:
        directory = PRIVATE / variant / case
        meta = json.loads((directory / 'input-metadata.json').read_text(encoding='utf8'))
        result = json.loads((directory / 'result.json').read_text(encoding='utf8'))
        receipts = [json.loads(v) for v in (directory / 'keeper-calls.jsonl').read_text(encoding='utf8').splitlines()]
        assert len(receipts) == 1, 'Repetitions must remain separate, never silently select a favorable receipt'
        native = receipts[0]
        assert native['request_id'] == json.loads((directory / 'request.json').read_text(encoding='utf8'))['requestId']
        entry = {**meta, 'providerInputBytes': result['providerInputBytes'], 'providerInputSha256': result['providerInputSha256'],
                 'wallSeconds': result['elapsedSeconds'], 'cost': None, 'native': {k:native.get(k) for k in FIELDS}}
        rows.append(entry)
        for key, field in [('input', 'input_tokens'), ('cached', 'cached_input_tokens'), ('output', 'output_tokens')]:
            assert isinstance(native[field], int)
            totals[variant][key] += native[field]
        totals[variant]['wallSeconds'] += result['elapsedSeconds']
        totals[variant]['providerBytes'] += result['providerInputBytes']
        totals[variant]['structuralPassed'] += int(meta['structuralValidation']['passed'])
    totals[variant]['uncached'] = totals[variant]['input'] - totals[variant]['cached']
    end_to_end[variant] = {**totals[variant], 'calls': 3}
    for case in CASES:
        directory = PRIVATE / variant / case / 'correction'
        if not (directory / 'result.json').exists():
            continue
        result = json.loads((directory / 'result.json').read_text(encoding='utf8'))
        native = json.loads((directory / 'keeper-calls.jsonl').read_text(encoding='utf8').strip())
        meta = json.loads((directory.parent / 'input-metadata.json').read_text(encoding='utf8'))
        rows.append({'sample': case, 'variant': variant, 'phase': 'ordinary-continue' if meta.get('retryKind') else 'ordinary-correction',
                     'providerInputBytes': result['providerInputBytes'], 'providerInputSha256': result['providerInputSha256'],
                     'wallSeconds': result['elapsedSeconds'], 'structuralValidation': meta['correctionStructuralValidation'],
                     'cost': None, 'native': {k:native.get(k) for k in FIELDS}})
        for key, field in [('input', 'input_tokens'), ('cached', 'cached_input_tokens'), ('output', 'output_tokens')]:
            end_to_end[variant][key] += native[field]
        end_to_end[variant]['wallSeconds'] += result['elapsedSeconds']
        end_to_end[variant]['providerBytes'] += result['providerInputBytes']
        end_to_end[variant]['calls'] += 1
        end_to_end[variant]['structuralPassed'] += int(meta['correctionStructuralValidation']['passed'])
    end_to_end[variant]['uncached'] = end_to_end[variant]['input'] - end_to_end[variant]['cached']
for case in CASES:
    a = next(row for row in rows if row['sample'] == case and row['variant'] == 'old' and 'phase' not in row)
    for variant in VARIANTS[1:]:
        b = next(row for row in rows if row['sample'] == case and row['variant'] == variant and 'phase' not in row)
        for field in ['prefixSha256', 'moduleSha256', 'sourceSha256', 'lastEventId', 'lastSequence']:
            assert a[field] == b[field], (case, variant, field)
report = {'oldCommit': '73bd001ae294c8e3f8e93a19bc7d1e228af5a7b2', 'requestedModel': 'gpt-6.2-sol',
          'registeredProtocol': 'qa/keeper-cost-study/registration.json', 'rows': rows, 'totals': totals, 'includingOrdinaryCorrections': end_to_end,
          'inputReductionPercent': round(100*(1-totals['new']['input']/totals['old']['input']), 4),
          'inputReductionIncludingCorrectionsPercent': round(100*(1-end_to_end['new']['input']/end_to_end['old']['input']), 4),
          'actualCost': None,
          'priceExpression': 'For prices U,C,O per million uncached-input,cached-input,output tokens: (uncached*U+cached*C+output*O)/1e6. Native bill absent.',
          'thresholdPassed': False,
          'acceptance': 'Not accepted: below registered 25% input reduction; candidate departure needs correction and corrected answer only signals interruption instead of explicitly portraying revival. Both arms require one correction in different cases; all final outputs pass structural planner.',
          'limits': 'Three fixed one-turn probes, no campaign, no user aesthetic/experience rating. Actual model, tier, bill and reasoning split unreported. No inference of universally faster operation.'}
if 'revised' in VARIANTS:
    report['revisedInputReductionPercent'] = round(100*(1-totals['revised']['input']/totals['old']['input']), 4)
    report['revisedInputReductionIncludingCorrectionsPercent'] = round(100*(1-end_to_end['revised']['input']/end_to_end['old']['input']), 4)
    report['revisedAcceptance'] = 'Not accepted: first-pass provider/planner success 1/3; 5 calls after normal retries, aggregate input exceeds old by 8.0485% and wait is 81.781 versus 43.486 seconds. Supported revival recovered after correction; split retry is heavily padded. Projected AI investigator inputs preserve witness privacy.'
if 'scoped' in VARIANTS:
    report['scopedInputReductionPercent'] = round(100*(1-totals['scoped']['input']/totals['old']['input']), 4)
    report['scopedInputReductionIncludingCorrectionsPercent'] = round(100*(1-end_to_end['scoped']['input']/end_to_end['old']['input']), 4)
    report['scopedAcceptance'] = 'Not accepted: below unchanged 25% savings threshold; departure first pass and its one ordinary correction both rejected by actual planner, leaving 2/3 executable outcomes. Scoped first replies had zero empty observations, so successful normalization of an empty observation was not measured. Witness privacy passed actual projected AI-input checks; verbosity and wait remain higher.'
report['totalActualKeeperCalls'] = sum(value['calls'] for value in end_to_end.values())
report['publicConclusion'] = 'No compact candidate met the registered combined saving and quality criteria. Preserve an explicit opt-in and retain the standard path by default; there is no measured bill reduction or speed improvement to promise.'
(PUBLIC / 'paired-receipts.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({k:v for k,v in report.items() if k != 'rows'}, indent=2))
