"""Offline production-choice parity. Mock runner; never starts Codex or a model."""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PRIVATE = ROOT / '.tmp/keeper-cost-study'
OUT = PRIVATE / 'offline-choice-parity'
CASES = ['split-interview', 'partial-reunion', 'departure-revival']
MODES = ['frozen-old', 'current-standard', 'frozen-first', 'current-compact']

def digest(value):
    data = value.encode('utf8')
    return {'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}

def capture(mode, sample):
    impl = PRIVATE / 'baseline' if mode == 'frozen-old' else PRIVATE / 'candidate' if mode == 'frozen-first' else ROOT
    sys.path.insert(0, str(impl / 'services/module-parser/src'))
    os.environ.pop('COC_ROOM_KEEPER_METRICS_DIR', None)
    from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask, generate_keeper_turn
    if mode == 'frozen-old':
        context = json.loads((PRIVATE / 'old' / sample / 'request.json').read_text(encoding='utf8'))['context']
    elif mode == 'current-standard':
        context = json.loads((PRIVATE / 'old' / sample / 'request.json').read_text(encoding='utf8'))['context']
    else:
        context = json.loads(json.loads((PRIVATE / 'new' / sample / 'wire.json').read_text(encoding='utf8'))['context'])
        if mode == 'current-compact':
            context['keeperInputMode'] = 'compact'
    seen = {}
    def runner(command, **kwargs):
        if command[1:3] == ['login', 'status']:
            return subprocess.CompletedProcess(command, 0)
        if 'exec' not in command:
            raise AssertionError('Unexpected mocked command; no external execution permitted')
        assert not seen, 'Exactly one mocked generation per isolated process'
        instructions = [command[i + 1] for i, value in enumerate(command[:-1])
                        if value in ('--config', '-c') and command[i + 1].startswith('developer_instructions=')]
        assert len(instructions) == 1
        schema_path = Path(command[command.index('--output-schema') + 1])
        result_path = Path(command[command.index('--output-last-message') + 1])
        seen.update(prompt=kwargs['input'], developerConfig=instructions[0],
                    developerInstructions=json.loads(instructions[0].split('=', 1)[1]),
                    outputSchema=schema_path.read_bytes().decode('utf8'))
        result_path.write_text(json.dumps({'narration': 'Offline placeholder response.', 'operations': []}), encoding='utf8')
        return subprocess.CompletedProcess(command, 0, stdout='', stderr='')
    generate_keeper_turn(GenerateKeeperTurnTask(provider='codex', model='gpt-6.2-sol', context=json.dumps(context, ensure_ascii=False, separators=(',', ':'))),
                         codex_runner=runner, request_id=None)
    assert seen
    directory = OUT / mode
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f'{sample}.json').write_text(json.dumps(seen, ensure_ascii=False), encoding='utf8')

if len(sys.argv) > 1 and sys.argv[1] == '--capture':
    capture(*sys.argv[2:4])
    raise SystemExit(0)

env = {**os.environ, 'TEMP': 'F:/CodexData/tmp', 'TMP': 'F:/CodexData/tmp', 'TMPDIR': 'F:/CodexData/tmp',
       'PYTHONUTF8': '1', 'XDG_CACHE_HOME': 'F:/CodexData/user-cache', 'npm_config_cache': 'F:/CodexData/package-cache/npm'}
rows = []
for sample in CASES:
    captures = {}
    for mode in MODES:
        subprocess.run([sys.executable, str(Path(__file__).resolve()), '--capture', mode, sample], cwd=ROOT, env=env, check=True, capture_output=True, text=True)
        captures[mode] = json.loads((OUT / mode / f'{sample}.json').read_text(encoding='utf8'))
    for before, after, label in [('frozen-old', 'current-standard', 'standard-equals-frozen-old'),
                                 ('frozen-first', 'current-compact', 'compact-equals-frozen-first')]:
        a, b = captures[before], captures[after]
        measured = json.loads((PRIVATE / ('old' if before == 'frozen-old' else 'new') / sample / 'result.json').read_text(encoding='utf8'))
        row = {'sample': sample, 'comparison': label,
               'fields': {key: {'exactMatch': a[key] == b[key], 'frozen': digest(a[key]), 'current': digest(b[key])} for key in a},
               'frozenPromptMatchesPreviouslyMeasuredLiveInput': digest(a['prompt'])['sha256'] == measured['providerInputSha256']}
        row['passed'] = all(field['exactMatch'] for field in row['fields'].values()) and row['frozenPromptMatchesPreviouslyMeasuredLiveInput']
        rows.append(row)
report = {'scope': 'Offline normal generate_keeper_turn entry; mocked CLI login/exec only; separate Python interpreter per implementation/sample.',
          'actualModelCalls': 0, 'rows': rows, 'passed': all(row['passed'] for row in rows),
          'privateCaptureRoot': '.tmp/keeper-cost-study/offline-choice-parity',
          'frontEndDispatchCoveredHere': False, 'productionDeploymentOrPublicAvailabilityCheckedHere': False}
(ROOT / 'qa/keeper-cost-study/offline-choice-parity.json').write_text(json.dumps(report, indent=2), encoding='utf8')
print(json.dumps({'passed': report['passed'], 'actualModelCalls': 0, 'comparisons': len(rows),
                  'failed': [{'sample': row['sample'], 'comparison': row['comparison'], 'fields': [key for key, field in row['fields'].items() if not field['exactMatch']]} for row in rows if not row['passed']]}, indent=2))
raise SystemExit(0 if report['passed'] else 1)
