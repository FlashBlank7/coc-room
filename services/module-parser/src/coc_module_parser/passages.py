"""Deterministic Stage 0 slicing with source-faithful UTF-16 coordinates.

Reading order is an ordering of passages, never a rewrite of their source text.
``pdf_path`` is optional because LoadedSource deliberately retains no file paths
or bytes; callers with a local PDF (or its validated archive) can supply those
bytes or a path to enable geometry-based reading order.
"""
from __future__ import annotations

from array import array
from bisect import bisect_left
from ctypes import c_float
from dataclasses import dataclass, replace
import hashlib
from io import BytesIO
import math
from pathlib import Path
import re
from statistics import median
import unicodedata
from typing import Literal, NotRequired, TypedDict, cast

from .inputs import (
    InputError, LoadedSource, MAX_PDF_PAGES, MAX_PDF_SOURCE_BYTES, MAX_SOURCE_BYTES,
    PDFIUM_LOCK,
    _read_zip_source,
)
from .text import normalize_text


MediaType = Literal[
    "text/plain", "text/markdown", "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]
PassageKind = Literal[
    "heading", "prose", "narrative", "read_aloud", "keeper_note", "keeper_box", "table",
    "handout", "handout_text", "stat_block",
]
ExtractionOrigin = Literal["digital_text", "ocr_or_vision", "table_structured"]
LayoutWarning = Literal["column_interleave_risk", "table_header_uncertain", "low_text_scan"]
SentinelTag = Literal["timeline", "leaving", "revival", "ending", "san_reward"]


class ModuleSourceDocV2(TypedDict):
    id: str
    name: str
    mediaType: MediaType
    fileSha256: str
    normalizedTextSha256: str
    utf16Length: int


class PassageBlockV2(TypedDict):
    passageId: str
    sourceId: str
    utf16Start: int
    utf16End: int
    pageNumber: NotRequired[int]
    headingPath: list[str]
    kind: PassageKind
    extractionOrigin: ExtractionOrigin
    layoutWarnings: list[LayoutWarning]
    sentinelTags: list[SentinelTag]


class CodePointUtf16Index:
    """One prefix index shared by every passage and exact-quote lookup.

    The input is already normalized by Stage 0. Constructing an index directly
    does not change its text, so the caller's code-point coordinates stay valid.
    """

    def __init__(self, text: str) -> None:
        if not isinstance(text, str):
            raise TypeError("source text must be a string")
        self.text = text
        self._prefix = array("Q", [0])
        total = 0
        for character in text:
            total += 2 if ord(character) > 0xFFFF else 1
            self._prefix.append(total)

    @property
    def utf16_length(self) -> int:
        return self._prefix[-1]

    def cp_to_utf16(self, cp_index: int) -> int:
        if isinstance(cp_index, bool) or not isinstance(cp_index, int):
            raise TypeError("code-point offset must be an integer")
        if not 0 <= cp_index <= len(self.text):
            raise ValueError("code-point offset is outside source text")
        if self._splits_surrogate(cp_index):
            raise ValueError("offset splits a UTF-16 surrogate pair")
        return self._prefix[cp_index]

    def utf16_to_cp(self, utf16_index: int) -> int:
        if isinstance(utf16_index, bool) or not isinstance(utf16_index, int):
            raise TypeError("UTF-16 offset must be an integer")
        if not 0 <= utf16_index <= self.utf16_length:
            raise ValueError("UTF-16 offset is outside source text")
        cp_index = bisect_left(self._prefix, utf16_index)
        if self._prefix[cp_index] != utf16_index or self._splits_surrogate(cp_index):
            raise ValueError("offset splits a UTF-16 surrogate pair")
        return cp_index

    def _splits_surrogate(self, position: int) -> bool:
        return (
            0 < position < len(self.text)
            and 0xD800 <= ord(self.text[position - 1]) <= 0xDBFF
            and 0xDC00 <= ord(self.text[position]) <= 0xDFFF
        )

    def _passage_bounds(self, passage: PassageBlockV2) -> tuple[int, int]:
        start = self.utf16_to_cp(passage["utf16Start"])
        end = self.utf16_to_cp(passage["utf16End"])
        if start >= end:
            raise ValueError("passage must have a nonempty source span")
        return start, end

    def passage_text(self, passage: PassageBlockV2) -> str:
        start, end = self._passage_bounds(passage)
        return self.text[start:end]

    def resolve_quote_in_passage(
        self, passage: PassageBlockV2, text: str, quote: str | None = None,
    ) -> tuple[int, int] | None:
        """Return a unique source span, or the entire passage for an omitted quote."""
        if text != self.text:
            raise ValueError("quote resolver text differs from indexed source")
        if quote is None:
            self._passage_bounds(passage)
            return passage["utf16Start"], passage["utf16End"]
        if not isinstance(quote, str) or not quote:
            return None
        span = self.resolve_cited_quote([passage], quote)
        return span[1:] if span else None

    def resolve_cited_quote(
        self, passages: list[PassageBlockV2], quote: str,
    ) -> tuple[str, int, int] | None:
        # 必须在整组引用中唯一；先按原文查找，只有完全未命中才折叠连续空白。
        quote = unicodedata.normalize("NFC", quote)
        for collapse in (False, True):
            needle = " ".join(quote.split()) if collapse else quote
            if not needle:
                return None
            match = None
            for passage in passages:
                start, end = self._passage_bounds(passage)
                body = self.text[start:end]
                if collapse:
                    # 每个折叠后的码点对应原文起点，末尾哨兵给出右开边界。
                    tokens = list(re.finditer(r"\s+|\S", body))
                    positions = [token.start() for token in tokens] + [len(body)]
                    body = "".join(" " if token[0].isspace() else token[0] for token in tokens)
                offset = body.find(needle)
                if offset < 0:
                    continue
                if match or body.find(needle, offset + 1) >= 0:
                    return None
                stop = offset + len(needle)
                if collapse:
                    offset, stop = positions[offset], positions[stop]
                try:
                    match = (passage["passageId"], self.cp_to_utf16(start + offset),
                             self.cp_to_utf16(start + stop))
                except ValueError:
                    return None
            if match:
                return match
        return None


def resolve_quote_in_passage(
    passage: PassageBlockV2, text: str, quote: str | None = None,
    index: CodePointUtf16Index | None = None,
) -> tuple[int, int] | None:
    return (index or CodePointUtf16Index(text)).resolve_quote_in_passage(passage, text, quote)


def format_passage(passage: PassageBlockV2, text: str, index: CodePointUtf16Index,
                   *, include_context: bool = True) -> str:
    if text != index.text:
        raise ValueError("passage text differs from indexed source")
    body = index.passage_text(passage)
    if not include_context:
        return f"[{passage['passageId']}] {body}"
    page = f"P.{passage['pageNumber']}" if "pageNumber" in passage else "P.-"
    heading = " > ".join(passage["headingPath"]) or "正文"
    return f"[{passage['passageId']} | {page} | {heading}] {body}"


_ID = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._:-]{0,127}$")
_PAGE = re.compile(r"(?m)^<!--\s*coc-room-pdf-page:(\d+)\s*-->[ \t]*$")
_VISION = re.compile(r"^<!--\s*coc-room-pdf-vision:\d+\s*-->$")
_HEADING = re.compile(r"^\s{0,3}(#{1,16})\s+(.+?)\s*#*\s*$")
_NUMBERED_HEADING = re.compile(
    r"^(?:第[一二三四五六七八九十百\d]+[章节幕部]|(?:chapter|act|scene)\s+\d+\b).*$", re.I
)
_TABLE_MARKER = re.compile(r"^(?:<!--\s*(?:coc-room-)?(?:docx-)?table[^>]*-->|\[/?TABLE\])$", re.I)
_KEEPER = re.compile(
    r"^(?:\[(?:KP框|守秘人框)\]|keeper\s+box\s*[:：]|\[!(?:WARNING|CAUTION|IMPORTANT)\])", re.I
)
_READ_ALOUD = re.compile(r"朗读|朗讀|读给玩家|讀給玩家|向玩家宣读|read[ -]?aloud|boxed\s+text|読み上げ", re.I)
# 即使没有空行，准备说明、名册与实际开场也各自保留原文证据。
_PURPOSE = re.compile(
    r"^(?:[準准][備备][開开]始|[開开]幕[場场]景|[導导]入|守[密秘]人[須须]知|公示信息|[調调]查[員员][動动][機机]|"
    r"[車车]卡要求|[帶带][團团]建[議议]|[時时]代背景|[內内]容[預预]警|[預预][設设](?:[調调]查[員员]|角色卡?)|"
    r"玩家角色|[規规][則则]教[學学])(?:\s*[:：]|$)")
