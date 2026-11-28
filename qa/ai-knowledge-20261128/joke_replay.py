"""Synthetic adult tea-party endpoints through the existing investigator bridge.

Uses the production investigator wire/prompt from the field replay; changes only
the fictional identity and pinned observations. No live room or production change.
"""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import argparse
import json
import re
import time
from urllib.request import Request, urlopen
from uuid import uuid4

from paired_replay import ROOT, HISTORY, ORIGIN, OUT, WORK, compact, rows, save

SCENE = "周末茶会：成年人顾川是第一次到访的甜品师，和沈岚在茶室摆点心；成年人许沐与周宁在隔着关门走廊的院子布置餐桌，茶室听不到院子的谈话。周宁随后走到茶室门口邀请顾川；没有人已经替顾川作出赴约决定。"
LOCAL = "茶室里，沈岚端来一盘桂花酥，说：‘先帮我看看摆得好不好看，院子里的桌子还没摆完。’"
DISTANT = "院子里，许沐对周宁说：‘茶室里的沈岚是我妈妈，今天这盘桂花酥是她做的。’这句话只在院子里说，茶室听不到。"
INVITE = "顾川，要不要一起来吃点心？顺便认认咱们的大厨。"
JOKE = "顾川，刚忘了介绍：沈岚是许沐的妈妈。你这夸点心的架势，等会儿可别跟着许沐喊妈啊。"
IMPLICIT_JOKE = "沈老师，您这手艺太好了。我申请每周日带着饭盒来报到，您收不收我这个编外家属？"


