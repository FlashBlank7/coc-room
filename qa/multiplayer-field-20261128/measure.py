"""Join one table's client waits to native provider receipts without storing prompts."""
from __future__ import annotations

import argparse
import html
import json
import math
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from statistics import median


def lines(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]


def timestamp(value):
    if isinstance(value, (int, float)):
        return value / 1000 if value > 10**11 else value
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def union_seconds(intervals):
    total = 0.0
    end = None
    for left, right in sorted(intervals):
        if right < left:
            raise ValueError("Negative request interval")
        total += max(0.0, right - (max(left, end) if end is not None else left))
        end = max(end, right) if end is not None else right
    return total


def join_requests(routes, receipts):
    # The scheduler can call the provider again with the same request ID for a
    # rejected plan. Consume client spans and native receipts in time order.
    starts = defaultdict(list)
    requests = []
    for row in routes:
        key = row["requestId"]
        if row["phase"] == "start":
            starts[key].append(row)
        elif row["phase"] == "end":
            if not starts[key]:
                raise ValueError(f"End without start: {key}")
            start = starts[key].pop(0)
            requests.append({**start, **row})
    if any(starts.values()):
        raise ValueError("Open client spans; preserve incomplete run and remeasure when closed")
    by_id = defaultdict(list)
    for row in receipts:
        by_id[row["request_id"]].append(row)
    for group in by_id.values():
        group.sort(key=lambda row: row["started_at"])
    counter = defaultdict(int)
    for row in requests:
        key = row["requestId"]
        count = counter[key]
        seq = by_id[key]
        row["rejectedBeforeModel"] = "HTTP 400" in (row.get("error") or "")
        row["receipt"] = seq[count] if not row["rejectedBeforeModel"] and count < len(seq) else None
        if not row["rejectedBeforeModel"]:
            counter[key] += 1
        row["waitSeconds"] = (timestamp(row["endedAt"]) - timestamp(row["startedAt"]))
        if row["receipt"] and row["receipt"].get("seat_id") != row["seatId"]:
            raise ValueError(f"Provider and room disagree about the seat: {key}")
    for key, count in counter.items():
        if len(by_id[key]) > count:
            raise ValueError(f"More native attempts than client spans for {key}; inspect directly")
    return sorted(requests, key=lambda r: timestamp(r["startedAt"]))


FIELDS = ("input_tokens", "cached_input_tokens", "output_tokens")


def tokens(group):
    result = {}
    for key in FIELDS:
        known = [0 if r["rejectedBeforeModel"] else r["receipt"][key] for r in group
                 if r["rejectedBeforeModel"] or r["receipt"] and r["receipt"].get(key) is not None]
        result[key] = sum(known) if len(known) == len(group) else None
        result[key + "_observed"] = sum(known)
        result[key + "_missing"] = len(group) - len(known)
    return result


def stats(group):
    waits = sorted(r["waitSeconds"] for r in group)
    return {"calls": len(group), "nativeReceipts": sum(bool(r["receipt"]) for r in group),
            "rejectedBeforeModel":sum(r["rejectedBeforeModel"] for r in group),
            "unmatched":sum(not r["receipt"] and not r["rejectedBeforeModel"] for r in group),
            "errorReceipts": sum(bool(r["receipt"] and r["receipt"]["status"] != "ok") for r in group),
            "correctionCalls": sum(bool(r["receipt"] and r["receipt"].get("correction_present")) for r in group),
            "waitSeconds": round(sum(waits), 3), "medianSeconds": round(median(waits), 3),
            "p95Seconds": round(waits[math.ceil(.95 * len(waits)) - 1], 3), "maxSeconds": round(max(waits), 3),
            **tokens(group)}


def fmt(value):
    return "未返回" if value is None else f"{value:,}"