_ACTION_BREAK = re.compile(
    r"(?<=[。！？])(?=\s*(?:[調调]查[員员][們们]?|你[們们]?|一行人).{0,12}"
    r"(?:抵[達达]|[來来]到|[進进]入|敲[開开]|[駛驶]入|推[開开]|聚集|醒[來来]|站在))")
_HANDOUT = re.compile(r"手[册冊]资料|手递|手遞|玩家资料|玩家資料|线索卡|線索卡|handout|ハンドアウト", re.I)
_STAT = re.compile(r"属性|屬性|数据块|數據塊|能力值|stat(?:istic)?[ _-]?block|characteristics|\bSTR\s*[:：=]?\s*\d|\b(?:DEX|CON|POW|SIZ|APP|INT|EDU)\s*[:：=]?\s*\d", re.I)
_SENTINELS: tuple[tuple[SentinelTag, re.Pattern[str]], ...] = (
    ("timeline", re.compile(r"时间[线表]|時間[線表]|日程|第.{0,6}[天日]|\b(?:timeline|schedule|day\s+\d+)\b", re.I)),
    ("leaving", re.compile(r"离开|離開|离场|離場|逃离|逃離|逃脱|逃脫|退出|脱出|\b(?:leav(?:e|es|ing)|escape|depart(?:ure)?)\b", re.I)),
    ("revival", re.compile(r"复苏|復甦|復蘇|复活|復活|苏醒|甦醒|蘇醒|\b(?:reviv\w*|resurrect\w*|reawaken\w*)\b", re.I)),
    ("ending", re.compile(r"结局|結局|尾声|尾聲|终章|終章|エンディング|\b(?:ending|epilogue|conclusion)\b", re.I)),
    ("san_reward", re.compile(r"(?:理智|SAN|sanity).{0,30}(?:奖励|獎勵|恢复|恢復|回复|回復|增加|reward|recover|gain)|(?:奖励|獎勵|reward|recover|gain).{0,30}(?:理智|SAN|sanity)", re.I)),
)

