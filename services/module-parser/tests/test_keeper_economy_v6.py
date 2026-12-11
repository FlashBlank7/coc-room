import json
import subprocess

import pytest

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_economy import outcome_composition as v5, scoped_packet as v6
from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask, generate_keeper_turn
from test_keeper_capability_binding import EVENT, scenario, call, output
from test_keeper_check_ledger import record


def test_shared_literals_are_exact_and_only_repeated_long_values_are_interned():
    text = "同一个准确原句。" * 30
    original = {"one": text, "two": [text], "literal": "t1", "short": ["a", "a"]}
    packed = v6._intern_strings(original)
    assert packed["one"] == {"textRef": "t1"}
    assert v6.expand_strings(packed) == original


def test_global_conditions_are_exact_and_preparation_is_not_rewritten_as_departure():
    context = scenario()
    text = "背景。\n如果客人准备携带钥匙离开，\n房中的机器就会复苏。\n这并不说明客人已经离开。"
    context["originalSourceText"] = text
    quotes = v6.global_trigger_evidence(context)
    assert any("准备携带钥匙离开" in q["text"] for q in quotes)
    for quote in quotes:
        assert text[quote["start"]:quote["end"]] == quote["text"]
    assert not any(q["text"].startswith("这并不说明") for q in quotes)


def test_original_written_body_is_read_without_promoting_translation_or_summary_to_publication():
    context = scenario()
    context["module"]["handouts"] = [{"id": "other-scroll", "name": "访客附件甲", "description": "看到桌上铜片即可获得。", "content": "原符号 ΩΔ"},
                                    {"id": "translation", "name": "访客附件乙", "description": "古语成功后。", "content": "译文"}]
    context["world"]["artifacts"] = [{"artifactId": "committed", "title": "铜片外观", "body": "铜片上有原符号。", "audience": {"kind": "room"}}]
    packet = {"entities": [["c", "clue", "铜片", "交给玩家访客附件甲。"]]}
    materials = v6.written_materials(context, packet, "我看铜片上的原符号。")
    assert len(materials["moduleHandouts"]) == 1
    assert materials["moduleHandouts"][0]["content"] == "原符号 ΩΔ"
    assert materials["moduleHandouts"][0]["state"] == "keeper-source-not-proof-of-publication"
    assert materials["committedArtifacts"][0]["body"] == "铜片上有原符号。"


def test_same_real_roll_and_after_outcome_still_bind_and_all_history_is_preserved():
    context = scenario()
    record(context, settled=False)
    baseline = v5.build_economy_request(context)
    candidate = v6.build_economy_request(context)
    assert candidate.bindings == baseline.bindings
    packet = v6.expand_strings(json.loads(candidate.prompt))
    before = json.loads(baseline.prompt)
    for key in ("events", "checks", "facts", "source", "manualPending", "rewardExecution", "freeDice"):
        assert packet[key] == before[key]
    native = v6.bind_economy_output(output([call(candidate, "checkOutcome"), call(candidate, "afterOutcome", detail="skill-8|hard|-1")]), candidate)
    assert [op.kind for op in native.operations] == ["checkOutcome", "check"]
    assert native.operations[1].penaltyDice == 1


def test_settled_index_keeps_every_real_number_reason_person_and_sequence():
    context = scenario()
    record(context, settled=True)
    before = json.loads(v5.build_economy_request(context).prompt)["rolled"]
    packet = v6.expand_strings(json.loads(v6.build_economy_request(context).prompt))
    old = packet["settledRolls"]
    at = before["columns"].index("described")
    assert [r[:at] + [True] + r[at:] for r in old["rows"]] == before["rows"]
    assert not packet["rolled"]["rows"]


def test_private_scope_and_global_interrupts_survive_ordinary_npc_action():
    context = scenario()
    quote = "我低声问证人刚才的声音。"
    context["trigger"] = {"kind": "event", "eventId": EVENT}
    context["world"]["hearingAuthorizations"] = [{"eventId": EVENT, "speakerSeatId": "human", "quote": quote, "tableSeatIds": ["table"]}]
    baseline = v5.build_economy_request(context)
    candidate = v6.build_economy_request(context)
    a = json.loads(baseline.prompt)
    b = v6.expand_strings(json.loads(candidate.prompt))
    assert b["privateExchange"] == a["privateExchange"]
    assert [m for m in b["mechanisms"] if m["kind"] == "conditional-trigger"] == [m for m in a["mechanisms"] if m["kind"] == "conditional-trigger"]
    reply = v6.bind_economy_output(output(speech=[{"at": b["occupied"][0], "text": "我只听见一声钟响。"}]), candidate)
    assert reply.operations[0].heardBy == ["table"]


@pytest.mark.parametrize("provisional", [False, True], ids=["empty-retry", "reject-provisional"])
def test_explicit_missing_material_retries_exact_original_v5_and_accounts_both_calls(monkeypatch, tmp_path, provisional):
    context = scenario()
    context["keeperInputMode"] = "economy"
    task = GenerateKeeperTurnTask(provider="codex", model="gpt-6.2-sol", context=json.dumps(context))
    expected = v5.build_economy_request(context).prompt
    calls = []
    def runner(command, **kwargs):
        from pathlib import Path
        calls.append(kwargs["input"])
        if len(calls) == 1:
            raw = {"speech": [], "actions": [], "needFullV5": True}
            if provisional:
                raw["speech"] = [{"at": "l1", "text": "这段临时发言不能发布。"}]
        else:
            raw = {"speech": [{"at": "l1", "text": "风仍在窗外吹。"}], "actions": []}
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(raw), encoding="utf8")
        return subprocess.CompletedProcess(command, 0, stdout='{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10}}\n')
    monkeypatch.setenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", "6")
    monkeypatch.setenv("COC_ROOM_KEEPER_METRICS_DIR", str(tmp_path))
    if provisional:
        with pytest.raises(InvalidStructureError, match="A material fallback cannot also commit a provisional reply"):
            generate_keeper_turn(task, codex_runner=runner, request_id="pair")
        assert len(calls) == 1
        return
    native = generate_keeper_turn(task, codex_runner=runner, request_id="pair")
    assert native.operations[0].text == "风仍在窗外吹。"
    assert len(calls) == 2 and calls[1] == expected
    rows = [json.loads(line) for line in (tmp_path / "keeper-calls.jsonl").read_text(encoding="utf8").splitlines()]
    assert [r["request_id"] for r in rows] == ["pair", "pair:v5-fallback"]
    assert rows[0]["economy_selection"]["complete_v5_fallback"] is True
