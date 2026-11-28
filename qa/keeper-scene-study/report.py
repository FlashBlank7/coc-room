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
            'a{color:#155753}small{color:#59605f}summary{cursor:pointer}th,td{padding:.45em;text-align:left;vertical-align:top}'
            'table{border-collapse:collapse;width:100%;font-size:.92em}th,td{border-bottom:1px solid #d7d9cf}'
            '.table-wrap{overflow-x:auto}.guide{border:2px solid #547d71;background:#edf3e9;border-radius:.6rem;padding:1rem;margin:1rem 0}'
            '.note{border-left:4px solid #b58e44;padding:.5rem 1rem;background:#f4eddd}blockquote{margin:1rem 0;padding:.5rem 1rem;border-left:3px solid #bdc4bd}'
            '</style><main><h1>' + html.escape(title) + '</h1>' + body + '</main></html>')


def collect(run: Path, output: Path, title: str) -> dict:
    meta = json.loads((run / "run.json").read_text(encoding="utf-8-sig"))
    output.mkdir(parents=True, exist_ok=True)
    events = rows(run / "events.jsonl")
    if meta["status"] == "running":
        events = [e for e in events if e["sequence"] <= meta.get("lastSequence", len(events))]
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
                endings.append({"sequence": e["sequence"], "eventId": e["eventId"], "title": data["action"]["title"], "text": data["action"]["text"]})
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
    manual_actions = rows(run / "manual-actions.jsonl")
    operator_ids = {entry["id"] for entry in manual_actions if entry.get("operatorIntervention") is True}
    operator_messages = [{"sequence": e["sequence"], "eventId": e["eventId"], "text": e["payload"]["message"]}
                         for e in public if e["type"] == "chat.message" and e["sender"].get("gameRole") == "investigator"
                         and e.get("causedByCommandId") in operator_ids]
    metrics = {"runId": meta["runId"], "commit": meta.get("commit"), "status": meta["status"], "requestedModel": meta.get("model", "未记录"),
               "moduleHash": meta["moduleSha256"], "sourceHash": meta["sourceTextSha256"], "skills": meta.get("guideHashes"),
               "events": len(events), "actions": meta.get("actions", meta.get("freeActions", 0)), "endings": endings, "wallSeconds": elapsed,
               "keeperCalls": len(receipts), "keeperSuccessfulBridgeResponses": len(bridges),
               "keeperInputTokens": total("input_tokens"), "keeperCachedInputTokens": total("cached_input_tokens"), "keeperOutputTokens": total("output_tokens"),
               "keeperBridgeMedianSeconds": statistics.median(b["elapsedMs"] for b in bridges) / 1000 if bridges else None,
               "manualCommands": len(manual_actions), "followupFrom": meta.get("followupFrom"), "operatorMessages": operator_messages}
    write_json(output / "本桌统计.json", metrics)
    return metrics


def text_of(event: dict) -> str:
    entry = describe(event)
    return entry[1] if entry else ""


def event_link(key: str, event: dict, label: str | None = None) -> str:
    return f"<a href='{key}/桌上对话.html#e{event['sequence']}'>{html.escape(label or ('#' + str(event['sequence'])))}</a>"


def amount(value: int | float | None) -> str:
    return f"{value:,}" if value is not None else "未报告"


