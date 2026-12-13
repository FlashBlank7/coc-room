"""用扫描卡面、个人背页和玩家名册交叉确认预设卡。"""
from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from typing import Any

from .passages import CodePointUtf16Index
from .v2_models import PregenCharacterCandidateV2, utf16_length
from .v23_checks import normalize_skill
from .v23_routing import SourceRouting, _PRIVATE, _clip, _heading

Row = dict[str, Any]
_PC = re.compile(r"^(?:[預预][設设](?:[調调]查[員员]|角色(?:卡)?|卡)|玩家角色|[調调]查[員员]卡|Pregen)\s*[:：]\s*([^，。；;|\n]+)", re.I)
_ROLE = re.compile(r"^[．•·*\-\s]*([^()（）。，:：\n]{1,32})[（(]玩家角色[）)]")
_BACK = re.compile(r"角色扮演[準准][則则]|[個个]人背景|[祕秘]密[動动][機机]|[專专][屬属][動动][機机]|[調调]查[員员]背景")
_OCCUPATION = re.compile(r"(?:職業|职业|occupation)[：:\s]+([^\n|，。;；]+)", re.I)
_ALIASES = str.maketrans("書愛鄰關係漢貴婦員醫學記師", "书爱邻关系汉贵妇员医学记师")
_STATS = dict(zip("力量 体质 体型 敏捷 外貌 智力 意志 教育 幸运".split(),
                  "str con siz dex app int pow edu luck".split(), strict=True))
_STAT_RE = re.compile(r"(?<![A-Za-z])(STR|CON|SIZ|DEX|APP|INT|POW|EDU|LUCK|力量|[體体][質质型]|敏捷|外貌|智力|意志|教育|幸[運运])"
                      r"\s*[:：=|]?\s*(\d{1,3})(?!\d)", re.I)


def _name(text: str) -> str:
    # 同一卡的二选一身份保留成一项。别名只用于匹配，不改写引文。
    return re.sub(r"\s*/\s*", "/", unicodedata.normalize("NFKC", text).translate(_ALIASES)).strip()


def _key(name: str) -> str:
    role = re.sub(r"(?<=.)\s*\(?(?:[調调]查员|玩家角色)\)?$", "", _name(name).casefold())
    return role.replace("爱八卦的邻居", "八卦邻居")


def _attribute(field: str) -> str:
    # 角色卡读入端以属性键判重，卡面 STR 与模型的“力量”必须指向同一项。
    key = unicodedata.normalize("NFKC", field).strip().lower().translate(str.maketrans("體質運", "体质运"))
    return _STATS.get(key, key if key in _STATS.values() else field)


def _scores(text: str) -> tuple[Row, Row]:
    # 仅采信明确标注的基础值，忽略半值、五分之一值和空白格。
    attributes, skills = {}, {}
    text = unicodedata.normalize("NFKC", text)
    for field, value in _STAT_RE.findall(text):
        if 0 <= int(value) <= 100:
            attributes[_attribute(field)] = int(value)
    for line in text.splitlines():
        labeled = re.match(r"^(?:技能|skills?)\s*:\s*(.*)", line.strip(), re.I)
        for pair in re.split(r"[，,、;；]", labeled[1] if labeled else line):
            m = re.fullmatch(r"\s*([^0-9:|]{1,80}?)\s*[:=| ]\s*(\d{1,3})%?(?:\s*[|/ ]\s*\d+){0,2}\s*", pair)
            if m and int(m[2]) <= 100 and (labeled or "%" in pair) and not _STAT_RE.search(pair):
                skills[normalize_skill(m[1])] = int(m[2])
    return attributes, skills


