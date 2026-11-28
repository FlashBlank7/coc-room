from hashlib import sha256
from pathlib import Path
import json

from PyInstaller.archive.readers import CArchiveReader

root = Path(__file__).resolve().parents[2]
release = root / ".tmp/releases/20261128-keeper-campaign"
binary = release / "module-parser.exe"
archive = CArchiveReader(str(binary))
members = {name.replace("\\", "/"): name for name in archive.toc}
source = root / "services/module-parser/src"
guide = source / "coc_module_parser/skills"
matches = {}
for file in sorted(guide.rglob("*.md")):
    key = file.relative_to(source).as_posix()
    data = archive.extract(members[key])
    if file.read_bytes() != data:
        raise SystemExit(f"内嵌指引与当前源码不一致：{key}")
    matches[key] = sha256(data).hexdigest()
if matches["coc_module_parser/skills/coc-room-keeper/SKILL.md"] != "7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34":
    raise SystemExit("打包的版本与真实回放使用的最终版本不同。")
report = {"guides": matches, "release": {file.name: {"bytes": file.stat().st_size, "sha256": sha256(file.read_bytes()).hexdigest()}
                                       for file in sorted(release.glob("*.exe"))}}
(Path(__file__).parent / "package" / "verified.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(report, ensure_ascii=False))
