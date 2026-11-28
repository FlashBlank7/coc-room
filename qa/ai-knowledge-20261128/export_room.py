"""Export the local observation study without distributing the private scenario or raw model pins."""
import argparse
import html
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def publish(run, suffix=""):
    source = ROOT / ".tmp" / "ai-knowledge-study" / "room" / run
    events = load(source / "events.json")
    rounds = load(source / "rounds.json")
    metrics = ROOT / ".tmp" / "coop-field" / "metrics"
    receipts = {}
    for name in ("npc-calls", "keeper-calls"):
        for line in (metrics / (name + ".jsonl")).read_text(encoding="utf-8").splitlines():
            r = json.loads(line)
            receipts[r["request_id"]] = r
    calls = []
    for r in load(source / "calls.json"):
        receipt = receipts.get(r["requestId"], {})
        calls.append({**{k: r.get(k) for k in ("round", "role", "requestId", "elapsedMs", "error", "retry")},
                      **{k: receipt.get(k) for k in ("status", "requested_model", "input_tokens", "cached_input_tokens", "output_tokens", "error_code")},
                      **{k: receipt[k] for k in ("validation_details", "operation_compaction") if k in receipt}})
    summary = {"recording": run, "rounds": rounds, "calls": calls, "events": []}
    for e in events:
        if e["audience"]["kind"] != "room":
            continue
        p = e["payload"]
        action = p.get("action", {})
        text = p.get("message") or p.get("text") or action.get("text")
        place = e.get("perceivedAt", "")
        if action.get("kind") == "story.viewpoint":
            text = "主持地点切到" + action["location"]
        if e["type"] in ("entity.upserted", "artifact.upserted"):
            obj = p.get("entity", p.get("artifact", {}))
            text = " · ".join(str(s) for s in (obj.get("name") or obj.get("title"), obj.get("body") or obj.get("description")) if s)
        if not text:
            text = action.get("kind") or e["type"]
        summary["events"].append({"sequence": e["sequence"], "type": e["type"], "location": place,
                                  "speaker": e["sender"]["displayName"], "text": text})
    (HERE / f"连跑计量{suffix}.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    esc = html.escape
    transcript = "".join(f'<article><header>#{e["sequence"]}　{esc(e["speaker"])}　{esc(e["location"])}</header><p>{esc(e["text"])}</p></article>'
                         for e in summary["events"])
    rows = "".join(f'<tr><td>{c["round"]}</td><td>{esc(c["role"])}</td><td>{c["elapsedMs"]/1000:.1f} 秒</td><td>{c["input_tokens"]}</td><td>{c["output_tokens"]}</td><td>{esc(c["status"] or "无回执")}</td></tr>' for c in calls)
    blocks = []
    for r in rounds:
        error = r["state"].get("error")
        result = "停在此处 · " + error if error else "已交回操作"
        blocks.append(f'<li>第 {r["round"]} 回合　{r["elapsedMs"]/1000:.1f} 秒　{esc(result)}。继续 {r["resumes"]} 次。<br>{esc(r["line"])}</li>')
    round_list = "".join(blocks)
    page = f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>《死去的房客》分头调查回放</title><style>
*{{box-sizing:border-box}}body{{font:16px/1.7 system-ui,sans-serif;margin:auto;max-width:860px;padding:24px;color:#212626;background:#faf8f2}}
header{{font-weight:650;color:#4c504b}}article{{border-top:1px solid #d5d2c6;padding:12px 0}}p{{white-space:pre-wrap;margin:.45em 0}}
table{{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}}td,th{{text-align:left;padding:4px;border-bottom:1px solid #ddd}}h1{{font-size:1.85rem}}a{{color:#47643f}}
</style><h1>《死去的房客》分头调查回放</h1><p>周文进邻居家，林默留在走廊，陈雨在加德纳房里。这里从旧桌第 58 条分岔，列出真人能旁观的全部新公开事件。周文由固定输入驱动，其余三席由独立的模型调用扮演。下文含模组剧透。</p><p><a href="#timing">看每轮在等谁</a></p>
{transcript}<h2 id="timing">等候与用量</h2><ol>{round_list}</ol>
<table><thead><tr><th>回合</th><th>在等谁</th><th>用时</th><th>输入</th><th>输出</th><th>回执</th></tr></thead><tbody>{rows}</tbody></table>
<p>真人席的模型消耗为零。输入含缓存。模型用时记录客户端调用墙钟时间，回合还包括房间提交和调度。</p></html>"""
    (HERE / f"分头现场回放{suffix}.html").write_text(page, encoding="utf-8")


def publish_pairs():
    decisions = load(HERE / "paired-replays.json")
    fields = {(r["stage"], r["seat"], r["replicate"], r["arm"]): r for r in decisions}
    esc = html.escape
    sections = []
    for stage in dict.fromkeys(row["stage"] for row in decisions):
        pairs = []
        for repeat in (1, 2):
            for seat in ("林默", "陈雨"):
                responses = []
                for arm, label in (("整桌", "整桌可读"), ("所见", "按角色所见")):
                    decision = fields[stage, seat, repeat, arm]
                    reply = decision["reply"]
                    speech = "\n".join(filter(None, (reply.get("stageDirection"), reply.get("spokenText"))))
                    responses.append(f'<div><span>{label}</span><p>{esc(speech)}</p><small>网页桥 {decision["wallSeconds"]:.1f} 秒</small></div>')
                pairs.append(f'<article><h3>{seat} · 第 {repeat} 次</h3><section>{"".join(responses)}</section></article>')
        sections.append(f'<h2>{esc(stage)}</h2>{"".join(pairs)}')
    page = f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>两位调查员会怎么演？</title><style>*{{box-sizing:border-box}}body{{font:16px/1.65 system-ui,sans-serif;max-width:960px;margin:0 auto;padding:25px;color:#212626;background:#faf8f2}}
section{{display:grid;grid-template-columns:1fr 1fr;gap:1.4rem}}section>div{{border-left:3px solid #ada692;padding:.25rem .8rem}}section>div+div{{border-color:#638173}}
article{{margin-bottom:1.8rem}}h3,small,span{{font-size:.9rem}}h3{{font-weight:550}}section span{{color:#3b5c48}}small{{color:#6b675b}}p{{white-space:pre-wrap;margin:.6rem 0}}a{{color:#47643f}}
@media(max-width:620px){{section{{grid-template-columns:1fr}}}}</style>
<h1>两位调查员会怎么演？</h1><p>周文在邻居房里听到前晚十点左右有唱声，歌词不像英语，声音突然停了。记者林默在走廊，医生陈雨在原房。每一行是同一个人面对同一刻的两次真实回答。分头、会合、部分转述的三组历史截点各自固定。</p>
<p>整桌组能读到证词。角色所见组先听不到，最后仅听周文说「前晚听到唱歌」。下方列出全部 24 条台词，含模组剧透。<a href="分头现场回放.html">另看 AI KP 参与的两回合连续回放</a></p>{"".join(sections)}</html>"""
    (HERE / "两种视角对照.html").write_text(page, encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("run", help="directory name under .tmp/ai-knowledge-study/room")
    parser.add_argument("--repeat", type=int, default=1)
    args = parser.parse_args()
    publish(args.run, "" if args.repeat == 1 else f"-{args.repeat}")
    publish_pairs()