def _pairs(route: SourceRouting) -> list[tuple[int, str]]:
    # 缺数字文字层时，背页列出的“其他玩家角色”可作排除证据。仅接受唯一缺席者。
    others: dict[int, set[str]] = {}
    names: dict[str, str] = {}
    direct: dict[int, str] = {}
    occupations: dict[int, str] = {}
    for page, back in route.pages.items():
        front = route.pages.get(page - 1, [])
        if not front or not any(_BACK.search(route.text[p]) for p in back):
            continue
        face = "\n".join(route.text[p] for p in front)
        if not (any("low_text_scan" in route.passages[p]["layoutWarnings"] for p in front)
                or (_STAT_RE.search(face) and (_OCCUPATION.search(face) or len(_STAT_RE.findall(face)) >= 3))
                or any(_PC.match(_heading(route.text[p])) for p in front)):
            continue
        route.blocked.update(front + back)
        route.sheets.update(front + back)
        route.private_bios.update(back)
        route.card_faces.update(dict.fromkeys(front, page - 1))
        others[page] = set()
        for pid in back:
            m = _ROLE.match(route.text[pid])
            if m:
                name = _name(m[1])
                key = _key(name)
                others[page].add(key)
                if len(name) > len(names.get(key, "")):
                    names[key] = name
        labeled = next((m[1] for p in front + back if (m := _PC.match(_heading(route.text[p])))), "")
        occupation = _OCCUPATION.search(face)
        # 角色自述的职业可独立确认没有出现在住户名册中的外来者。
        self_role = re.search(r"^你是[^，。]{0,16}的([\u4e00-\u9fff]{2,6})[，。]",
                              "".join(route.text[p] for p in back if not route.text[p].isdigit()))
        if labeled or self_role:
            direct[page] = _name(labeled or self_role[1])
        if occupation:
            occupations[page] = _name(occupation[1])
    result = []
    for page, peers in others.items():
        missing = names.keys() - peers
        # 职业（如店员）和模组中的称呼可以不同，先核对角色名册，再用职业兜底。
        inferred = names[next(iter(missing))] if len(peers) >= 2 and len(missing) == 1 else None
        role = direct.get(page) or inferred or occupations.get(page)
        if role and utf16_length(role) <= 160:
            result.append((page, role))
    return result


def _make_cards(route: SourceRouting, scopes: dict[str, str], bios: dict[str, int],
                roster_roles: dict[str, Row]) -> list[Row]:
    cards = []
    pairs = _pairs(route)
    roster = [p for p, kind in route.setup.items() if kind == "roster"]
    briefs = [p for p in roster if re.search(r"角色扮演[準准][則则]", route.text[p])]
    for i, (page, name) in enumerate(pairs):
        front, back = route.pages[page - 1], route.pages[page]
        face = "\n".join(route.text[p] for p in front)
        bio = [p for p in back if route.text[p] != str(page)]
        end = next((j for j, p in enumerate(bio) if _ROLE.match(route.text[p]) or
                    re.search(r"其他房客|寄宿公寓的房客", route.text[p])), len(bio))
        bio = bio[:end]
        bios.update(dict.fromkeys(bio, page - 1))
        # 人数相符才按名册顺序关联扮演准则；原页未读出的数值绝不用中间值补齐。
        intro = [briefs[i]] if len(briefs) == len(pairs) else roster[:1]
        attrs, skills = _scores(face)
        occupation = _OCCUPATION.search(face)
        job = _clip(_name(occupation[1]), 160) if occupation else ""
        evidence = list(dict.fromkeys(intro + front[:20] + bio[:1] + [p for p in bio if _BACK.search(route.text[p])]))[:50]
        card = {"scope": scopes[front[0]], "rawId": f"sheet-{front[0]}", "name": name, "occupation": job or name,
                "passageIds": evidence, "characteristics": attrs, "skills": skills,
                "publicBackstory": "", "secretHook": _clip("\n".join(route.text[p] for p in bio), 16000)}
        cards.append(card)
        if len(briefs) == len(pairs):
            roster_roles[briefs[i]] = card
    # 文字版的明确标签也支持离线抽取；单纯出现职业名并不等于可选角色。
    for pid, text in route.text.items():
        match = _PC.match(_heading(text))
        if pid in route.sheets or not match or not match[1].strip() or utf16_length(match[1]) > 160:
            continue
        route.blocked.add(pid)
        route.sheets.add(pid)
        name = _name(match[1])
        if any(_key(row["name"]) == _key(name) for row in cards):
            continue
        cards.append({"scope": scopes[pid], "rawId": f"pc-{pid}", "name": name, "occupation": name,
                      "passageIds": [pid]})
    return cards


