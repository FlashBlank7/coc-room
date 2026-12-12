import json
import subprocess

import pytest
from pathlib import Path

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_economy import outcome_composition as v5, scoped_packet as v6, consequence_selection as v7
from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask, generate_keeper_turn
from test_keeper_capability_binding import EVENT, scenario


def test_unicode_expansion_does_not_erase_conditions_and_consequences_keep_exact_source_offsets():
    context=scenario()
    text='ﬀ背景。\n若访客准备离开，机器复苏。身体开始发光。旁观者需要理智检定。结尾。'
    context['originalSourceText']=text
    found=v7.global_trigger_evidence(context,consequences=True)
    assert len(found)==1
    row=found[0]
    assert '身体开始发光。旁观者需要理智检定。' in row['text']
    assert row['text']==text[row['start']:row['end']]
    assert text[row['start']:row['conditionEnd']].endswith('机器复苏。')


def test_possible_departure_protects_downstream_rules_without_claiming_actual_departure():
    context=scenario()
    context['originalSourceText']='如果客人准备离开，守卫复活。需要SAN检定，失败损失1D4。护甲2。每轮造成1点伤害。'
    context['retrieval']={'evidence':[]}
    context['module']['sources']=[]
    context['module']['sourceDocuments']=[]
    context['trigger']={'kind':'event','eventId':EVENT}
    context['recentPublicEvents']=[{'eventId':EVENT,'sequence':10,'type':'chat.message','sender':{'seatId':'human','gameRole':'investigator'},'payload':{'message':'我准备到门外等。'}}]
    packet=v6.expand_strings(json.loads(v7.build_economy_request(context).prompt))
    baseline=json.loads(v5.build_economy_request(context).prompt)
    assert [m['kind'] for m in packet['mechanisms']]==[m['kind'] for m in baseline['mechanisms']]
    assert all(m['text'] in context['originalSourceText'] for m in packet['mechanisms'] if m['source']=='original')
    assert '准备离开' in packet['globalTriggers'][0]['text']
    assert packet['events']==baseline['events']


def test_cut_failure_clause_is_extended_from_exact_original_without_inventing_dice():
    text='背景。心智损失：看见机器复苏时检定，成功损失1点，失败损失1D6点。其他内容。'
    context=scenario();context['originalSourceText']=text
    begin=text.index('心智');end=text.index('失1D6')
    selected=[{'kind':'armor-damage','source':'original','start':begin,'end':end,'text':text[begin:end]}]
    repaired=v7.complete_mechanisms(context,selected)[0]
    assert repaired['text'].endswith('失败损失1D6点。')
    assert repaired['text']==text[repaired['start']:repaired['end']]


@pytest.mark.parametrize("provisional", [False, True], ids=["empty-retry", "reject-provisional"])
def test_full_material_retry_retains_discovered_trigger_and_manual_usage_for_both_calls(monkeypatch, tmp_path, provisional):
    context=scenario()
    context['keeperInputMode']='economy'
    context['originalSourceText']='如果客人准备离开，守卫复活。需要SAN检定。'
    context['trigger']={'kind':'event','eventId':EVENT}
    context['recentPublicEvents']=[{'eventId':EVENT,'sequence':10,'type':'chat.message','sender':{'seatId':'human','gameRole':'investigator'},'payload':{'message':'我准备到门外等。'}}]
    packets=[]
    def runner(command,**kwargs):
        packets.append(v6.expand_strings(json.loads(kwargs['input'])))
        raw={'speech':[],'actions':[],'needFullMaterials':True} if len(packets)==1 else {'speech':[{'at':'l1','text':'门口传来响动。'}],'actions':[]}
        if provisional and len(packets) == 1:
            raw["speech"] = [{"at": "l1", "text": "这段临时发言不能发布。"}]
        Path(command[command.index('--output-last-message')+1]).write_text(json.dumps(raw),encoding='utf8')
        return subprocess.CompletedProcess(command,0,stdout='{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}\n')
    monkeypatch.setenv('COC_ROOM_EXPERIMENTAL_KEEPER_VERSION','7')
    monkeypatch.setenv('COC_ROOM_KEEPER_METRICS_DIR',str(tmp_path))
    task = GenerateKeeperTurnTask(provider="codex", model="gpt-6.2-sol", context=json.dumps(context))
    if provisional:
        with pytest.raises(InvalidStructureError, match="Material retry cannot commit a provisional turn"):
            generate_keeper_turn(task, codex_runner=runner, request_id="same-prefix")
        assert len(packets) == 1
        return
    turn = generate_keeper_turn(task, codex_runner=runner, request_id="same-prefix")
    assert turn.operations[0].text=='门口传来响动。'
    assert packets[0]['globalTriggers']==packets[1]['globalTriggers']
    assert all(row['text'] in context['originalSourceText'] for row in packets[1]['globalTriggers'])
    receipts=[json.loads(line) for line in (tmp_path/'keeper-calls.jsonl').read_text(encoding='utf8').splitlines()]
    assert [r['request_id'] for r in receipts]==['same-prefix','same-prefix:full-materials']
    assert receipts[1]['parent_request_id']=='same-prefix'
