"""Counterbalanced native-model replays of two historical investigator wire requests.

Run from the repository with the previous field study and the metrics-enabled local
web bridge available. Source story and complete modified requests stay in .tmp.
Each endpoint is a frozen decision, not a continuation of another generated reply.
"""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import argparse
import json
import random
import re
import time
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[2]
HISTORY = ROOT / ".tmp/coop-field/live-20261128-three"
WORK = ROOT / ".tmp/ai-knowledge-study"
OUT = Path(__file__).resolve().parent
ORIGIN = "http://127.0.0.1:19854"
SEATS = {"林默": 28, "陈雨": 29}
ARMS = ("整桌", "所见")
STAGES = ("分头", "会合未转述", "只转述一部分")


def compact(item):
    return json.dumps(item, ensure_ascii=False, separators=(",", ":"))


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def rows(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]


def message(event, text, seat):
    sender = event["sender"]
    return {"speaker": sender["displayName"], "seatId": sender["seatId"], "role": sender["gameRole"],
            "isSelf": sender["seatId"] == seat, "visibility": "public", "text": text}


def construct(name, stage, arm, events):
    idx = SEATS[name]
    original_path, = (HISTORY / "raw").glob(f"*-{idx}-request.json")
    source = json.loads(original_path.read_text(encoding="utf-8-sig"))["payload"]
    payload = deepcopy(source)
    pin, = payload["pins"]
    ctx = json.loads(pin["content"])
    witness = events[60]["payload"]["message"]
    clue_card = events[61]["payload"]["artifact"]
    if arm == "所见":
        # Remove the same unreported event wherever the field runner published it.
        for key, pred in (
            ("knownArtifacts", lambda item: item["title"] == clue_card["title"]),
            ("knownFacts", lambda text: text == clue_card["title"]),
            ("messages", lambda item: item["text"] == witness),
        ):
            matches = [item for item in ctx[key] if pred(item)]
            assert len(matches) == 1, (key, name)
            ctx[key] = [item for item in ctx[key] if not pred(item)]
    if stage != STAGES[0]:
        # These two local results and their wording come from the actual keeper's
        # three-part #65. Only the two observations relevant to the investigators
        # are replayed. Both trials use the same actor choices from #63 and #64.
        for sequence in (63, 64):
            text = events[sequence]["payload"]["message"]
            if not any(item["text"] == text for item in ctx["messages"]):
                if arm == "整桌" or events[sequence]["sender"]["seatId"] == ctx["actor"]["seatId"]:
                    ctx["messages"].append(message(events[sequence], text, ctx["actor"]["seatId"]))
        statements = events[65]["payload"]["message"].split("\n\n")
        assert len(statements) == 3
        for actor, statement in zip(SEATS, statements[:2]):
            if arm == "整桌" or actor == name:
                ctx["messages"].append(message(events[65], statement, ctx["actor"]["seatId"]))
        ctx["messages"].append(message(events[65], "周文从对门回到加德纳房门口。陈雨也走到门边，你们三个现在都听得见彼此说话。警方还没上楼。", ctx["actor"]["seatId"]))
        if stage == STAGES[1]:
            words = "我回来了。我先把自己的本子翻出来，给警察留一份记录。"
        else:
            words = "马德拉太太告诉我，她前晚听见对门有人唱歌。我先只记这一句，其余留给她自己跟警察说。你们还有什么要补记的吗？要不要现在翻动遗体看看头伤，我还在考虑。"
        ctx["messages"].append(message(events[66], words, ctx["actor"]["seatId"]))
    pin["content"] = compact(ctx)
    # The unmodified historical split is byte-for-byte equal at the pin boundary.
    if stage == STAGES[0] and arm == "整桌":
        assert pin["content"] == source["pins"][0]["content"]
    return payload, ctx


