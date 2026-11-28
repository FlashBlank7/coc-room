"""One real production-provider sample; receipts contain no story or credentials."""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / '.tmp/keeper-cost-study'
variant, sample = sys.argv[1:3]
phase = sys.argv[3] if len(sys.argv) > 3 else 'first'
if variant not in {'old', 'new', 'revised', 'scoped'} or sample not in {'split-interview', 'partial-reunion', 'departure-revival'}:
    raise SystemExit('Invalid bounded variant/sample')
impl = OUT / ('baseline' if variant == 'old' else 'candidate' if variant == 'new' else f'candidate-{variant}')
sys.path.insert(0, str(impl / 'services/module-parser/src'))
directory = OUT / variant / sample
if phase == 'correction':
    directory = directory / 'correction'
elif phase != 'first':
    raise SystemExit('Invalid phase')
os.environ['COC_ROOM_KEEPER_METRICS_DIR'] = str(directory)
from coc_module_parser.keeper_turn_provider import generate_keeper_turn, GenerateKeeperTurnTask

request = json.loads((directory / 'request.json').read_text(encoding='utf8'))
wire = json.loads((directory / 'wire.json').read_text(encoding='utf8'))
if (directory / 'result.json').exists():
    raise SystemExit('Existing live result retained; use an explicitly separate run for repetition')
exec_meta = {}
def runner(command, **kwargs):
    if 'exec' in command:
        prompt = kwargs['input'].encode('utf8')
        exec_meta.update(providerInputSha256=hashlib.sha256(prompt).hexdigest(), providerInputBytes=len(prompt),
                         requestedModel=request['model'], tempDirectory=tempfile.gettempdir(),
                         commandSha256=hashlib.sha256(json.dumps(command).encode()).hexdigest(),
                         configuredModel=command[command.index('--model') + 1] if '--model' in command else None,
                         configuration=[command[i+1] for i,v in enumerate(command[:-1]) if v in ('-c','--config') and any(command[i+1].startswith(p) for p in ('model_reasoning_effort=', 'service_tier='))])
    completed = subprocess.run(command, **kwargs)
    if 'exec' in command and isinstance(completed.stdout, str):
        # Private diagnostic only, never copied to public QA. This preserves
        # otherwise rejected model output for honest failure inspection.
        (directory / 'private-native-events.jsonl').write_text(completed.stdout, encoding='utf8')
    return completed

began = time.monotonic()
try:
    turn = generate_keeper_turn(GenerateKeeperTurnTask(provider='codex', model=wire['model'], context=wire['context']), codex_runner=runner, request_id=wire['id'])
    result = {'turn': turn.model_dump(by_alias=True), 'error': None}
except Exception as error:
    result = {'turn': None, 'error': str(error), 'errorType': type(error).__name__}
result.update(elapsedSeconds=round(time.monotonic()-began, 6), variant=variant, sample=sample, phase=phase, **exec_meta)
(directory / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
public = {k:v for k,v in result.items() if k != 'turn'}
print(json.dumps(public), flush=True)
