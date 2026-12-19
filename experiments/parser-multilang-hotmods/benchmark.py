from pathlib import Path
import json
from time import perf_counter
from coc_module_parser.multilang import MultiLanguageParser
from tests.test_multilang import FIXTURES

OUT = Path("F:/CodexData/tmp/exp-deliverables/parser-multilang")
OUT.mkdir(parents=True, exist_ok=True)
parser = MultiLanguageParser()
rows = []
for source_lang, text in FIXTURES.items():
    for target in ("source", "zh-CN") if source_lang != "zh-CN" else ("source",):
        started = perf_counter(); full = parser.parse(text, target_language=target); full_s = perf_counter() - started
        _, fast_s = parser.extract_cover_brief_fast(text, target_language=target)
        anchor = full.source_anchors[0]
        raw = text.encode("utf-16-le")[anchor.utf16_start*2:anchor.utf16_end*2].decode("utf-16-le")
        rows.append({"source": source_lang, "target": full.target_language, "anchorHit": raw == anchor.exact_quote, "fullMs": round(full_s*1000, 3), "coverFastMs": round(fast_s*1000, 3), "skills": list(full.recommended_skills)})
report = "# Multilingual parser experiment\n\nSynthetic, copyright-clean fixtures only.\n\n| Source | Target | Anchor | Full ms | Cover ms | Skills |\n|---|---|---:|---:|---:|---|\n"
report += "\n".join(f"| {r['source']} | {r['target']} | {r['anchorHit']} | {r['fullMs']} | {r['coverFastMs']} | {', '.join(r['skills'])} |" for r in rows)
report += "\n\nAll anchors are verified by slicing the original UTF-16 source at the reported offsets. Timings are local deterministic baseline measurements, not provider latency.\n"
(OUT / "REPORT.md").write_text(report, encoding="utf-8")
html = "<html><head><meta charset='utf-8'><title>Multilingual parser comparison</title></head><body><h1>Multilingual parser comparison</h1><table><tr><th>Source</th><th>Target</th><th>Anchor</th><th>Full ms</th><th>Cover ms</th><th>Skills</th></tr>"
html += "".join(f"<tr><td>{r['source']}</td><td>{r['target']}</td><td>{r['anchorHit']}</td><td>{r['fullMs']}</td><td>{r['coverFastMs']}</td><td>{', '.join(r['skills'])}</td></tr>" for r in rows)
(OUT / "multilang-comparison.html").write_text(html + "</table></body></html>", encoding="utf-8")
print(json.dumps({"rows": len(rows), "anchorHitRate": sum(r["anchorHit"] for r in rows) / len(rows), "output": str(OUT)}, ensure_ascii=False))
