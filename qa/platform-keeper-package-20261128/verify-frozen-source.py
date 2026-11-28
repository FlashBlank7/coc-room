"""Compare the executable's embedded parser code with current local source."""

from datetime import datetime, timezone
import hashlib
import json
import marshal
from pathlib import Path
import sys
import types

from PyInstaller.archive.readers import CArchiveReader


ROOT = Path("F:/CodeField/coc-room")
BINARY = ROOT / "apps/desktop/src-tauri/binaries/module-parser-x86_64-pc-windows-msvc.exe"
SOURCE = ROOT / "services/module-parser/src/coc_module_parser"


def normalized(code):
    return code.replace(
        co_filename="<source>",
        co_consts=tuple(normalized(value) if isinstance(value, types.CodeType) else value for value in code.co_consts),
    )


archive = CArchiveReader(str(BINARY))
pyz_name = next(name for name, entry in archive.toc.items() if entry[-1] == "z")
modules = archive.open_embedded_archive(pyz_name)
results = []
for source_file in sorted(SOURCE.rglob("*.py")):
    relative = source_file.relative_to(SOURCE)
    suffix = ".".join(relative.with_suffix("").parts)
    module_name = "coc_module_parser" if suffix == "__init__" else f"coc_module_parser.{suffix.removesuffix('.__init__')}"
    if module_name in modules.toc:
        frozen_code = modules.extract(module_name)
    elif relative.as_posix() == "__main__.py" and "__main__" in archive.toc:
        frozen_code = marshal.loads(archive.extract("__main__"))
    else:
        results.append({"module": module_name, "source": relative.as_posix(), "codeMatches": False, "error": "module missing from embedded archive"})
        continue
    source_bytes = source_file.read_bytes()
    expected_code = compile(source_bytes, str(source_file), "exec", dont_inherit=True, optimize=0)
    matches = normalized(frozen_code) == normalized(expected_code)
    results.append({"module": module_name, "source": relative.as_posix(), "codeMatches": matches, "sourceSha256": hashlib.sha256(source_bytes).hexdigest()})

result = {
    "checkedUtc": datetime.now(timezone.utc).isoformat(),
    "binary": str(BINARY),
    "binarySha256": hashlib.sha256(BINARY.read_bytes()).hexdigest(),
    "comparison": "Python code objects including nested code, with only filename normalized; comments and source formatting do not affect compiled code",
    "modules": results,
    "passed": all(module["codeMatches"] for module in results),
}
(Path(__file__).parent / "frozen-source-consistency.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps({"passed": result["passed"], "modules": len(results), "mismatches": [module for module in results if not module["codeMatches"]]}))
sys.exit(0 if result["passed"] else 1)
