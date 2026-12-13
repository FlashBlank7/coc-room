from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
from io import BytesIO
import threading
import time

from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, NameObject
import pytest

from coc_module_parser import inputs, passages


def _pdf_bytes() -> bytes:
    writer = PdfWriter()
    for color in ("1 0 0", "0 1 0", "0 0 1"):
        page = writer.add_blank_page(width=80, height=100)
        stream = DecodedStreamObject()
        stream.set_data(f"{color} rg 5 10 50 60 re f".encode("ascii"))
        page[NameObject("/Contents")] = writer._add_object(stream)
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


def test_pdfium_lifecycle_is_serialized_across_render_and_geometry(monkeypatch):
    """PDFium's global state must stay exclusive even for separate documents."""
    active = maximum = 0
    state_lock = threading.Lock()
    start = threading.Barrier(6)

    class Bitmap:
        def to_pil(self):
            return Image.new("RGB", (8, 10), "red")

        def close(self):
            pass

    class Page:
        def get_size(self):
            return 8, 10

        def render(self, **kwargs):
            return Bitmap()

        def close(self):
            pass

    class Document:
        def __init__(self, data):
            nonlocal active, maximum
            with state_lock:
                active += 1
                maximum = max(maximum, active)
            # Release the GIL to make unsynchronized entry deterministic.
            time.sleep(0.03)

        def __len__(self):
            return 3

        def __getitem__(self, index):
            return Page()

        def close(self):
            nonlocal active
            time.sleep(0.01)
            with state_lock:
                active -= 1

    monkeypatch.setattr(inputs.pdfium, "PdfDocument", Document)
    data = _pdf_bytes()

    def run(index):
        start.wait(timeout=5)
        if index % 3 == 0:
            return inputs.render_pdf_page_selection(data, [1])
        if index % 3 == 1:
            return inputs.pdf_to_markdown(data)
        return passages._pdf_geometry(data, "", [(1, 0, 0)])

    with ThreadPoolExecutor(max_workers=6) as executor:
        list(executor.map(run, range(6)))
    assert maximum == 1
    assert active == 0


def test_concurrent_pdf_rendering_preserves_sequential_png_digests():
    data = _pdf_bytes()
    baseline = inputs.render_pdf_page_selection(data, [3, 1, 2])
    expected = {page["pageNumber"]: page["sha256"] for page in baseline}
    assert len(set(expected.values())) == 3

    def run(index):
        if index % 2:
            _, metadata = inputs.pdf_to_markdown(data)
            return {page.page_number: page.render_sha256 for page in metadata}
        pages = inputs.render_pdf_page_selection(data, [3, 1, 2])
        for page in pages:
            raw = base64.b64decode(page["dataBase64"], validate=True)
            assert hashlib.sha256(raw).hexdigest() == page["sha256"]
            assert len(raw) == page["byteLength"]
        return {page["pageNumber"]: page["sha256"] for page in pages}

    with ThreadPoolExecutor(max_workers=4) as executor:
        results = list(executor.map(run, range(12)))
    assert all(result == expected for result in results)


def test_pdfium_lock_released_after_document_open_failure(monkeypatch):
    original = inputs.pdfium.PdfDocument

    def fail(data):
        raise RuntimeError("render failure")

    with monkeypatch.context() as scoped:
        scoped.setattr(inputs.pdfium, "PdfDocument", fail)
        with pytest.raises(inputs.InputError, match="not a valid PDF"):
            inputs.render_pdf_page_selection(_pdf_bytes(), [1])
    assert inputs.pdfium.PdfDocument is original
    with ThreadPoolExecutor(max_workers=1) as executor:
        assert executor.submit(inputs.render_pdf_page_selection, _pdf_bytes(), [1]).result(timeout=5)
