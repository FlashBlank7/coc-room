import json

from coc_module_parser.keeper_economy.roll_ledger_decision import build_economy_request, decision_schema
from test_keeper_capability_binding import scenario, ROLL


def record(value, *, settled, matching_dice=True):
    world = value["world"]
    world["checkRequests"] = [{"requestId": "actual", "characterId": "actor", "skillName": "SAN", "reason": "看见第一次异象。"}]
    world["checkAuthorizations"] = [{"requestId": "actual", "target": 47, "resolvedByEventId": ROLL, "resolvedSuccess": True}]
    result = {"check": {"roll": 11, "outcome": "hard", "success": True}}
    value["recentPublicEvents"] = [{"eventId": ROLL, "sequence": 7, "type": "dice.result", "payload": {
        "checkRequestId": "actual" if matching_dice else "another-request", "result": result}},
        {"type": "chat.message", "sequence": 8, "payload": {"message": "我记得掷了99。"}}]
    if settled:
        world["checkOutcomes"] = [{"requestId": "actual", "text": "这次已描述。"}]


def test_finished_roll_stays_visible_even_when_it_is_not_an_available_action():
    value = scenario()
    record(value, settled=True)
    request = build_economy_request(value)
    view = json.loads(request.prompt)
    assert view["rolled"]["rows"] == [["梅", "SAN", "看见第一次异象。", 11, 47, True, "hard", True, 7]]
    assert not any(b["kind"] == "checkOutcome" for b in request.bindings.values())
    assert any(b["kind"] == "check" for b in request.bindings.values())  # a genuinely new incident can be checked


def test_shows_pending_resolution_and_does_not_offer_an_illegal_new_check():
    value = scenario()
    record(value, settled=False)
    request = build_economy_request(value)
    assert any(b["kind"] == "checkOutcome" for b in request.bindings.values())
    assert not any(b["kind"] == "check" for b in request.bindings.values())
    assert json.loads(request.prompt)["actors"]["rows"][0][-1] is None
    assert decision_schema(request)["properties"]["actions"]["items"]["properties"]["ref"]["enum"] == list(request.bindings)


def test_incomplete_dice_link_does_not_pretend_the_number_is_known():
    value = scenario()
    record(value, settled=True, matching_dice=False)
    row = json.loads(build_economy_request(value).prompt)["rolled"]["rows"][0]
    assert row[3] is None and row[5] is True


def test_pending_player_request_can_be_authorized_only_for_its_own_skill():
    value = scenario()
    value["world"]["checkRequests"] = [{"requestId": "open", "characterId": "actor", "skillName": "skill-34"}]
    request = build_economy_request(value)
    binding = next(b for b in request.bindings.values() if b["kind"] == "check")
    assert binding["allowed"] == {"skill-34": 54}
