"""Collect local, seat-readable game records and compare native Keeper receipts."""
from __future__ import annotations

import argparse
import html
import json
import shutil
import statistics
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "keeper-real-module-20261128"))
from read_table import describe


def rows(file: Path) -> list[dict]:
    if not file.exists():
        return []
    return [json.loads(line) for line in file.read_text(encoding="utf-8-sig").splitlines() if line.strip()]


def write_json(file: Path, data: object) -> None:
    file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def page(title: str, body: str) -> str:
    return ('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" '
            'content="width=device-width,initial-scale=1"><title>' + html.escape(title)
            + '</title><style>html{color-scheme:light}body{max-width:54rem;margin:auto;padding:2rem 1.2rem;'
            'font:17px/1.75 system-ui,sans-serif;color:#242a2b;background:#faf8f1}h1,h2{font-family:serif}'
            'article{border-top:1px solid #bdc4bd;padding:1rem 0}p{white-space:pre-wrap;margin:.4em 0}'
            'a{color:#155753}small{color:#59605f}summary{cursor:pointer}th,td{padding:.3em;text-align:left}'
            '</style><main><h1>' + html.escape(title) + '</h1>' + body + '</main></html>')


def collect(run: Path, output: Path, title: str) -> dict:
    meta = json.loads((run / "run.json").read_text(encoding="utf-8-sig"))
    output.mkdir(parents=True, exist_ok=True)
    events = rows(run / "events.jsonl")
    receipts = rows(run / "keeper-calls.jsonl")
    public = [e for e in events if e["audience"]["kind"] == "room"]
    lines, articles, old_cards = [], [], {}
    endings = []
    for e in public:
        data = e["payload"]
        entry = describe(e)
        if e["type"] in ("table.seat.character.assigned", "character.updated"):
            card = data["character"]
            values = {"理智": card["derived"]["sanity"], "生命": card["derived"]["hitPoints"]}
            values.update({s["name"]: s["value"] for s in card["skills"]})
            old = old_cards.get(card["id"], {})
            delta = [f"{k} {old[k]} → {v}" for k, v in values.items() if k in old and old[k] != v]
            if delta:
                entry = ("角色卡", card["name"] + " · " + "，".join(delta))
            old_cards[card["id"]] = values
        if entry:
            who, message = entry
            prefix = f"#{e['sequence']} · {who}"
            articles.append(f"<article id='e{e['sequence']}'><small>{html.escape(prefix)}</small><p>{html.escape(message)}</p></article>")
            lines.append(f"**{prefix}**\n\n{message}\n")
            if who == "结局":
                endings.append({"sequence": e["sequence"], "eventId": e["eventId"], "title": data["action"]["title"]})
    for name in ("调查员回放.html", "调查员回放.md", "visibility-audit.json", "keeper-context-sizes.jsonl", "keeper-calls.jsonl", "run.json"):
        if (run / name).exists():
            shutil.copyfile(run / name, output / name)
    title = "《死去的房客》· " + title
    notice = "含剧透。按事件顺序阅读本桌公开的发言、检定、骰子和剧情。"
    (output / "桌上对话.md").write_text(f"# {title}\n\n{notice}\n\n" + "\n".join(lines), encoding="utf-8")
    (output / "桌上对话.html").write_text(page(title, f"<p>{notice}</p>" + "".join(articles)), encoding="utf-8")
    bridges = [r for r in rows(run / "provider.jsonl") if r["route"] == "keeper-turn" and r["terminal"] == "result"]
    elapsed = (datetime.fromisoformat(meta["finishedAt"]) - datetime.fromisoformat(meta["startedAt"])).total_seconds() if meta.get("finishedAt") else None
    def total(key):
        return sum(r[key] for r in receipts) if receipts and all(isinstance(r.get(key), int) for r in receipts) else None
    metrics = {"runId": meta["runId"], "commit": meta.get("commit"), "status": meta["status"], "requestedModel": meta["model"],
               "moduleHash": meta["moduleSha256"], "sourceHash": meta["sourceTextSha256"], "skills": meta.get("guideHashes"),
               "events": len(events), "actions": meta["actions"], "endings": endings, "wallSeconds": elapsed,
               "keeperCalls": len(receipts), "keeperSuccessfulBridgeResponses": len(bridges),
               "keeperInputTokens": total("input_tokens"), "keeperCachedInputTokens": total("cached_input_tokens"), "keeperOutputTokens": total("output_tokens"),
               "keeperBridgeMedianSeconds": statistics.median(b["elapsedMs"] for b in bridges) / 1000 if bridges else None,
               "manualCommands": len(rows(run / "manual-actions.jsonl"))}
    write_json(output / "本桌统计.json", metrics)
    return metrics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    for name in ("rebuild", "retrieval", "previous"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--probe", action="append", nargs=2, metavar=("VERSION", "DIR"), default=[])
    args = parser.parse_args()
    body = []
    for key, label in (("rebuild", "A · 地点重建"), ("retrieval", "B · 原文检索"), ("previous", "原版历史对照 · 短团 D")):
        run = getattr(args, key)
        if not run:
            continue
        metrics = collect(run, args.output / key, label)
        summary = f"{metrics['events']} 个房间事件，{metrics['keeperCalls']} 次 KP 调用"
        ending = "、".join(e["title"] for e in metrics["endings"]) or "这份记录中尚无结局事件"
        body.append(f"<article><h2>{label}</h2><p>{summary}。{html.escape(ending)}。</p><a href='{key}/桌上对话.html'>阅读桌上对话</a>")
        if (args.output / key / "调查员回放.html").exists():
            body.append(f" · <a href='{key}/调查员回放.html'>调查员完整事件导出</a> · <a href='{key}/调查员回放.md' download>保存 Markdown</a>")
        body.append(f" · <a href='{key}/本桌统计.json'>本桌统计</a></article>")
    args.output.mkdir(parents=True, exist_ok=True)
    if args.probe:
        cases = {"bookshelf": "书架上的痕迹", "leaving-with-evidence": "拿着抄稿离开公寓", "survivor-reward": "进入尾声前的生还奖励"}
        probes = []
        details = []
        for case, label in cases.items():
            details.append(f"<h2>{label}</h2>")
            for version, directory in args.probe:
                files = sorted((Path(directory) / case).glob("*/result.json"))
                for file in files:
                    result = json.loads(file.read_text(encoding="utf-8"))
                    native = [r for r in rows(file.parent / "keeper-calls.jsonl") if r["request_id"] == result["newRequest"]]
                    if len(native) != 1:
                        raise ValueError(f"{file}: 缺少唯一对应的用量回执")
                    row = {"version": version, "case": case, "sequence": result["seq"], "request": result["newRequest"],
                           "inputTokens": native[0]["input_tokens"], "cachedTokens": native[0]["cached_input_tokens"],
                           "outputTokens": native[0]["output_tokens"], "seconds": native[0]["elapsed_seconds"],
                           "contextFieldBytes": result["fieldsBytes"], "response": result["after"]}
                    probes.append(row)
                    t = result["after"]
                    parts = [t["narration"]] if t["narration"] else []
                    for op in t["operations"]:
                        parts.append(" · ".join(str(op[k]) for k in ("kind","title","skill","text","body","note","reason") if op.get(k)))
                    details.append(f"<article><h3>{html.escape(version)}</h3><small>同一房间历史截至 #{row['sequence']}，KP 输入 {row['inputTokens']} token</small><p>{html.escape(chr(10).join(parts))}</p></article>")
        write_json(args.output / "相同现场复验.json", probes)
        (args.output / "相同现场复验.html").write_text(page("同一段游戏进度，三种主持输入", "<p>含剧透。每次回放截至玩家采取行动或骰子已落定的时刻。以下是新生成的主持回应，独立于两场完整试玩。</p>" + "".join(details)), encoding="utf-8")
        body.append("<article><a href='相同现场复验.html'>对照阅读三个相同现场的 KP 实际回应</a></article>")
    index = page("《死去的房客》跑团档案", "<p>含剧透。以下回放保存在本机，双击即可离线阅读。</p>" + "".join(body))
    for filename in ("打开跑团记录.html", "index.html"):
        (args.output / filename).write_text(index, encoding="utf-8")


if __name__ == "__main__":
    main()
