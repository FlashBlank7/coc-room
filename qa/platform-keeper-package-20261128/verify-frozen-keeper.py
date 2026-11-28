"""Check the real frozen sidecar resources and one actual bounded KP call."""
from pathlib import Path
import hashlib,json,os,subprocess,time
from PyInstaller.archive.readers import CArchiveReader
ROOT=Path('F:/CodeField/coc-room')
QA=ROOT/'qa/platform-keeper-package-20261128'
BINARY=ROOT/'apps/desktop/src-tauri/binaries/module-parser-x86_64-pc-windows-msvc.exe'
archive=CArchiveReader(str(BINARY))
files={key.replace('\\','/'):key for key in archive.toc}
resources=[]
for source in sorted((ROOT/'services/module-parser/src/coc_module_parser/skills').rglob('*.md')):
    name='coc_module_parser/'+source.relative_to(ROOT/'services/module-parser/src/coc_module_parser').as_posix()
    raw=archive.extract(files[name])
    resources.append({'file':name,'matches':raw==source.read_bytes(),'sha256':hashlib.sha256(raw).hexdigest()})
(QA/'frozen-skill-resources.json').write_text(json.dumps({'passed':all(x['matches'] for x in resources),'resources':resources},ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
assert all(x['matches'] for x in resources)
context={'module':{'moduleId':'frozen-platform-smoke','revision':1,'title':'档案室试验','scenes':[],'locations':[],'npcs':[],'clues':[]},'originalSourceText':'原创局面：调查员林默独自在档案室，面前是打开的档案柜。柜内抽屉已经拉开，玩家可以翻找。KP秘密：一张写着“明日午后”的折纸藏在旧纸堆底；需要普通侦查成功后才发现并读到。柜内搜索不涉及SAN、伤害或战斗。','sourceCoverage':'full-original','world':{'lastSequence':1,'investigators':[{'id':'qa-character','name':'林默','allowedChecks':[{'skill':'侦查','target':60}]}],'facts':[],'checkRequests':[],'checkAuthorizations':[],'checkClosures':[],'checkOutcomes':[]},'recentPublicEvents':[{'type':'chat.message','eventId':'frozen-player-1','sequence':1,'sender':{'displayName':'玩家','gameRole':'investigator'},'payload':{'message':'我把柜子里的旧文件仔细翻找一遍。','format':'plain'}}],'trigger':{'kind':'event','id':'frozen-player-1','eventId':'frozen-player-1'}}
request={'id':'frozen-platform-keeper-smoke','action':'generate_keeper_turn','provider':'codex','model':'gpt-6.2-sol','context':json.dumps(context,ensure_ascii=False)}
env=os.environ.copy();env['COC_ROOM_KEEPER_METRICS_DIR']=str(QA/'metrics')
start=time.monotonic()
child=subprocess.run([str(BINARY)],input=json.dumps(request,ensure_ascii=False)+'\n',capture_output=True,text=True,encoding='utf-8',timeout=300,creationflags=subprocess.CREATE_NO_WINDOW,env=env)
messages=[json.loads(line) for line in child.stdout.splitlines() if line.strip()]
result=next((x for x in messages if x.get('type')=='result'),None)
turn=(result or {}).get('result',{}).get('turn',{})
operations=turn.get('operations',[])
checks={'exitZero':child.returncode==0,'resultReceived':result is not None,'ordinaryInvestigationCheck':any(op.get('kind')=='check' and op.get('characterId')=='qa-character' and op.get('skill')=='侦查' and op.get('difficulty')=='regular' for op in operations),'noPrematureOutcome':not any(op.get('kind') in {'checkOutcome','revealClue','ending'} for op in operations),'secretNotPublished':'明日午后' not in json.dumps(turn,ensure_ascii=False)}
report={'scope':'Actual frozen sidecar + actual Codex provider, isolated synthetic context; no room commit, dice, browser, installation or network transport verification','seconds':round(time.monotonic()-start,2),'binarySha256':hashlib.sha256(BINARY.read_bytes()).hexdigest(),'checks':checks,'passed':all(checks.values()),'request':request,'messages':messages,'stderr':child.stderr}
(QA/'frozen-keeper-smoke.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'passed':report['passed'],'checks':checks,'turn':turn,'seconds':report['seconds']},ensure_ascii=False))
assert report['passed']
