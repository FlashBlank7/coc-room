"""在世界归并前按证据分离开团说明、角色资料与可扮演场景。"""
from __future__ import annotations

import re
import unicodedata
from collections import defaultdict
from typing import Annotated, Any, Literal

from pydantic import Field

from .passages import CodePointUtf16Index, PassageBlockV2
from .v2_models import Id, OntologyCandidateBatchV2, StrictV2Model, Title, _string, utf16_length, validate_row
from .v23_checks import normalize_skill

SESSION_ZERO = "org.coc-room.session-zero.v1"
STAMP = "org.coc-room.parser-stamp.v1"
Row = dict[str, Any]


# 准备候选独立于世界目录；只有允许公开的字段可以进入入场资料。
class CreationRules(StrictV2Model):
    pointBuyBudget: Annotated[int, Field(gt=0, le=800)] | None = None
    recommendedSkills: Annotated[list[_string(1, 120)], Field(max_length=40)] | None = None
    attributeCaps: dict[_string(1, 40), Annotated[int, Field(ge=0, le=100)]] | None = None


class Hook(StrictV2Model):
    id: Id
    title: Title
    summary: _string(1, 2000)
    recommendedOccupations: Annotated[list[_string(1, 160)], Field(max_length=40)] | None = None


class SessionZero(StrictV2Model):
    eraSetting: _string(1, 2000) | None = None
    publicPitch: _string(1, 8000) | None = None
    charCreationRules: CreationRules | None = None
    investigatorHooks: Annotated[list[Hook], Field(max_length=500)] | None = None
    contentWarnings: Annotated[list[_string(1, 1000)], Field(max_length=100)] | None = None
    kpPacingNotes: Annotated[list[_string(1, 8000)], Field(max_length=200)] | None = None


class SetupCandidate(StrictV2Model):
    passageIds: Annotated[list[Id], Field(min_length=1, max_length=100)]
    kind: Literal["keeper", "pacing", "era", "pitch", "creation", "hook", "warning"]
    content: _string(1, 4000)
    title: Title | None = None
    recommendedOccupations: Annotated[list[_string(1, 160)], Field(max_length=40)] | None = None
    charCreationRules: CreationRules | None = None


class RoutedOntologyBatch(OntologyCandidateBatchV2):
    setupCandidates: list[SetupCandidate] = Field(default_factory=list)


# 标题只负责启动一段用途，正文出现实际行动时立即结束准备区。
_LABELS = {
    "keeper": r"守[密秘]人[须須]知|[规規][则則][教說说][学學明]|KP[须須]知|主持人[须須]知",
    "pacing": r"[準准][備备][開开]始|[帶带][團团]建[議议]|[遊游][戲戏][時时][間间]建[議议]|[時时][間间]安排|[發发]卡指引|Session[ -]?0",
    "era": r"[時时]代(?:背景|[設设]定)?|故事年代",
    "pitch": r"公示信息|公[開开](?:引子|[簡简]介|信息)|[無无]劇透引子|[無无]剧透引子",
    "creation": r"[車车]卡(?:要求|[規规][則则]|建[議议])|[調调]查[員员]創?建[議议]|角色[創创]建",
    "hook": r"[調调]查[員员][動动][機机]|入[場场][動动][機机]",
    "warning": r"[內内]容[預预]警|[觸触][發发]警告",
}
_META = re.compile("^(?:" + "|".join(f"(?P<{key}>{pat})" for key, pat in _LABELS.items())
                   + r")\s*(?:[:：]\s*(?P<body>.*))?$", re.I | re.S)
_CURTAIN = re.compile(r"^(?:[開开]幕(?:[場场]景)?|[開开][場场](?:[場场]景)?|[導导]入|序幕|第一幕|Opening Scene)(?:$|[：: ·—])", re.I)
_PLAY = re.compile(r"^(?:[「“>]\s*)?(?:(?:[調调]查[員员][們们]?|你[們们]?|一行人|众人|眾人).{0,18}"
                   r"(?:抵[達达]|[來来]到|到[達达]|[進进]入|敲|推[開开]|[駛驶]入|[發发][現现]|看[見见]|[聽听][見见]|聚集|醒[來来]|站在|走[進进])"
                   r"|[門门]外[傳传][來来]|敲[開开]房[門门]|[調调]查[員员]行[動动])")