def _compact_card_evidence(rows: list[Row], route: SourceRouting, index: CodePointUtf16Index) -> None:
    # 候选可引用 100 段，成卡只能存 50 个锚点。先在原引用全集中核实引文，
    # 再保留每份提及的各页入口，避免删去重复引文后把它误判成唯一命中。
    ids = dict.fromkeys(pid for row in rows for pid in row["passageIds"])
    if len(ids) + sum(bool(r.get("quote")) for r in rows) <= 50:
        return
    required: set[str] = set()
    quotes = set()
    for row in rows:
        passages = [route.passages[pid] for pid in dict.fromkeys(row["passageIds"])]
        pages = set()
        for block in passages:
            page = block.get("pageNumber")
            if page not in pages:
                required.add(block["passageId"])
                pages.add(page)
        if row.get("quote"):
            match = index.resolve_cited_quote(passages, row["quote"])
            if match:
                required.add(match[0])
                quotes.add(match)
            else:
                row.pop("quote")
    # 给同段的多个引文及整段回退预留空间。必要定位本身超限时仍走原容量保护。
    remaining = 50 - len(quotes) - len(required)
    if remaining < 0:
        return
    required.update([pid for pid in ids if pid not in required][:remaining])
    for row in rows:
        row["passageIds"] = [pid for pid in row["passageIds"] if pid in required]


