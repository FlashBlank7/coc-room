"""Run independent, single-turn skill conditions through the real, tool-free CoC provider."""
import argparse
import ast
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import random
import subprocess
import sys
import time
from uuid import NAMESPACE_URL, uuid5

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "services/module-parser/src"))
from coc_module_parser import keeper_turn_provider as keeper

MODEL = "gpt-6.2-sol"
EFFORT = "low"
BASE = "444281f"
# Frozen from d83a93d: later platform guidance must not change these old arms.
REFERENCES = HERE / "references"
VENDOR = ROOT / ".tmp/keeper-skill-study/thirdparty"
EXTERNAL = {
    "anamaxlec": ("COC-TRPG-Skill", "SKILL.md", "references/checks_and_san.md", "references/keeper_style.md", "references/character_npc.md"),
    "sumanasj": ("coc-kp-host", "SKILL.md", "references/rules_reference.md", "references/gameplay_style.md"),
    "sablea-house": ("sablea-coc-keeper-skill", "SKILL.md", "references/coc7e_rules.md", "references/clue_ledger.md"),
}
ARMS = ["baseline", *EXTERNAL, "play", "rules", "integrated"]


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def digest(text):
    return sha256(text.encode()).hexdigest()


def original_instructions():
    path = "services/module-parser/src/coc_module_parser/keeper_turn_provider.py"
    src = subprocess.check_output(["git", "show", f"{BASE}:{path}"], cwd=ROOT).decode()
    for node in ast.parse(src).body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", "") == "KEEPER_TURN_INSTRUCTIONS" for t in node.targets):
            return ast.literal_eval(node.value)
    raise ValueError("Original Keeper instructions missing")


def input_for(arm, context):
    if arm == "baseline":
        return context
    common = tuple((REFERENCES / name).read_text(encoding="utf-8")
                   for name in ("v1-play.md", "v1-table-rules.md"))
    # Both historical revisions stay independent of current bundled skills.
    frozen = (*common, (HERE / "v1-rules.md").read_text(encoding="utf-8"))
    if arm in EXTERNAL:
        folder, *names = EXTERNAL[arm]
        guides = [(VENDOR / folder / name).read_text(encoding="utf-8") for name in names]
    elif arm == "play":
        guides = frozen[:1]
    elif arm == "rules":
        guides = frozen[1:]
    elif arm == "integrated":
        guides = frozen
    elif arm == "integrated-revised":
        guides = (*common, (REFERENCES / "revised-rules.md").read_text(encoding="utf-8"))
    else:
        raise ValueError(arm)
    return compact({"keeperGuides": guides, "context": json.loads(context)})


def table_context(case):
    actors = []
    for actor in case.get("actors", []):
        checks = [{"skill": key, "target": target} for key, target in actor["checks"].items()]
        actors.append({"id": actor["id"], "name": actor["name"], "allowedChecks": checks})
    event_id = str(uuid5(NAMESPACE_URL, "coc-room/keeper-eval/" + case["id"]))
    event = {"type": "chat.message", "eventId": event_id, "sequence": 1,
             "audience": {"kind": "room"}, "sender": {"displayName": "调查员", "gameRole": "investigator"},
             "payload": {"message": case["player"], "format": "plain"}}
    return {"module": {"moduleId": "keeper-study", "revision": 1, "title": "本桌调查",
                       "scenes": [], "npcs": [], "locations": [], "clues": []},
            "originalSourceText": case["state"], "sourceCoverage": "full-original",
            "tableRole": {"seatId": "ai-keeper", "displayName": "守秘人", "mode": "multiplayer"},
            "world": {"lastSequence": 1, "entities": [], "artifacts": [], "facts": [], "endings": [],
                      "checkRequests": [], "checkAuthorizations": [], "checkClosures": [], "checkOutcomes": [],
                      "investigators": actors, "tableSeats": []},
            "recentPublicEvents": [event], "trigger": {"kind": "event", "id": event_id, "eventId": event_id}}


class StudyProvider(keeper.CodexKeeperTurnProvider):
    def _command(self, *args, **kwargs):
        command = super()._command(*args, **kwargs)
        index = next(i for i, arg in enumerate(command) if arg.startswith("developer_instructions="))
        command[index] = "developer_instructions=" + json.dumps(self.instructions)
        command[-1:-1] = ["--config", f'model_reasoning_effort="{EFFORT}"']
        return command


def run(job, *, snapshot=None, destination=None):
    case, arm, rep = job
    provider = StudyProvider(model=MODEL, timeout_seconds=240)
    provider.instructions = (original_instructions() if arm == "baseline" else
                             (REFERENCES / "v1-instructions.txt").read_text(encoding="utf-8"))
    context = keeper.GenerateKeeperTurnTask(context=compact(snapshot or table_context(case))).context
    prompt = input_for(arm, context)
    stamp = {"case": case["id"], "arm": arm, "repeat": rep, "model": MODEL, "effort": EFFORT,
             "inputSha256": digest(prompt), "instructionsSha256": digest(provider.instructions)}
    path = (destination or HERE / "turns") / f"{case['id']}-{arm}-{rep}.json"
    if path.exists():
        old = json.loads(path.read_text(encoding="utf-8"))
        if all(old.get(k) == v for k, v in stamp.items()) and old.get("turn"):
            return old
        raise ValueError(f"Existing run differs or failed; preserve it before retry: {path}")
    record = stamp.copy()
    started = time.monotonic()
    try:
        result = provider.generate_turn(prompt)
        record["turn"] = result.model_dump(exclude_none=True)
    except Exception as exc:
        record["error"] = {"type": type(exc).__name__, "message": str(exc)}
    record["seconds"] = round(time.monotonic() - started, 2)
    path.parent.mkdir(parents=True, exist_ok=True)
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    pending.replace(path)
    print(case["id"], arm, rep, record["seconds"], "ok" if "turn" in record else record["error"], flush=True)
    return record


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--arms", nargs="+", choices=ARMS, default=ARMS)
    parser.add_argument("--ids", nargs="+")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--jobs", type=int, default=5)
    parser.add_argument("--suite", choices=["cases", "supplemental"], default="cases")
    args = parser.parse_args()
    cases = json.loads((HERE / (args.suite + ".json")).read_text(encoding="utf-8-sig"))["cases"]
    jobs = [(c, arm, args.repeat) for c in cases for arm in args.arms if not args.ids or c["id"] in args.ids]
    random.Random(2701 + args.repeat).shuffle(jobs)
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(pool.map(lambda job: run(job, destination=HERE / "supplemental-turns" if args.suite == "supplemental" else None), jobs))
