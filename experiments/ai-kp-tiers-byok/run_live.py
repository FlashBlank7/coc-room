from __future__ import annotations
import json, re, subprocess, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = Path(r"F:\CodexData\tmp\exp-deliverables\ai-kp-tiers")
CODEX = Path(r"F:\CodexData\desktop-runtime\Codex\bin\d548e7a364c983ca\codex.exe")
MODEL = "gpt-6.1-sol"
SCENE = "Synthetic public scene: At a tidal observation station, a copper door opened by itself during a rainy night. Investigators can see a wet corridor, a stopped brass clock, and a night watchman."
FACTS = ["The brass clock stopped at 03:17.", "The watchman heard water below the floor.", "A blue glass shard is inside the door frame."]
NPC = "Night watchman speaks in short sentences, reports observations first, and asks investigators what they want to do."
PLAYERS = ["I inspect the scratches on the copper door.", "I make an observation check.", "I examine the glass shard and question the watchman.", "I say I suddenly hear water beneath us and wait for the table's response."]
CONFIG = {"light": (2500, 6, "low"), "standard": (5500, 12, "medium"), "theater": (10000, 20, "high")}

def context(tier: str, history: list[str], turn: int) -> str:
    limit, turns, _ = CONFIG[tier]
    if tier == "light": base = f"{SCENE}\nCurrent public fact: {FACTS[turn % len(FACTS)]}"
    elif tier == "standard": base = f"{SCENE}\nPublic facts: {'; '.join(FACTS)}\n{NPC}"
    else: base = f"{SCENE}\n{' ; '.join(FACTS)}\n{NPC}\nKeeper reasoning note: use only for internal consistency, never reveal hidden truth."
    return (base + "\nHistory: " + " | ".join(history[-turns:]))[:limit]

def call(prompt: str, effort: str) -> dict:
    started = time.perf_counter()
    cmd = [str(CODEX), "exec", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-m", MODEL, "-c", f'model_reasoning_effort="{effort}"', "-"]
    p = subprocess.run(cmd, input=prompt, text=True, capture_output=True, encoding="utf-8", errors="replace", cwd=ROOT, timeout=240)
    events = []
    for line in p.stdout.splitlines():
        try: events.append(json.loads(line))
        except json.JSONDecodeError: pass
    usage = next((e.get("usage", {}) for e in reversed(events) if e.get("type") == "turn.completed"), {})
    msgs = [e.get("item", {}).get("text", "") for e in events if e.get("type") == "item.completed" and e.get("item", {}).get("type") == "agent_message"]
    return {"ok": p.returncode == 0, "text": msgs[-1] if msgs else p.stdout.strip(), "usage": usage, "latency_ms": round((time.perf_counter()-started)*1000), "stderr": p.stderr[-1000:]}

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    rows=[]; history=[]
    for tier in ("light", "standard", "theater"):
        for turn, action in enumerate(PLAYERS, 1):
            _, _, effort = CONFIG[tier]
            prompt = ("You are a CoC 7e Keeper. Narrate one concise Chinese turn using only the public context. "
                      "Give the scene response, any ruling or d100 result, and a sensory handoff focus for the players. "
                      "Never reveal Keeper secrets or invent hidden facts. Keep player agency and state what they can perceive.\n"
                      f"Tier: {tier}\nContext:\n{context(tier, history, turn-1)}\nPlayer action: {action}\nOutput plain text with headings Narration, Ruling, Sensory handoff.")
            result=call(prompt, effort)
            row={"tier":tier,"turn":turn,"action":action,**result}
            rows.append(row); history.append(row["text"])
            print(json.dumps(row, ensure_ascii=False), flush=True)
    payload={"model":MODEL,"mechanism":"codex exec --ephemeral --sandbox read-only --skip-git-repo-check --json","generated_at":time.strftime("%Y-%m-%dT%H:%M:%S%z"),"rows":rows}
    (OUT/"live-results.json").write_text(json.dumps(payload,ensure_ascii=False,indent=2),encoding="utf-8")
    (ROOT/"live-results.json").write_text(json.dumps(payload,ensure_ascii=False,indent=2),encoding="utf-8")
if __name__ == "__main__": main()
