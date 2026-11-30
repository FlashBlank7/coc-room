from coc_module_parser.keeper_story_wait import wait_scene


def context(lines):
    source = ("時間安排通常是：\n．遊玩準備：（約10分鐘後）守密人發卡。\n"
              "．戰鬥開始：（約90分鐘後）給玩家下一幕。\n"
              "這座城的故事由此開始。在他們進入鐘樓約45分鐘後，門鈴才會響起。")
    events = [{"eventId": str(i), "sequence": i, "sender": {"gameRole": role, "seatId": role},
               "type": "chat.message", "payload": {"message": message}}
              for i, (role, message) in enumerate(lines)]
    return {"world": {}, "originalSourceText": source, "recentPublicEvents": events}


def test_cues_distinguish_table_schedule_from_story_and_keep_original_offsets():
    c = context([("keeper", "门口，你等了十五分钟，仍没看见他。"), ("investigator", "我在门口等到下一次有动静。")])
    agenda = wait_scene(c)
    assert [row["sequence"] for row in agenda["keeperTimeExcerpts"]] == [0]
    for row in agenda["timedSourceCandidates"]:
        assert c["originalSourceText"][row["start"]:row["end"]] == row["text"]
    clock = next(row for row in agenda["timedSourceCandidates"] if "鐘樓" in row["text"])
    assert not clock["mentionsTableTime"]
    assert next(row for row in agenda["timedSourceCandidates"] if "90" in row["text"])["mentionsTableTime"]


def test_no_advancement_from_player_hope_or_hypothetical_narration():
    agenda = wait_scene(context([("investigator", "我想大概过去十分钟了。"),
                                 ("keeper", "门口，如果过了两小时还没有人来，你仍能另想办法。"),
                                 ("investigator", "我决定在门口等到有变化。")]))
    assert not agenda["keeperTimeExcerpts"]
    assert len(agenda["playersWaiting"]) == 1


def test_an_old_wait_or_a_roll_is_not_a_new_request_to_advance_time():
    for words in ("我不再等待，改去翻书。", "我先等骰点。", "我去翻书。"):
        assert wait_scene(context([("investigator", "我在门口等到援手回来。"), ("keeper", "他们来了。"), ("investigator", words)])) is None