_NPC_LABEL = re.compile(r"^(?:NPC|人物|非玩家角色|其他居民|外[來来](?:的)?[員员]警)\s*(?:[:：]|$)", re.I)
_GUIDANCE = re.compile(r"^(?:請|请|先|由守[密秘]人)?(?:[發发]放|分[發发]|分配|挑[選选]|[講讲]解|[說说]明|解[釋释]).{0,12}(?:角色[紙纸卡]|[規规][則则]|[擲掷]骰|[調调]查[員员]卡)")
_BULLET = re.compile(r"^[#*•．\-\s]+")
_PRIVATE = re.compile(r"秘密|私密|[隱隐]藏|[劇剧]透|真相|[僅仅].{0,6}可[見见]|守[密秘]人|KP", re.I)


def _clip(value: str, limit: int) -> str:
    return value.encode("utf-16-le")[:limit * 2].decode("utf-16-le", "ignore").strip()


def _heading(text: str) -> str:
    return _BULLET.sub("", text).strip(" #【】")


def keeper_note_title(title: str, content: str) -> str:
    """只提炼展示标题，不改正文或原文坐标。"""
    heading = title.strip()
    opaque = re.compile(r"(?<![a-z0-9_-])(?:[a-z][a-z0-9]*_[a-z0-9_]+|(?:rule|ending|check|clue|location)-[a-z0-9_-]+)", re.I)
    heading = opaque.sub("", heading).strip()
    if heading and heading not in {"开场带团备忘", "待核对条目", "请对照原文确认剧情条件"}:
        return _clip(heading, 240)
    text = opaque.sub("", content)
    parts = [s.strip() for s in re.split(r"[，,。！？；;：:\n]+", _heading(text)) if s.strip()]
    topic = ""
    for part in parts:
        if len(topic) >= 8:
            break
        joined = f"{topic}，{part}" if topic else part
        if topic and len(joined) > 18:
            topic = part if len(part) >= 8 else joined
            break
        topic = joined
    return topic[:18].rstrip("，、 ") or "详见原文"


def _parts(value: str) -> list[str]:
    return [s.strip() for s in re.split(r"[，,、;；\n]", value) if s.strip()]


def _hook_key(title: str) -> str:
    # 标点及其两侧排版空白不改变标题；保留非标点处的词间空格。
    normalized = unicodedata.normalize("NFKC", title).casefold()
    punctuation = {c for c in normalized if unicodedata.category(c).startswith("P")}
    for char in punctuation:
        normalized = re.sub(r"\s*" + re.escape(char) + r"\s*", "", normalized)
    return " ".join(normalized.split())


def _creation_rules(text: str) -> Row:
    # 只读明确标注的点购、推荐技能和上限，不把例子或掷骰结果当作房规。
    # 共享协议只接受结构化房规，完整车卡说明由 keeperNotes 承载。
    result: Row = {}
    budget = re.search(r"(?:[購购][點点]|[點点][購购]|[屬属]性[總总][點点][數数]?|[預预]算)[：:为為\s]*(\d{1,4})", text)
    if budget and 1 <= int(budget[1]) <= 800:
        result["pointBuyBudget"] = int(budget[1])
    skill = re.search(r"(?:推[薦荐]|建[議议])技能[：:\s]*([^。；;\n]+)", text)
    if skill:
        result["recommendedSkills"] = list(dict.fromkeys(normalize_skill(s) for s in _parts(skill[1]) if utf16_length(s) <= 120))[:40]
    caps = re.findall(r"([A-Za-z]{3}|力量|[體体][質质型]|敏捷|外貌|智力|意志|教育|幸[運运]|[屬属]性)\s*(?:上限|不超[過过]|≤)\s*[：:]?\s*(\d{1,3})", text)
    if caps:
        result["attributeCaps"] = {key: int(num) for key, num in caps if 1 <= int(num) <= 100}
    return result


