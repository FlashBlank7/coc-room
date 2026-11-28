"""Archive only source-code differences; no historical fixture/prompt data."""
import difflib
import hashlib
import json
from pathlib import Path
ROOT = Path(__file__).resolve().parents[2]
PRIVATE = ROOT / '.tmp/keeper-cost-study'
PUBLIC = ROOT / 'qa/keeper-cost-study/rejected-experiments'
PUBLIC.mkdir(parents=True, exist_ok=True)

def digest(data):
    return hashlib.sha256(data).hexdigest() if data is not None else None

def files(root):
    return {str(p.relative_to(root)).replace('\\', '/'): p for base in ['apps/desktop/src', 'packages/protocol/src', 'services/module-parser/src']
            for p in (root / base).rglob('*') if p.is_file() and p.suffix in {'.ts', '.tsx', '.py'}
            and '.test.' not in p.name and '/test/' not in str(p).replace('\\', '/') and '/tests/' not in str(p).replace('\\', '/')
            and '/__pycache__/' not in str(p).replace('\\', '/')}

reports = []
for name, before, after in [('new-to-revised', 'candidate', 'candidate-revised'), ('revised-to-scoped', 'candidate-revised', 'candidate-scoped')]:
    a, b = files(PRIVATE / before), files(PRIVATE / after)
    patch, changed = [], []
    for relative in sorted(set(a) | set(b)):
        old = a[relative].read_bytes() if relative in a else None
        new = b[relative].read_bytes() if relative in b else None
        if old == new:
            continue
        changed.append({'path': relative, 'beforeSha256': digest(old), 'afterSha256': digest(new)})
        old_text = old.decode('utf8').replace('\r\n', '\n') if old is not None else ''
        new_text = new.decode('utf8').replace('\r\n', '\n') if new is not None else ''
        patch.extend(difflib.unified_diff(old_text.splitlines(keepends=True), new_text.splitlines(keepends=True),
                                        fromfile=f'a/{relative}' if old is not None else '/dev/null',
                                        tofile=f'b/{relative}' if new is not None else '/dev/null'))
    patch_path = PUBLIC / f'{name}.patch'
    patch_path.write_text(''.join(patch), encoding='utf8', newline='\n')
    reports.append({'transition': name, 'patch': patch_path.name, 'patchSha256': digest(patch_path.read_bytes()), 'files': changed})
(PUBLIC / 'manifest.json').write_text(json.dumps({'scope': 'Production TypeScript/TSX/Python only; tests, generated files, private scenario data, prompts, and native responses excluded. UTF8 patches use LF; byte-level source hashes retain original line endings.', 'transitions': reports}, indent=2), encoding='utf8')
print(json.dumps([{'transition': r['transition'], 'files': len(r['files'])} for r in reports]))