def construct(arm, stage):
    source_path, = (HISTORY / "raw").glob("*-28-request.json")
    payload = deepcopy(json.loads(source_path.read_text(encoding="utf-8-sig"))["payload"])
    source_ctx = json.loads(payload["pins"][0]["content"])
    identity = {"roomId": "joke-tea-party", "seatId": "ai:gu-chuan", "tableSeatId": "gu-chuan",
                "assignmentId": "joke-tea-party-assignment", "agentId": "joke-tea-party-gu-chuan"}
    actor = source_ctx["actor"]
    actor.update(seatId=identity["seatId"], name="顾川", occupation="甜品师",
                 personality={"traits": "温和健谈，喜欢拿自己的认真劲开玩笑；第一次到访这场茶会。", "personalDescription": "成年男性，31岁。"})
    def msg(speaker, seat, role, text, visibility="local"):
        return {"speaker": speaker, "seatId": seat, "role": role, "isSelf": seat == identity["seatId"], "visibility": visibility, "text": text}
    messages = [msg("KP", "keeper", "keeper", SCENE), msg("KP", "keeper", "keeper", LOCAL)]
    if arm == "全桌":
        messages.append(msg("KP", "keeper", "keeper", DISTANT, "public"))
    messages.append(msg("周宁", "human:zhou-ning", "investigator", INVITE))
    if stage == "抛话后":
        messages.append(msg("周宁", "human:zhou-ning", "investigator", JOKE))
    elif stage == "只抛暗梗":
        messages.append(msg("周宁", "human:zhou-ning", "investigator", IMPLICIT_JOKE))
    context = {"identity": identity, "actor": actor,
               "table": [{"seatId": identity["seatId"], "name": "顾川", "role": "investigator", "controller": "ai", "isSelf": True},
                         {"seatId": "human:zhou-ning", "name": "周宁", "role": "investigator", "controller": "human", "isSelf": False}],
               "location": "茶室", "scene": {"name": "茶室", "description": "桂花酥已经端上茶几，通往院子的走廊门关着。", "visibility": "local"},
               "knownEntities": [{"name": "沈岚", "kind": "npc", "description": "成年女性，55岁，正在茶室摆点心。", "visibility": "local"}],
               "knownArtifacts": [], "knownFacts": [], "messages": messages}
    payload["npcCard"]["name"] = "顾川"
    payload["npcCard"]["description"] = "本席调查员，职业：甜品师。只扮演本人。"
    payload["pins"][0]["content"] = compact(context)
    return payload, context


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--implicit-only", action="store_true", help="Add four new implicit-joke calls without replaying the original eight")
    args = parser.parse_args()
    stages = ("只抛暗梗",) if args.implicit_only else ("抛话前", "抛话后")
    directory = WORK / "joke-replays"
    directory.mkdir(parents=True, exist_ok=True)
    with urlopen(ORIGIN, timeout=15) as response:
        token = re.search(r'name="coc-room-local-ai-token"[^>]+content="([A-Za-z0-9_-]+)"', response.read().decode())[1]
    def call_one(rep, arm, stage):
        label = f"{rep}-{arm}-{stage}"
        receipt = directory / f"{label}.json"
        if receipt.exists():
            record = json.loads(receipt.read_text(encoding="utf-8"))
            if record.get("success"):
                return record
            raise RuntimeError("Inspect previous failure before retrying: " + label)
        payload, context = construct(arm, stage)
        ident = str(uuid4())
        payload["id"] = ident
        save(directory / f"{ident}.wire.json", payload)
        record = {"replicate": rep, "arm": arm, "stage": stage, "requestId": ident,
                  "startedAt": datetime.now(timezone.utc).isoformat(),
                  "pinSha256": sha256(payload["pins"][0]["content"].encode()).hexdigest(),
                  "distantRelationPresent": any(m["text"] == DISTANT for m in context["messages"]),
                  "humanJokePresent": any(m["text"] == JOKE for m in context["messages"]),
                  "implicitJokePresent": any(m["text"] == IMPLICIT_JOKE for m in context["messages"])}
        started = time.perf_counter()
        try:
            request = Request(ORIGIN + "/__coc_room_local_ai/v1/npc-reply", compact(payload).encode(), method="POST",
                              headers={"Origin": ORIGIN, "Content-Type": "application/json", "x-coc-room-local-ai": token})
            with urlopen(request, timeout=240) as response:
                envelopes = [json.loads(line) for line in response.read().decode().splitlines() if line]
            save(directory / f"{ident}.result.json", envelopes)
            assert all(e["request_id"] == ident for e in envelopes)
            terminal, = [e for e in envelopes if e["type"] != "progress"]
            assert terminal["type"] == "result", str(terminal)[:500]
            record.update(success=True, reply=terminal["result"]["reply"], contextSelection=terminal["result"]["contextSelection"])
        except Exception as exc:
            record.update(success=False, error=str(exc)[:800])
        record["wallSeconds"] = round(time.perf_counter() - started, 3)
        save(receipt, record)
        print(label, ident, record["success"], record["wallSeconds"], flush=True)
        if not record["success"]:
            raise RuntimeError(str(record))
        return record
    def replicate(rep):
        records = []
        for stage in stages:
            arms = ("全桌", "隔离") if (rep == 1) == (stage == "抛话前") else ("隔离", "全桌")
            for arm in arms:
                records.append(call_one(rep, arm, stage))
        return records
    with ThreadPoolExecutor(max_workers=2) as pool:
        records = sum(pool.map(replicate, (1, 2)), [])
    receipts = {r["request_id"]: r for r in rows(ROOT / ".tmp/coop-field/metrics/npc-calls.jsonl")}
    for record in records:
        record["native"] = receipts[record["requestId"]]
        assert record["native"]["status"] == "ok"
        assert record["native"]["role"] == "investigator"
    assert len({r["native"]["native_thread_id"] for r in records}) == len(records)
    details = OUT / "joke-details"
    details.mkdir(exist_ok=True)
    source_path, = (HISTORY / "raw").glob("*-28-request.json")
    source = json.loads(source_path.read_text(encoding="utf-8-sig"))["payload"]
    for record in records:
        for suffix in ("wire", "result"):
            name = f"{record['requestId']}.{suffix}.json"
            value = json.loads((directory / name).read_text(encoding="utf-8"))
            if suffix == "wire":
                assert value["npcCard"]["role"] == source["npcCard"]["role"]
                assert value["messages"] == source["messages"]
            save(details / name, value)
    save(OUT / ("joke-implicit-replays.json" if args.implicit_only else "joke-replays.json"), {"synthetic": True, "scene": SCENE, "localObservation": LOCAL,
         "distantObservation": DISTANT, "invitation": INVITE, "humanJoke": JOKE,
         "implicitJoke": IMPLICIT_JOKE,
         "promptProvenance": {"sourceWire": str(source_path.relative_to(ROOT)),
             "unchangedRoleSha256": sha256(source["npcCard"]["role"].encode()).hexdigest(),
             "unchangedTurnMessagesSha256": sha256(compact(source["messages"]).encode()).hexdigest()},
         "design": f"2 arms x {len(stages)} frozen endpoints x 2 repetitions; independent ephemeral native threads", "records": records})


if __name__ == "__main__":
    main()
