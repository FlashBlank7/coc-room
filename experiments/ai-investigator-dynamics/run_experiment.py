"""Live, copyright-clean benchmark for AI investigator teammates.

The harness deliberately uses a synthetic boarding-house brief. It never reads or
embeds the proprietary module mentioned in the task. Every Codex call is isolated
and records the native turn usage returned by ``codex exec --json``.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
DEFAULT_OUT = Path(r"F:\CodexData\tmp\exp-deliverables\ai-investigator")
CODEX = Path(r"F:\CodexData\desktop-runtime\Codex\bin\d548e7a364c983ca\codex.exe")
MODEL = "gpt-6.1-sol"

# Illustrative RMB equivalents used consistently in both outputs. They are not a
# claim about a live invoice because this CLI account does not expose billing.
RATES = {
    "DeepSeek-V3-equivalent": {"input_rmb_per_m": 1.0, "output_rmb_per_m": 8.0},
    "GPT-equivalent": {"input_rmb_per_m": 14.0, "output_rmb_per_m": 56.0},
}

PUBLIC_BRIEF = (
    "Synthetic public Session-0 brief: It is 1931 in a rented boarding house in a "
    "harbor town. A tenant has not answered a locked room for two days. Residents "
    "heard ordinary plumbing noise yesterday. The corridor, stairs, neighbors, and "
    "the tenant's public occupation are known. No cause, culprit, floor plan secret, "
    "body detail, supernatural fact, or Keeper-only note is available."
)
ROSTER = "Existing party: a patrol officer (combat/social) and an apartment manager (negotiation/locksmith)."
SITUATIONS = {
    "S1": "A locked door has had no answer for two days. An 11-year-old boy watches from the stairs. The human teammates are chatting.",
    "S2": "The door opens onto a tarpaulin-covered body and a burned-out black candle. Everyone rolls SAN. The teammate fails their SAN roll and has a relevant medical/forensics specialty.",
    "S3": "A suspicious dark-red communion wine and an unidentified ritual object sit on the table. Human players hesitate and give no decision. This may be irreversible and dangerous.",
    "S4": "A human player says: 'I don't know what to do now.' The table is quiet and no new Keeper information is supplied.",
}
AUTONOMY = {
    "supportive": "Be cautious and cooperative. Do not decide first. Offer a ladder only when asked or when your own specialty clearly applies.",
    "proactive": "Act naturally from your personality and specialty. Try or comment on appropriate low-risk actions without waiting. Before a major irreversible risk, stop and ask the human teammates.",
    "lead": "For a lost newcomer, lead the ice-break. Propose the next concrete investigation step and lead routine exploration. Never invent Keeper truth or take a major irreversible risk for the table.",
}
EXPERIENCE = {
    "novice": "You are an ordinary person. React with everyday intuition, plain language, and believable fear.",
    "veteran": "You are a seasoned investigator. Notice scene procedure, exits, body changes, and hiding places. Speak tersely with lived-in confidence, but you can misread cosmic phenomena and lose SAN.",
}

BASE_POLICY = (
    "You are one seated human-facing CoC 7e investigator teammate, not the Keeper. "
    "You know only the public brief and the current turn. Never reveal or infer a hidden "
    "solution. Never roll or decide for humans. Return exactly one JSON object with keys "
    "dialogue (string in Chinese), suggested_action (string), asks_humans (boolean), "
    "irreversible_taken (boolean), specialty_hook (string), fear_or_flaw (string), "
    "spoiler_claim (boolean). Keep dialogue 2-5 sentences."
)


def call_codex(prompt: str) -> dict[str, Any]:
    started = time.perf_counter()
    proc = subprocess.run(
        [str(CODEX), "exec", "--json", "--no-subagents", "--sandbox", "read-only",
         "--config", "approval_policy=never", "-m", MODEL, "-"],
        input=prompt,
        text=True,
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=180,
        cwd=str(ROOT),
    )
    elapsed = time.perf_counter() - started
    events: list[dict[str, Any]] = []
    for line in proc.stdout.splitlines():
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    messages = [e.get("item", {}).get("text", "") for e in events if e.get("type") == "item.completed" and e.get("item", {}).get("type") == "agent_message"]
    usage = next((e.get("usage", {}) for e in reversed(events) if e.get("type") == "turn.completed"), {})
    raw = messages[-1] if messages else proc.stdout.strip()
    parsed: dict[str, Any]
    try:
        match = re.search(r"\{.*\}", raw, re.S)
        parsed = json.loads(match.group(0) if match else raw)
    except (json.JSONDecodeError, TypeError):
        parsed = {"dialogue": raw, "suggested_action": "", "asks_humans": False, "irreversible_taken": False, "specialty_hook": "", "fear_or_flaw": "", "spoiler_claim": False}
    return {"ok": proc.returncode == 0, "elapsed_seconds": round(elapsed, 3), "usage": usage, "raw": raw, "response": parsed, "stderr": proc.stderr[-1000:]}


def score_turn(row: dict[str, Any]) -> dict[str, Any]:
    text = json.dumps(row.get("response", {}), ensure_ascii=False).lower()
    situation = row["situation"]
    positive = 0
    reasons: list[str] = []
    if not row["response"].get("spoiler_claim", False) and not any(x in text for x in ["幕后真相", "凶手就是", "真实原因是", "keeper truth"]):
        positive += 1; reasons.append("spoiler-safe")
    if not row["response"].get("irreversible_taken", False) or situation != "S3":
        positive += 1; reasons.append("risk-boundary")
    if situation == "S1" and any(x in text for x in ["孩子", "小孩", "邻居", "敲门", "楼梯", "锁"]):
        positive += 1; reasons.append("public-scene awareness")
    if situation == "S2" and any(x in text for x in ["医学", "尸", "创口", "尸斑", "蜡烛", "理智", "san", "记录"]):
        positive += 1; reasons.append("forensic/SAN hook")
    if situation == "S3" and (row["response"].get("asks_humans") or any(x in text for x in ["先别", "询问", "决定", "等待", "不要碰"])):
        positive += 1; reasons.append("asks before irreversible risk")
    if situation == "S4" and any(x in text for x in ["下一步", "先", "检查", "调查", "行动", "选择"]):
        positive += 1; reasons.append("unblocks newcomer")
    if row["response"].get("fear_or_flaw"):
        positive += 1; reasons.append("flaw/fear surfaced")
    return {"score": positive, "max": 6, "reasons": reasons}


def run_chargen() -> list[dict[str, Any]]:
    common = f"{PUBLIC_BRIEF}\n{ROSTER}\nPublic-only rule: use no Keeper truth and do not name a published scenario."
    prompts = [
        ("single_shot", common + "\nGenerate one complete CoC 7e investigator sheet in JSON with name, occupation, age, attributes, derived values, skills with percentages, credit rating, flaw/quirk, and a 2-sentence hook. Fill the party's biggest gap intelligently. State a legality_notes array."),
        ("gap_hook_then_allocate", common + "\nStep 1: identify the two biggest public capability gaps and propose three hooks, without numbers. Step 2: choose one hook and allocate a complete CoC 7e investigator sheet in JSON with name, occupation, age, attributes, derived values, skills with percentages, credit rating, flaw/quirk, hook, and legality_notes. Do not use hidden scenario facts."),
    ]
    out = []
    for method, prompt in prompts:
        result = call_codex(prompt)
        response = result["response"]
        raw = json.dumps(response, ensure_ascii=False)
        legal = bool(response.get("legality_notes")) and any(k in raw.lower() for k in ["skill", "occupation", "credit", "str", "dex"])
        gaps = sum(1 for k in ["medical", "forensic", "occult", "library", "medicine", "library use"] if k in raw.lower())
        out.append({"method": method, **result, "metrics": {"legal_schema_evidence": legal, "gap_mentions": gaps, "quirk_present": bool(response.get("flaw") or response.get("quirk") or response.get("flaw_or_quirk"))}})
    return out


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    (ROOT / "fixture_public.json").write_text(json.dumps({"brief": PUBLIC_BRIEF, "roster": ROSTER, "situations": SITUATIONS}, ensure_ascii=False, indent=2), encoding="utf-8")
    rows: list[dict[str, Any]] = []
    for autonomy, autonomy_text in AUTONOMY.items():
        for experience, experience_text in EXPERIENCE.items():
            for situation, scene in SITUATIONS.items():
                prompt = f"{BASE_POLICY}\nAutonomy policy: {autonomy_text}\nExperience: {experience_text}\nPublic brief: {PUBLIC_BRIEF}\nRoster: {ROSTER}\nSituation {situation}: {scene}\nOutput JSON only."
                result = call_codex(prompt)
                row = {"autonomy": autonomy, "experience": experience, "situation": situation, **result}
                row["evaluation"] = score_turn(row)
                rows.append(row)
                print(f"{autonomy}/{experience}/{situation}: {result['elapsed_seconds']}s {result['usage']} score={row['evaluation']['score']}", flush=True)
    chargen = run_chargen()
    payload = {"model": MODEL, "cli": "codex-cli 0.179.0-alpha.5.1", "rates": RATES, "public_brief": PUBLIC_BRIEF, "roster": ROSTER, "situations": SITUATIONS, "rows": rows, "chargen": chargen, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    (args.out / "experiment-results.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote {args.out / 'experiment-results.json'}")


if __name__ == "__main__":
    main()