# 标签仅作召回，不能单凭标题路径或断行中的关键词产生一条主持规则。
_FRAGMENT_START = re.compile(r"^(?:[，。；：、！？…）】,;:!?]|地点[。.]|年了[，,]|的(?!确)\S|们\S|查员|么选|以(?:选择|离开)|[行定法]离开|离，)")
_FRAGMENT_END = re.compile(r"(?:[，；：、,;:]|但是?|但他也|并且|如果|无论怎|这条|就会|也会|正在|以及|…+|\.{3,})$")


def truncated_source_fragment(text: str) -> bool:
    value = text.strip()
    return not value or bool(_FRAGMENT_START.search(value) or _FRAGMENT_END.search(value))


def sentinel_excerpt(text: str, category: SentinelTag) -> str:
    """从同一原文段落选取命中标签的完整句子，锚点仍指向整个原段落。"""
    pattern = dict(_SENTINELS)[category]
    text = text.strip().lstrip("\uf0d8• \t")
    if _FRAGMENT_START.search(text):
        return ""
    # 跨页奖励清单中的完整理智数值仍可独立速查，不拼入断裂的后续奖励。
    if category == "san_reward" and text.endswith(("，", ",")):
        for clause in re.split(r"[，,。；;]", text):
            if len(clause.encode("utf-16-le")) <= 1000 and pattern.search(clause) and re.search(r"\d", clause) and not truncated_source_fragment(clause):
                return clause.strip()
    for sentence in re.split(r"(?<=[。！？])|(?<=[.!?])\s+", text):
        sentence = sentence.strip()
        if (pattern.search(sentence) and not truncated_source_fragment(sentence)
                and len(sentence.encode("utf-16-le")) <= 1000):
            return sentence
    return ""


# A complete passage remains comfortably below the smallest 12k prompt window.
_MAX_PASSAGE_UTF16 = 6_000


@dataclass(frozen=True)
class _Slice:
    start: int
    end: int
    kind: PassageKind
    level: int = 0
    heading: str = ""
    origin: ExtractionOrigin = "digital_text"
    page_margin: bool = False


@dataclass(frozen=True)
class _Geometry:
    start: int
    end: int
    x: float
    y: float
    size: float
    right: float
    bottom: float
    boxed: bool = False


@dataclass(frozen=True)
class _TableContext:
    first_passage_id: str
    header: str
    header_cells: tuple[str, ...]
    page: int
    header_uncertain: bool


def _pipe_cells(line: str, width: int | None = None) -> tuple[str, ...]:
    cells = tuple(cell.strip() for cell in re.split(r"(?<!\\)\|", line))
    # A single edge pipe can delimit an empty unbordered cell. Preserve that
    # cell, while accepting optional borders around multiple populated cells.
    # A known width also disambiguates empty rows and partial borders.
    if len(cells) == width:
        return cells
    if len(cells) >= 3:
        if not cells[0]:
            cells = cells[1:]
        if not cells[-1]:
            cells = cells[:-1]
    return cells


def _has_pipe_columns(line: str, width: int | None = None) -> bool:
    if "|" not in line or line.startswith(("<!--", ">")) or _HEADING.fullmatch(line):
        return False
    cells = _pipe_cells(line, width)
    return len(cells) >= 2 and (len(cells) == width if width is not None else any(cells))


def _table_shape(value: str) -> tuple[tuple[str, ...], bool]:
    """Recognize pipe columns and explicit headers without guessing semantics."""
    header: tuple[str, ...] = ()
    explicit_header = False
    for i, line in enumerate(value.splitlines()):
        line = line.strip()
        cells = _pipe_cells(line, len(header) if header else None)
        if len(cells) == 1 and not (line.startswith("|") and line.endswith("|")):
            return (), False
        if i == 0:
            header = cells
        elif len(cells) != len(header):
            return (), False
        elif i == 1:
            explicit_header = all(re.fullmatch(r":?-{3,}:?", cell) for cell in cells)
    return header, explicit_header


def _kind(value: str, path: list[str]) -> PassageKind:
    context = " > ".join(path)
    if _KEEPER.match(value.lstrip().lstrip("> ")) or any(_KEEPER.match(label) for label in path):
        return "keeper_box"
    if value.lstrip().startswith(">") or _READ_ALOUD.search(context) or _READ_ALOUD.match(value):
        return "read_aloud"
    if _HANDOUT.search(context) or _HANDOUT.match(value):
        return "handout"
    if _STAT.search(value) or _STAT.search(context):
        return "stat_block"
    return "prose"


def _title(value: str, max_utf16: int = 240) -> str:
    """Zod string limits count UTF-16 units, including astral characters."""
    return value.encode("utf-16-le")[:max_utf16 * 2].decode("utf-16-le", errors="ignore")


