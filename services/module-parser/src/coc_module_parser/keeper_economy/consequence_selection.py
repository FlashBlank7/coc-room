"""筛选材料时保留原文触发条件及其后果，并负责全量重试。

补取材料要保留首次发现的证据；行动裁剪策略仍作为独立选项存在。"""
from __future__ import annotations
import json
import os
import re
from copy import deepcopy

from . import capability_binding, settlement_evidence, outcome_composition, scoped_packet
from ..client import InvalidStructureError, ProviderResponseError
from ..keeper_decision_cli import execute_decision
from ..keeper_turn_provider import _KeeperMeasurement
from ..table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV

EXIT = re.compile(r"离开|離開|出门|出門|撤离|撤離|退到|(?:准备|準備|打算|前往|回到|走向|要).{0,25}(?:走廊|门外|門外|室外|楼外|樓外)|\b(?:leav\w*|depart\w*|exit)\b", re.I)
READ_BOOK = re.compile(r"(?:书|書|book).{0,35}(?:读|讀|翻|阅|閱|read)|(?:读|讀|翻|阅|閱|read).{0,35}(?:书|書|book)", re.I)
SUPPLEMENT = """globalTriggers是原文连续完整条件句和所附的后果原文，只是候选，不是已发生事实。必须先对照当前人物/物件/实际阶段；准备离开、已跨出、已经离开分开，不把候选条件自动视为满足。适用中断先于move/scene；一旦确有触发，复苏演出与其SAN、每回合、护甲/伤害/对抗等后果按各自原文处理，不因首次意图不是战斗就漏掉连带机制。首次补材料不提交任何临时效果。
writtenMaterials的moduleHandouts是KP实际持有正文和发布条件，不证明玩家知道；committedArtifacts仅证明相应audience确已公开的body，摘要不是正文。满足查看条件即可给真实原文；译文须其原条件；正文真缺才承认，不能杜撰。"""


def complete_mechanisms(context, windows):
    """Repair extraction boundaries only after matching the original slice."""
    originals=[('original',context.get('originalSourceText'),0)]
    for collection in ('sources','sourceDocuments'):
        originals += [(str(s.get('id',collection)),s.get('text',s.get('content')),0) for s in capability_binding._rows(context['module'].get(collection,[]))]
    originals += [(str(s.get('sourceId','retrieved')),s.get('text'),s.get('start',0)) for s in capability_binding._rows(context.get('retrieval',{}).get('evidence',[]))]
    result=[]
    for row in windows:
        revised=deepcopy(row)
        for source,text,offset in originals:
            if not isinstance(text,str):continue
            start,end=row['start']-offset,row['end']-offset
            if start<0 or text[start:end]!=row['text']:continue
            left=max(max(text.rfind(mark,0,start) for mark in '。！？!?')+1,text.rfind('\n\n',0,start)+2)
            stops=[text.find(mark,end) for mark in '。！？!?']
            right=min([x+1 for x in stops if x>=0] or [len(text)])
            revised.update(source=source,start=offset+left,end=offset+right,text=text[left:right])
            break
        result.append(revised)
    return result


def global_trigger_evidence(context, *, consequences=False):
    sources=[("original",context.get("originalSourceText"),0)]
    for collection in ("sources","sourceDocuments"):
        sources += [(str(s.get("id",collection)),s.get("text",s.get("content")),0) for s in capability_binding._rows(context["module"].get(collection,[]))]
    sources += [(str(s.get("sourceId","retrieved")),s.get("text"),s.get("start",0)) for s in capability_binding._rows(context.get("retrieval",{}).get("evidence",[]))]
    pattern=re.compile(r"(?:如果|若|当|一旦|准备|或者|\bif\b|\bwhen\b|\bbefore\b|\bunless\b).{0,130}(?:离开|走出|跨出|复苏|复活|\bleav\w*|\bdepart\w*|\breviv\w*)",re.I)
    found=[];seen=set()
    for source,text,offset in sources:
        if not isinstance(text,str):continue
        parts=[(i,settlement_evidence._fold(ch)) for i,ch in enumerate(text) if not ch.isspace()]
        flat="".join(part for _,part in parts)
        positions=[i for i,part in parts for _ in part]
        for match in pattern.finditer(flat):
            begin=positions[match.start()];finish=positions[match.end()-1]+1
            left=max(max(text.rfind(mark,0,begin) for mark in "。！？!?")+1,text.rfind("\n\n",0,begin)+2)
            stops=[text.find(mark,finish) for mark in "。！？!?"]
            right=min([x+1 for x in stops if x>=0] or [len(text)])
            condition=text[left:right]
            if not re.search(r"复苏|复活|战斗|攻击|袭击|触发|中断|检定|损失|伤害|死亡|无法|不能|reviv|attack|combat|check|damage|cannot",settlement_evidence._fold(condition),re.I):continue
            key=re.sub(r"\s+","",condition)
            if key in seen:continue
            seen.add(key)
            if consequences:
                # Two complete following sentences, never a synthesized rule
                # or a character-cut fragment. Keep their original offsets.
                for _ in range(2):
                    stops=[text.find(mark,right) for mark in "。！？!?"]
                    following=[x+1 for x in stops if x>=0]
                    if not following:break
                    right=min(following)
            found.append({"source":source,"start":offset+left,"end":offset+right,"text":text[left:right],
                          "conditionEnd":offset+left+len(condition)})
    return found


