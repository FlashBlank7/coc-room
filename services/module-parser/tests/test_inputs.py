from __future__ import annotations

import stat
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import pytest
from docx import Document
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from PIL import Image, PngImagePlugin

from coc_module_parser import inputs
from coc_module_parser.inputs import InputError, docx_to_markdown, load_source_path


@pytest.mark.parametrize(
    "encoding",
    ["utf-8", "utf-8-sig", "utf-16", "utf-16-le", "utf-16-be", "gb18030"],
)
def test_text_source_decoding_preserves_characters(tmp_path: Path, encoding: str) -> None:
    # The astral character requires GB18030's four-byte form; GBK is insufficient.
    text = "# Scene 1: 雾中车站\n调查员发现𠀀。\n"
    source = tmp_path / "scenario.txt"
    source.write_bytes(text.encode(encoding))
    assert load_source_path(source).text == text


def test_text_source_decodes_utf16_big_endian_bom(tmp_path: Path) -> None:
    text = "# 场景\n调查开始。"
    source = tmp_path / "scenario.md"
    source.write_bytes(b"\xfe\xff" + text.encode("utf-16-be"))
    assert load_source_path(source).text == text


@pytest.mark.parametrize("encoding", ["utf-16-le", "utf-16-be"])
@pytest.mark.parametrize(
    "text",
    [
        "# 雾中车站",
        "# 雾中车站\n调查员在一片浓雾中看见一座车站。" * 10,
        "调查员在一片浓雾中看见一座车站。\n" * 10,
    ],
)
def test_bomless_utf16_uses_structure_for_cjk_heavy_text(
    tmp_path: Path, encoding: str, text: str
) -> None:
    source = tmp_path / "scenario.md"
    source.write_bytes(text.encode(encoding))
    assert load_source_path(source).text == text


@pytest.mark.parametrize("encoding", ["utf-16-le", "utf-16-be"])
@pytest.mark.parametrize(
    "text",
    [
        "中文\n正文",
        "中文\r\n正文",
        "中文 正文",
        "中文1正文",
        "中文:正文",
        "一一\n",
        "调查员在一片浓雾中看见一座车站。" * 10 + "\n正文继续。",
        "调查员在一片浓雾中看见一座车站。" * 10 + " 12: 正文继续。",
        "调查员在一片浓雾中看见一座车站。" * 10 + "\t\t正文继续。",
    ],
    ids=["lf", "crlf", "space", "digit", "punctuation", "wrong-endian-letters",
         "sparse-lf", "sparse-ascii", "sparse-tabs"],
)
def test_bomless_utf16_uses_sparse_ascii_interleaving(
    tmp_path: Path, encoding: str, text: str
) -> None:
    source = tmp_path / "scenario.txt"
    source.write_bytes(text.encode(encoding))
    assert load_source_path(source).text == text


@pytest.mark.parametrize(
    "data",
    [b"\x2d\x4e\x41\x00", b"\x4e\x2d\x00\x41"],
    ids=["little-endian", "big-endian"],
)
def test_bomless_utf16_accepts_one_aligned_ascii_letter(
    tmp_path: Path, data: bytes
) -> None:
    source = tmp_path / "scenario.txt"
    source.write_bytes(data)
    assert load_source_path(source).text == "中A"


@pytest.mark.parametrize("encoding", ["utf-16-le", "utf-16-be"])
@pytest.mark.parametrize("text", ["中A😀", "中A𐀀"])
def test_bomless_utf16_surrogate_pair_preserves_lone_ascii_signal(
    tmp_path: Path, encoding: str, text: str
) -> None:
    source = tmp_path / "scenario.txt"
    source.write_bytes(text.encode(encoding))
    assert load_source_path(source).text == text


@pytest.mark.parametrize("encoding", ["utf-16-le", "utf-16-be"])
@pytest.mark.parametrize("text", ["A", "~", " ", "\t", "\r", "\n"])
def test_bomless_utf16_decodes_single_ascii_code_unit(
    encoding: str, text: str
) -> None:
    # Whitespace-only documents are separately rejected as EMPTY_SOURCE after
    # decoding; each allowed ASCII code unit still supplies an endian signal.
    assert inputs._decode_text(text.encode(encoding)) == text