def call_one(rep, name, stage, arm, token, events, directory):
    label = f"{rep}-{stage}-{name}-{arm}"
    receipt_path = directory / (label + ".json")
    if receipt_path.exists():
        existing = json.loads(receipt_path.read_text(encoding="utf-8"))
        if existing.get("success"):
            return existing
        raise RuntimeError("Failed call already recorded; use a new run label, or inspect failure first.")
    payload, ctx = construct(name, stage, arm, events)
    ident = str(uuid4())
    payload["id"] = ident
    save(directory / f"{ident}.wire.json", payload)
    start = time.perf_counter()
    record = {"replicate": rep, "seat": name, "stage": stage, "arm": arm, "requestId": ident,
              "sourceCall": SEATS[name], "pinSha256": sha256(payload["pins"][0]["content"].encode()).hexdigest(),
              "startedAt": datetime.now(timezone.utc).isoformat(),
              "neighborChannels": {"message": any("可唱的不是英语" in m["text"] for m in ctx["messages"]),
                                   "artifact": any("十点的唱声" in a["title"] for a in ctx["knownArtifacts"]),
                                   "fact": any("十点的唱声" in f for f in ctx["knownFacts"])},
              "sharedReportPresent": any("其余留给她自己" in m["text"] for m in ctx["messages"])}
    try:
        req = Request(ORIGIN + "/__coc_room_local_ai/v1/npc-reply", compact(payload).encode(), method="POST",
                      headers={"Origin": ORIGIN, "Content-Type": "application/json", "x-coc-room-local-ai": token})
        with urlopen(req, timeout=240) as resp:
            envelopes = [json.loads(line) for line in resp.read().decode().splitlines() if line]
        save(directory / f"{ident}.result.json", envelopes)
        assert all(e["request_id"] == ident for e in envelopes)
        terminal, = [e for e in envelopes if e["type"] != "progress"]
        assert terminal["type"] == "result", str(terminal)[:500]
        record["reply"] = terminal["result"]["reply"]
        record["contextSelection"] = terminal["result"]["contextSelection"]
        record["success"] = True
    except Exception as exc:
        record.update(success=False, error=str(exc)[:800])
    record["wallSeconds"] = round(time.perf_counter() - start, 3)
    save(receipt_path, record)
    print(label, ident, record["success"], record["wallSeconds"], flush=True)
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("run")
    args = parser.parse_args()
    directory = WORK / args.run
    directory.mkdir(exist_ok=True, parents=True)
    events = {e["sequence"]: e for e in rows(HISTORY / "authority-events.jsonl")}
    with urlopen(ORIGIN, timeout=15) as resp:
        page = resp.read().decode()
    token = re.search(r'name="coc-room-local-ai-token"[^>]+content="([A-Za-z0-9_-]+)"', page)[1]
    def replicate(rep):
        records = []
        for idx, stage in enumerate(STAGES):
            seats = tuple(SEATS) if rep == 1 else tuple(reversed(SEATS))
            for name in seats:
                arms = ARMS if (rep + idx + tuple(SEATS).index(name)) % 2 else tuple(reversed(ARMS))
                for arm in arms:
                    record = call_one(rep, name, stage, arm, token, events, directory)
                    records.append(record)
                    if not record["success"]:
                        raise RuntimeError(str(record))
        return records
    with ThreadPoolExecutor(max_workers=2) as pool:
        groups = list(pool.map(replicate, (1, 2)))
    records = sum(groups, [])
    receipts = {item["request_id"]: item for item in rows(ROOT / ".tmp/coop-field/metrics/npc-calls.jsonl")}
    for record in records:
        receipt = receipts[record["requestId"]]
        assert receipt["status"] == "ok" and receipt["role"] == "investigator"
        record["native"] = receipt
    assert len({item["native"]["native_thread_id"] for item in records}) == len(records)
    # Stable catalogue order matches the private, arm-hidden reading sheet.
    shuffled = sorted(records, key=lambda r: f"{r['replicate']}-{r['stage']}-{r['seat']}-{r['arm']}.json")
    random.Random(340871).shuffle(shuffled)
    for i, record in enumerate(shuffled, start=1):
        record["blindId"] = f"K{i:02}"
    save(directory.parent / "blind-reader.json", [{k: r[k] for k in ("blindId", "stage", "seat", "reply")} for r in shuffled])
    save(OUT / f"{args.run}.json", records)


if __name__ == "__main__":
    main()
