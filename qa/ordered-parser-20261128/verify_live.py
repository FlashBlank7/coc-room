from pathlib import Path
import json
root=Path('qa/ordered-parser-20261128')
d=json.loads((root/'live-canonical.json').read_text('utf-8'))
raw=json.loads((root/'live-raw.json').read_text('utf-8'))['module']
station, warehouse=d['locations']; check=d['suggestedChecks'][0]; paint,notice=d['clues']
edges={(e['fromEntityId'],e['toEntityId'],e['kind']) for e in d['relations']}
assert check['difficulty']=='hard'
assert (check['id'],station['id'],'located_at') in edges
assert (check['id'],warehouse['id'],'located_at') not in edges
assert (check['id'],paint['id'],'reveals') in edges
assert not any(a==check['id'] and b==notice['id'] for a,b,k in edges)
assert raw['clues'][1]['check_ids']==[]
assert (notice['id'],warehouse['id'],'located_at') in edges
assert len(d['suggestedChecks'])==1
missing_reference_edges = [edge['id'] for edge in d['relations'] if not edge['sourceRefs']]
source=(root/'synthetic-source.md').read_text('utf-8')
for collection in ['scenes','locations','items','clues','suggestedChecks','relations']:
    for entity in d[collection]:
        for ref in entity['sourceRefs']:
            assert source[ref['start']:ref['end']]==ref['excerpt']
(root/'live-acceptance.json').write_text(json.dumps({'passed':True,'assertions':['one hard check only','check belongs only to station','check reveals paint clue','warehouse notice has no check prerequisite','notice belongs to warehouse','every provided source excerpt matches exact source text'], 'missing_reference_edge_ids':missing_reference_edges,'missing_reference_edge_count':len(missing_reference_edges),'cloud_reparse_of_user_module':False},indent=2),encoding='utf-8')