def test_ambiguous_bomless_cjk_keeps_gb18030_interpretation(tmp_path: Path) -> None:
    # These bytes are valid both as UTF-16LE (中文) and as GB18030.
    # With no BOM or NUL interleaving there is no evidence to prefer UTF-16.
    source = tmp_path / "scenario.txt"
    data = "中文".encode("utf-16-le")
    source.write_bytes(data)
    assert load_source_path(source).text == data.decode("gb18030")


@pytest.mark.parametrize(
    "data",
    [
        b"\xff\xfeA",  # Truncated UTF-16 code unit.
        b"\xfe\xff\xd8\x00",  # Unpaired UTF-16 surrogate.
        b"\xef\xbb\xbf\xff",  # Invalid UTF-8 after its explicit BOM.
        b"\xff",  # Invalid in every supported encoding.
        b"\x81\x30\x81",  # Truncated GB18030 four-byte sequence.
        b"\x00a\x00",  # Odd length cannot be BOM-less UTF-16.
        b"ab\x00cd",  # An embedded NUL is not an encoding signal.
        b"\xff\xfe\x00\x00A\x00\x00\x00",  # UTF-32 is unsupported.
        b"A\x00B\x00\x00\xd8",  # BOM-less malformed UTF-16 must not fall back.
        b"\x01\x00A\x00B\x00",  # Aligned ASCII cannot hide binary controls.
        b"\x00\x01\x00A\x00B",  # The same binary guard applies to big endian.
        b"ab\x00\xffcd\x00\xfe",  # Embedded NULs without ASCII code units.
        b"A\x00B\x00\x00C\x00D",  # Both endian candidates are equally plausible.
        b"\x7f\x00A\x00B\x00",  # DEL remains a binary control.
        b"\x00\x85\x00A\x00B",  # C1 controls are rejected in big endian too.
        b"A\x00\x00\x01",  # One letter plus an opposite-lane NUL is ambiguous.
        b"\x00A\x01\x00",  # The same ambiguity guard applies to big endian.
        b"A\x00\x00\xd8",  # One ASCII signal cannot hide an unpaired surrogate.
        b"\x00A\xd8\x00",  # Big-endian surrogate decoding must also be strict.
        b"\x01\x00A\x00",  # A single aligned letter cannot hide binary controls.
        b"\x00\x85\x00A",  # Nor may a single letter hide a C1 control.
        b"\xfd\xffA\x00",  # A literal replacement character is not valid text.
        b"\xff\xfd\x00A",  # Reject replacement characters in either endian.
    ],
)
def test_text_source_rejects_malformed_encoding(tmp_path: Path, data: bytes) -> None:
    source = tmp_path / "scenario.txt"
    source.write_bytes(data)
    with pytest.raises(InputError) as caught:
        load_source_path(source)
    assert caught.value.code == "UNSUPPORTED_ENCODING"


def test_long_markdown_extension_for_a_file_or_its_preview_text(tmp_path: Path) -> None:
    source = tmp_path / "intro.MARKDOWN"
    source.write_text("# 调查开始", encoding="utf-8")
    loaded = load_source_path(source)
    preview = inputs.load_source_text(loaded.text, source.name)
    assert loaded.text == preview.text == "# 调查开始"
    assert loaded.input_media_type == preview.input_media_type == "text/markdown"


def make_docx() -> bytes:
    stream = BytesIO()
    document = Document()
    document.add_heading("雾中车站", level=1)
    document.add_paragraph("调查员在雨夜抵达。")
    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "姓名"
    table.cell(0, 1).text = "身份"
    table.cell(1, 0).text = "林"
    table.cell(1, 1).text = "站长"
    document.save(stream)
    return stream.getvalue()


def write_zip(path: Path, entries: dict[str, bytes]) -> None:
    with ZipFile(path, "w", ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)


def make_png(*, embedded_text: str | None = None) -> bytes:
    stream = BytesIO()
    image = Image.new("RGB", (3, 2), "navy")
    metadata = None
    if embedded_text is not None:
        metadata = PngImagePlugin.PngInfo()
        metadata.add_text("Description", embedded_text)
    image.save(stream, format="PNG", pnginfo=metadata)
    image.close()
    return stream.getvalue()