def write_reader(out, run, totals, table):
    esc = html.escape
    replay_links = []
    for path in sorted(run.glob("*.html")):
        if path.name == "回放.html" or "席位回放" in path.name:
            title = "周文 · 真人操作席" if path.name == "回放.html" else path.stem.replace("-席位回放"," · AI 调查员")
            replay_links.append(f'<a href="{esc(path.relative_to(out).as_posix(),quote=True)}">{esc(title)}</a>')
    seat_rows = []
    for name,s in totals["seats"].items():
        cells = [name,str(s["nativeReceipts"]),fmt(s["input_tokens"]),fmt(s["cached_input_tokens"]),fmt(s["output_tokens"]),
                 f"{s['waitSeconds']:.1f} 秒",f"{s['medianSeconds']:.1f} / {s['p95Seconds']:.1f} 秒"]
        seat_rows.append("<tr>"+"".join(f"<td>{esc(c)}</td>" for c in cells)+"</tr>")
    round_rows = []
    for r in table:
        chain = " → ".join(f"{esc(c['seat'])} {c['seconds']:.1f}s" for c in r["chain"]) or "无模型请求"
        round_rows.append(f"<tr><th>{r['round']}</th><td>{r['beforeRoundSeconds']:.1f}s</td><td>{chain}</td>"
                          f"<td>{r['otherSeconds']:.2f}s</td><td>{r['wallSeconds']:.1f}s</td></tr>")
    body = ('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            '<title>《死去的房客》多人桌 · 回放与等待</title><style>html{color-scheme:light dark}body{max-width:65rem;margin:0 auto;'
            'padding:1.5rem 1rem 4rem;font:16px/1.65 system-ui,sans-serif}h1,h2{font-family:serif}h2{margin-top:2rem}'
            'nav{display:flex;flex-wrap:wrap;gap:.6rem}nav a{padding:.45em .8em;border:1px solid currentColor;border-radius:.3rem}'
            '.scroll{overflow:auto}table{border-collapse:collapse;width:100%}th,td{padding:.45em;border-bottom:1px solid #85938b66;text-align:left}'
            'th{white-space:nowrap}tbody td{font-variant-numeric:tabular-nums}p{max-width:55em}</style><main>'
            '<h1>《死去的房客》多人桌</h1><p>含完整结局。选择调查员查看该席位能读到的聊天、检定和房间事件。</p><nav>'
            + '<a href="现场实录.html">按发言顺序阅读全文</a>'+''.join(replay_links)+'</nav>'
            '<p>跳到 <a href="现场实录.html#e60">邻居屋内的谈话</a>、'
            '<a href="现场实录.html#e70">记者反对翻动遗体</a>、'
            '<a href="现场实录.html#e224">尖啸后记者伸手接应</a> 或 <a href="现场实录.html#e283">正式结局</a>。</p>'
            '<h2>三个 AI 各用了多少</h2>'
            '<p>输入已包含缓存。等待从本机发起请求计到收到终态，包含本机桥接和模型回应。真人席由测试操作者控制，在房间内没有模型用量。</p>'
            '<div class="scroll"><table><thead><tr><th>席位</th><th>请求</th><th>输入</th><th>其中缓存</th><th>输出</th>'
            '<th>累计等待</th><th>单次中位数 / P95</th></tr></thead><tbody>'+''.join(seat_rows)+'</tbody></table></div>'
            '<h2>每轮在等谁</h2><p>按发言或掷骰等真人操作分轮。第二列是操作间隙，第三列按实际请求顺序排列。</p>'
            '<div class="scroll"><table><thead><tr><th>回合</th><th>轮前等操作者</th><th>依次等待</th><th>轮内其余</th><th>整轮</th></tr></thead><tbody>'
            +''.join(round_rows)+'</tbody></table></div><p><a href="按席位和回合的计量.json">查看逐次请求和 token 回执</a></p></main></html>')
    (out/"index.html").write_text(body,encoding="utf-8")


def export(run, metrics, out):
    receipts = []
    for f in sorted(metrics.glob("*calls.jsonl")):
        receipts.extend(lines(f))
    requests = join_requests(lines(run / "routes.jsonl"), receipts)
    if not requests:
        raise ValueError("Empty room trace")
    seats = defaultdict(list)
    rounds = defaultdict(list)
    for r in requests:
        seats[r["seatName"]].append(r)
        rounds[r["round"]].append(r)
    headline = {name: stats(group) for name, group in seats.items()}
    for name, group in seats.items():
        headline[name]["route"] = sorted({r["route"] for r in group})
    boundaries = {}
    for r in lines(run / "rounds.jsonl"):
        group = boundaries.setdefault(r["round"], {})
        start = r.get("startedAt") or (r.get("at") if r["phase"] == "start" else None)
        if start:
            group["startedAt"] = min(start,group.get("startedAt",start))
        if r.get("endedAt"):
            group.setdefault("ends",[]).append(r)
    table = []
    for i in sorted(set(rounds) | set(boundaries)):
        group = rounds.get(i, [])
        bound = boundaries[i]
        spans = [(timestamp(r["startedAt"]), timestamp(r["endedAt"])) for r in group]
        left = timestamp(bound["startedAt"])
        last_request = max([left]+[b for _,b in spans])
        # A restarted idle table may log the same end again. The operator
        # got control at the first genuine idle/completion after its last request.
        ends = [e["endedAt"] for e in bound["ends"] if timestamp(e["endedAt"]) >= last_request
                and e.get("snapshot",{}).get("status") in ("idle","completed")]
        ended_at = min(ends)
        right = timestamp(ended_at)
        if right < left or any(a < left - .1 or b > right + .1 for a, b in spans):
            raise ValueError(f"Round {i} does not contain its client spans")
        model_time = union_seconds(spans)
        table.append({"round": i, "startedAt": bound["startedAt"], "endedAt": ended_at,
                      "recordedIdleRecoverySeconds":round(timestamp(max(ends))-right,3),
                      "wallSeconds": round(right-left,3), "anyClientRequestSeconds": round(model_time,3),
                      "otherSeconds": round(max(0,right-left-model_time),3),
                      "seats": {name: stats([r for r in group if r["seatName"]==name]) for name in seats if any(r["seatName"]==name for r in group)},
                      "chain": [{"seat":r["seatName"] + ("（入口拒绝）" if r["rejectedBeforeModel"] else ""),
                                 "seconds":round(r["waitSeconds"],3),"requestId":r["requestId"]} for r in group]})
    safe_keys = ["request_id","call_id","scope","started_at","finished_at","elapsed_seconds","usage_source","correction_present","status",
                 "agent_id","room_id","seat_id","table_seat_id","assignment_id","requested_model","actual_model","service_tier","reasoning_tokens",
                 "native_thread_id","native_completed_events","native_error_events","native_item_counts","native_tool_reporting","native_tool_started_events","native_tool_completed_events",*FIELDS]
    safe_requests = [{"seat":r["seatName"],"seatId":r["seatId"],"round":r["round"],"requestId":r["requestId"],
                      "startedAt":r["startedAt"],"endedAt":r["endedAt"],"seconds":round(r["waitSeconds"],3),
                      "rejectedBeforeModel":r["rejectedBeforeModel"],"receipt":{k:r["receipt"].get(k) for k in safe_keys} if r["receipt"] else None} for r in requests]
    wall = max(timestamp(t["endedAt"]) for t in table) - min(timestamp(t["startedAt"]) for t in table)
    for ix,row in enumerate(table):
        row["beforeRoundSeconds"] = round(timestamp(row["startedAt"])-timestamp(table[ix-1]["endedAt"]),3) if ix else 0.0
    team = [r for r in requests if r["route"] == "npc-reply"]
    first_live = min(timestamp(r["startedAt"]) for r in requests if r["receipt"])
    final_control = max(timestamp(t["endedAt"]) for t in table)
    joined = [r["receipt"] for r in requests if r["receipt"]]
    totals = {"wallSeconds":round(wall,3),"rounds":len(table),"seats":headline,"allModelCalls":stats(requests),
              "sinceFirstModelRequestSeconds":round(final_control-first_live,3),
              "liveAgents":len({x["agent_id"] for x in joined if x.get("agent_id")}),
              "nativeThreads":len({x["native_thread_id"] for x in joined if x.get("native_thread_id")}),
              "toolItemsObserved":sum(x.get("native_tool_completed_events") or 0 for x in joined),
              "toolReceiptsUnknown":sum(x.get("native_tool_completed_events") is None for x in joined),
              "allAiInvestigators":stats(team) if team else None,"betweenRoundSeconds":round(sum(t["beforeRoundSeconds"] for t in table),3),
              "recordedIdleRecoverySeconds":round(sum(t["recordedIdleRecoverySeconds"] for t in table),3),
              "medianHumanActionRoundSeconds":round(median(t["wallSeconds"] for t in table if t["round"]>0),3)}
    (out/"按席位和回合的计量.json").write_text(json.dumps({"totals":totals,"rounds":table,"requests":safe_requests},ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
    md = ["# 每轮在等谁","", "一次操作回合从真人席发言、按继续或掷骰开始，到房间再次交还控制或正式结局。下表计量从本机发起桥请求到收到终态的耗时，包括桥、提供器和模型。缓存输入已计入输入；真人席使用测试脚本，无模型 token。其余耗时包含房间投骰、提交、轮询等，日志没有进一步分解的部分归在一起。",
          "", "| 席位 | 模型调用 / 桥请求 | 输入 token | 其中缓存 | 输出 token | 累计等待 | 桥请求中位数 / P95 / 最大 |","|---|---:|---:|---:|---:|---:|---:|"]
    for name,s in headline.items():
        md.append(f"| {name} | {s['nativeReceipts']} / {s['calls']} | {fmt(s['input_tokens'])} | {fmt(s['cached_input_tokens'])} | {fmt(s['output_tokens'])} | {s['waitSeconds']:.1f} 秒 | {s['medianSeconds']:.1f} / {s['p95Seconds']:.1f} / {s['maxSeconds']:.1f} 秒 |")
    md += ["",f"首轮开始至末轮结束 {wall:.1f} 秒，共 {len(table)} 条回合记录。房间交还控制至下次真人输入的间隙共 {totals['betweenRoundSeconds']:.1f} 秒，其中 {totals['recordedIdleRecoverySeconds']:.1f} 秒是在已交还控制的原桌重启实验工具。开场另有 9 次进入模型前被桥拒绝的请求，从实验开始至首次成功送进模型用了 {wall-totals['sinceFirstModelRequestSeconds']:.1f} 秒。P95 取排序后第 95 百分位（向上取整）。","","| 回合 | 此轮开始前等操作者或恢复 | 依次等待（秒） | 轮内其余耗时 | 回合总计 |","|---:|---:|---|---:|---:|"]
    for r in table:
        chain = " → ".join(f"{c['seat']} {c['seconds']:.1f}" for c in r["chain"]) or "无模型请求"
        md.append(f"| {r['round']} | {r['beforeRoundSeconds']:.1f} 秒 | {chain} | {r['otherSeconds']:.2f} 秒 | {r['wallSeconds']:.1f} 秒 |")
    md += ["", "每次请求编号、回执状态、token 和等待明细见[结构化计量](按席位和回合的计量.json)。服务端未返回的字段保留空值。\n"]
    (out/"逐轮等待.md").write_text("\n".join(md),encoding="utf-8")
    write_reader(out,run,totals,table)
    return totals


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("run","metrics","out"):
        parser.add_argument(key,type=Path)
    args = parser.parse_args()
    print(json.dumps(export(args.run,args.metrics,args.out),ensure_ascii=False,indent=2))
