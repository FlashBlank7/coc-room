"""Freeze tracked old implementation; do not copy private fixtures into public QA."""
import io
import json
import subprocess
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / '.tmp/keeper-cost-study'
OLD = OUT / 'baseline'
OUT.mkdir(parents=True, exist_ok=True)
commit = subprocess.check_output(['git', 'rev-parse', '73bd001'], cwd=ROOT, text=True).strip()
if not (OLD / 'services/module-parser/src/coc_module_parser/keeper_turn_provider.py').exists():
    raw = subprocess.check_output(['git', 'archive', commit, 'apps/desktop/src', 'packages/protocol/src', 'services/module-parser/src'], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(raw)) as archive:
        archive.extractall(OLD, filter='data')
for child in ['node_modules', 'apps/desktop/node_modules', 'packages/protocol/node_modules']:
    target, source = OLD / child, ROOT / child
    if not target.exists() and source.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(target), str(source)], check=True, capture_output=True)
(OUT / 'provenance.json').write_text(json.dumps({'oldCommit': commit, 'fixtureRoot': str(ROOT), 'storage': 'F', 'source': 'git archive tracked source; private historical fixtures stay local'}, indent=2), encoding='utf8')
print(json.dumps({'baseline': str(OLD), 'commit': commit}))