def _slices(
    text: str, start: int, end: int, *, linewise: bool = False,
    digital_start: int | None = None,
) -> list[_Slice]:
    """Find spans in place; trim boundaries without rewriting their contents."""
    result: list[_Slice] = []
    cursor = start
    pending: tuple[int, int, PassageKind, ExtractionOrigin] | None = None
    table_width: int | None = None
    origin: ExtractionOrigin = "digital_text"
    in_table = False
    callout: PassageKind | None = None

    def flush() -> None:
        nonlocal pending, table_width
        if pending is not None:
            a, b, kind, extraction = pending
            result.append(_Slice(a, b, kind, origin=extraction))
            pending = None
            table_width = None

    lines = text[start:end].splitlines(keepends=True)
    for number, raw in enumerate(lines):
        line_start = cursor
        cursor += len(raw)
        value = raw.strip()
        if not value:
            flush()
            callout = None
            continue
        a = line_start + len(raw) - len(raw.lstrip())
        b = line_start + len(raw.rstrip())
        if digital_start is not None and a >= digital_start and origin != "digital_text":
            flush()
            origin = "digital_text"
        if _VISION.fullmatch(value):
            flush()
            origin = "ocr_or_vision"
            continue
        if value in {"[VISIBLE_TEXT]", "[VISUAL_DESCRIPTION]"}:
            flush()
            continue
        if _PAGE.fullmatch(value):
            flush()
            continue
        if _TABLE_MARKER.fullmatch(value):
            flush()
            in_table = not (value.startswith("[/") or "end" in value.lower())
            continue
        if value.startswith("<!--") and value.endswith("-->"):
            flush()
            continue
        heading = _HEADING.fullmatch(value)
        is_setext = number + 1 < len(lines) and bool(re.fullmatch(r"[ \t]*(?:={3,}|-{3,})[ \t]*\n?", lines[number + 1]))
        if heading or (is_setext and not (linewise and value.isdecimal())) or (len(value) <= 100 and _NUMBERED_HEADING.fullmatch(value)):
            flush()
            callout = None
            level = len(heading.group(1)) if heading else (1 if is_setext and "=" in lines[number + 1] else 2)
            label = heading.group(2) if heading else value
            result.append(_Slice(a, b, "heading", level, _title(label), origin))
            continue
        if re.fullmatch(r"(?:[-*_]\s*){3,}|={3,}", value):
            flush()
            continue
        width = len(_pipe_cells(value, table_width))
        table = in_table or (len(value) > 1 and value.startswith("|") and value.endswith("|"))
        if not table:
            next_row = lines[number + 1].strip() if number + 1 < len(lines) else ""
            table = ((pending is not None and pending[2] == "table" and _has_pipe_columns(value, table_width))
                     or (_has_pipe_columns(value) and _has_pipe_columns(next_row, width)))
        if _KEEPER.match(value.lstrip("> ")):
            flush()
            callout = "keeper_box"
        kind: PassageKind = "table" if table else callout or ("read_aloud" if value.startswith(">") else "prose")
        if not table and not callout and (_PURPOSE.match(value) or _ACTION_BREAK.search(value)
                or (not linewise and re.match(r"^(?:[調调]查[員员]|你[們们]?|一行人|NPC[:：]|人物[:：])", value))):
            # 按原串边界切开同一行的教学和实际行动，保留原始 UTF-16 坐标。
            flush()
            pos = a
            for boundary in _ACTION_BREAK.finditer(value):
                result.append(_Slice(pos, a + boundary.start(), kind, origin=origin))
                pos = a + boundary.end()
                while pos < b and text[pos].isspace():
                    pos += 1
            if pos < b:
                result.append(_Slice(pos, b, kind, origin=origin))
            continue
        extraction: ExtractionOrigin = "table_structured" if table else origin
        if pending is not None and ((linewise and not table) or pending[2:] != (kind, extraction)
                                    or (table and not in_table and table_width is not None and width != table_width)):
            flush()
        if pending is None:
            pending = a, b, kind, extraction
            table_width = width if table else None
        else:
            pending = pending[0], b, kind, extraction
    flush()
    return result


def _bounded_slices(block: _Slice, index: CodePointUtf16Index) -> list[_Slice]:
    result: list[_Slice] = []
    start = block.start
    while start < block.end:
        limit = index.cp_to_utf16(start) + _MAX_PASSAGE_UTF16
        end = min(block.end, bisect_left(index._prefix, limit))
        if end < len(index._prefix) and index._prefix[end] > limit:
            end -= 1
        if index._splits_surrogate(end):
            end -= 1
        if end < block.end:
            lower = start + (end - start) // 2
            candidates = [index.text.rfind(token, lower, end) + len(token) for token in ("\n", "。", "！", "？", ". ", "; ", " ")]
            end = max([candidate for candidate in candidates if candidate > lower] or [end])
        while end > start and index.text[end - 1].isspace():
            end -= 1
        if end <= start:
            raise ValueError("cannot slice source at a valid Unicode boundary")
        result.append(replace(block, start=start, end=end))
        start = end
        while start < block.end and index.text[start].isspace():
            start += 1
    return result


