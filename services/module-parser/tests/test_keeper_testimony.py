from coc_module_parser.keeper_testimony import testimony_evidence as evidence


def test_cross_script_key_holder_and_last_witnessed_speech_remain_distinct():
    source = "邻居在晒衣服。管理人取出鑰匙打開了房門。食堂桌子上有一份菜單。"
    lines = [("keeper", 1, "邻居说她有钥匙。"), ("investigator", 2, "我想问，能用备用钥匙开门吗？")]
    context = {"world": {}, "originalSourceText": source, "recentPublicEvents": [
        {"eventId": str(n), "sequence": n, "type": "chat.message", "sender": {"gameRole": role},
         "heardBy": ["door"], "payload": {"message": text}} for role, n, text in lines]}
    result = evidence(context)
    assert "管理人取出鑰匙打開了房門。" in result["original"][0]["text"]
    assert all(source[x["start"]:x["end"]] == x["text"] for x in result["original"])
    assert result["priorKeeperSpeech"][0]["heardBy"] == ["door"]
    assert "邻居说她有钥匙" in result["priorKeeperSpeech"][0]["text"]
    context["recentPublicEvents"].pop()
    assert evidence(context) is None