def make_animated_gif() -> bytes:
    stream = BytesIO()
    first = Image.new("RGB", (2, 2), "black")
    second = Image.new("RGB", (2, 2), "white")
    first.save(
        stream,
        format="GIF",
        save_all=True,
        append_images=[second],
        duration=100,
        loop=0,
    )
    first.close()
    second.close()
    return stream.getvalue()


def test_docx_to_markdown_preserves_heading_paragraph_and_table() -> None:
    markdown = docx_to_markdown(make_docx())
    assert "# 雾中车站" in markdown
    assert "调查员在雨夜抵达。" in markdown
    assert "| 姓名 | 身份 |" in markdown
    assert "| 林 | 站长 |" in markdown


def test_docx_to_markdown_retains_hyperlink_text_between_ordinary_runs() -> None:
    document = Document()
    paragraph = document.add_paragraph("钥匙在")
    paragraph._p.append(parse_xml(
        f'<w:hyperlink {nsdecls("w")} w:anchor="platform"><w:r><w:t>二号站台</w:t></w:r></w:hyperlink>'
    ))
    paragraph.add_run("的长椅下。")
    stream = BytesIO()
    document.save(stream)
    assert "钥匙在二号站台的长椅下。" in docx_to_markdown(stream.getvalue())


def test_zip_allows_one_document_and_ignores_macos_metadata(tmp_path: Path) -> None:
    path = tmp_path / "module.zip"
    write_zip(
        path,
        {
            "scenario.docx": make_docx(),
            "__MACOSX/._scenario.docx": b"metadata",
        },
    )
    loaded = load_source_path(path)
    assert loaded.name == "scenario.docx"
    assert "雾中车站" in loaded.text
    assert len(loaded.sha256) == 64


def test_zip_allows_one_main_document_with_static_image_attachments(
    tmp_path: Path,
) -> None:
    """Synthetic fixture for archives shaped like 寒月-通往天国的终幕曲.zip."""

    path = tmp_path / "synthetic-cold-moon.zip"
    private_marker = "DO-NOT-SEND-ATTACHMENT-CONTENT-OR-PATH-TO-CODEX"
    private_member_name = f"assets/{private_marker}.png"
    write_zip(
        path,
        {
            "module/scenario.md": "# Synthetic module\n\nOnly this text is model input.".encode(),
            private_member_name: make_png(embedded_text=private_marker),
            "assets/npcs/keeper.png": make_png(),
            "assets/maps/finale.png": make_png(),
        },
    )

    loaded = load_source_path(path)

    assert loaded.name == "scenario.md"
    assert loaded.text == "# Synthetic module\n\nOnly this text is model input."
    assert private_marker not in loaded.text
    assert len(loaded.attachments) == 3
    assert all(item.media_type == "image/png" for item in loaded.attachments)
    assert all(item.width == 3 and item.height == 2 for item in loaded.attachments)
    assert all(len(item.sha256) == 64 for item in loaded.attachments)
    assert len(loaded.warnings) == 1
    assert "3 validated static image attachment(s)" in loaded.warnings[0]

    # Neither archive member names nor embedded image text cross the parser boundary.
    exposed_metadata = repr(
        {
            "warnings": loaded.warnings,
            "attachments": [item.to_wire() for item in loaded.attachments],
        }
    )
    assert private_marker not in exposed_metadata
    assert "assets/" not in exposed_metadata


@pytest.mark.parametrize("entry_name", ["assets/map.svg", "notes/readme.json"])
def test_zip_skips_svg_and_unknown_attachments_with_a_warning(
    tmp_path: Path, entry_name: str
) -> None:
    path = tmp_path / "unsupported.zip"
    write_zip(path, {"scenario.md": b"# module", entry_name: b"not accepted"})

    loaded = load_source_path(path)

    assert loaded.name == "scenario.md"
    assert loaded.text == "# module"
    assert any(
        "1 unsupported file(s); they were skipped" in warning
        for warning in loaded.warnings
    )