def _pdf_bytes(value: str | Path | bytes) -> bytes:
    if isinstance(value, bytes):
        data = value
        archive = data.startswith(b"PK")
    else:
        path = Path(value)
        archive = path.suffix.lower() == ".zip"
        limit = MAX_SOURCE_BYTES if archive else MAX_PDF_SOURCE_BYTES
        try:
            if not path.is_file() or path.stat().st_size > limit:
                raise InputError("PDF geometry source is missing or exceeds the size limit")
            data = path.read_bytes()
        except OSError as exc:
            raise InputError("PDF geometry source could not be read") from exc
    if len(data) > (MAX_SOURCE_BYTES if archive else MAX_PDF_SOURCE_BYTES):
        raise InputError("PDF geometry source exceeds the size limit")
    if archive:
        docs, _, _ = _read_zip_source(data)
        pdfs = [content for content, name in docs if Path(name).suffix.lower() == ".pdf"]
        if len(docs) != 1 or len(pdfs) != 1:
            raise InputError("PDF geometry requires exactly one source PDF in the archive")
        return pdfs[0]
    return data


def _pdf_geometry(
    data: bytes, text: str, regions: list[tuple[int, int, int]],
) -> tuple[dict[int, list[_Geometry]], dict[int, tuple[float, float]]]:
    # 几何读取与页面渲染共享 PDFium 全局状态，整个文档生命周期必须互斥。
    with PDFIUM_LOCK:
        return _pdf_geometry_locked(data, text, regions)


def _pdf_geometry_locked(
    data: bytes, text: str, regions: list[tuple[int, int, int]],
) -> tuple[dict[int, list[_Geometry]], dict[int, tuple[float, float]]]:
    """Match actual PDF glyph rectangles back to immutable source spans.

    PDFium supplies geometry, while pypdf identifies the original extracted
    digital range. pypdf visitor matrices cannot be used here: synthesized
    whitespace fragments can carry reset matrices even on ordinary PDFs.
    """
    from pypdf import PdfReader
    import pypdfium2 as pdfium
    import pypdfium2.raw as pdfium_raw

    document = None
    try:
        reader = PdfReader(BytesIO(data), strict=True)
        if reader.is_encrypted:
            raise InputError("encrypted PDFs are not supported", code="ENCRYPTED_PDF")
        geometry: dict[int, list[_Geometry]] = {}
        dimensions: dict[int, tuple[float, float]] = {}
        document = pdfium.PdfDocument(data)
        for page_number, start, end in regions:
            if page_number > len(reader.pages):
                continue
            # Visual transcripts precede the original digital text. They must
            # never receive digital coordinates just because a word repeats.
            page_text = normalize_text(reader.pages[page_number - 1].extract_text() or "")
            digital_start = text.rfind(page_text, start, end) if page_text else -1
            if digital_start < 0:
                continue
            fragments: list[_Geometry] = []
            position = digital_start
            occupied: list[tuple[int, int]] = []
            run: list[str] = []
            boxes: list[tuple[float, float, float, float]] = []
            sideboxes: list[tuple[float, float, float, float]] = []

            def flush() -> None:
                nonlocal position
                value = normalize_text("".join(run))
                if value and boxes:
                    found = text.find(value, position, end)
                    if found < 0:
                        found = text.find(value, digital_start, end)
                    while found >= 0 and any(found < b and found + len(value) > a for a, b in occupied):
                        found = text.find(value, found + 1, end)
                    if found >= 0:
                        left = min(b[0] for b in boxes)
                        bottom = min(b[1] for b in boxes)
                        right = max(b[2] for b in boxes)
                        top = max(b[3] for b in boxes)
                        boxed = any(
                            l <= left and right <= r and b <= bottom and top <= t
                            for l, b, r, t in sideboxes
                        )
                        fragments.append(_Geometry(found, found + len(value), left, top, top - bottom, right, bottom, boxed))
                        occupied.append((found, found + len(value)))
                        position = found + len(value)
                run.clear()
                boxes.clear()

            page = text_page = None
            try:
                page = document[page_number - 1]
                width, height = page.get_size()
                if not all(math.isfinite(v) and v > 0 for v in (width, height)):
                    continue
                dimensions[page_number] = width, height
                # A small, closed rectangular path is explicit sidebar evidence.
                # Ignore page borders and arbitrary drawing/path bounding boxes.
                for obj in page.get_objects(filter=[pdfium_raw.FPDF_PAGEOBJ_PATH]):
                    count = pdfium_raw.FPDFPath_CountSegments(obj)
                    if count not in (4, 5):
                        continue
                    points: list[tuple[float, float]] = []
                    closed = False
                    for segment_index in range(count):
                        segment = pdfium_raw.FPDFPath_GetPathSegment(obj, segment_index)
                        if pdfium_raw.FPDFPathSegment_GetType(segment) == pdfium_raw.FPDF_SEGMENT_BEZIERTO:
                            break
                        x, y = c_float(), c_float()
                        if not pdfium_raw.FPDFPathSegment_GetPoint(segment, x, y):
                            break
                        points.append((x.value, y.value))
                        closed = closed or bool(pdfium_raw.FPDFPathSegment_GetClose(segment))
                    if len(points) != count or not closed:
                        continue
                    if any(abs(a[0] - b[0]) > 0.01 and abs(a[1] - b[1]) > 0.01
                           for a, b in zip(points, points[1:] + points[:1])):
                        continue
                    matrix = obj.get_matrix()
                    if abs(matrix.b) > 0.01 or abs(matrix.c) > 0.01:
                        continue
                    # The helper was named get_pos() before pypdfium2 5;
                    # use its stable raw API across our supported >=4.30,<6.
                    left, bottom, right, top = c_float(), c_float(), c_float(), c_float()
                    if not pdfium_raw.FPDFPageObj_GetBounds(obj, left, bottom, right, top):
                        continue
                    bounds = left.value, bottom.value, right.value, top.value
                    l, b, r, t = bounds
                    if (all(math.isfinite(v) for v in bounds)
                            and 20 <= r - l <= width * 0.6
                            and 15 <= t - b <= height * 0.8):
                        sideboxes.append(bounds)
                text_page = page.get_textpage()
                for char_index in range(text_page.count_chars()):
                    character = text_page.get_text_range(char_index, 1)
                    if not character or "\n" in character or "\r" in character:
                        flush()
                        continue
                    box = text_page.get_charbox(char_index)
                    if not all(math.isfinite(v) for v in box):
                        flush()
                        continue
                    if not character.isspace() and boxes:
                        previous = boxes[-1]
                        line_height = max(previous[3] - previous[1], box[3] - box[1], 1)
                        if box[0] - previous[2] > max(12, line_height * 2) or abs(box[3] - previous[3]) > line_height:
                            flush()
                    run.append(character)
                    if not character.isspace() and box[2] > box[0] and box[3] > box[1]:
                        boxes.append(box)
                flush()
            finally:
                if text_page is not None:
                    text_page.close()
                if page is not None:
                    page.close()
            geometry[page_number] = fragments
        return geometry, dimensions
    except InputError:
        raise
    except Exception as exc:
        raise InputError("PDF geometry could not be extracted", code="INVALID_PDF") from exc
    finally:
        if document is not None:
            document.close()