class SourceRouting:
    def __init__(self, passages: dict[str, PassageBlockV2], index: CodePointUtf16Index):
        self.passages = passages
        self.text = {pid: index.passage_text(block) for pid, block in passages.items()}
        self.pages: dict[int, list[str]] = defaultdict(list)
        for pid, block in passages.items():
            if "pageNumber" in block:
                self.pages[block["pageNumber"]].append(pid)
        self.setup: dict[str, str] = {}
        self.blocked: set[str] = set()
        self.sheets: set[str] = set()
        self.private_bios: set[str] = set()
        self.card_faces: dict[str, int] = {}
        self.model_setup: set[str] = set()
        self.opening: tuple[str, str] | None = None
        self.candidates: list[SetupCandidate] = []
        self._classify()

    def _classify(self) -> None:
        # 双栏 PDF 常没有标题文字层。按朗读指令、发卡段和下一页的开幕串联，不能整页挪走 NPC。
        section = ""
        previous_page = None
        expect_opening = False
        for pid, block in self.passages.items():
            page = block.get("pageNumber")
            line = _heading(self.text[pid])
            if page != previous_page or block["kind"] == "heading":
                section = ""
            previous_page = page
            if page and line == str(page):
                self.blocked.add(pid)
                continue
            match = _META.fullmatch(line)
            if match:
                section = next(k for k in _LABELS if match[k])
            elif ((_CURTAIN.match(line) and section != "schedule")
                  or (expect_opening and re.match(r"(?:大[聲声])?朗[讀读]", line))):
                if not self.opening:
                    title = line if _CURTAIN.match(line) else "開幕場景" if "讀" in line else "开幕场景"
                    self.opening = pid, _clip(title, 240)
                expect_opening = False
                section = ""
            elif re.search(r"向玩家介[紹绍][遊游][戲戏]背景", line):
                section = "read_pitch"
            elif match_era := re.match(r"故事[發发]生在(\d{4}年(?:\d{1,2}月\d{1,2}日)?)", line):
                # 只提取时代，不顺带公开同段后面的剧情背景。
                self.candidates.append(SetupCandidate(kind="era", content=match_era[1], passageIds=[pid]))
                section = ""
            elif re.match(r"(?:描述[預预][設设][調调]查[員员]|[請请]玩家看[著着].*角色[紙纸])", line):
                section = "pacing"
            elif re.search(r"[時时][間间]安排通常是|[遊游][戲戏]測試表明", line):
                section = "schedule"
            elif re.search(r"提供.{0,6}名[預预][設设][調调]查[員员]", line):
                section = "roster"
            elif section == "schedule" and re.search(r"感[謝谢]玩家[參参][與与]", line):
                self.setup[pid] = "schedule"
                section = ""
                continue
            elif _NPC_LABEL.match(line):
                # 同区的 NPC 描述单独留在实体池，不会因标题被当成主持备忘。
                if section:
                    self.blocked.add(pid)
                continue
            elif section not in {"read_pitch", "schedule", "roster"} and _PLAY.match(line):
                if section and not self.opening:
                    self.opening = (pid, "开幕场景")
                section = ""
            elif _GUIDANCE.match(line):
                self.setup[pid] = "keeper"
                continue
            if section and re.search(r"[進进]入[開开]幕[場场]景", line):
                expect_opening = True
            if section:
                self.setup[pid] = section
                if section == "read_pitch" and line.endswith(("」", "”")):
                    section = ""
        if self.opening:
            # 有明确开幕时，前言、版权和角色目录不占幕次。保留已有现场行动。
            for pid, text in self.text.items():
                if pid == self.opening[0] or (_PLAY.match(_heading(text)) and pid not in self.setup):
                    break
                self.blocked.add(pid)
        self.blocked.update(self.setup)

    def add_setup(self, raw: Row) -> None:
        candidate = SetupCandidate.model_validate(raw)
        if not candidate.content.strip() or candidate.title is not None and not candidate.title.strip():
            raise ValueError("准备说明为空，已略过。")
        self.candidates.append(candidate)
        # 同一段可同时有教学与剧情；可行动证据优先保留。
        for pid in candidate.passageIds:
            text = _heading(self.text[pid])
            if not (_PLAY.match(text) or _CURTAIN.match(text) or (self.opening and self.opening[0] == pid)):
                self.blocked.add(pid)
                self.model_setup.add(pid)

    def is_instruction(self, pid: str) -> bool:
        # 仅教学和角色资料排除机制。开幕前其他世界观资料仍可含真实线索。
        return pid in self.setup or pid in self.model_setup or pid in self.sheets

    def scene(self, row: Row) -> Row | None:
        pids = [pid for pid in row["passageIds"] if pid not in self.blocked]
        if not pids:
            return None
        result = {**row, "passageIds": pids}
        name = row.get("name")
        if isinstance(name, str) and (_META.fullmatch(_heading(name)) or name == "场景" or name.isdecimal()):
            if self.opening and self.opening[0] in pids:
                result["name"] = self.opening[1]
            elif _META.fullmatch(_heading(name)):
                result["name"] = "开幕场景"
        return result

    def offline_ontology(self, batch: Row, pids: tuple[str, ...]) -> None:
        # 离线规则只把可行动的正文作为锚点，不能从页码、卡面或单独的标题构造剧情。
        for scene in batch.get("scenes", []):
            first = next((pid for pid in pids if pid not in self.blocked), None)
            if first:
                scene["passageIds"] = [first]
                if scene["name"].isdecimal():
                    scene["name"] = "场景"
                page = self.passages[first].get("pageNumber")
                if page and scene["name"] == "场景" and self.opening and first != self.opening[0]:
                    # 无标题的后续窗口以实际正文为检索提示，不把同名占位符送去消歧。
                    scene["name"] = "调查 · " + _clip(self.text[first], 28)
        # 开幕前同一页的居民条目有独立姓名和说明，不受另一栏发卡指令影响。
        for pid in pids:
            page = self.passages[pid].get("pageNumber")
            if not page or pid in self.setup or pid in self.sheets or pid not in self.blocked:
                continue
            if not any(self.setup.get(p) == "read_pitch" for p in self.pages[page]):
                continue
            match = re.match(r"^([\u4e00-\u9fff·-]{2,16})[：:](.{3,})", self.text[pid])
            if match and not _NPC_LABEL.match(self.text[pid]) and not re.match(r"^(?:當|当|若|如|在|當發生)", match[1]):
                batch.setdefault("npcs", []).append({"rawId": f"resident-{pid}", "passageIds": [pid],
                    "trueName": match[1], "role": match[2], "scope": pids[0]})

    def materialize(self) -> tuple[list[Row], Row]:
        """只把明确标为公开的文字放入玩家字段，长篇教学按原段保留在 KP 笔记。"""
        notes: list[Row] = []
        result: Row = {}
        groups: list[tuple[str, list[str]]] = []
        for pid in self.passages:
            kind = self.setup.get(pid, "")
            if not kind or pid in self.sheets:
                continue
            if (not groups or groups[-1][0] != kind or len(groups[-1][1]) == 100
                    or self.passages[pid]["kind"] == "heading" or _META.fullmatch(_heading(self.text[pid]))):
                groups.append((kind, []))
            groups[-1][1].append(pid)

        def add(kind: str, ids: list[str], content: str, title: str = "", candidate: SetupCandidate | None = None):
            content = content.strip()
            if not content:
                return
            # 真实引文只取自段落，模型整理后的摘要不充当逐字引文。
            refs = [{"sourceId": self.passages[p]["sourceId"], "start": self.passages[p]["utf16Start"],
                     "end": self.passages[p]["utf16End"]} for p in ids]
            notes.append(validate_row("keeperNotes", {
                "id": f"setup-{ids[0]}-{len(notes)}", "title": keeper_note_title(title, content),
                "content": _clip(content, 200000), "relatedEntityIds": [], "sourceRefs": refs,
            }))
            if kind in ("pacing", "schedule", "keeper"):
                result.setdefault("kpPacingNotes", []).append(_clip(content, 4000))
            elif _PRIVATE.search(content) or _PRIVATE.search(title):
                return
            elif kind in ("era", "pitch", "read_pitch"):
                field = "eraSetting" if kind == "era" else "publicPitch"
                result.setdefault(field, _clip(content, 2000 if kind == "era" else 8000))
            elif kind == "creation":
                rules = _creation_rules(content)
                if candidate and candidate.charCreationRules:
                    rules.update(candidate.charCreationRules.model_dump(exclude_none=True))
                if "recommendedSkills" in rules:
                    rules["recommendedSkills"] = list(dict.fromkeys(
                        normalize_skill(s) for s in rules["recommendedSkills"] if s.strip() and not _PRIVATE.search(s)))
                if "attributeCaps" in rules:
                    rules["attributeCaps"] = {k: v for k, v in rules["attributeCaps"].items()
                                              if k.strip() and not _PRIVATE.search(k)}
                if any(rules.values()):
                    result.setdefault("charCreationRules", {}).update({k: v for k, v in rules.items() if v})
            elif kind == "warning":
                result.setdefault("contentWarnings", []).extend(_clip(s, 500) for s in _parts(content))
            elif kind == "hook":
                hook = {"id": f"hook-{ids[0]}-{len(notes)}", "title": title or _clip(content, 40),
                        "summary": _clip(content, 2000)}
                if candidate and candidate.recommendedOccupations:
                    occupations = [s for s in candidate.recommendedOccupations if s.strip() and not _PRIVATE.search(s)]
                    if occupations:
                        hook["recommendedOccupations"] = occupations
                result.setdefault("investigatorHooks", []).append(hook)

        for kind, ids in groups:
            lines = [self.text[pid] for pid in ids]
            first = _META.fullmatch(_heading(lines[0]))
            if first:
                lines[0] = first["body"] or ""
            elif kind == "read_pitch":
                lines = lines[1:]
            elif kind == "roster":
                # 角色动机留在个人背页，发卡说明只取名册前导。
                lines = lines[:next((i + 1 for i, s in enumerate(lines) if re.search(r"[男女性]角色[。.]?$", s)), 1)]
                ids = ids[:len(lines)]
                kind = "keeper"
            add(kind, ids, "\n".join(lines), _heading(self.text[ids[0]]).split("：")[0][:40] if first else "")
        for candidate in self.candidates:
            # 模型错标的角色背页、名册和主持批注不能通过入场引子公开。
            if any(p in self.sheets or self.setup.get(p) == "roster" for p in candidate.passageIds):
                continue
            if candidate.kind not in ("pacing", "keeper") and any(
                    self.setup.get(p) in ("keeper", "pacing", "schedule") or _PRIVATE.search(self.text[p])
                    for p in candidate.passageIds):
                continue
            if candidate.kind in ("pacing", "keeper") and all(pid in self.setup for pid in candidate.passageIds):
                continue
            add(candidate.kind, candidate.passageIds, candidate.content, candidate.title or "", candidate)
        for key, limit in (("kpPacingNotes", 200), ("contentWarnings", 100)):
            if key in result:
                result[key] = list(dict.fromkeys(result[key]))[:limit]
                if not result[key]:
                    del result[key]
        if "investigatorHooks" in result:
            hooks: dict[str, Row] = {}
            for hook in result["investigatorHooks"]:
                key = _hook_key(hook["title"])
                if key not in hooks:
                    hooks[key] = hook
                    continue
                previous = hooks[key]
                # 保留首次稳定编号和顺序，完整说明与推荐职业不被简短重复项覆盖。
                if len(hook["summary"].strip()) > len(previous["summary"].strip()):
                    previous["summary"] = hook["summary"]
                occupations = list(dict.fromkeys(previous.get("recommendedOccupations", [])
                                                + hook.get("recommendedOccupations", [])))
                if occupations:
                    previous["recommendedOccupations"] = occupations[:40]
            result["investigatorHooks"] = list(hooks.values())[:500]
        return notes, SessionZero.model_validate(result).model_dump(exclude_none=True)


