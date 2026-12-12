import json

import pytest

from coc_module_parser.client import InvalidStructureError
from coc_module_parser.keeper_economy.outcome_composition import build_economy_request, bind_economy_output
from test_keeper_capability_binding import EVENT, ROLL, scenario, call, output
from test_keeper_check_ledger import record


def test_compound_check_requires_exact_real_outcome_and_compiles_in_execution_order():
    value = scenario()
    record(value, settled=False)
    request = build_economy_request(value)
    new = call(request, "afterOutcome", detail="skill-8|hard|-1")
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([new]), request)
    old = call(request, "checkOutcome")
    native = bind_economy_output(output([new, old]), request)
    assert [o.kind for o in native.operations] == ["checkOutcome", "check"]
    assert native.operations[0].requestId == "actual"
    assert native.operations[1].penaltyDice == 1 and native.operations[1].skill == "skill-8"
    assert native.operations[1].requestId is None
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([old, call(request, "afterOutcome", detail="SAN|regular")]), request)


def test_pending_die_cannot_be_bypassed_and_invalid_modifiers_rejected():
    value = scenario()
    record(value, settled=False)
    del value["world"]["checkAuthorizations"][0]["resolvedByEventId"]
    request = build_economy_request(value)
    assert not any(b["kind"] in {"afterOutcome", "check", "checkOutcome"} for b in request.bindings.values())
    request = build_economy_request(scenario())
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([call(request, "check", detail="SAN|regular|+3")]), request)
    with pytest.raises(InvalidStructureError):
        bind_economy_output(output([call(request, "check", detail="not-a-skill|regular|-1")]), request)
    packet = json.loads(request.prompt)
    ref = next(r[2]["skills"] for r in packet["capabilities"]["rows"] if r[1] == "check")
    assert "SAN" in packet["skills"][ref]


def test_private_npc_answer_is_scoped_to_current_speaker_without_moving_any_seat():
    value = scenario()
    value["trigger"] = {"kind": "event", "eventId": EVENT}
    quote = "如果她愿意，我想低声问她昨晚听见了什么。"
    value["world"]["hearingAuthorizations"] = [
        {"eventId": EVENT, "speakerSeatId": "human", "quote": quote, "tableSeatIds": ["table", "far"]}]
    value["world"]["tableSeats"].append({"tableSeatId": "far", "occupantSeatId": "friend", "gameRole": "investigator"})
    value["world"]["viewpoint"]["locationsBySeat"]["friend"] = "温室"
    request = build_economy_request(value)
    offer = json.loads(request.prompt)["privateExchange"]
    words = [{"at": offer["at"], "text": "昨晚我听见过一阵钟声。"}]
    answer = bind_economy_output(output(speech=words), request)
    assert len(answer.operations) == 1
    assert answer.operations[0].heardBy == ["table"] and answer.operations[0].hearingBasis.quote == quote
    assert not any(b["kind"] == "viewpoint" for b in request.bindings.values())
    check = bind_economy_output(output([call(request, "check", detail="skill-8|regular")], words), request)
    assert all(op.heardBy == ["table"] for op in check.operations)
    value["trigger"]["eventId"] = ROLL
    public = build_economy_request(value)
    assert "privateExchange" not in json.loads(public.prompt)
    assert bind_economy_output(output(speech=words), public).operations[0].heardBy is None


def test_maneuver_retrieves_named_stat_blocks_without_borrowing_another_npcs_build():
    value = scenario()
    value["originalSourceText"] = "巨像\nSTR 90、CON 100\nHP 20、體格 3\n守门人\nSTR 65、CON 70\nHP 14、體格 1\n幻影\nSTR 50\nHP 5\n"
    value["recentPublicEvents"] = [{"eventId": EVENT, "sequence": 10, "type": "chat.message",
                                     "sender": {"seatId": "human"}, "payload": {"message": "想绊倒守门人。"}}]
    rows = json.loads(build_economy_request(value).prompt)["possibleOpponentBuilds"]
    assert [(r["name"], r["entry"]) for r in rows] == [("守门人", "體格 1"), ("巨像", "體格 3")]
    for row in rows:
        assert value["originalSourceText"][row["start"]:row["end"]].endswith(row["entry"])
    value["recentPublicEvents"][0]["payload"]["message"] = "我问他今天几点开门。"
    assert "possibleOpponentBuilds" not in json.loads(build_economy_request(value).prompt)


def test_group_check_only_expands_the_selected_eligible_people_at_the_same_place():
    from copy import deepcopy
    value = scenario()
    world = value["world"]
    world["collectGroupRolls"] = True
    for name, place in (("同伴", "气闸"), ("远处", "温室")):
        actor = deepcopy(world["investigators"][0])
        actor.update(id=name, name=name)
        world["investigators"].append(actor)
        world["tableSeats"].append({"tableSeatId": name, "occupantSeatId": name, "characterId": name, "name": name, "gameRole": "investigator"})
        world["viewpoint"]["locationsBySeat"][name] = place
    request = build_economy_request(value)
    refs = {b["characterId"]: k for k, b in request.bindings.items() if b["kind"] == "check"}
    group = call(request, "groupCheck", detail="SAN|regular", evidence=[refs["actor"], refs["同伴"]])
    turn = bind_economy_output(output([group]), request)
    assert [op.characterId for op in turn.operations] == ["actor", "同伴"]
    assert all(op.collectTogether and op.skill == "SAN" for op in turn.operations)
    for bad in ([refs["actor"]], [refs["actor"], refs["actor"]], [refs["actor"], refs["远处"]]):
        with pytest.raises(InvalidStructureError):
            bind_economy_output(output([{**group, "evidence": bad}]), request)