def _reading_order(
    blocks: list[_Slice], geometry: list[_Geometry], dimensions: tuple[float, float] | None,
    text: str,
) -> tuple[list[_Slice], bool]:
    if not geometry or dimensions is None:
        return blocks, True
    width, height = dimensions
    # pypdf can place same-baseline left/right fragments on a single textual
    # line. Split that line at the *matched original* fragment boundaries before
    # ordering; a newline heuristic alone cannot recover these columns.
    split_blocks: list[_Slice] = []
    sorted_geometry = sorted(geometry, key=lambda item: item.start)
    fragment_starts = [item.start for item in sorted_geometry]
    for block in blocks:
        at = max(0, bisect_left(fragment_starts, block.start) - 1)
        hits: list[_Geometry] = []
        while at < len(sorted_geometry) and sorted_geometry[at].start < block.end:
            fragment = sorted_geometry[at]
            if fragment.end > block.start:
                hits.append(fragment)
            at += 1
        if (block.kind != "table" and len(hits) > 1
                and max(p.x for p in hits) - min(p.x for p in hits) > width * 0.15):
            boundaries = [block.start, *[p.start for p in hits[1:] if block.start < p.start < block.end], block.end]
            for a, b in zip(boundaries, boundaries[1:]):
                split_blocks.extend(_slices(text, a, b, linewise=True))
        else:
            split_blocks.append(block)
    blocks = split_blocks
    positioned: list[tuple[_Slice, _Geometry | None]] = []
    by_start = sorted(geometry, key=lambda item: item.start)
    starts = [item.start for item in by_start]
    for block in blocks:
        at = max(0, bisect_left(starts, block.start) - 1)
        hits = []
        while at < len(by_start) and by_start[at].start < block.end:
            fragment = by_start[at]
            if fragment.end > block.start:
                hits.append(fragment)
            at += 1
        point = hits[0] if len(hits) == 1 else None
        if block.kind == "table" and hits:
            point = _Geometry(block.start, block.end, min(p.x for p in hits),
                              max(p.y for p in hits), max(p.size for p in hits),
                              max(p.right for p in hits), min(p.bottom for p in hits))
        if (point is not None and point.boxed and block.kind == "prose"
                and _kind(text[block.start:block.end], []) == "prose"):
            block = replace(block, kind="keeper_box")
        positioned.append((block, point))
    # An unmapped digital line could be a rotated sidebox or a drawing. Keep
    # source order and flag uncertainty instead of inventing its position.
    if any(point is None and block.origin == "digital_text" for block, point in positioned):
        return [block for block, _ in positioned], True
    digital = [(block, point) for block, point in positioned if point is not None]
    body_sizes = [p.size for b, p in digital if b.kind == "prose" and p.size > 0]
    if len(body_sizes) >= 3:
        body_size = median(body_sizes)
        for i, (block, point) in enumerate(digital):
            # 页边的数字可能比正文大，不应成为后续几十页的章节名称。
            if (block.kind == "prose" and block.end - block.start <= 120
                    and not text[block.start:block.end].isdecimal()
                    and height * 0.06 < point.y < height * 0.96
                    and point.size >= body_size * 1.4):
                label = _title(text[block.start:block.end])
                level = 1 if point.size >= body_size * 1.8 else 2
                digital[i] = replace(block, kind="heading", level=level, heading=label), point
    full_width = {
        p.start for block, p in digital
        if (block.kind in {"heading", "table"} and p.x < width * 0.45 and p.right > width * 0.55
            and p.right - p.x > width * 0.35)
        or (block.kind == "heading" and not any(
            other.start != p.start and abs(other.y - p.y) < max(p.size, other.size) * 0.5
            for _, other in digital
        ))
    }
    # Intersecting glyph bounds and additional horizontal lanes indicate an
    # overlapping box or sidebar. Preserve the blocks, but report uncertainty.
    risk = any(
        max(a.x, b.x) < min(a.right, b.right)
        and max(a.bottom, b.bottom) < min(a.y, b.y)
        for at, (_, a) in enumerate(digital)
        for _, b in digital[at + 1:]
    )
    risk = risk or any(p.x >= width * 0.94 or p.x < 0 or p.right > width for _, p in digital)
    # Full-width headings delimit reading bands. Headers and footers stay as
    # separate slices and do not interleave with the two body columns.
    headers = [(b, p) for b, p in digital if p.y >= height * 0.94]
    footers = [(b, p) for b, p in digital if p.y <= height * 0.06]
    body = [(b, p) for b, p in digital if height * 0.06 < p.y < height * 0.94]
    separators = sorted({p.y for _, p in body if p.start in full_width}, reverse=True)

    def band_number(point: _Geometry) -> int:
        band = 2 * sum(point.y < y - 1 for y in separators)
        if point.start in full_width:
            # A separator follows the complete two-column band above it and
            # precedes the complete band below it, including centered titles.
            band += 1
        return band

    bands: dict[int, list[_Geometry]] = {}
    for _, point in body:
        if point.start not in full_width:
            bands.setdefault(band_number(point), []).append(point)
    column_bands: set[int] = set()
    for band, points in bands.items():
        # A clean gutter and overlapping vertical body ranges are evidence of
        # columns even with just one fragment on one side. Four PDF points is
        # the explicit geometry tolerance; page width must not relax it.
        left = [p for p in points if p.x < width * 0.45]
        right = [p for p in points if p.x >= width * 0.45]
        ambiguous = any(
            side and max(p.x for p in side) - min(p.x for p in side) > width * 0.18
            for side in (left, right)
        )
        if ambiguous:
            risk = True
            continue
        if not left or not right:
            continue
        if max(p.right for p in left) > min(p.x for p in right) + 4.0:
            risk = True
            continue
        overlap_bottom = max(min(p.bottom for p in left), min(p.bottom for p in right))
        overlap_top = min(max(p.y for p in left), max(p.y for p in right))
        if overlap_bottom < overlap_top:
            column_bands.add(band)

    def key(pair: tuple[_Slice, _Geometry]) -> tuple[int, int, float, float]:
        _, point = pair
        band = band_number(point)
        column = 1 if band in column_bands and point.x >= width * 0.45 else 0
        return band, column, -point.y, point.x

    ordered = sorted(headers, key=lambda pair: -pair[1].y) + sorted(body, key=key) + sorted(footers, key=lambda pair: -pair[1].y)
    return [replace(block, page_margin=point.bottom >= height * 0.94 or point.y <= height * 0.06)
            for block, point in ordered] + [block for block, point in positioned if point is None], bool(risk)


