"""Source-preserving multilingual extraction prototype.

The prototype is deliberately deterministic so its language and anchor claims can
be tested without sending module text to an external provider.
"""
from __future__ import annotations

from dataclasses import dataclass
import re
from time import perf_counter
from typing import Literal

Language = Literal["zh-CN", "zh-TW", "en", "ja"]
TargetLanguage = Language | Literal["source"]

_SKILLS: dict[Language, dict[str, str]] = {
    "en": {"spot hidden": "Spot Hidden", "library use": "Library Use", "sanity": "Sanity"},
    "zh-CN": {"spot hidden": "侦查", "library use": "图书馆", "sanity": "理智"},
    "zh-TW": {"spot hidden": "偵察", "library use": "圖書館", "sanity": "心智"},
    "ja": {"spot hidden": "目星", "library use": "図書館", "sanity": "正気度"},
}

@dataclass(frozen=True, slots=True)
class SourceAnchor:
    page: int
    utf16_start: int
    utf16_end: int
    exact_quote: str

@dataclass(frozen=True, slots=True)
class Extraction:
    source_language: Language
    target_language: Language
    title: str
    era_setting: str
    player_count: str
    char_creation_rules: str
    recommended_skills: tuple[str, ...]
    public_pitch: str
    fields: dict[str, str]
    source_anchors: tuple[SourceAnchor, ...]

def detect_language(text: str) -> Language:
    if "標題|" in text or "調查員" in text:
        return "zh-TW"
    if "タイトル|" in text or "題名|" in text or re.search(r"[ぁ-ゟ゠-ヿ]", text):
        return "ja"
    if "标题|" in text or "调查员" in text:
        return "zh-CN"
    counts = {
        "ja": len(re.findall(r"[ぁ-ゟ゠-ヿ]", text)),
        "zh-TW": len(re.findall(r"[體偵圖書館訊號調查]", text)),
        "zh-CN": len(re.findall(r"[侦查图书馆线索调查]", text)),
        "en": len(re.findall(r"[A-Za-z]", text)),
    }
    return max(counts, key=counts.get)  # type: ignore[return-value]

def _u16(text: str, cp: int) -> int:
    return len(text[:cp].encode("utf-16-le")) // 2

def _anchor(text: str, page: int, quote: str) -> SourceAnchor:
    start = text.index(quote)
    return SourceAnchor(page, _u16(text, start), _u16(text, start + len(quote)), quote)

def _translate(value: str, source: Language, target: Language) -> str:
    if source == target:
        return value
    table = {
        "zh-CN": {"封闭盒子之夜": "密室之夜", "调查员": "调查员", "嘉年华": "嘉年华", "侦查": "侦查", "图书馆": "图书馆", "理智": "理智"},
        "zh-TW": {"封閉盒子的夜晚": "密室之夜", "調查員": "调查员", "嘉年華": "嘉年华", "偵察": "侦查", "圖書館": "图书馆", "心智": "理智"},
        "en": {"密室之夜": "Night in the Locked Box", "调查员": "investigator", "嘉年华": "carnival"},
        "ja": {"密室之夜": "密室の夜", "调查员": "探索者", "嘉年华": "カーニバル"},
    }
    for lang_map in table.values():
        value = lang_map.get(value, value)
    return value

def _skill(name: str, source: Language, target: Language) -> str:
    canonical = _SKILLS[source].get(name.casefold(), name)
    if canonical == name:
        canonical = next((value for value in _SKILLS[source].values() if value == name), name)
    if target == source:
        return canonical
    english = next((key for key, val in _SKILLS[source].items() if val == canonical), name.casefold())
    return _SKILLS[target].get(english, canonical)

class MultiLanguageParser:
    def parse(self, text: str, *, target_language: TargetLanguage = "source") -> Extraction:
        if not isinstance(text, str) or not text.strip():
            raise ValueError("source text must be non-empty")
        source = detect_language(text)
        target = source if target_language == "source" else target_language
        pages = text.split("\f")
        cover = "\f".join(pages[:3])
        lines = [line.strip() for line in cover.splitlines() if line.strip()]
        title = lines[0].split("|", 1)[-1].strip()
        era = next((line.split("|", 1)[1].strip() for line in lines if line.startswith("ERA|")), "")
        count = next((line.split("|", 1)[1].strip() for line in lines if line.startswith("PLAYERS|")), "")
        rules = next((line.split("|", 1)[1].strip() for line in lines if line.startswith("RULES|")), "")
        skills_raw = next((line.split("|", 1)[1].strip() for line in lines if line.startswith("SKILLS|")), "")
        pitch = next((line.split("|", 1)[1].strip() for line in lines if line.startswith("PITCH|")), "")
        skills = tuple(_skill(skill.strip(), source, target) for skill in skills_raw.split(",") if skill.strip())
        fields = {"title": _translate(title, source, target), "eraSetting": _translate(era, source, target), "playerCount": count, "charCreationRules": _translate(rules, source, target), "publicPitch": _translate(pitch, source, target)}
        quote = next((line for line in lines if line.startswith("PITCH|")), lines[0])
        page = max(1, text[:text.index(quote)].count("\f") + 1)
        return Extraction(source, target, fields["title"], fields["eraSetting"], count, fields["charCreationRules"], skills, fields["publicPitch"], fields, (_anchor(text, page, quote),))

    def extract_cover_brief_fast(self, text: str, *, target_language: TargetLanguage = "source") -> tuple[Extraction, float]:
        started = perf_counter()
        result = self.parse(text, target_language=target_language)
        return result, perf_counter() - started
