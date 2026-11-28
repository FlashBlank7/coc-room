"""Prepare label-blind case packets locally after the real responses have returned."""
import hashlib
import json
from pathlib import Path
import secrets


ROOT = Path(__file__).resolve().parents[2] / ".tmp/keeper-radical-study"


def main():
    private = ROOT / "blind"
    private.mkdir(exist_ok=True)
    saltfile = private / "shuffle-salt"
    if not saltfile.exists():
        saltfile.write_bytes(secrets.token_bytes(32))
    salt = saltfile.read_bytes()
    mapping = {}
    for case_dir in sorted((ROOT / "cases").iterdir()):
        case = case_dir.name
        rows = []
        for arm in ("standard", "a", "b"):
            for rep in (1, 2):
                folder = ROOT / "arms" / f"{arm}-r{rep}" / case
                if not (folder / "cell.json").is_file() or not json.loads((folder / "cell.json").read_text(encoding="utf8")).get("finished"):
                    break
                result = json.loads((folder / "result.json").read_text(encoding="utf8"))
                validation = json.loads((folder / "validation.json").read_text(encoding="utf8"))
                tag = hashlib.sha256(salt + f"{case}/{arm}/{rep}".encode()).hexdigest()[:8]
                struct = validation["structuralValidation"]
                rows.append({"id": tag, "turn": result.get("turn"), "submitted": struct.get("passed"),
                             "reasonIfRejected": struct.get("error") if not struct.get("passed") else None})
                mapping[tag] = {"case": case, "arm": arm, "rep": rep}
        for rep in (1, 2):
            subset = [r for r in rows if mapping[r["id"]]["rep"] == rep]
            if len(subset) == 3:
                (private / f"{case}-r{rep}.json").write_text(json.dumps(sorted(subset, key=lambda r: r["id"]),
                    ensure_ascii=False, indent=2), encoding="utf8")
        if len(rows) == 6:
            (private / f"{case}.json").write_text(json.dumps(sorted(rows, key=lambda r: r["id"]),
                ensure_ascii=False, indent=2), encoding="utf8")
    (private / "key.json").write_text(json.dumps(mapping, indent=2), encoding="utf8")


if __name__ == "__main__":
    main()