def build_economy_request(context, *, full=False):
    selected=scoped_packet.build_economy_request(context)
    baseline=outcome_composition.build_economy_request(context)
    packet=scoped_packet.expand_strings(json.loads(selected.prompt))
    original=json.loads(baseline.prompt)
    focus=scoped_packet._focus(selected.context)
    transitioning=bool(EXIT.search(focus) or READ_BOOK.search(focus))
    globals=global_trigger_evidence(selected.context,consequences=transitioning)
    # A possible transition needs the downstream rules available. This does
    # not declare the transition happened or invent any check/target/result.
    if transitioning:
        packet['mechanisms']=original.get('mechanisms',[])
        for key in ('maneuvers','investigatorBuild','possibleOpponentBuilds'):
            if key in original:packet[key]=original[key]
    if full:
        # 回到完整编排时合并首次发现的证据，不能丢掉触发条件和手稿原文。
        safety={k:packet[k] for k in ('writtenMaterials',) if k in packet}
        packet=original|safety
    packet['mechanisms']=complete_mechanisms(selected.context,packet.get('mechanisms',[]))
    packet['globalTriggers']=globals
    request=baseline if full else selected
    request.prompt=capability_binding._dump(scoped_packet._intern_strings(packet) if not full else packet)
    request.diagnostics.update(version=7,bytes=len(request.prompt.encode()),transition_materials=transitioning,
                               global_trigger_windows=len(globals),full_materials=full,complete_v5_fallback=False)
    return request


def instructions(request, *, full=False):
    if full:return settlement_evidence.INSTRUCTIONS+'\n'+SUPPLEMENT
    text=scoped_packet.instructions(request).replace('V6','V7').replace('needFullV5','needFullMaterials')
    text=text.replace('同一真实现场的完整V5重新裁定','同一真实现场的完整V5加上本次已发现的触发、后果和手稿正文重新裁定')
    return text+'\n'+SUPPLEMENT


def decision_schema(request):
    schema=scoped_packet.decision_schema(request)
    schema['properties']['needFullMaterials']=schema['properties'].pop('needFullV5')
    schema['required']=['needFullMaterials' if k=='needFullV5' else k for k in schema['required']]
    return schema


def bind_economy_output(raw,request):
    value=json.loads(raw)
    if value.pop('needFullMaterials',False):raise InvalidStructureError('V7 requested complete materials')
    return scoped_packet.bind_economy_output(capability_binding._dump(value),request)


def generate_economy_keeper_turn(task,*,codex_runner=None,request_id=None,**kwargs):
    if task.provider!='codex':raise ProviderResponseError('This experiment uses Codex.',retryable=False)
    directory=os.environ.get(KEEPER_METRICS_DIRECTORY_ENV)
    for full in (False,True):
        current_id=(request_id+':full-materials') if full and request_id else request_id
        usage=_KeeperMeasurement(directory,task,current_id) if directory else None
        error=None
        try:
            request=build_economy_request(task.context,full=full)
            if usage:usage.record.update(keeper_input_mode='economy-v7-candidate',economy_selection=request.diagnostics,
                request_utf8_bytes=len(request.prompt.encode()),requested_reasoning_effort='low',parent_request_id=request_id if full else None)
            schema=outcome_composition.decision_schema(request) if full else decision_schema(request)
            raw=execute_decision(task.model or 'gpt-6.2-sol',schema,instructions(request,full=full),request.prompt,usage,codex_runner)
            value=json.loads(raw)
            # 补取材料须是空决定，不允许先提交临时发言或动作。
            if not full and value.get('needFullMaterials'):
                if value.get('speech') or value.get('actions'):raise InvalidStructureError('Material retry cannot commit a provisional turn')
                if usage:usage.record['economy_selection']['complete_materials_retry']=True
                continue
            return outcome_composition.bind_economy_output(raw,request) if full else bind_economy_output(raw,request)
        except BaseException as exc:
            error=exc;raise
        finally:
            if usage:usage.finish(error)
