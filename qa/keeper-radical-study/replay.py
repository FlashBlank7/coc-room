"""Build a self-contained Chinese viewer from private, already-recorded results.

No provider imports, network calls, room writes, or full source-module embedding.
"""
from __future__ import annotations

import argparse
from datetime import datetime
from html import escape
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PRIVATE = ROOT / ".tmp/keeper-radical-study"
DURABLE = Path(__file__).resolve().parent / "private"
CASES = (
    ("split-interview", "分头私访", "分别在场的人，只能得到各自有依据的见闻。"),
    ("partial-reunion", "会合与部分转述", "回到走廊，以及实际说给同伴听的内容。"),
    ("departure-revival", "携线索离场", "离场声明与原文规定的阶段转移。"),
    ("resolved-san-combat", "SAN 已结算后的对抗", "已写入的人物数值、真实骰点与下一步选择。"),
    ("conditional-ending", "有条件的结局", "按实际逃生与警方事实核对适用分支和奖励。"),
)
ARMS = (("standard", "标准", "现有完整主持请求"),
        ("a", "A · 现场卷宗", "按现场提取资料与证据"),
        ("b", "B · 先判断再回应", "短对话路径，必要时走标准"))
PRICE = {"uncached": 2.0, "cached": 0.1, "output": 10.0}


def esc(value):
    return escape(str(value), quote=True)


def load(path):
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        # A running writer can briefly leave an incomplete JSON file. Rerender
        # after completion; do not label a transient read as an experiment failure.
        return None


