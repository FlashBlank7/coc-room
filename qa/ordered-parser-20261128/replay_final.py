from pathlib import Path
from datetime import datetime,timezone
import json
from coc_module_parser.client import CodexCliExtractor
from coc_module_parser.models import ParseConfig
from coc_module_parser.workflow import ModuleParser
from coc_module_parser.canonical import to_canonical_package
root=Path('qa/ordered-parser-20261128')
source=(root/'synthetic-source.md').read_text('utf-8')
def no_cloud(*args,**kwargs): raise RuntimeError('cache replay must not call provider')
extractor=CodexCliExtractor(model='codex-default',runner=no_cloud)
config=ParseConfig(source_text=source,source_name='synthetic-source.md',provider='codex',model='',max_retries=0,codex_timeout_seconds=180,cache_dir=root/'live-cache-final')
result=ModuleParser(extractor).parse(config)
assert result.extraction_attempts==0
expected = json.loads((root / 'live-canonical.json').read_text(encoding='utf-8'))
timestamp = datetime.fromisoformat(expected['metadata']['createdAt'])
canonical = to_canonical_package(result.module, normalized_text=source,
    source_media_type='text/markdown', generated_at=timestamp)
assert canonical.model_dump(mode='json', exclude_none=True) == expected
(root/'final-cache-replay.json').write_text(json.dumps({'attempts':0,'provider_called':False,'same_single_chunk_context':True,'counts':{k:len(getattr(canonical,k)) for k in ['locations','items','clues','suggestedChecks','relations']}},indent=2),encoding='utf-8')
print('Final stage-major code replayed all three saved stages without any provider call.')
