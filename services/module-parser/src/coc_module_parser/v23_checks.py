"""检定的确定性规范化；不依赖流水线类型，避免编译器循环导入。"""
from __future__ import annotations

import json
import re
import unicodedata
from collections import Counter, defaultdict
from copy import deepcopy
from typing import Any, Protocol, TypeVar

from .v2_models import validate_stage2_input


class _EntryLike(Protocol):
    collection: str
    scope: str
    raw: dict[str, Any]
    id: str
    world: bool


class _Resolver(Protocol):
    def resolve(self, key: str, kinds: tuple[str, ...], scope: str) -> str: ...


_EntryT = TypeVar("_EntryT", bound=_EntryLike)


# 只收录明确的 CoC 同义词；未知或自定义专长保留，避免猜测技能含义。
_SKILLS = {
    "理智": "理智|心智|san|sanity|sanity check|理智检定|心智检定",
    "侦查": "侦查|侦察|識破|识破|spot hidden",
    "图书馆使用": "图书馆使用|图书馆利用|图书馆|library use",
    "聆听": "聆听|listen",
    "心理学": "心理学|psychology",
    "说服": "说服|persuade",
    "话术": "话术|fast talk",
    "取悦": "取悦|取悅|魅惑|charm",
    "恐吓": "恐吓|intimidate",
    "信用评级": "信用评级|credit rating",
    "闪避": "闪避|dodge",
    "斗殴": "斗殴|格斗|格斗(斗殴)|fighting|brawl|fighting (brawl)|fighting(brawl)",
    "会计": "会计|accounting", "人类学": "人类学|anthropology",
    "估价": "估价|鑑定|鉴定|appraise", "考古学": "考古学|archaeology|archeology",
    "攀爬": "攀爬|climb", "计算机使用": "计算机使用|电脑使用|computer use",
    "克苏鲁神话": "克苏鲁神话|cthulhu mythos", "乔装": "乔装|偽装|伪装|disguise",
    "汽车驾驶": "汽车驾驶|驾驶汽车|开车|drive auto", "电气维修": "电气维修|电器维修|electrical repair",
    "电子学": "电子学|electronics", "急救": "急救|first aid",
    "历史": "历史|history", "跳跃": "跳跃|jump", "法律": "法律|law",
    "锁匠": "锁匠|开锁|locksmith", "机械维修": "机械维修|mechanical repair",
    "医学": "医学|medicine", "博物学": "博物学|自然学|natural world|natural history",
    "导航": "导航|navigate", "神秘学": "神秘学|神祕学|occult", "操作重型机械": "操作重型机械|operate heavy machinery",
    "精神分析": "精神分析|psychoanalysis", "骑术": "骑术|ride",
    "妙手": "妙手|sleight of hand", "潜行": "潜行|stealth",
    "游泳": "游泳|swim", "投掷": "投掷|throw", "追踪": "追踪|track",
}
_TRADITIONAL = str.maketrans({
    "偵": "侦", "圖": "图", "書": "书", "館": "馆", "聆": "聆", "聽": "听",
    "學": "学", "說": "说", "話": "话", "術": "术", "嚇": "吓", "評": "评",
    "級": "级", "閃": "闪", "鬥": "斗", "毆": "殴", "檢": "检", "定": "定",
    "會": "会", "計": "计", "類": "类", "價": "价", "腦": "脑", "機": "机",
    "蘇": "苏", "魯": "鲁", "喬": "乔", "裝": "装", "車": "车", "駕": "驾",
    "駛": "驶", "電": "电", "氣": "气", "維": "维", "修": "修", "歷": "历",
    "躍": "跃", "鎖": "锁", "開": "开", "醫": "医", "導": "导", "騎": "骑",
    "潛": "潜", "擲": "掷", "蹤": "踪", "損": "损",
})


def _skill_key(value: str) -> str:
    # 与共享技能目录相同，分隔符仅参与匹配，不改写自定义专长。
    return re.sub(r"[\s_-]+", "", value.casefold())


_ALIASES = {_skill_key(alias): canonical for canonical, names in _SKILLS.items() for alias in names.split("|")}
_LOSS = re.compile(r"^(.+?)\s*\(\s*(?:损失\s*)?(\d+(?:d\d+)?(?:[+-]\d+)?)\s*/\s*"
                   r"(\d+(?:d\d+)?(?:[+-]\d+)?)\s*(?:(?:心智|理智|san(?:ity)?)?\s*损失)?\s*\)$", re.I)
_CARRIERS = {"scene": "scenes", "location": "locations", "item": "items", "npc": "npcs",
             "clue": "clues", "edge": "locationEdges"}
_PARTICIPANTS = {"tool_item": "items", "target_location": "locations", "target_npc": "npcs",
                 "target_edge": "locationEdges"}


