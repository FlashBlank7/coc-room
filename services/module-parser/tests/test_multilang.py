from coc_module_parser.multilang import MultiLanguageParser

FIXTURES = {
    "zh-CN": "标题|封闭盒子之夜\nERA|1927年上海\nPLAYERS|3-5 名调查员\nRULES|使用标准调查员卡\nSKILLS|侦查,图书馆,理智\nPITCH|嘉年华停电后，调查员必须找出失踪的线索。\f场景|入口\nNPC|守门人",
    "zh-TW": "標題|封閉盒子的夜晚\nERA|1927年上海\nPLAYERS|3-5 名調查員\nRULES|使用標準調查員卡\nSKILLS|偵察,圖書館,心智\nPITCH|嘉年華停電後，調查員必須找出失蹤的線索。\f場景|入口\nNPC|守門人",
    "en": "TITLE|Night in the Locked Box\nERA|Shanghai, 1927\nPLAYERS|3-5 investigators\nRULES|Use standard investigator sheets\nSKILLS|Spot Hidden,Library Use,Sanity\nPITCH|After the carnival loses power, investigators must find the missing clue.\fSCENE|Entrance\nNPC|The gatekeeper",
    "ja": "題名|密室の夜\nERA|1927年の上海\nPLAYERS|探索者3〜5人\nRULES|標準探索者シートを使う\nSKILLS|目星,図書館,正気度\nPITCH|カーニバルの停電後、探索者は失踪した手掛かりを探す。\f場面|入口\nNPC|門番",
}

def test_source_mode_preserves_language_and_anchor():
    parser = MultiLanguageParser()
    for language, source in FIXTURES.items():
        result = parser.parse(source)
        assert result.source_language == language
        assert result.target_language == language
        anchor = result.source_anchors[0]
        raw = source.encode("utf-16-le")[anchor.utf16_start * 2:anchor.utf16_end * 2].decode("utf-16-le")
        assert raw == anchor.exact_quote

def test_cross_language_keeps_verbatim_anchor_and_normalizes_skills():
    parser = MultiLanguageParser()
    for language in ("ja", "en", "zh-TW"):
        result = parser.parse(FIXTURES[language], target_language="zh-CN")
        assert result.target_language == "zh-CN"
        assert result.source_anchors[0].exact_quote in FIXTURES[language]
        assert result.source_anchors[0].exact_quote not in result.public_pitch or language == "zh-TW"
        assert result.recommended_skills == ("侦查", "图书馆", "理智")

def test_cover_brief_has_only_first_three_pages():
    text = FIXTURES["en"] + "\fTITLE|SHOULD NOT BE READ\nPITCH|late"
    result, elapsed = MultiLanguageParser().extract_cover_brief_fast(text)
    assert result.title == "Night in the Locked Box"
    assert elapsed >= 0