def contextualize(entities: Row, passages: dict[str, PassageBlockV2]) -> None:
    # 场景名会进入公开界面。只使用独立公开称呼，绝不回退真名、线索名或原文章节。
    placeholders = {"地点", "地點", "未命名地点", "未命名地點", "物品", "未辨认的物品",
                    "未辨認的物品", "人物", "未确认身份的人物", "未確認身份的人物"}
    names = {}
    for kind, fields in (("locations", ("safePublicName", "publicName")),
                         ("items", ("safePublicName", "publicAlias", "publicName")),
                         ("npcs", ("safePublicName", "publicAlias", "safePublicAlias"))):
        for row in entities[kind]:
            public_name = next((row[field].strip() for field in fields if isinstance(row.get(field), str)
                                and row[field].strip() and row[field].strip() not in placeholders), "")
            if public_name:
                names[row["id"]] = public_name
    children = {row["id"] for row in entities["locations"] if row.get("parentLocationId")}
    for scene in entities["scenes"]:
        if not re.fullmatch(r"战斗|戰鬥|调查|調查|结局|結局|遭遇|追逐|导入|導入", scene["name"].strip()):
            continue
        locations = sorted(scene["locationIds"], key=lambda key: key not in children)
        targets = locations + scene["npcIds"] + scene.get("itemIds", [])
        subject = next((names[k] for k in targets if names.get(k)), "")
        if subject and subject != scene["name"]:
            scene["name"] = _clip(f"{scene['name']} · {subject}", 240)