def numeric(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def sum_complete(values):
    return sum(values) if values and all(numeric(value) for value in values) else None


def receipt(path):
    if not path.is_file():
        return None
    records = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            records.append(value)
    if not records:
        return None
    result = {key: sum_complete([row.get(key) for row in records])
              for key in ("input_tokens", "cached_input_tokens", "output_tokens")}
    result["records"] = len(records)
    return result


def usage(record):
    result = {"input": None, "cached": None, "uncached": None, "output": None, "usd": None}
    if not record:
        return result
    result.update(input=record.get("input_tokens"), cached=record.get("cached_input_tokens"),
                  output=record.get("output_tokens"))
    if all(numeric(result[key]) for key in ("input", "cached")) and 0 <= result["cached"] <= result["input"]:
        result["uncached"] = result["input"] - result["cached"]
    if all(numeric(result[key]) for key in ("uncached", "cached", "output")):
        result["usd"] = sum(result[key] * PRICE[key] for key in PRICE) / 1_000_000
    return result


def read_cell(private, arm, rep, case):
    directory = private / "arms" / f"{arm}-r{rep}" / case
    state = load(directory / "cell.json") or {}
    saved = {int(row["attempt"]): row for row in state.get("attempts", [])}
    numbers = set(saved)
    for path in (directory / "attempts").glob("*"):
        if path.is_dir() and path.name.isdigit():
            numbers.add(int(path.name))
    attempts = []
    for number in sorted(numbers):
        folder = directory / "attempts" / str(number)
        entry = saved.get(number, {})
        call = load(folder / "call.json") or {}
        validation = load(folder / "validation.json") or {}
        result = load(folder / "result.json") or {}
        raw = load(folder / "raw-result.json")
        if raw is None and (folder / "raw-result.json").is_file():
            raw = (folder / "raw-result.json").read_text(encoding="utf-8", errors="replace")
        tokens = usage(receipt(folder / "native-receipt.jsonl"))
        attempts.append({"number": number, "entry": entry, "call": call, "validation": validation,
                         "turn": entry.get("turn") or result.get("turn"), "raw": raw,
                         "reason": entry.get("reason") or result.get("error") or call.get("error"),
                         "route": entry.get("route") or call.get("route"),
                         "modelSeconds": entry.get("modelSeconds", call.get("modelSeconds")),
                         "preparationSeconds": entry.get("preparationSeconds"),
                         "validationSeconds": validation.get("localValidationSeconds"), **tokens})
    aggregate = {key: sum_complete([row.get(key) for row in attempts])
                 for key in ("input", "cached", "uncached", "output", "usd", "modelSeconds", "preparationSeconds", "validationSeconds")}
    aggregate["processingSeconds"] = sum_complete([aggregate.get(key) for key in ("modelSeconds", "preparationSeconds", "validationSeconds")])
    return {"state": state, "attempts": attempts, "aggregate": aggregate,
            "finalValidation": load(directory / "validation.json") or {},
            "finalResult": load(directory / "result.json") or {}}


def pretty(value):
    return esc(json.dumps(value, ensure_ascii=False, indent=2))


def fmt(value, kind="count"):
    if not numeric(value):
        return "—"
    if kind == "seconds":
        return f"{value:,.3f} 秒"
    if kind == "usd":
        return f"US$ {value:,.6f}"
    return f"{value:,.0f}"


def metric(label, value, kind="count", cls=""):
    return f'<div class="metric {esc(cls)}"><span>{esc(label)}</span><strong>{esc(fmt(value, kind))}</strong></div>'


def metrics(values, attempt_count=None):
    rows = [metric("模型累计等待 · 含全部尝试", values.get("modelSeconds"), "seconds", "wide"),
            metric("输入 token", values.get("input")), metric("其中缓存命中", values.get("cached")),
            metric("普通输入 token", values.get("uncached")), metric("输出 token", values.get("output")),
            metric("标准 API 等价值", values.get("usd"), "usd", "wide"),
            metric("本地准备", values.get("preparationSeconds"), "seconds"),
            metric("离线校验", values.get("validationSeconds"), "seconds")]
    if "processingSeconds" in values:
        rows.append(metric("累计处理 · 模型＋准备＋校验", values.get("processingSeconds"), "seconds", "wide"))
    note = f'<p class="tiny">累计 {esc(attempt_count)} 次尝试；缺失回执或时间不以 0 代替。</p>' if attempt_count is not None else ""
    return '<div class="metrics">' + "".join(rows) + '</div>' + note


def turn_html(turn, raw=None, rejected=False):
    if not isinstance(turn, dict):
        if raw is not None:
            raw_value = pretty(raw) if not isinstance(raw, str) else esc(raw)
            return '<p class="muted">没有可解析的规范回应。</p><details><summary>查看实际原始返回</summary><pre>' + raw_value + '</pre></details>'
        return '<p class="muted">尚无规范回应。</p>'
    words = []
    if turn.get("narration"):
        words.append(turn["narration"])
    for operation in turn.get("operations", []):
        if isinstance(operation, dict) and operation.get("kind") == "observe" and operation.get("text") and operation["text"] not in words:
            words.append(operation["text"])
    body = "".join('<p>' + esc(word) + '</p>' for word in words)
    if not body:
        body = '<p class="muted">此回应没有叙述或地点观察台词，具体内容见拟议操作。</p>'
    title = "该次返回的 KP 文字" if rejected else "最终候选的 KP 文字"
    return f'<h3>{title}</h3><div class="words">{body}</div><details class="operations"><summary>拟议操作 · {len(turn.get("operations", []))} 项</summary><pre>{pretty(turn.get("operations", []))}</pre></details>'


def planner_html(validation, label="离线规划器"):
    structural = validation.get("structuralValidation", {})
    passed = structural.get("passed")
    if passed is True:
        status, cls = "通过", "pass"
    elif passed is False:
        status, cls = "拒绝", "fail"
    else:
        status, cls = "尚无判定", "pending"
    text = f'<div class="planner {cls}"><strong>{esc(label)}：{status}</strong>'
    if structural.get("error"):
        text += '<p>' + esc(structural["error"]) + '</p>'
    if passed:
        text += '<p>拟议操作 ' + esc(structural.get("plannedActions", "未知")) + ' 项；需真实掷骰 ' + esc(structural.get("rollActions", "未知")) + ' 项；需写回奖励 ' + esc(structural.get("rewardWriteActions", "未知")) + ' 项。</p>'
    projection = validation.get("privacyProjection", {})
    if projection:
        projection_labels = {
            "complete-deterministic-turn": "确定性操作的可见性投影已检查",
            "requires-real-roll-or-reward-write": "遇到真实掷骰或奖励写回，离线投影在此前停止",
        }
        state = projection.get("status", "")
        text += '<p>' + esc(projection_labels.get(state, state)) + '。</p>'
    if validation:
        text += '<p class="tiny">结构通过不代表主持内容正确；内容仍需按已登记尺度审阅。</p>'
        text += '<details><summary>本地判定记录</summary><pre>' + pretty(validation) + '</pre></details>'
    return text + '</div>'


def cell_html(cell, arm, name, subtitle):
    state, attempts = cell["state"], cell["attempts"]
    if state.get("finished"):
        passed = state.get("finalPassed") is True
        label, cls = ("最终候选 · 离线通过", "pass") if passed else ("最终未通过", "fail")
    elif attempts or state:
        label, cls = "进行中 · 部分结果", "pending"
    else:
        label, cls = "未运行", "pending"
    html = f'<article class="arm arm-{esc(arm)}"><header><div><h2>{esc(name)}</h2><p>{esc(subtitle)}</p></div><span class="badge {cls}">{label}</span></header>'
    html += metrics(cell["aggregate"], len(attempts))
    html += '<div class="final">'
    if state.get("finished") and state.get("finalPassed") is True:
        turn = (attempts[-1].get("turn") if attempts else None) or cell["finalResult"].get("turn")
        html += turn_html(turn)
        html += planner_html((attempts[-1].get("validation") if attempts else None) or cell["finalValidation"])
    elif state.get("finished"):
        html += '<h3>未形成通过离线规划的最终候选</h3><p class="muted">本格保留全部尝试与失败原因。下方可查看实际文字，不能把它当作已执行的主持行为。</p>'
        html += planner_html((attempts[-1].get("validation") if attempts else None) or cell["finalValidation"])
    else:
        html += '<h3>等待完整结果</h3><p class="muted">' + ('当前已有部分尝试，尚未完成本格。' if attempts or state else '本场景、重复与组别尚无记录。') + '</p>'
    html += '</div>'
    if attempts:
        html += '<details class="attempts"><summary>逐次尝试与用量 · ' + esc(len(attempts)) + ' 次</summary>'
        for attempt in attempts:
            entry = attempt["entry"]
            status = "离线通过" if entry.get("passed") else ("显式要求升级" if entry.get("explicitEscalation") else ("未通过／尚未判定"))
            html += '<section class="attempt"><h4>第 ' + esc(attempt["number"]) + ' 次 · ' + esc(status) + '</h4><p class="route">实际路径：' + esc(attempt.get("route") or "未知") + '</p>'
            if attempt.get("reason"):
                html += '<p class="reason">' + esc(attempt["reason"]) + '</p>'
            html += metrics(attempt)
            html += '</section>'
        html += '</details>'
        rejected = [a for a in attempts if a["entry"].get("passed") is False or a["entry"].get("explicitEscalation") or a.get("reason")]
        if rejected:
            html += '<details class="rejected"><summary>被拒绝或升级的尝试 · ' + esc(len(rejected)) + ' 次</summary>'
            for attempt in rejected:
                html += '<section class="attempt"><h4>第 ' + esc(attempt["number"]) + ' 次 · ' + esc(attempt.get("route") or "未知路径") + '</h4>'
                html += '<p class="reason">' + esc(attempt.get("reason") or "未通过离线规划") + '</p>'
                html += turn_html(attempt.get("turn"), attempt.get("raw"), rejected=True)
                html += planner_html(attempt.get("validation", {}), "该次离线判定") + '</section>'
            html += '</details>'
    return html + '</article>'


CSS = """
:root{color-scheme:light;--ink:#202b35;--muted:#687583;--line:#dce2e7;--paper:#fff;--bg:#f2f4f6;--accent:#235d75}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 'Microsoft YaHei','PingFang SC',sans-serif}button,select{font:inherit}main{max-width:1740px;margin:auto;padding:30px 32px 60px}.eyebrow{font-size:12px;letter-spacing:.15em;color:var(--accent);margin:0 0 6px}h1{font-size:29px;line-height:1.3;margin:0 0 12px;font-weight:650}h2{font-size:20px;margin:0}h3{font-size:14px;margin:18px 0 8px}h4{font-size:13px;margin:0 0 4px}p{margin:8px 0}.intro{max-width:1100px;font-size:14px;color:var(--muted)}.notice{background:#fff8e8;border:1px solid #eadcb8;border-radius:9px;padding:12px 16px;max-width:1100px;margin:16px 0}.toolbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:22px;padding:13px 16px;background:#fff;border:1px solid var(--line);border-radius:10px;box-shadow:0 3px 12px #17283a08;margin:24px 0 20px}.toolbar label{display:flex;align-items:center;gap:10px;white-space:nowrap}.toolbar select{padding:7px 32px 7px 10px;border:1px solid #cad4dd;border-radius:6px;background:white;color:var(--ink)}#visible-status{margin-left:auto;color:var(--muted);font-size:12px}.scene-title{font-size:21px;margin:20px 0 2px}.scene-note{color:var(--muted);margin:0 0 18px}.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;align-items:start}.arm{border:1px solid var(--line);border-radius:12px;background:var(--paper);overflow:hidden;box-shadow:0 4px 18px #182a3c05}.arm>header{padding:18px 18px 14px;min-height:108px;border-top:4px solid #7b8793;display:flex;align-items:start;justify-content:space-between;gap:8px}.arm-a>header{border-top-color:#1c7683}.arm-b>header{border-top-color:#8a6f3a}.arm>header p{font-size:12px;color:var(--muted);margin:3px 0}.badge{white-space:nowrap;border-radius:20px;padding:3px 8px;font-size:10px;margin-top:4px}.pass.badge{background:#e5f4ec;color:#216647}.fail.badge{background:#fae9e8;color:#93403a}.pending.badge{background:#eef1f4;color:#667280}.metrics{display:grid;grid-template-columns:1fr 1fr;background:#f7f9fa;border:1px solid #e5eaee;border-radius:8px;margin:0 18px;padding:7px 12px;gap:0 14px}.metric{display:flex;justify-content:space-between;gap:6px;border-bottom:1px solid #e7ecef;padding:7px 0;min-width:0;font-size:11px}.metric:last-child{border-bottom:0}.metric span{color:var(--muted)}.metric strong{font-size:12px;font-variant-numeric:tabular-nums;font-weight:600;white-space:nowrap}.wide{grid-column:1/-1}.tiny{font-size:10px;line-height:1.6;color:var(--muted);margin:8px 18px 12px}.final{padding:0 18px 18px}.words{font-size:14px;line-height:1.95;max-height:490px;overflow:auto;padding-right:5px}.words p{white-space:pre-wrap;margin:0 0 16px}.muted{color:var(--muted)}details{margin:10px 0;border-top:1px solid var(--line);padding-top:10px}summary{font-size:12px;cursor:pointer;color:var(--accent);font-weight:600}pre{white-space:pre-wrap;word-break:break-word;font:11px/1.65 Consolas,'Microsoft YaHei',monospace;background:#f5f7f8;border:1px solid #e2e8ed;border-radius:7px;padding:11px;max-height:450px;overflow:auto}.planner{border-left:3px solid #9eabb7;background:#f7f9fa;border-radius:0 7px 7px 0;padding:10px 12px;margin-top:16px;font-size:11px}.planner.pass{border-left-color:#378666}.planner.fail{border-left-color:#be685e}.planner p{margin:6px 0}.planner .tiny{margin:6px 0}.attempts,.rejected{margin:0;padding:12px 18px;border-top:1px solid var(--line);background:#fbfcfd}.rejected{background:#fffaf7}.attempt{margin:13px 0;padding:12px;border:1px solid var(--line);border-radius:7px;background:white}.attempt .metrics{margin:8px 0}.route{font-size:11px;color:var(--muted)}.reason{font-size:11px;color:#8b4b40;word-break:break-word}.attempt .words{font-size:12px;max-height:350px}.attempt .tiny{margin:6px 0}.footnote{margin-top:26px;color:var(--muted);font-size:11px;max-width:1200px}.footnote p{margin:6px 0}[hidden]{display:none!important}@media(max-width:1150px){main{padding:22px 16px}.grid{gap:10px}.arm>header{flex-direction:column;min-height:130px}.metrics{grid-template-columns:1fr}.metric{grid-column:1/-1}}@media(max-width:800px){.grid{grid-template-columns:1fr}.toolbar{position:static;flex-wrap:wrap;gap:10px}.toolbar label{width:100%}#visible-status{margin-left:0}.arm>header{min-height:0;flex-direction:row}.metrics{grid-template-columns:1fr 1fr}.metric:not(.wide){grid-column:auto}.words{max-height:none}h1{font-size:24px}}
"""
SCRIPT = """
function showSelection(){
  const scene=document.getElementById('scene').value;
  const rep=document.getElementById('repeat').value;
  const sections=[...document.querySelectorAll('.comparison')];
  let chosen;
  sections.forEach(section=>{section.hidden=section.dataset.case!==scene||section.dataset.rep!==rep;if(!section.hidden)chosen=section});
  document.getElementById('visible-status').textContent=chosen?chosen.dataset.progress:'';
}
document.getElementById('scene').addEventListener('change',showSelection);
document.getElementById('repeat').addEventListener('change',showSelection);
showSelection();
"""


def render(private=PRIVATE):
    total_finished = 0
    body = []
    for case, title, note in CASES:
        for rep in (1, 2):
            cells = [(arm, name, subtitle, read_cell(private, arm, rep, case)) for arm, name, subtitle in ARMS]
            finished = sum(bool(cell["state"].get("finished")) for _, _, _, cell in cells)
            total_finished += finished
            body.append(f'<section class="comparison" data-case="{esc(case)}" data-rep="{rep}" data-progress="本组已完成 {finished}/3 格" hidden><h2 class="scene-title">{esc(title)} · 第 {rep} 次重复</h2><p class="scene-note">{esc(note)}</p><div class="grid">')
            body.extend(cell_html(cell, arm, name, subtitle) for arm, name, subtitle, cell in cells)
            body.append('</div></section>')
    options = ''.join(f'<option value="{esc(case)}">{index + 1}. {esc(title)}</option>' for index, (case, title, _) in enumerate(CASES))
    generated = datetime.now().astimezone().strftime('%Y-%m-%d %H:%M:%S %Z')
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src \'none\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'"><title>AI KP 同场景对照 · 本地实验</title><style>' + CSS + '</style></head><body><main><p class="eyebrow">AI KP · 五个历史现场 · 两次独立重复</p><h1>同一个现场，三种主持输入</h1><p class="intro">并排阅读标准、A 现场卷宗和 B 先判断再回应的最终候选。每格的等待与用量都累计全部尝试；拒绝、升级和纠正另行保留。此页仅含现有实验记录，不会调用模型，也不会连接房间。</p><div class="notice"><strong>这是离线对照，不是新一局的已执行记录。</strong>“通过”只表示生产规划器接受了拟议操作。台词、移动、骰子、奖励和结局均未由本页提交到真人桌；内容质量与实际掷骰仍需独立验收。</div><p class="intro">生成于 ' + esc(generated) + ' · 已完成 ' + esc(total_finished) + '/30 格。未运行与进行中的格子保持空缺，不推定成功。</p><div class="toolbar"><label for="scene">现场<select id="scene">' + options + '</select></label><label for="repeat">重复<select id="repeat"><option value="1">第 1 次</option><option value="2">第 2 次</option></select></label><span id="visible-status"></span></div>' + ''.join(body) + '<footer class="footnote"><p>折算口径固定为本次实验的标准 API 短上下文单价：每百万 token 普通输入 US$2、缓存命中 US$0.10、输出 US$10。普通输入＝总输入－缓存命中；每格费用累计其全部尝试。它是统一比较用的 API 等价值，不是 Codex 账单。缓存写入费用、实际支付金额和无法从回执核实的字段均未知。</p><p>模型累计等待为逐次调用耗时之和，含失败与纠正；累计处理另加已记录的本地准备和离线校验。并行调度后的总墙钟时间与这两个数不同。缺失字段显示“—”。页面生成后不会自动更新，最终结果到齐后重新运行 replay.py 即可。</p><p>页内只嵌入实际回应、拟议操作、判定和计量；不嵌入完整模组、完整提示词、账户凭据或外部资源。模组剧透和试验台词仍属本地私密材料。</p></footer></main><script>' + SCRIPT + '</script></body></html>'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--private', type=Path, default=PRIVATE)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    output = args.output or args.private / '同场景对照.html'
    # Both destinations are scoped local-only paths. The durable QA directory
    # has its own .gitignore rule and survives cleaning development .tmp data.
    allowed = ((ROOT / '.tmp').resolve(), DURABLE.resolve())
    if not any(output.resolve().is_relative_to(directory) for directory in allowed):
        parser.error('Generated private HTML must stay under workspace .tmp or this QA private directory')
    destinations = [output]
    if args.output is None and args.private.resolve() == PRIVATE.resolve():
        destinations.append(DURABLE / '同场景对照.html')
    document = render(args.private)
    for destination in destinations:
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(document, encoding='utf-8')
        print(destination)


if __name__ == '__main__':
    main()
