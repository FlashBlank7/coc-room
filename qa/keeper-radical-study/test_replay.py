"""Offline viewer checks. Synthetic private text is confined to ignored .tmp."""
from html.parser import HTMLParser
import importlib.util
import json
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("offline_replay", HERE / "replay.py")
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)


class Inventory(HTMLParser):
    def __init__(self):
        super().__init__()
        self.comparisons = 0
        self.articles = 0
        self.scripts = 0
        self.external = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "section" and attrs.get("class") == "comparison":
            self.comparisons += 1
        if tag == "article":
            self.articles += 1
        if tag == "script":
            self.scripts += 1
        if "src" in attrs or "href" in attrs:
            self.external.append(attrs)


class ReplayTests(unittest.TestCase):
    def test_all_30_cells_present_without_external_assets(self):
        html = replay.render(replay.PRIVATE / "viewer-empty-fixture")
        inventory = Inventory()
        inventory.feed(html)
        self.assertEqual(10, inventory.comparisons)
        self.assertEqual(30, inventory.articles)
        self.assertEqual(1, inventory.scripts)
        self.assertEqual([], inventory.external)
        self.assertIn('connect-src', html)
        self.assertIn('已完成 0/30 格', html)

    def test_all_rejected_attempts_count_in_metrics(self):
        fixture = replay.PRIVATE / "viewer-qa-fixture"
        folder = fixture / "arms/a-r1/split-interview"
        folder.mkdir(parents=True, exist_ok=True)
        write = lambda path, value: path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf8")
        write(folder / "cell.json", {"finished": True, "finalPassed": True, "attempts": [
            {"attempt": 1, "passed": False, "reason": "rejected", "route": "dossier", "modelSeconds": 2, "preparationSeconds": .1},
            {"attempt": 2, "passed": True, "route": "standard", "modelSeconds": 4, "preparationSeconds": .2,
             "turn": {"narration": "<script>injected</script>", "operations": [{"kind": "observe", "text": "后续回应 & <b>原话</b>"}]}}
        ]})
        for number, inp, cache, out in ((1, 1000, 200, 10), (2, 2000, 300, 20)):
            attempt = folder / "attempts" / str(number)
            attempt.mkdir(parents=True, exist_ok=True)
            row = {"input_tokens": inp, "cached_input_tokens": cache, "output_tokens": out}
            (attempt / "native-receipt.jsonl").write_text(json.dumps(row) + "\n", encoding="utf8")
            write(attempt / "validation.json", {"structuralValidation": {"passed": number == 2}, "localValidationSeconds": .5})
            write(attempt / "call.json", {"status": "returned"})
            write(attempt / "raw-result.json", {"narration": "<img src=x onerror=alert(1)>", "operations": []})
        cell = replay.read_cell(fixture, "a", 1, "split-interview")
        self.assertEqual(3000, cell["aggregate"]["input"])
        self.assertEqual(500, cell["aggregate"]["cached"])
        self.assertEqual(2500, cell["aggregate"]["uncached"])
        self.assertEqual(30, cell["aggregate"]["output"])
        self.assertEqual(6, cell["aggregate"]["modelSeconds"])
        self.assertAlmostEqual(.00535, cell["aggregate"]["usd"])
        html = replay.cell_html(cell, "a", "A", "卷宗")
        self.assertIn('被拒绝或升级的尝试 · 1 次', html)
        self.assertIn('&lt;script&gt;injected&lt;/script&gt;', html)
        self.assertNotIn('<script>injected</script>', html)
        self.assertIn('&lt;img src=x onerror=alert(1)&gt;', html)
        self.assertIn('后续回应 &amp; &lt;b&gt;原话&lt;/b&gt;', html)

    def test_missing_usage_never_becomes_zero(self):
        empty = replay.read_cell(replay.PRIVATE / "viewer-empty-fixture", "b", 2, "conditional-ending")
        self.assertIsNone(empty["aggregate"]["usd"])
        self.assertIsNone(replay.usage({"input_tokens": 100})["uncached"])
        self.assertIsNone(replay.usage({"input_tokens": 100, "cached_input_tokens": 200, "output_tokens": 10})["usd"])
        self.assertEqual("—", replay.fmt(None))

    def test_incomplete_cell_is_not_shown_as_final(self):
        cell = {"state": {"finished": False}, "attempts": [{"entry": {"passed": True}, "number": 1}],
                "aggregate": {}, "finalValidation": {}, "finalResult": {"turn": {"narration": "Do not show as final", "operations": []}}}
        html = replay.cell_html(cell, "standard", "标准", "完整")
        self.assertIn('进行中 · 部分结果', html)
        self.assertNotIn('Do not show as final', html)

    def test_actual_partial_records_render_without_new_calls(self):
        html = replay.render(replay.PRIVATE)
        inventory = Inventory()
        inventory.feed(html)
        self.assertEqual(30, inventory.articles)
        self.assertIn('不代表主持内容正确', html)
        self.assertNotIn('private-prepared.json', html)
        self.assertNotIn('sourceDocuments', html)


if __name__ == '__main__':
    unittest.main()
