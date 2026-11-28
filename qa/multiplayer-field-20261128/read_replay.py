"""Build the reading edition from events actually visible to the human seat."""
import argparse
import html
import json
import sys
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"keeper-real-module-20261128"))
from read_table import describe


def render(run, out):
    events = json.loads((run/"human-visible-events.json").read_text(encoding="utf-8-sig"))
    cards = {}
    articles = []
    for e in events:
        payload=e["payload"]
        author=e["sender"]["displayName"]
        seq=e["sequence"]
        kind=e["type"]
        entry = describe(e)
        if kind=="chat.message":
            entry = author, payload["message"]
        elif kind=="dice.result":
            entry = author+" · 掷骰", entry[1]
        elif kind in ("table.seat.character.assigned","character.updated"):
            card=payload["character"]
            values={k:card["derived"].get(k) for k in ("hitPoints","sanity","luck")}
            old=cards.get(card["id"],{})
            cards[card["id"]]=values
            labels={"hitPoints":"HP","sanity":"SAN","luck":"幸运"}
            changes=[f"{labels[key]} {old[key]} → {value}" for key,value in values.items() if key in old and old[key]!=value]
            if changes:
                entry = card["name"]+" · 更新角色卡", "，".join(changes)
        if not entry:
            continue
        speaker,words=map(html.escape,entry)
        articles.append(f'<article id="e{seq}"><header><a href="#e{seq}">#{seq}</a> {speaker}</header><p>{words}</p></article>')
    doc='''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>《死去的房客》现场实录</title><style>html{color-scheme:light dark}body{max-width:48rem;margin:auto;padding:1.4rem;font:17px/1.75 system-ui,sans-serif}
h1{font-family:serif}article{border-top:1px solid #858b8c70;padding:.9rem 0}article:target{outline:2px solid #b58c43}article p{white-space:pre-wrap;margin:.3rem 0}
header{font-size:.9em;font-weight:600}header a{margin-right:.5em}</style><main><a href="index.html">三个席位及用量</a>
<h1>《死去的房客》现场实录</h1><p>从周文能看见的房间记录整理。保留每条可见发言、骰点、剧情裁定和角色卡数值变化。席位设置等技术事件可在原始回放查看。</p>'''
    (out/"现场实录.html").write_text(doc+"\n".join(articles)+"</main></html>",encoding="utf-8")
    print(f"{len(articles)} entries from {len(events)} seat-visible events")


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    render(args.run,args.out)
