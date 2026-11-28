"""Two linked KP responses, with one fixed test dice event for all conditions."""
from concurrent.futures import ThreadPoolExecutor
import json
from run import ARMS, HERE, run, table_context


def simulate(arm):
    first, second = json.loads((HERE / "followup.json").read_text(encoding="utf-8-sig"))["turns"]
    out = HERE / "continuation"
    opened = run((first, arm, 1), destination=out)
    if "turn" not in opened:
        return
    # This is a provider replay. Preserve all text/decisions from the actual
    # first reply, including bad ones. The settled roll is a controlled fixture.
    state = {**second, "state": first["state"] + "\n" + second["stateAppend"]}
    ctx = table_context(state)
    first_event = table_context(first)["recentPublicEvents"][0]
    final_event = ctx["recentPublicEvents"][0]
    final_event["sequence"] = 3
    ctx["recentPublicEvents"] = [
        first_event,
        {"eventId": "fixture-F01-answer", "sequence": 2, "type": "chat.message",
         "sender": {"displayName": "守秘人", "gameRole": "keeper"},
         "payload": {"message": json.dumps(opened["turn"], ensure_ascii=False), "format": "plain"}},
        final_event,
        {"eventId": second["settledRoll"]["eventId"], "sequence": 4, "type": "dice.result",
         "sender": {"displayName": "温岚", "gameRole": "investigator"},
         "payload": {"total": second["settledRoll"]["result"], "target": 55, "reason": "机械维修（孤注一掷）"}},
    ]
    ctx["world"]["lastSequence"] = 4
    ctx["trigger"]["eventId"] = ctx["trigger"]["id"] = second["settledRoll"]["eventId"]
    run((state, arm, 1), snapshot=ctx, destination=out)


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(simulate, ARMS))
