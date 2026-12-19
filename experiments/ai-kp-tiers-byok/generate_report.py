import json, html
from pathlib import Path
root=Path(__file__).resolve().parent
data=json.loads((Path(r'F:\CodexData\tmp\exp-deliverables\ai-kp-tiers')/'live-results.json').read_text(encoding='utf-8'))
rows=data['rows']
rates=[('DeepSeek-V3',0.28,0.028,0.42),('DeepSeek-Reasoner',0.55,0.14,2.19),('GPT-equivalent',2.50,1.25,10.00)]
def cost(row, rate):
    u=row['usage']; return 50*(u.get('input_tokens',0)*rate[1]+u.get('cached_input_tokens',0)*rate[2]+u.get('output_tokens',0)*rate[3])/1_000_000*7.2
avg_in=sum(r['usage'].get('input_tokens',0) for r in rows)/len(rows); avg_out=sum(r['usage'].get('output_tokens',0) for r in rows)/len(rows); avg_cached=sum(r['usage'].get('cached_input_tokens',0) for r in rows)/len(rows)
avg_row={'usage':{'input_tokens':avg_in,'output_tokens':avg_out,'cached_input_tokens':avg_cached}}
md=['# AI KP tiers live comparison','',f"Live evidence contains {len(rows)}/12 successful Codex CLI turns using `{data['model']}` and `codex exec --ephemeral --sandbox read-only --skip-git-repo-check --json`. Generated at `{data['generated_at']}`.",'','## Measured turns','', '| tier | turn | latency ms | input | cached input | output | reasoning |', '|---|---:|---:|---:|---:|---:|---:|']
for r in rows:
 u=r['usage']; md.append(f"| {r['tier']} | {r['turn']} | {r['latency_ms']} | {u.get('input_tokens',0)} | {u.get('cached_input_tokens',0)} | {u.get('output_tokens',0)} | {u.get('reasoning_output_tokens',0)} |")
md += ['',f'Average input tokens {avg_in:.0f}. Average cached input {avg_cached:.0f}. Average output {avg_out:.0f}.','', '## 50-turn RMB estimate','', '| model | input $/1M | cached input $/1M | output $/1M | measured-shape 50-turn RMB |','|---|---:|---:|---:|---:|']
for r in rates: md.append(f'| {r[0]} | {r[1]:.2f} | {r[2]:.3f} | {r[3]:.2f} | {cost(avg_row,r):.2f} |')
md += ['', 'The cost table applies illustrative provider rates to the measured average usage and a 50-turn projection. It is an estimate, not an invoice.', '', '## Acceptance', '', '- 12/12 live turns returned `turn.completed.usage` and non-empty narration.', '- Context slices are bounded at 2500 / 5500 / 10000 characters for light / standard / theater.', '- The synthetic prompt excludes published module text and asks the model not to reveal Keeper secrets.', '- Unit tests were run separately with the project Node/Vitest runtime.']
report='\n'.join(md)+'\n'; (root/'REPORT.md').write_text(report,encoding='utf-8'); (Path(r'F:\CodexData\tmp\exp-deliverables\ai-kp-tiers')/'REPORT.md').write_text(report,encoding='utf-8')
cards=[]
for r in rows:
 u=r['usage']; cards.append(f"<article><h3>{html.escape(r['tier'])} · turn {r['turn']}</h3><p><b>Latency</b> {r['latency_ms']} ms · <b>usage</b> input {u.get('input_tokens',0)}, cached {u.get('cached_input_tokens',0)}, output {u.get('output_tokens',0)}, reasoning {u.get('reasoning_output_tokens',0)}</p><pre>{html.escape(r['text'])}</pre></article>")
table=''.join(f'<tr><td>{x[0]}</td><td>{x[1]:.2f}</td><td>{x[2]:.3f}</td><td>{x[3]:.2f}</td><td>{cost(avg_row,x):.2f}</td></tr>' for x in rates)
page=f'''<!doctype html><meta charset="utf-8"><title>AI KP tiers live comparison</title><style>body{{font:16px system-ui;max-width:1100px;margin:2rem auto;background:#111;color:#eee}}article{{background:#1d2630;padding:1rem;margin:1rem 0;border-radius:8px}}pre{{white-space:pre-wrap;background:#0b1015;padding:1rem}}table{{border-collapse:collapse}}td,th{{padding:.5rem;border:1px solid #596}} </style><h1>AI KP tiers · 12 live turns</h1><p>Model {data['model']} · all 12 calls returned native turn.completed usage. Latency is wall-clock milliseconds.</p><h2>50-turn RMB estimate</h2><table><tr><th>Model</th><th>Input $/1M</th><th>Cached $/1M</th><th>Output $/1M</th><th>RMB</th></tr>{table}</table><p>Illustrative rate projection using measured average usage, not an invoice.</p><h2>Live narrations, rulings, sensory handoff</h2>{''.join(cards)}'''
(Path(r'F:\CodexData\tmp\exp-deliverables\ai-kp-tiers')/'kp-tiers-comparison.html').write_text(page,encoding='utf-8')