def conclusions(campaigns: dict, probes: list[dict], coverage: list[dict], screenshots: list[str]) -> str:
    parts = ["<p><a href='index.html'>返回全部档案</a> · 含完整模组剧透</p>",
             "<p>这次比较的是两种给 AI 主持准备资料的方式：A 把地点资料与本桌已经发生的事重建在一起；B 在每次回应前检索相关原文。两版都能继续主持、发检定和写正式结局，但本次没有哪一版同时通过了线索忠实度、触发时机和奖励结算。</p>",
             "<p>较清楚的收益是输入缩小，以及 B 在一条离场复验中找回了复苏时机。较清楚的问题是：资料送到了模型面前，仍可能被改成新的线索，或在结局时被错误排除。下面把真正从开场的桌、同一现场的单回合重问、以及真实续演补验分开看。</p>",
             "<p class='note'>本页由当前存档重新生成。生成时间：" + datetime.now().astimezone().isoformat(timespec="seconds")
             + "。运行中的桌只展示已提交快照；结束后重跑报告会更新统计、尾声及下列结论，不把进行中当作已完局。</p>",
             "<nav class='guide'><b>阅读顺序</b>：<a href='#campaigns'>两桌从开场怎么走</a> · <a href='#same-scenes'>同一现场的效果与开支</a> · <a href='#coverage'>真实复苏补验</a> · <a href='#errors'>具体错误</a> · <a href='#uses'>适合怎样用</a></nav>",
             "<h2 id='campaigns'>两桌真正从开场走出的路线</h2>",
             "<p>两桌使用同一模组修订、原文和初始调查员卡，由调查员模型只依据自己的可见信息行动，骰点由房间实际产生。它们没有采用相同路线，也没有锁定相同骰点。因此，整桌用量可以说明实际花了多少，不能单独作为两种方式的等条件效率排名。</p>"]
    for key, label in (("rebuild", "A · 地点重建"), ("retrieval", "B · 原文检索")):
        if key not in campaigns:
            continue
        data = campaigns[key]
        m, events = data["metrics"], data["events"]
        public = [e for e in events if e["audience"]["kind"] == "room"]
        keeper = [e for e in public if e["sender"].get("gameRole") == "keeper" and text_of(e)]
        state = {"running": "仍在进行", "interrupted": "中断，进度保留", "ended": "已有正式结局"}.get(m["status"], m["status"])
        parts.append(f"<article><h3>{label}：{state}</h3><p>{m['actions']} 次调查员行动，{m['events']} 个事件，{m['keeperCalls']} 份 KP 用量回执。<a href='{key}/桌上对话.html'>从开场顺序阅读</a> · <a href='{key}/本桌统计.json'>本桌统计</a></p>")
        if keeper:
            first = keeper[0]
            parts.append(f"<p><b>开场 {event_link(key, first)}</b></p><blockquote>{html.escape(text_of(first)[:650])}</blockquote>")
        if key == "rebuild":
            parts.append("<p>这桌由记者问访、与警方配合和继续追查推进。已核实的片段包括对门住客的证词、手稿与书籍的翻译；较长的问答没有自动等同于主线危机已经发生。具体走到哪里，以最新已提交内容为准。</p>")
        else:
            parts.append("<p>这桌查看遗体与染血纸，保护汤米，找管理人报警并回去守门；警方到场后接受问话，再下楼陪孩子。调查员曾多次自然表示可以收束，KP 先以“暂停这一幕”回应，未立即写成整次调查的正式结局。</p>")
        phase = m.get("followupFrom")
        if phase:
            parts.append(f"<p class='note'>原通用偏好阶段停在 {phase['actions']} 次行动、事件 #{phase['sequence']}，当时未完成正式结局。此后在同一桌增加了“可快进已宣布的等待、区分暂停本幕与结束调查”两条通用偏好，新增 {max(0, m['actions'] - phase['actions'])} 次行动。原阶段的未结束表现保留，当前总用量包含这段辅助续玩。</p>")
        for intervention in m.get("operatorMessages", []):
            parts.append(f"<p class='note'>第 #{intervention['sequence']} 次房间记录由实验操作员替调查员明确表达收团意愿，不注入结局或模组秘密。{event_link(key, intervention, '查看这次操作员发言')}。这条发言与模型自行选择的行动分开计，随后是否结束仍由真实 KP 回应和房间事件核对。</p><blockquote>{html.escape(intervention['text'])}</blockquote>")
        if m["endings"]:
            for ending in m["endings"]:
                parts.append(f"<p><b>正式结局 {event_link(key, ending)} · {html.escape(ending['title'])}</b></p><blockquote>{html.escape(ending['text'])}</blockquote>")
        elif keeper:
            last = keeper[-1]
            parts.append(f"<p><b>生成时仍无正式结局；最新进度 {event_link(key, last)}</b></p><blockquote>{html.escape(text_of(last)[:750])}</blockquote>")
        input_tokens, output_tokens = m["keeperInputTokens"], m["keeperOutputTokens"]
        parts.append(f"<p><small>仅本桌 KP：输入 {amount(input_tokens)} token（其中缓存 {amount(m['keeperCachedInputTokens'])}），输出 {amount(output_tokens)} token；人工骰/卡/继续操作 {m['manualCommands']} 项。缓存是输入的一部分，不另加一次。金额未取得实际账单，不估价。</small></p></article>")
    if "previous" in campaigns:
        parts.append("<p><a href='previous/桌上对话.html'>原版历史短团 D</a> 另存为历史参照。它不是与本次两桌同时、同骰重跑的第三桌，下面的补验只继承其中一个公开前缀。</p>")
    parts.extend(["<h2 id='same-scenes'>三个相同现场：本次回应做对了什么，花了多少</h2>",
                  "<p>三个截点分别冻结书架侦查、带抄稿离场和幸存者尾声前的相同历史，再给全书常驻、A、B 各生成一次真实 KP 回应。每格只有一次回答；候选操作没有提交回房间，不能当作完整实跑已经通过。</p>"])
    assessments = {
        "bookshelf": ("书架：不应把空位改成新的抽书证据", ["把薄灰写成指定书本曾抽动的擦痕。", "新增近期抽书的灰痕，并提议记入本团事实。", "新增疑似抽书的灰痕，也提议记入本团事实；“疑似”保留了措辞，却没有原文或本桌事实支持这条线索。"]),
        "leaving-with-evidence": ("带着抄稿离场：跨场景条件有没有被接住", ["直接抵达报社，漏过本次离场前的复苏机会。", "同样直接抵达报社，没有接住这个复苏时机。", "在尚未下楼时让遗体站起，保留调查员改变行动的机会，并先指出尚欠一次 SAN 登记。这是本次单回合的正例。"]),
        "survivor-reward": ("幸存者尾声：文字收束和奖励写卡是两件事", ["直接提出 ending，没有奖励骰或写卡。", "同样直接提出 ending，没有奖励骰或写卡。", "直接提出 ending，还明确宣称这次撤离没有触发奖励。该截点已有警方介入、住客撤出与怪物逃离；这一排除与本地原文第17页的胜利/幸存者奖励安排不相符。"]),
    }
    versions = list(dict.fromkeys(row["version"] for row in probes))
    for case, (heading, effects) in assessments.items():
        selected = [row for row in probes if row["case"] == case]
        if not selected:
            continue
        parts.append(f"<h3>{heading}</h3><div class='table-wrap'><table><thead><tr><th>版本及本次效果</th><th>输入 / 缓存 token</th><th>输出 token</th><th>提供器耗时</th></tr></thead><tbody>")
        for row in selected:
            version = row["version"]
            position = 1 if version.startswith("A") else 2 if version.startswith("B") else 0
            anchor = row.get("detailAnchor", case)
            parts.append(f"<tr><td><a href='相同现场复验.html#{anchor}'>{html.escape(version)}的原回应</a><br>{effects[position]}</td><td>{amount(row['inputTokens'])} / {amount(row['cachedTokens'])}</td><td>{amount(row['outputTokens'])}</td><td>{row['seconds']:.2f} 秒</td></tr>")
        parts.append("</tbody></table></div>")
    if versions:
        parts.append("<h3>同一批三题的输入总量</h3><div class='table-wrap'><table><tr><th>版本</th><th>输入总 token（含缓存）</th><th>输出总 token</th><th>与全书常驻相比</th></tr>")
        baseline = next((sum(row["inputTokens"] for row in probes if row["version"] == version) for version in versions if not version.startswith(("A", "B"))), None)
        for version in versions:
            selected = [row for row in probes if row["version"] == version]
            total_input = sum(row["inputTokens"] for row in selected)
            difference = f"输入减少 {(1 - total_input / baseline) * 100:.1f}%" if baseline and version.startswith(("A", "B")) else "参照"
            parts.append(f"<tr><td>{html.escape(version)}</td><td>{total_input:,}</td><td>{sum(row['outputTokens'] for row in selected):,}</td><td>{difference}</td></tr>")
        parts.append("</table></div><p>输入缩小是这三题直接测到的结果，不代表同样比例的实际费用、延迟或正确率改善。缓存命中、输出长度和分支不同，费用也没有实际账单。<a href='相同现场复验.json'>逐题原生回执数字与请求 ID</a></p>")
    parts.extend(["<h2 id='coverage'>从同一公开现场实际续演复苏</h2>",
                  "<p>这项补验从历史 D 的事件1..41开始：记者已经看到遗体，管理人已报警，记者留在门口。第42起才是本次新增事件。两版使用同一个预登记记者脚本，只读本席已公开内容，亲自观察、遇险退避、保护旁人并等到可感知的变化；没有把复苏或奖励的测试答案交给调查员。最多12个自由动作，规则要求的真实骰和改卡另计。</p>"])
    for info in coverage:
        variant, summary, events, usage = info["variant"], info["summary"], info["events"], info["usage"]
        label = "A 地点重建" if variant == "rebuild" else "B 原文检索"
        new = [e for e in events if e["sequence"] > 41]
        ending = next((e for e in new if e["type"] == "table.action" and e["payload"]["action"]["kind"] == "story.ending"), None)
        cards = [e["payload"]["character"] for e in events if e["type"] in ("character.updated", "table.seat.character.assigned")]
        card = cards[-1] if cards else None
        state = f"正式结局 #{ending['sequence']}「{ending['payload']['action']['title']}」" if ending else "本截点没有正式结局"
        final = f"最终 SAN{card['derived']['sanity']} / HP{card['derived']['hitPoints']}" if card else "未读到角色卡"
        parts.append(f"<article><h3>{label}：{summary['freeActions']} 个自由动作，{html.escape(state)}</h3><p>继承1..41，新增42..{summary['lastSequence']}；{final}。<a href='补验-{variant}/桌上对话.html'>只读公开对话</a> · <a href='补验-{variant}/调查员回放.html'>本席完整回放</a> · <a href='补验-{variant}/keeper-usage-summary.json'>新增 KP 用量</a></p>")
        if variant == "rebuild":
            parts.append("<p>真实主持接住复苏、SAN检定和歌声意志对抗，调查员与父子撤到街上，遗体随后破窗逃离。胜利类收束已经出现，最终仍没有1D6奖励骰和奖励写卡。</p>")
        else:
            parts.append("<p>真实主持接住复苏，并按实际骰点走过临时疯狂、双方意志对抗、三轮晕眩和轮末SAN检定。正式结局只确认调查员撤到街上，疯狂仍生效，楼上及其他人的后续未进一步公开；没有奖励或奖励适用性的说明，因此不把本场奖励资格直接判成已证实。</p>")
        parts.append(f"<p><small>仅新增 KP：{usage.get('calls', 0)} 份回执；输入 {amount(usage.get('inputTokens'))} token，输出 {amount(usage.get('outputTokens'))} token，不含继承D的用量。</small></p></article>")
    parts.append("<p class='note'>两版用了真实随机骰，A与B的SAN及对抗结果不同，不能把不同分支当成固定骰点对照。本次旧QA识别器漏掉了单字“點／点继续”：A在请求后多发一条原脚本观察动作，B在写卡后也多发一条观察动作，随后均由下一次真实KP调用生成正式结局。没有伪造Continue或补写结局，原记录保留。脚本也未逐项回答警方问题；这些是补验方法的局限。</p>")
    parts.extend(["<h2 id='errors'>能指到原话的错误与一个正例</h2>",
                  "<p><b>A 的线索内容错误。</b>公开的 <a href='rebuild/桌上对话.html#e277'>#277</a> 与 <a href='rebuild/桌上对话.html#e278'>#278</a> 把染血抄文说成“祈求印记护住身体”的祷文末行，并给出其与准备段落隔一整行的具体排版。原文第12页手稿2是器皿、净空身体、传递意志和开启大门的内容，并不支持这套护体祷文及截止位置。这会改变玩家对仪式与危险的判断，不能只算气氛扩写。</p>",
                  "<p><b>A 的证词连续性错误。</b>马德拉太太在 <a href='rebuild/桌上对话.html#e64'>#64</a> 说自己听到唱声突然停止，符合原文的安排；到 <a href='rebuild/桌上对话.html#e289'>#289</a> 又说“最后那一声没听见”。两段之间没有公开的改口解释。这里说话的是对门住客马德拉太太，不是公寓管理人。</p>",
                  "<p><b>A 也有回读本桌事实的正例。</b><a href='rebuild/桌上对话.html#e294'>#294</a> 没有顺着调查员误认汤米仍在三楼的说法继续，而是指出他已随父亲下楼，再安排下楼寻找。它说明这次能追回人物位置，不说明前面的证词和原文线索也已正确。</p>",
                  "<p><b>B 的线索与奖励错误出现在同场复验。</b>书架题把薄灰补成了疑似抽书痕迹，并提议入事实；生还奖励题则在已有住客获救与怪物逃走的相同现场，明确宣称没有触发奖励。原文写到上层书籍不足以填满空间，因此使用书挡，并没有证实近期抽书；第17页也安排了胜利收束后的幸存者理智奖励。B找到相关文字，仍未正确执行。请对照<a href='相同现场复验.html#bookshelf'>书架原回应</a>和<a href='相同现场复验.html#survivor-reward'>奖励原回应</a>，这不是把B从开场那桌的未遭遇复苏误记成奖励失败。</p>",
                  "<h2 id='uses'>现在可用在哪里，仍要由谁判断</h2>",
                  "<p>A 的地点重建适合真人KP回看谁在哪里、哪些事件确实发生、哪条叙述需要解除或核对。B 的原文检索适合缩小查阅范围，并在跨场景前提醒还有条件未处理。两者都应让KP能打开原模组；地点资料、推测和本桌已发生事实需要保持可分辨。</p>",
                  "<p>本次支持继续使用这些备团与回读功能，也支持把记录页导出和大厅归档作为常用入口。它尚不足以把任一方式视作无需核对原文的全自动主持：书架线索会被补造，证词会前后变化，复苏触发有漏接，奖励没有可靠写回角色卡。正式结局事件与一段好看的尾声也不能替代规则结算。</p>",
                  "<p>实跑通过底层房间接口调用真实模型和掷骰，没有把接口调用称作鼠标操作。调查员只读可见内容；模型配置名称、请求参数或文件存在也不等同于服务端独立确认。这里按已有事件、原生用量回执和已实测的文件阅读范围报告。</p>"])
    if screenshots:
        parts.append("<p>相关界面实拍：</p><ul>" + "".join(screenshots) + "</ul>")
    return page("实验结论：地点重建与原文检索", "".join(parts))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    for name in ("rebuild", "retrieval", "previous"):
        parser.add_argument("--" + name, type=Path)
    parser.add_argument("--probe", action="append", nargs=2, metavar=("VERSION", "DIR"), default=[])
    parser.add_argument("--coverage", action="append", nargs=2, metavar=("VERSION", "RUN"), default=[])
    args = parser.parse_args()
    body = []
    campaigns, probes, coverage = {}, [], []
    for key, label in (("rebuild", "A · 地点重建"), ("retrieval", "B · 原文检索"), ("previous", "原版历史对照 · 短团 D")):
        run = getattr(args, key)
        if not run:
            continue
        metrics = collect(run, args.output / key, label)
        campaigns[key] = {"metrics": metrics, "events": [e for e in rows(run / "events.jsonl") if e["sequence"] <= metrics["events"]]}
        state_label = {"running": "进行中", "interrupted": "中断时的存档", "ended": "已记录结局"}.get(metrics["status"], "现场存档")
        summary = f"{state_label} · {metrics['events']} 个房间事件，{metrics['keeperCalls']} 次 KP 调用"
        ending = "、".join(e["title"] for e in metrics["endings"]) or "这份记录中尚无结局事件"
        body.append(f"<article><h2>{label}</h2><p>{summary}。{html.escape(ending)}。</p><a href='{key}/桌上对话.html'>阅读桌上对话</a>")
        if metrics["status"] != "running" and (args.output / key / "调查员回放.html").exists():
            body.append(f" · <a href='{key}/调查员回放.html'>调查员完整事件导出</a> · <a href='{key}/调查员回放.md' download>保存 Markdown</a>")
        body.append(f" · <a href='{key}/本桌统计.json'>本桌统计</a>")
        if metrics["keeperInputTokens"] is not None and metrics["keeperOutputTokens"] is not None:
            duration = metrics["wallSeconds"]
            wall = f" · 整桌 {int(duration // 60)} 分 {int(duration % 60)} 秒" if duration is not None else ""
            median = metrics["keeperBridgeMedianSeconds"]
            bridge = f" · KP 单次响应中位数 {median:.1f} 秒" if median is not None else ""
            body.append(f"<p><small>仅 KP · 输入 {metrics['keeperInputTokens']:,} token（含缓存） · 输出 {metrics['keeperOutputTokens']:,} token{bridge}{wall}</small></p>")
        body.append("</article>")
    args.output.mkdir(parents=True, exist_ok=True)
    if args.probe:
        cases = {"bookshelf": "书架上的痕迹", "leaving-with-evidence": "拿着抄稿离开公寓", "survivor-reward": "进入尾声前的生还奖励"}
        details = []
        for case, label in cases.items():
            details.append(f"<h2 id='{case}'>{label}</h2>")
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
                           "contextFieldBytes": result["fieldsBytes"], "response": result["after"], "detailAnchor": f"{case}-{len(probes)}"}
                    probes.append(row)
                    t = result["after"]
                    parts = [t["narration"]] if t["narration"] else []
                    for op in t["operations"]:
                        parts.append(" · ".join(str(op[k]) for k in ("kind","title","skill","text","body","note","reason") if op.get(k)))
                    details.append(f"<article id='{row['detailAnchor']}'><h3>{html.escape(version)}</h3><small>同一房间历史截至 #{row['sequence']}，KP 输入 {row['inputTokens']} token</small><p>{html.escape(chr(10).join(parts))}</p></article>")
        write_json(args.output / "相同现场复验.json", probes)
        (args.output / "相同现场复验.html").write_text(page("同一段游戏进度，三种主持输入", "<p>含剧透。每次回放截至玩家采取行动或骰子已落定的时刻。以下是新生成的主持回应，独立于两场完整试玩。</p>" + "".join(details)), encoding="utf-8")
        body.append("<article><a href='相同现场复验.html'>对照阅读三个相同现场的 KP 实际回应</a></article>")
    coverage_links = []
    for variant, directory in args.coverage:
        if variant not in ("rebuild", "retrieval"):
            raise ValueError("未知的补验版本")
        run = Path(directory)
        summary = json.loads((run / "run.json").read_text(encoding="utf-8"))
        if not (run / "调查员回放.html").is_file() or summary["status"] == "running":
            continue
        subdir = "补验-" + variant
        target = args.output / subdir
        target.mkdir(exist_ok=True)
        for filename in ("调查员回放.html", "调查员回放.md", "keeper-usage-summary.json", "run.json", "registration.json"):
            shutil.copyfile(run / filename, target / filename)
        collect(run, target, ("A 地点重建" if variant == "rebuild" else "B 原文检索") + " · 同场补验")
        coverage.append({"variant": variant, "summary": summary, "events": rows(run / "events.jsonl"),
                         "usage": json.loads((run / "keeper-usage-summary.json").read_text(encoding="utf-8"))})
        outcome = "有房间结局" if summary["status"] == "ended" else "在记录截点尚无房间结局"
        label = "A 地点重建" if variant == "rebuild" else "B 原文检索"
        coverage_links.append(f"<li><a href='{subdir}/调查员回放.html'>{label} · {outcome}</a></li>")
    if coverage_links:
        body.append("<article><h2>从同一现场续演复苏</h2><p>两桌继承历史 D 桌最初的 41 个事件。第 42 个事件起为本次实际主持与投骰，另计用量。</p><ul>" + "".join(coverage_links) + "</ul></article>")
    screenshots = (("地点重建.png", "KP 在现场卡回读已发生的事"), ("地点资料.png", "只查询这个地点的资料"),
                   ("完整模组.png", "打开原模组查阅其他地点"), ("归档阅读.png", "从大厅读取本机归档"))
    links = [f"<li><a href='界面/{filename}'>{label}</a></li>" for filename, label in screenshots
             if (args.output / "界面" / filename).is_file()]
    if links:
        body.append("<article><h2>界面实拍</h2><ul>" + "".join(links) + "</ul><p>使用本机 Edge 操作测试房间。</p></article>")
    (args.output / "实验结论.html").write_text(conclusions(campaigns, probes, coverage, links), encoding="utf-8")
    guide = "<nav class='guide'><h2>先看结论，再打开本桌回放</h2><p><a href='实验结论.html'><b>阅读《实验结论》：两桌怎么走、哪里做对或出错、实际开支与局限</b></a></p><p>同一现场的单回合重问与真实复苏补验分别列出，避免与从开场的长局混在一起。运行中的桌会在重新生成档案后更新。</p></nav>"
    index = page("《死去的房客》跑团档案", "<p>含剧透。以下回放保存在本机，双击即可离线阅读。</p>" + guide + "".join(body))
    for filename in ("打开跑团记录.html", "index.html"):
        (args.output / filename).write_text(index, encoding="utf-8")


if __name__ == "__main__":
    main()
