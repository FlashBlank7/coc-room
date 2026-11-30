from coc_module_parser.keeper_witness_questions import witness_questions


def context(questions, cast=("小陳琳",), upcoming=""):
    catalog = [{"id": str(i), "name": name, "kind": "npc"} for i, name in enumerate(cast)]
    return {"module": {"npcs": []}, "retrieval": {"catalog": catalog},
            "originalSourceText": "小陳琳守著櫃台。\n他沒有看到入口。",
            "world": {"tableSeats": [{"occupantSeatId": seat, "gameRole": role, "characterId": seat}
                                    for seat, role in [("one", "investigator"), ("two", "investigator"), ("k", "keeper")]],
                      "investigators": [{"id": "one", "name": upcoming or "谢雨"}]},
            "recentPublicEvents": [{"eventId": str(i), "sequence": i, "type": "chat.message",
                                    "sender": {"seatId": who}, "payload": {"message": text}}
                                   for i, (who, text) in enumerate(questions)]}


def test_other_players_action_does_not_erase_a_direct_question():
    subject = context([("one", "陈琳，你何时到的？"), ("two", "我检查门框。")])
    question, = witness_questions(subject)
    assert question["speaker"] == "one" and question["npcName"] == "小陳琳"
    for row in question["sourceMatches"]:
        assert subject["originalSourceText"][row["start"]:row["end"]] == row["quote"]


def test_only_current_explicit_unique_witness_is_eligible():
    assert not witness_questions(context([("one", "你知道陈琳来过吗？")]))
    assert not witness_questions(context([("one", "陈琳，你何时到的？")], cast=("小陳琳", "老陳琳")))
    assert not witness_questions(context([("one", "陈琳，你何时到的？")], upcoming="陈琳"))
    assert not witness_questions(context([("one", "陈琳，你何时到的？"), ("k", "已经问过，我十点到。"), ("two", "我等一会。")]))


def test_multiple_askers_keep_their_actual_words():
    qs = witness_questions(context([("one", "请问陈琳，几点到的？"), ("two", "王医生，您看到什么？")],
                                      cast=("小陳琳", "王醫生")))
    assert [(q["speaker"], q["quote"]) for q in qs] == [("one", "请问陈琳，几点到的？"), ("two", "王医生，您看到什么？")]