_REASONS = {
    "required target": "关联条目尚未通过核对，这一项已一并留待确认。",
    "expected an object": "该条目缺少可读取的内容，已跳过。",
    "expected an array": "这组资料的列表格式不完整，已跳过这一组。",
    "unknown collection": "这类资料暂不能识别，已保留其他可用内容。",
    "quote": "引文无法准确定位，已将这一项留待核对。",
    "evidence": "在本段原文中找不到对应依据，已暂时略过。",
    "reference": "关联对象缺失或同名，已暂时略过，避免连错对象。",
    "duplicate": "同一段内的编号重复，已保留为待核对项。",
    "limit": "该组资料超过可保存的数量，超出部分已留待核对。",
    "difficulty": "检定难度无法识别，已留待核对。",
    "triggerAction": "检定缺少触发动作，已留待核对。",
    "onFailure": "检定缺少可用的失败结果，已留待核对。",
    "onSuccess": "检定缺少可用的成功结果，已留待核对。",
}
_INTERNAL_ID = re.compile(r"(?<![A-Za-z0-9_])(?:v2|scene|clue|item|npc|location|check|edge|rule|end|path|passage)[_-][A-Za-z0-9_.:-]+", re.I)


def localize_diagnostics(diagnostics: Row, entities: Row, routing: SourceRouting, extensions: Row) -> None:
    # 底层编号只供机器重连证据；不在可见文案中回显模型原始异常或内部句柄。
    for entry in diagnostics["quarantinedItems"]:
        reason = entry["reason"]
        if not re.match(r"^[\u4e00-\u9fff]", reason):
            entry["reason"] = next((message for key, message in _REASONS.items() if key in reason),
                                   "资料格式不完整，已跳过这一项，其他内容仍可使用。")
    warnings = []
    for line in diagnostics["warnings"]:
        if line.startswith("Archive"):
            if "skipped" in line:
                line = "压缩包中有不支持的文件，已跳过，其他文档照常读取。"
            elif "attachment" in line:
                line = "已保留压缩包内图片的信息，图片未交给模型读取。"
            else:
                line = "压缩包内文档已按名称顺序合并，本次仅读取文字。"
        warnings.append(_INTERNAL_ID.sub("相关条目", line))
    diagnostics["warnings"] = list(dict.fromkeys(warnings))

    # 严格的 ambiguousAliases 结构没有显示字段。旁挂与原候选 ID 一一对应的 KP 专用标签。
    if not diagnostics["ambiguousAliases"]:
        return
    ordinals = {pid: i for i, pid in enumerate(routing.passages, 1)}
    world = {row["id"]: row for rows in entities.values() for row in rows}
    contexts = []
    for ambiguity in diagnostics["ambiguousAliases"][:500]:
        ambiguity["alias"] = _INTERNAL_ID.sub("同名条目", ambiguity["alias"])
        candidates = []
        for i, key in enumerate(ambiguity["candidateEntityIds"], 1):
            row = world.get(key, {})
            pid = next((a["passageId"] for a in row.get("anchors", []) if a["passageId"] in ambiguity["passageIds"]), None)
            block = routing.passages.get(pid, {})
            page = block.get("pageNumber")
            position = f"第 {page} 页" if page else f"原文第 {ordinals[pid]} 段" if pid else "待核对"
            snippet = _clip(" ".join(routing.text.get(pid, "").split()), 42)
            label = f"{position}「{snippet}」" if snippet else position
            candidates.append({"entityId": key, "label": _INTERNAL_ID.sub("相关条目", f"{i}. {label}")})
        contexts.append({"alias": ambiguity["alias"], "candidates": candidates,
                         "reason": "原文的称呼相同，依据不足以确认是同一对象，已分别保留。"})
    extensions["org.coc-room.parser-context.v1"] = {"ambiguousAliases": contexts}