def route_pregens(batches: list[Row], route: SourceRouting, scopes: dict[str, str], warnings: list[str],
                  index: CodePointUtf16Index) -> None:
    """仅在已确认卡片身份时汇合多窗候选，保持每个子项原有的局部引用空间。"""
    bios: dict[str, int] = {}
    roster_roles: dict[str, Row] = {}
    cards = _make_cards(route, scopes, bios, roster_roles)
    by_name: dict[str, list[Row]] = defaultdict(list)
    faces: dict[int, Row] = {}
    groups: dict[str, list[Row]] = {}
    unscored: set[str] = set()
    for card in cards:
        groups[card["rawId"]] = [card]
        by_name[_key(card["name"])].append(card)
        for pid in card["passageIds"]:
            if pid in route.card_faces:
                faces[route.card_faces[pid]] = card
                # 只有页码的扫描件不能支持任何卡面读数，名册或背页也不能据此猜值。
                page = route.card_faces[pid]
                if all(not re.search(r"\d", route.text[p]) or route.text[p].strip() == str(page)
                       for p in route.pages[page]):
                    unscored.add(card["rawId"])
                break
        # 同一张卡的二选一身份只登记为匹配别名，不产生两份可认领的秘密。
        for name in card["name"].split("/") if "/" in card["name"] else []:
            if name.strip():
                by_name[_key(name)].append(card)
    pc_evidence: dict[str, set[str]] = defaultdict(set)
    for batch in batches:
        for row in batch.get("pregenCharacters", []):
            try:
                PregenCharacterCandidateV2.model_validate(row)
            except ValueError:
                continue  # 交回原有严格校验并隔离，不能用坏卡删除 NPC。
            key = _key(row["name"])
            pc_evidence[key].update(row["passageIds"])
            public = row.get("publicBackstory")
            if public and (_PRIVATE.search(public) or any(p in route.private_bios for p in row["passageIds"])):
                # 个人背页只能进入个人动机，不把整段叙事透传到公开卡池。
                private = "\n\n".join(dict.fromkeys(filter(None, (row.get("secretHook"), public))))
                if utf16_length(private) > 16000:
                    warnings.append(f"「{row['name']}」的个人背景过长，完整内容请查阅原文。")
                row["secretHook"] = _clip(private, 16000)
                row.pop("publicBackstory")
            options = by_name.get(key, [])
            # 背页的其他玩家名单不证明其身份属于此卡，只有个人叙述段可以替代卡面。
            front = {route.card_faces[p] for p in row["passageIds"] if p in route.card_faces}
            pages = front or {bios[p] for p in row["passageIds"] if p in bios}
            # 另一人的自述也可能提及唯一已知的玩家角色，不能用叙述者覆盖被提及者。
            if front or (pages and len(options) != 1):
                # 职业和角色称呼不一定同义，不能把“珍稀书商”注册为所有书店主人的别名。
                face = faces.get(next(iter(pages))) if len(pages) == 1 else None
                options = [face] if face and (not options or face in options) else []
            elif not options:
                briefs = [roster_roles[p] for p in row["passageIds"] if p in roster_roles]
                if len(briefs) == 1:
                    options = briefs
                elif not briefs and row.get("occupation"):
                    options = by_name.get(_key(row["occupation"]), [])
            if len(options) == 1:
                card = options[0]
                # 正文里再次出现的唯一预设身份也可补充线索和物品，引用仍按原窗解析。
                groups[card["rawId"]].append(row)
                row["sameAs"] = [card["rawId"]]
                row["coReferenceEvidencePassageIds"] = row["passageIds"][:1]
                row["name"] = card["name"]
                if card["rawId"] in unscored and not any(_STAT_RE.search(route.text[p]) for p in row["passageIds"]):
                    row.pop("characteristics", None)
                    row.pop("skills", None)
                if row.get("occupation") and row["occupation"] != "未说明" and card.get("occupation") == card["name"]:
                    card["occupation"] = row["occupation"]
            if "skills" in row:
                scores: dict[str, set[float]] = defaultdict(set)
                for skill, value in row["skills"].items():
                    scores[normalize_skill(skill)].add(value)
                row["skills"] = {s: next(iter(values)) for s, values in scores.items() if len(values) == 1}
                for skill, values in scores.items():
                    if len(values) > 1:
                        warnings.append(f"「{row['name']}」的{skill}有不同读数，已留空供核对。")
            if "characteristics" in row:
                row["characteristics"] = {_attribute(s): v for s, v in row["characteristics"].items()}
    for group in groups.values():
        _compact_card_evidence(group, route, index)
    for key, options in by_name.items():
        for card in options:
            pc_evidence[key].update(card["passageIds"])
    if cards:
        batches.append({"pregenCharacters": cards})

    # 同名但有独立 NPC 证据的角色保留。删除的 PC 提及不能拖垮整幕或把其物品交给同名 NPC。
    removed: dict[str, set[str]] = defaultdict(set)
    retained: dict[str, set[str]] = defaultdict(set)
    npc_names: set[str] = set()
    for batch in batches:
        keep = []
        for npc in batch.get("npcs", []):
            name = npc.get("trueName")
            if not isinstance(name, str):
                keep.append(npc)
                continue
            key, pids = _key(name), npc["passageIds"]
            evidence = pc_evidence.get(key)
            explicit = any(re.search(r"(?:^NPC\s*[:：]|非玩家角色|同名|另[一个])", route.text[p], re.I)
                           and name in route.text[p] and p not in route.setup for p in pids)
            duplicate = evidence and not explicit and (
                set(pids).issubset(evidence) or key in by_name and
                (all(p in route.sheets or route.setup.get(p) == "roster" for p in pids) or not any(npc.get(k) for k in
                    ("role", "coreTruthConstraint", "dialogueTopics", "statBlock"))))
            if not duplicate:
                keep.append(npc)
                npc_names.add(key)
                if isinstance(npc.get("aliases"), list):
                    npc_names.update(_key(a) for a in npc["aliases"] if isinstance(a, str))
            pool = (removed if duplicate else retained)[npc["scope"]]
            pool.add(name)
            if isinstance(npc.get("rawId"), str):
                pool.add(npc["rawId"])
        if "npcs" in batch:
            batch["npcs"] = keep
    for batch in batches:
        for scene in batch.get("scenes", []):
            drop = removed[scene["scope"]] - retained[scene["scope"]]
            if isinstance(scene.get("npcIds"), list):
                # 仅有 PC 的姓名不是现场 NPC 引用；同名真人及其句柄仍走类型化消解。
                scene["npcIds"] = [v for v in scene["npcIds"] if not isinstance(v, str)
                                   or v not in drop and (v in retained[scene["scope"]]
                                       or _key(v) not in pc_evidence or _key(v) in npc_names)]
        for item in batch.get("items", []):
            holder = item.get("initialHolder")
            drop = removed[item["scope"]] - retained[item["scope"]]
            if (isinstance(holder, dict) and holder.get("kind") == "npc"
                    and isinstance(holder.get("npcId"), str) and holder["npcId"] in drop):
                # 预设卡持有关系只由 initialItemIds 表示，物品本体不能冒用 NPC 引用。
                item["initialHolder"] = {"kind": "unplaced"}
                warnings.append(f"「{item.get('trueName', '物品')}」的持有人是预设调查员，未指定 NPC，请核对角色卡的初始物品。")


def check_card_coverage(cards: list[Row], route: SourceRouting, warnings: list[str]) -> None:
    # 在所有卡面与模型结果合并之后检查，空白或部分属性绝不当作已读全卡。
    missing = set(route.card_faces.values())
    for card in cards:
        if card["skills"] and all(key in card["characteristics"] for key in _STATS.values()):
            missing.difference_update(route.card_faces.get(a["passageId"]) for a in card["anchors"])
    if missing:
        pages = "、".join(map(str, sorted(missing)))
        warnings.append(f"第 {pages} 页的预设卡数值未读全，缺失项已留空，可对照卡面补全。")
