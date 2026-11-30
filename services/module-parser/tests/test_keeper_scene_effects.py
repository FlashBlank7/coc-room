from coc_module_parser.keeper_scene_effects import recorded_effects


def test_original_ruling_and_explicit_recovery_outlive_location_updates():
    texts = ["甲的发作表现为逃避，骰出 8 回合。"] + ["全队在走廊。"] * 11 + ["甲已经恢复清醒。"]
    world = {"investigators": [{"name": "甲"}], "facts": [
        {"eventId": str(i), "text": text} for i, text in enumerate(texts)]}
    assert recorded_effects(world) == {"history": [texts[0], texts[-1]], "earlierOmitted": 0}


def test_chat_and_uncommitted_records_cannot_impose_symptoms():
    world = {"investigators": [{"name": "甲"}], "facts": [{"text": "甲突然昏迷。"}],
             "messages": [{"text": "刚刚好像有人疯狂发作。"}]}
    assert recorded_effects(world) is None
