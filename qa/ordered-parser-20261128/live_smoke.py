from pathlib import Path
import json, os, time, tempfile
from datetime import datetime, timezone
from coc_module_parser.workflow import ModuleParser
from coc_module_parser.models import ParseConfig
from coc_module_parser.canonical import to_canonical_package
root = Path('qa/ordered-parser-20261128')
source = '''# 合成测试：旧站调查
## 检查站房
站房和仓库是两个独立地点。站房有一张桌子，桌上放着一把铜钥匙。调查员在站房查看铜钥匙时，可以进行一次困难侦查检定；成功发现钥匙齿间夹着蓝色油漆，失败则没有发现油漆。蓝色油漆是一条线索。仓库门口有一张写着“周三停运”的告示，无须检定即可读到，告示内容也是线索。本段没有说明仓库里的检定。
'''
root.joinpath('synthetic-source.md').write_text(source, encoding='utf-8')
started = time.monotonic()
def reporter(stage, fraction, message, details):
    with root.joinpath('live-progress.jsonl').open('a', encoding='utf-8') as f:
        f.write(json.dumps({'elapsed': round(time.monotonic()-started,2), 'stage':stage, 'message':message, 'details':details}, ensure_ascii=False)+'\n')
config=ParseConfig(source_text=source, source_name='synthetic-source.md', provider='codex', model='', max_retries=0,
    codex_timeout_seconds=180, cache_dir=root/'live-cache-final')
try:
    result = ModuleParser().parse(config, reporter=reporter)
    canonical = to_canonical_package(result.module, normalized_text=source, source_media_type='text/markdown', generated_at=datetime.now(timezone.utc))
    root.joinpath('live-canonical.json').write_text(canonical.model_dump_json(indent=2, exclude_none=True), encoding='utf-8')
    root.joinpath('live-raw.json').write_text(result.model_dump_json(indent=2), encoding='utf-8')
    summary={'status':result.status,'elapsed_seconds':round(time.monotonic()-started,2),'attempts':result.extraction_attempts,
        'validated_fragments':result.validated_fragment_count,'counts': {k:len(getattr(canonical,k)) for k in ['locations','items','clues','suggestedChecks','relations']},
        'usage':result.provider_usage.model_dump(),'issues':[{'code':i.code,'message':i.message} for i in result.issues],
        'environment':{k:os.environ.get(k) for k in ['TEMP','TMP','TMPDIR']}, 'tempfile':tempfile.gettempdir(),
        'server_service_tier':None, 'cost':None}
except Exception as exc:
    summary={'status':'failed','exception_type':type(exc).__name__,'elapsed_seconds':round(time.monotonic()-started,2)}
root.joinpath('live-summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2), encoding='utf-8')
print(json.dumps(summary,ensure_ascii=False))