def _skill_text(value: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", value).translate(_TRADITIONAL).split())


def normalize_skill(value: str) -> str:
    """繁英技能转常用简体；数值损失由准备阶段单独处理，不混入技能名。"""
    if not isinstance(value, str):
        raise TypeError("skill must be a string")
    text = _skill_text(value)
    loss = _LOSS.fullmatch(text)
    if loss and _ALIASES.get(_skill_key(loss[1])) == "理智":
        text = loss[1].strip()
    key = _skill_key(text)
    if key in _ALIASES:
        return _ALIASES[key]
    # 仅对已知技能移除检定后缀，自定义技能不得被擅自截断。
    for suffix in ("检定", "check"):
        if key.endswith(suffix) and key[:-len(suffix)].strip() in _ALIASES:
            return _ALIASES[key[:-len(suffix)].strip()]
    return unicodedata.normalize("NFKC", value).strip()


def _stable(value: Any) -> str:
    # JSON 序列化同时区分 true 与 1，防止 Python 相等规则掩盖条件冲突。
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _condition(expr, resolve):
    # 前置条件先消解到最终实体 ID，再比较，避免别名不同导致条件身份失真。
    if not isinstance(expr, dict):
        return expr
    result = deepcopy(expr)
    kind = result.get("kind")
    if kind in ("all", "any"):
        result["items"] = [_condition(item, resolve) for item in result["items"]]
    elif kind == "not":
        result["item"] = _condition(result["item"], resolve)
    else:
        leaf = {"at_location": ("locationId", "locations"), "has_clue": ("clueId", "clues"),
                "holds_item": ("itemId", "items")}.get(kind)
        if leaf:
            field, collection = leaf
            result[field] = resolve(result[field], (collection,))
    return result


def _prepare(entry, refs, scopes):
    raw = deepcopy(entry.raw)
    # 原始字段先严格校验；空用途和空叙述只作为待配对项，不会直接进入最终蓝图。
    action = raw.get("triggerAction")
    empty_action = "triggerAction" not in raw or isinstance(action, str) and not action.strip()
    if empty_action:
        raw["triggerAction"] = "待配对用途"
    # 仅空字符串失败叙述可等待另一条同触发补全；缺失对象、错误类型及“无”仍拒绝。
    failure = raw.get("onFailure")
    empty_failure = isinstance(failure, dict) and failure.get("narrative") == ""
    if empty_failure:
        failure["narrative"] = "待配对失败后果"
    row = validate_stage2_input("checks", raw)
    if any(scopes.get(pid) != entry.scope for pid in row["passageIds"]):
        raise ValueError("expected evidence in the current window")
    if empty_action:
        row["triggerAction"] = action if isinstance(action, str) else ""
    if empty_failure:
        row["onFailure"]["narrative"] = ""
    row["primarySkill"] = normalize_skill(row["primarySkill"])
    row["alternativeSkills"] = list(dict.fromkeys(normalize_skill(s) for s in row["alternativeSkills"]
                                                 if normalize_skill(s) != row["primarySkill"]))
    # 损失只读取原文明确给出的两项，不推断骰式，也不改动 quote 或定位证据。
    loss = _LOSS.fullmatch(_skill_text(raw["primarySkill"]))
    if loss and row["primarySkill"] == "理智":
        for outcome, amount in zip(("onSuccess", "onFailure"), loss.group(2, 3)):
            amount = amount.upper()
            narrative = row[outcome]["narrative"]
            text = f"理智损失 {amount}"
            # 数字边界防止把“损失 1D4”误认为已经写明“损失 1”。
            if not re.search(re.escape(text) + r"(?![\dDd+-])", narrative):
                row[outcome]["narrative"] = f"{narrative}；{text}" if narrative.strip() else text
    resolve = lambda key, kinds: refs.resolve(key, kinds, entry.scope)
    carrier = row["carrier"]
    carrier["entityId"] = resolve(carrier["entityId"], (_CARRIERS[carrier["kind"]],))
    for participant in row["involvedEntities"]:
        participant["entityId"] = resolve(participant["entityId"], (_PARTICIPANTS[participant["role"]],))
    for field, collection in (("unlockedClueIds", "clues"), ("unlockedEdgeIds", "locationEdges")):
        row["onSuccess"][field] = list(dict.fromkeys(resolve(key, (collection,)) for key in row["onSuccess"][field]))
    if "precondition" in row:
        row["precondition"] = _condition(row["precondition"], resolve)
    return row


def _merge(left, right):
    merged = deepcopy(left)
    # 同段落只有一方给出引文时保留精确引文；两份不同引文不能静默丢弃任意定位。
    if left.get("quote") and right.get("quote") and left["quote"] != right["quote"]:
        return None
    if right.get("quote"):
        merged["quote"] = right["quote"]
    # 非空叙述、代价与布尔值必须完全相容；不把不同后果拼接成一次检定。
    def combine(target, other, *, flag_values=False):
        for key, value in other.items():
            current = target.get(key)
            if isinstance(value, dict) and isinstance(current, dict):
                if not combine(current, value, flag_values=flag_values or key == "flagUpdates"):
                    return False
            elif isinstance(value, list) and isinstance(current, list):
                target[key] = list(dict.fromkeys([*current, *value]))
            # flag 的空字符串是真实状态值，不适用叙述空白的补全规则。
            elif current is None or current == "" and not flag_values:
                target[key] = deepcopy(value)
            elif not flag_values and key == "narrative" and left["primarySkill"] == "理智" and value and current != value:
                # 括号拆出的损失可以补在行动描述后；已写明另一种代价时绝不覆盖。
                parts = [text.split("；理智损失 ") if "；理智损失 " in text
                         else ["", text[5:]] if text.startswith("理智损失 ") else [text]
                         for text in (current, value)]
                amounts = {p[1] for p in parts if len(p) == 2}
                descriptions = {p[0] for p in parts if p[0]}
                if len(amounts) != 1 or len(descriptions) != 1:
                    return False
                description, amount = next(iter(descriptions)), next(iter(amounts))
                if re.search(r"(?:理智|心智|SAN|损失|損失).{0,12}\d", description, re.I):
                    return False
                target[key] = f"{description}；理智损失 {amount}"
            elif value is not None and (value != "" or flag_values) and _stable(current) != _stable(value):
                return False
        return True

    for field in ("onSuccess", "onFailure"):
        if not combine(merged[field], right[field]):
            return None
    for field in ("pushable", "pushConsequence"):
        if not combine(merged, {field: right[field]} if field in right else {}):
            return None
    for field in ("alternativeSkills", "triggerKeywords"):
        merged[field] = list(dict.fromkeys([*merged[field], *right[field]]))
    if not merged["triggerAction"].strip():
        merged["triggerAction"] = right["triggerAction"]
    # 合并后的长度、技能数组等仍须满足同一严格协议，禁止截断数据求通过。
    try:
        validate_stage2_input("checks", merged)
        if not merged["onSuccess"]["narrative"].strip():
            return None
    except (ValueError, TypeError):
        return None
    return merged


def prepare_checks(entries: list[_EntryT], refs: _Resolver, scopes: dict[str, str]) -> dict[str, str]:
    """就地规范化与保守去重，返回被移除 ID 到保留 ID 的一跳映射。"""
    counts = Counter(entry.id for entry in entries)
    buckets = defaultdict(list)
    for entry in entries:
        if entry.collection != "checks" or entry.world or counts[entry.id] != 1:
            continue
        try:
            row = _prepare(entry, refs, scopes)
        except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
            # 不修复非法候选，不参与合并；由既有编译器隔离并产生原始诊断。
            continue
        entry.raw = row
        key = _stable([entry.scope, sorted(set(row["passageIds"])), row["carrier"],
                       row["primarySkill"], row["difficulty"], row.get("precondition"),
                       sorted(row["involvedEntities"], key=_stable)])
        buckets[key].append(entry)

    removed = {}
    for bucket in buckets.values():
        by_action = defaultdict(list)
        empty = []
        for entry in bucket:
            action = " ".join(entry.raw["triggerAction"].split())
            (by_action[action] if action else empty).append(entry)
        # 一个空用途只能指向唯一的明确动作，不能跨多个动作猜配。
        if len(by_action) == 1:
            next(iter(by_action.values())).extend(empty)
        for group in by_action.values():
            survivors = []
            def incomplete(entry):
                row = entry.raw
                return not row["triggerAction"].strip() or any(
                    not row[outcome]["narrative"].strip() for outcome in ("onSuccess", "onFailure"))

            # 完整候选先消重；空分支必须只有一种可严格通过的补全结果，不能靠顺序选后果。
            for entry in sorted(group, key=incomplete):
                choices = [(survivor, _merge(survivor.raw, entry.raw)) for survivor in survivors]
                choices = [(survivor, merged) for survivor, merged in choices if merged is not None]
                if incomplete(entry):
                    variants = set()
                    for other in group:
                        if other is entry:
                            continue
                        candidate = _merge(other.raw, entry.raw)
                        if candidate is not None:
                            candidate.pop("id", None)
                            variants.add(_stable(candidate))
                    if len(variants) != 1:
                        choices = []
                if len(choices) == 1:
                    survivor, merged = choices[0]
                    survivor.raw = merged
                    removed[entry.id] = survivor.id
                else:
                    survivors.append(entry)
    entries[:] = [entry for entry in entries if entry.id not in removed]
    return removed
