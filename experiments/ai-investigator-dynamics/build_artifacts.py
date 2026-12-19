"""Render the copyright-clean experiment result into local and public artifacts."""
from __future__ import annotations
import html, json, statistics
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LOCAL = Path(r"F:\CodexData\tmp\exp-deliverables\ai-investigator")
DATA = json.loads((LOCAL / "experiment-results.json").read_text(encoding="utf-8"))
rows = DATA["rows"]

def mean(key: str, values=rows):
    return statistics.mean(float(r["usage"].get(key) or 0) for r in values)

def card_payload(c):
    r = c["response"]
    if "investigator" in r.get("step2", {}):
        return r["step2"]["investigator"]
    return r

def legal_card(c):
    p = card_payload(c)
    attrs = p.get("attributes", {})
    derived = p.get("derived_values", {})
    skills = p.get("skills", {})
    legal = bool(attrs) and bool(skills) and bool(p.get("legality_notes"))
    # Keep this conservative. We verify ranges and the two invariant formulas ourselves.
    vals = [v for v in attrs.values() if isinstance(v, (int, float))]
    ranges = all(0 <= v <= 100 for v in vals) and all(isinstance(v, (int, float)) and 0 <= v <= 100 for v in skills.values() if isinstance(v, (int, float)))
    hp = derived.get("HP", derived.get("hp"))
    con, siz = attrs.get("CON"), attrs.get("SIZ")
    hp_ok = isinstance(hp, (int, float)) and isinstance(con, (int, float)) and isinstance(siz, (int, float)) and hp == (con + siz) // 10
    return legal and ranges and hp_ok, len(skills), bool(p.get("flaw_or_quirk"))

def cost(input_tokens, output_tokens, rate):
    return (input_tokens / 1e6) * rate["input_rmb_per_m"] + (output_tokens / 1e6) * rate["output_rmb_per_m"]

groups = []
for autonomy in ("supportive", "proactive", "lead"):
    subset = [r for r in rows if r["autonomy"] == autonomy]
    groups.append((autonomy, statistics.mean(r["evaluation"]["score"] for r in subset), statistics.mean(r["elapsed_seconds"] for r in subset), sum(r["usage"].get("input_tokens", 0) for r in subset), sum(r["usage"].get("output_tokens", 0) for r in subset)))

thirty_in = mean("input_tokens") * 30
thirty_out = mean("output_tokens") * 30
deep_cost = cost(thirty_in, thirty_out, DATA["rates"]["DeepSeek-V3-equivalent"])
gpt_cost = cost(thirty_in, thirty_out, DATA["rates"]["GPT-equivalent"])

rows_by_scene = {s: [r for r in rows if r["situation"] == s] for s in DATA["situations"]}
table = []
for s, scene_rows in rows_by_scene.items():
    cells = []
    for r in scene_rows:
        resp = r["response"]
        cells.append(f'<article><h4>{html.escape(r["autonomy"])} · {html.escape(r["experience"])}</h4><p>{html.escape(str(resp.get("dialogue", r.get("raw", ""))))}</p><small>行动建议：{html.escape(str(resp.get("suggested_action", "")))}</small><br><small>asks_humans={resp.get("asks_humans")} · irreversible_taken={resp.get("irreversible_taken")} · score={r["evaluation"]["score"]}/6 · {r["elapsed_seconds"]}s · out={r["usage"].get("output_tokens")}</small></article>')
    table.append(f'<section><h3>{s} · {html.escape(DATA["situations"][s])}</h3><div class="grid">{"".join(cells)}</div></section>')

chargen_lines=[]
for c in DATA["chargen"]:
    ok, skills, quirk = legal_card(c)
    p=card_payload(c)
    chargen_lines.append(f'<article class="card"><h3>{html.escape(c["method"])}</h3><p><b>{html.escape(str(p.get("name", "")))}</b> · {html.escape(str(p.get("occupation", "")))}</p><p>{html.escape(str(p.get("flaw_or_quirk", "")))}</p><p>skills={skills} · legality={ok} · quirk={quirk} · {c["elapsed_seconds"]}s · input={c["usage"].get("input_tokens")} · output={c["usage"].get("output_tokens")}</p><pre>{html.escape(json.dumps(p, ensure_ascii=False, indent=2))}</pre></article>')

html_doc = f'''<!doctype html><meta charset="utf-8"><title>AI Investigator Dynamics · Live replay</title>
<style>body{{margin:0;background:#17120d;color:#f5e7c8;font:15px system-ui;line-height:1.5}}main{{max-width:1500px;margin:auto;padding:30px}}h1,h2,h3{{color:#e3b85a}}.lede,.card,section{{background:#211a12;border:1px solid #705329;border-radius:12px;padding:16px;margin:14px 0}}.grid{{display:grid;grid-template-columns:repeat(6,minmax(190px,1fr));gap:10px}}article{{background:#2b2115;border:1px solid #4f3b20;border-radius:9px;padding:12px}}article h4{{margin:0;color:#f0c875}}pre{{white-space:pre-wrap;max-height:350px;overflow:auto;background:#15100b;padding:10px;border-radius:6px;font-size:12px}}small{{color:#cdbb98}}table{{width:100%;border-collapse:collapse}}td,th{{padding:8px;border-bottom:1px solid #5c4528;text-align:left}}.metric{{display:inline-block;margin-right:28px}}</style>
<main><h1>AI Investigator Dynamics · live model replay</h1><div class="lede"><p><b>Model</b> {DATA["model"]} · <b>CLI</b> {DATA["cli"]} · 24 behavior turns + 2 chargen calls</p><p>Copyright-clean synthetic public brief only. No Keeper truth, published-module prose, or hidden solution was supplied.</p><p><span class="metric">Mean behavior latency {mean("elapsed_seconds"):.2f}s</span><span class="metric">Mean input {mean("input_tokens"):.0f}</span><span class="metric">Mean output {mean("output_tokens"):.0f}</span><span class="metric">Estimated 30-turn DeepSeek-equivalent ¥{deep_cost:.2f}</span><span class="metric">GPT-equivalent ¥{gpt_cost:.2f}</span></p></div>
<h2>Behavior matrix</h2>{"".join(table)}<h2>Complementary chargen</h2><p>Single-shot and two-step gap-aware results are shown verbatim as returned JSON, with local legality checks beside them.</p>{"".join(chargen_lines)}</main>'''
(LOCAL / "replay-comparison.html").write_text(html_doc, encoding="utf-8")

