import pytest

from dialogue import admit, render_dialogue


def context(text, *, event_type="chat.message", asks=()):
    speaker = {"seatId": "pat", "gameRole": "investigator"}
    event = {"eventId": "evt", "type": event_type, "sender": speaker, "payload": {"message": text}}
    seats = [{"tableSeatId": "p1", "occupantSeatId": "pat", "gameRole": "investigator"},
             {"tableSeatId": "p2", "occupantSeatId": "sam", "gameRole": "investigator"}]
    return {"world": {"viewpoint": {"locationsBySeat": {"pat": "阁楼", "sam": "前厅"}},
                      "tableSeats": seats, "checkRequests": list(asks)}, "trigger": {"kind": "event", "eventId": "evt"},
            "recentPublicEvents": [event]}


def test_speech_is_scoped_to_speakers_current_location():
    bound, _ = admit(context("我问她今天还好吗？"))
    assert bound.destination is None
    turn = render_dialogue({"choice": "reply", "text": "她点了点头。"}, bound)
    assert turn == {"narration": "", "operations": [{"kind": "observe", "location": "阁楼", "text": "她点了点头。"}]}
    with pytest.raises(ValueError):
        render_dialogue({"choice": "arriveAndReply", "text": "我到了。"}, bound)


def test_reunion_carries_exact_speakers_original_basis():
    line = "我回到前厅，问萨姆他要不要咖啡。"
    # A conditional invitation in a mixed statement is deliberately escalated.
    assert admit(context(line))[0] is None
    line = "我回到前厅，问萨姆咖啡在哪里。"
    bound, _ = admit(context(line))
    turn = render_dialogue({"choice": "arriveAndReply", "text": "你在前厅开了口。"}, bound)
    assert turn["operations"][0]["basis"] == [{"tableSeatId": "p1", "eventId": "evt", "quote": line}]
    assert turn["operations"][1]["location"] == "前厅"


@pytest.mark.parametrize("case", [context("我问他伤势怎么样。", asks=[{"requestId":"pending"}]),
                                  context("我回到新房间问那人。"), context("我问过就离开。"),
                                  context("我问她。", event_type="dice.result")])
def test_unsafe_or_uncertain_states_go_directly_to_standard(case):
    assert admit(case)[0] is None