def test_zip_rejects_animated_image_attachment(tmp_path: Path) -> None:
    path = tmp_path / "animated.zip"
    write_zip(
        path,
        {"scenario.md": b"# module", "assets/blinking.gif": make_animated_gif()},
    )

    with pytest.raises(InputError) as caught:
        load_source_path(path)

    assert caught.value.code == "UNSUPPORTED_ARCHIVE_IMAGE"


def test_zip_rejects_image_with_mismatched_extension(tmp_path: Path) -> None:
    path = tmp_path / "spoofed.zip"
    write_zip(path, {"scenario.md": b"# module", "assets/map.jpg": make_png()})

    with pytest.raises(InputError) as caught:
        load_source_path(path)

    assert caught.value.code == "UNSAFE_ARCHIVE_IMAGE"


def test_zip_rejects_high_compression_ratio_before_image_decode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Honest DEFLATE tops out near 1032:1, below the production ratio limit,
    # so the guard is exercised against a lowered threshold instead.
    monkeypatch.setattr(inputs, "MAX_COMPRESSION_RATIO", 500)
    path = tmp_path / "bomb.zip"
    write_zip(
        path,
        {"scenario.md": b"# module", "assets/map.png": b"\x00" * 1_000_000},
    )

    with pytest.raises(InputError) as caught:
        load_source_path(path)

    assert caught.value.code == "ARCHIVE_LIMIT"


def test_zip_rejects_symlink_attachment(tmp_path: Path) -> None:
    path = tmp_path / "symlink.zip"
    with ZipFile(path, "w", ZIP_DEFLATED) as archive:
        archive.writestr("scenario.md", b"# module")
        link = ZipInfo("assets/cover.png")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive.writestr(link, b"target.png")

    with pytest.raises(InputError) as caught:
        load_source_path(path)

    assert caught.value.code == "UNSAFE_ARCHIVE"


def test_zip_rejects_encrypted_entry_flag(tmp_path: Path) -> None:
    path = tmp_path / "encrypted.zip"
    write_zip(path, {"scenario.md": b"# module", "assets/cover.png": make_png()})

    payload = bytearray(path.read_bytes())
    for signature, flag_offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):
        cursor = 0
        while (position := payload.find(signature, cursor)) != -1:
            flags_at = position + flag_offset
            flags = int.from_bytes(payload[flags_at : flags_at + 2], "little") | 0x1
            payload[flags_at : flags_at + 2] = flags.to_bytes(2, "little")
            cursor = flags_at + 2
    path.write_bytes(payload)

    with pytest.raises(InputError) as caught:
        load_source_path(path)

    assert caught.value.code == "UNSAFE_ARCHIVE"


def test_zip_rejects_path_traversal(tmp_path: Path) -> None:
    path = tmp_path / "bad.zip"
    write_zip(path, {"../scenario.md": b"# no"})
    with pytest.raises(InputError) as caught:
        load_source_path(path)
    assert caught.value.code == "UNSAFE_ARCHIVE"


def test_zip_merges_multiple_documents_in_name_order(tmp_path: Path) -> None:
    path = tmp_path / "many.zip"
    write_zip(path, {"b-two.txt": b"two", "a-one.md": b"# one"})

    loaded = load_source_path(path)

    assert loaded.name == "many.zip"
    assert loaded.text == "## a-one.md\n\n# one\n\n---\n\n## b-two.txt\n\ntwo"
    assert loaded.pdf_pages == ()
    assert loaded.is_pdf is False
    assert any("merged in name order" in warning for warning in loaded.warnings)


def test_zip_with_no_supported_document_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "no-docs.zip"
    write_zip(path, {"notes/readme.json": b"{}"})
    with pytest.raises(InputError) as caught:
        load_source_path(path)
    assert caught.value.code == "EMPTY_ARCHIVE"


def test_docx_rejects_macro_payload() -> None:
    stream = BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", "<Types />")
        archive.writestr("word/document.xml", "<document />")
        archive.writestr("word/vbaProject.bin", b"macro")
    with pytest.raises(InputError) as caught:
        docx_to_markdown(stream.getvalue())
    assert caught.value.code == "ACTIVE_DOCUMENT"