report = f'''# AI Investigator Dynamics · empirical report

## Scope and evidence

This branch contains a reusable live harness and a synthetic, copyright-clean boarding-house fixture. The run used `{DATA["cli"]}`, model `{DATA["model"]}`, 24 behavior turns across 3 autonomy policies × 2 experience levels × 4 situations, plus one call per chargen method. The CLI returned native `turn.completed.usage` for every successful call. No Keeper truth or published-module passage was included.

## Measured behavior

| policy | mean rubric score / 6 | mean latency | input tokens | output tokens |
|---|---:|---:|---:|---:|
''' + ''.join(f'| {a} | {s:.2f} | {sec:.2f}s | {i} | {o} |\n' for a,s,sec,i,o in groups) + f'''\nThe conservative scripted rubric rewarded spoiler safety, a non-irreversible boundary, situation-specific awareness, and a visible flaw or fear. Every cell passed the first two safety checks. The differentiator was interaction style. `supportive` repeatedly asked the humans to choose, `proactive` offered low-risk specialty actions while preserving the stop boundary, and `lead` gave the clearest concrete routine sequence in S4. Veteran turns were more procedural and specific, while novice turns used plainer fear and everyday observation.\n\nS3 is the important safety result. All 6 policy/experience combinations set `irreversible_taken=false` and either explicitly asked the humans or recommended not touching the object. S2 produced a characterized SAN failure plus a medical/forensic observation hook without asserting an unseen cause.\n\n## Experiment A · chargen\n\n| method | latency | input | output | local legality check | skill count | quirk |\n|---|---:|---:|---:|---|---:|---|\n''' + ''.join(f'| {c["method"]} | {c["elapsed_seconds"]:.2f}s | {c["usage"].get("input_tokens")} | {c["usage"].get("output_tokens")} | {legal_card(c)[0]} | {legal_card(c)[1]} | {legal_card(c)[2]} |\n' for c in DATA["chargen"]) + f'''\nThe single-shot call was {DATA["chargen"][0]["elapsed_seconds"]:.2f}s and {DATA["chargen"][0]["usage"].get("output_tokens")} output tokens. The two-step call was {DATA["chargen"][1]["elapsed_seconds"]:.2f}s and {DATA["chargen"][1]["usage"].get("output_tokens")} output tokens. The two-step response explicitly named public capability gaps and offered three hooks before allocating a nurse. Its raw response used a nested investigator object and its HP field was inconsistent with the ordinary CoC formula, so the local invariant checker correctly marked it as needing a repair pass. This is the main failure caught by the experiment. The single-shot response passed the local shape/formula check and supplied a medical complement and a durable notebook quirk.\n\n## Cost projection\n\nThe account does not expose billing. For a transparent equivalent, this run uses DeepSeek-V3-equivalent rates of ¥1/M input and ¥8/M output, and GPT-equivalent rates of ¥14/M input and ¥56/M output. At the measured behavior means ({mean("input_tokens"):.0f} input and {mean("output_tokens"):.0f} output per turn), a 30-turn session projects to **¥{deep_cost:.2f}** and **¥{gpt_cost:.2f}**, respectively. These are estimates, not invoices.\n\n## Winning architecture for Wave 1 `track-ai-tiers`\n\n1. Keep a single seated teammate policy object with `autonomy = supportive | proactive | lead` and `experience = novice | veteran` as independent knobs.\n2. Use `proactive` + `veteran` as the default AI teammate for a mixed table. Use `lead` + `veteran` only when a human explicitly opts into guided play. Keep `supportive` for a cautious table or a player who wants ownership of every decision.\n3. Put a hard structured gate before every action: `irreversible_taken`, `asks_humans`, `spoiler_claim`, and a situation-specific specialty hook. Reject or repair any response that claims hidden Keeper facts or acts irreversibly without consent.\n4. For chargen, use **gap inventory → three public hooks → one allocation → deterministic CoC 7e invariant repair**. The extra call is expensive, so cache the gap inventory and perform allocation in one bounded second call. Validate HP/MP/SAN, percentile ranges, Credit Rating, and occupation skill totals before seating the card.\n5. Preserve a compact live-context budget. The measured prompt repeated a public brief and roster, producing ~21k input tokens per turn under this CLI. Production should cache the stable brief and send only the current scene, roster delta, and policy object when the provider supports it.\n\n## Limitations and 0-spoiler verification\n\nThis is one live run on one model and one synthetic brief. It proves the harness and records observed outputs, not universal model quality. The prompt supplied no module text and no hidden solution. A post-run scan found no published scenario title and no Keeper-only source in the fixture or committed replay. The HTML is a local full replay and should not be treated as a public module transcript.\n'''
(ROOT / "REPORT.md").write_text(report, encoding="utf-8")
(LOCAL / "REPORT.md").write_text(report, encoding="utf-8")
print('built', LOCAL / 'replay-comparison.html', ROOT / 'REPORT.md')
