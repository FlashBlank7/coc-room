import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
arm = sys.argv[1] if len(sys.argv) > 1 else 'new'
if arm not in {'new', 'revised', 'scoped'}:
    raise SystemExit('Expected new, revised, or scoped')
OUT = ROOT / ('.tmp/keeper-cost-study/candidate' if arm == 'new' else f'.tmp/keeper-cost-study/candidate-{arm}')
if OUT.exists():
    raise SystemExit('Candidate snapshot already exists; retained')
manifest = {}
for relative in ['apps/desktop/src', 'packages/protocol/src', 'services/module-parser/src']:
    source = ROOT / relative
    shutil.copytree(source, OUT / relative, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    for file in (OUT / relative).rglob('*'):
        if file.is_file():
            manifest[str(file.relative_to(OUT)).replace('\\', '/')] = hashlib.sha256(file.read_bytes()).hexdigest()
for relative in ['node_modules', 'apps/desktop/node_modules', 'packages/protocol/node_modules']:
    source, target = ROOT / relative, OUT / relative
    if source.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(target), str(source)], check=True, capture_output=True)
(ROOT / f'qa/keeper-cost-study/{"candidate" if arm == "new" else arm}-source-manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf8')
print(json.dumps({'candidate': str(OUT), 'files': len(manifest)}))
