from coc_module_parser.keeper_initiative import initiative_evidence


def source_context(text, speech):
    return {"module": {}, "originalSourceText": text, "trigger": {}, "world": {"investigators": [
        {"name": "小周", "characteristics": {"dex": 62}}]}, "recentPublicEvents": [
            {"sequence": 1, "eventId": "a", "type": "chat.message", "payload": {"message": speech}}]}


def test_stat_blocks_stay_attached_to_names_and_exact_original_offsets():
    source = "管理员\nSTR 50、DEX 65、INT 65\n旧列车的守卫\nSTR 70、DEX 30、INT 45\n两人按敏捷排列行动顺序。"
    value = initiative_evidence(source_context(source, "守卫已经加入战斗，我想知道本回合敏捷顺序。"))
    assert value["currentSheetDEX"] == [{"name": "小周", "dex": 62}]
    assert {(a["label"], a["dex"]) for a in value["candidateStatBlocks"]} == {("管理员", 65), ("旧列车的守卫", 30)}
    for row in value["candidateStatBlocks"] + value["sourceOrderClauses"]:
        assert source[row["start"]:row["end"]] == row["text"]


def test_no_rank_or_stat_invented_from_room_talk():
    source = "敏捷顺序需要参阅附表。"
    ctx = source_context(source, "敌方的敏捷是多少？有人猜是九十。")
    assert initiative_evidence(ctx)["candidateStatBlocks"] == []
    assert initiative_evidence(source_context(source, "我在这里等信。")) is None
