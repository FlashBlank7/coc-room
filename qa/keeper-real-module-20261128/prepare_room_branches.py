"""Prepare the two registered room QAs from saved C events, without model calls."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
QA = Path(__file__).resolve().parent
PLATFORM_SHA = "7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34"
PACKAGE_SHA = "2ffb66dde5a202cb15df81eb6f0b0af98fb277ae2c642db5477d393f891aa67b"
SOURCE_SHA = "7dbef913a1cf5c0d88a865a2816e216d12d15e4a3114021af5d5ea03e3b11ae2"


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def prepare_prefix(directory: Path, source: Path) -> dict:
    registration = json.loads((directory / "registration.json").read_text(encoding="utf-8"))
    limit = registration.get("prefixRange", registration.get("sourcePrefixRange"))[1]
    expected = registration.get("sourcePrefixSha256")
    candidates = []
    if source.is_file():
        candidates.append(("working_tree", source.read_bytes()))
    # A clean Windows checkout can translate JSONL line endings. The committed
    # blob remains authoritative only when its original prefix hash matches.
    try:
        relative = source.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        relative = None
    if relative:
        blob = subprocess.run(["git", "-C", str(ROOT), "show", f"HEAD:{relative}"], capture_output=True, check=False)
        if blob.returncode == 0:
            candidates.append(("committed_git_blob", blob.stdout))
    for origin, data in candidates:
        prefix = b"".join(data.splitlines(keepends=True)[:limit])
        if digest(prefix) != expected:
            continue
        events = [json.loads(line) for line in prefix.decode("utf-8").splitlines()]
        if [event["sequence"] for event in events] != list(range(1, limit + 1)):
            raise SystemExit("Saved event prefix has invalid sequence numbers")
        target = directory / "source-prefix.jsonl"
        if target.exists() and target.read_bytes() != prefix:
            raise SystemExit(f"Preserved a different existing prefix; resolve manually: {target}")
        target.write_bytes(prefix)
        return {"branch": directory.name, "through": limit, "sha256": expected, "source_bytes": origin}
    raise SystemExit(f"No original-byte prefix with registered hash for {directory.name}; provide the saved C events using --source-events")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--branch", choices=("all", "madness", "combat"), default="all")
    parser.add_argument("--source-events", type=Path, default=QA / "corrected-run/7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6/events.jsonl")
    parser.add_argument("--provider-source", type=Path, default=ROOT / "services/module-parser/src")
    args = parser.parse_args()
    guide = args.provider_source / "coc_module_parser/skills/coc-room-keeper/SKILL.md"
    if not guide.is_file() or digest(guide.read_bytes()) != PLATFORM_SHA:
        raise SystemExit("Provider platform guide is missing or differs from registered 7605...bc34; use --provider-source with a verified saved source")
    package = ROOT / "local-modules/死去的房客-跑团辅助-待核对.cocmod"
    if not package.is_file() or digest(package.read_bytes()) != PACKAGE_SHA:
        raise SystemExit("Requires the user's saved, matching Dead Boarder .cocmod package in local-modules")
    pdf = ROOT / "local-modules/死去的房客-繁體中文.pdf"
    if not pdf.is_file():
        raise SystemExit("Requires the user's owned, saved scenario PDF in local-modules")
    text = ROOT / ".tmp/keeper-real-20261128/source.txt"
    if not text.exists():
        subprocess.run([sys.executable, str(QA / "prepare_source.py")], cwd=ROOT, check=True)
    if digest(text.read_bytes()) != SOURCE_SHA:
        raise SystemExit("Preserved source.txt differs from the registered source; regenerate only from the matching owned PDF")
    prepared = []
    for branch in ("madness", "combat"):
        if args.branch in ("all", branch):
            prepared.append(prepare_prefix(QA / (branch + "-room"), args.source_events))
    print(json.dumps({"prepared": prepared, "providerSource": str(args.provider_source.resolve()),
                      "platformSkillSha256": PLATFORM_SHA, "modelCalls": 0}, ensure_ascii=True))


if __name__ == "__main__":
    main()