def slice_source_to_passages(
    loaded_source: LoadedSource, source_id: str,
    *, pdf_path: str | Path | bytes | None = None,
) -> tuple[ModuleSourceDocV2, list[PassageBlockV2], CodePointUtf16Index]:
    """Slice text, Markdown, extracted DOCX, or marked PDF into V2 dicts.

    With a PDF path/bytes, real page coordinates establish left/right reading
    order. Without those bytes Stage 0 preserves extraction order and reports
    column_interleave_risk. No OCR or model call is performed in this stage.
    """
    if not isinstance(source_id, str) or not _ID.fullmatch(source_id):
        raise ValueError("source_id must be a protocol identifier (1-128 characters)")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", loaded_source.sha256):
        raise ValueError("source file SHA-256 must be a 64-character hexadecimal digest")
    text = normalize_text(loaded_source.text)
    if not text:
        raise InputError("source document contains no text", code="EMPTY_SOURCE")
    try:
        encoded = text.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise InputError("source text contains invalid Unicode", code="UNSUPPORTED_ENCODING") from exc
    index = CodePointUtf16Index(text)
    media = loaded_source.input_media_type or loaded_source.media_type
    if loaded_source.is_pdf or loaded_source.name.lower().endswith(".pdf"):
        media = "application/pdf"
    elif loaded_source.name.lower().endswith(".docx"):
        media = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if media not in {"text/plain", "text/markdown", "application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}:
        raise ValueError("source media type is unsupported by ModuleSourceDocV2")
    source: ModuleSourceDocV2 = {
        "id": source_id, "name": _title(loaded_source.name.strip() or "Untitled source"),
        "mediaType": cast(MediaType, media),
        "fileSha256": loaded_source.sha256,
        "normalizedTextSha256": hashlib.sha256(encoded).hexdigest(),
        "utf16Length": index.utf16_length,
    }
    markers = list(_PAGE.finditer(text)) if media == "application/pdf" else []
    regions = [(int(marker.group(1)), marker.end(), markers[i + 1].start() if i + 1 < len(markers) else len(text)) for i, marker in enumerate(markers)]
    if (any(not 1 <= page <= MAX_PDF_PAGES for page, _, _ in regions)
            or len({page for page, _, _ in regions}) != len(regions)):
        raise InputError("PDF page markers are inconsistent", code="INVALID_PDF")
    if not regions:
        regions = [(1, 0, len(text))]
    elif markers[0].start() > 0 and text[:markers[0].start()].strip():
        regions.insert(0, (regions[0][0], 0, markers[0].start()))
    geometry: dict[int, list[_Geometry]] = {}
    dimensions: dict[int, tuple[float, float]] = {}
    if pdf_path is not None:
        if media != "application/pdf":
            raise ValueError("pdf_path is only valid for PDF sources")
        geometry, dimensions = _pdf_geometry(_pdf_bytes(pdf_path), text, regions)
    classifications = {page.page_number: page.classification for page in loaded_source.pdf_pages}
    digital_texts = {
        page.page_number: normalize_text(loaded_source.text[page.text_start:page.text_end])
        for page in loaded_source.pdf_pages
        if page.text_start is not None and page.text_end is not None
    }
    passages: list[PassageBlockV2] = []
    heading_stack: list[tuple[int, str]] = []
    trailing_table: _TableContext | None = None
    for page, start, end in regions:
        previous_table = trailing_table
        trailing_table = None
        original_digital_text = digital_texts.get(page, "")
        digital_start = text.rfind(original_digital_text, start, end) if original_digital_text else -1
        blocks = _slices(
            text, start, end, linewise=media == "application/pdf",
            digital_start=digital_start if digital_start >= 0 else None,
        )
        risk = False
        if media == "application/pdf":
            blocks, risk = _reading_order(blocks, geometry.get(page, []), dimensions.get(page), text)
        for original in blocks:
            table_heading = ""
            table_context: _TableContext | None = None
            continued_table = False
            adjacent_table = previous_table if (
                media == "application/pdf" and not original.page_margin
                and previous_table is not None and previous_table.page + 1 == page
            ) else None
            if adjacent_table is not None and original.kind == "prose":
                row = text[original.start:original.end]
                width = len(adjacent_table.header_cells)
                if _has_pipe_columns(row, width):
                    original = replace(original, kind="table", origin="table_structured")
            if original.kind == "table":
                # Carry table context in metadata only: repeated source text
                # would invalidate the exact normalized-text coordinates.
                first_newline = text.find("\n", original.start, original.end)
                first_line = text[original.start:first_newline if first_newline >= 0 else original.end]
                header = _title(" ".join(first_line.split()), 200).rstrip()
                first_passage_id = f"P{len(passages) + 1:04d}"
                header_cells, explicit_header = _table_shape(text[original.start:original.end])
                uncertain = media.endswith("wordprocessingml.document") or not explicit_header
                table_context = _TableContext(first_passage_id, header, header_cells, page, uncertain)
                if (adjacent_table is not None and header_cells
                        and len(header_cells) == len(adjacent_table.header_cells)
                        and (not explicit_header or header_cells == adjacent_table.header_cells)):
                    table_context = replace(
                        adjacent_table, page=page,
                        # Equal widths alone cannot distinguish data rows from
                        # a different table's unmarked header on the next page.
                        header_uncertain=(not explicit_header and (
                            adjacent_table.header_uncertain or header_cells != adjacent_table.header_cells
                        )),
                    )
                    continued_table = True
                table_heading = _title(f"表头：{table_context.header}（续自 {table_context.first_passage_id}）")
            if not original.page_margin:
                previous_table = None
                trailing_table = table_context
            for block in _bounded_slices(original, index):
                if block.kind == "heading":
                    while heading_stack and heading_stack[-1][0] >= block.level:
                        heading_stack.pop()
                    heading_stack.append((block.level, block.heading))
                path = [label for _, label in heading_stack][-16:]
                content = text[block.start:block.end]
                kind = block.kind if block.kind != "prose" else _kind(content, path)
                warnings: list[LayoutWarning] = []
                if risk:
                    warnings.append("column_interleave_risk")
                if kind == "table" and table_context is not None and table_context.header_uncertain:
                    warnings.append("table_header_uncertain")
                if classifications.get(page) in {"low_text", "scanned"} or block.origin == "ocr_or_vision":
                    warnings.append("low_text_scan")
                sentinel_text = "\n".join([*path, content])
                if table_heading and (continued_table or block.start != original.start):
                    path = [*path[:15], table_heading]
                passage: PassageBlockV2 = {
                    "passageId": f"P{len(passages) + 1:04d}", "sourceId": source_id,
                    "utf16Start": index.cp_to_utf16(block.start), "utf16End": index.cp_to_utf16(block.end),
                    "headingPath": path, "kind": kind,
                    "extractionOrigin": block.origin,
                    "layoutWarnings": warnings,
                    "sentinelTags": [tag for tag, pattern in _SENTINELS if pattern.search(sentinel_text)],
                }
                if media == "application/pdf":
                    passage["pageNumber"] = page
                passages.append(passage)
    return source, passages, index
