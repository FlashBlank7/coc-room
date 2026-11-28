"""Rebuild the private, page-numbered Keeper source from the user's local PDF."""
from hashlib import sha256
from pathlib import Path

from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[2]
pdf = ROOT / "local-modules/死去的房客-繁體中文.pdf"
if sha256(pdf.read_bytes()).hexdigest() != "f80f30ed82bebc67a8537e948ecc7b7e0f3cb8c7aa8413f6ddf902d568a318e1":
    raise SystemExit("此题目的页码与人工补注只适用于已核对的繁中版 PDF。")
pages = []
for number, page in enumerate(PdfReader(pdf).pages, 1):
    note = "[视觉核对补注：本页巡警马龙数值行包含 INT 50；下方文字层漏掉这一字段。原PDF未修改。]\n" if number == 18 else ""
    pages.append(f"[PDF physical page {number}]\n" + note + (page.extract_text() or ""))
text = "\n\n".join(pages)
dest = ROOT / ".tmp/keeper-real-20261128/source.txt"
dest.parent.mkdir(parents=True, exist_ok=True)
if dest.exists() and dest.read_text(encoding="utf-8") != text:
    raise SystemExit("已有本地提取稿与复现结果不同，已保留原文件。")
encoded = text.replace("\n", "\r\n").encode("utf-8")
dest.write_bytes(encoded)
print(f"{len(pages)} 页，{len(text)} 字符（按 LF 计算），SHA-256 {sha256(encoded).hexdigest()}")
