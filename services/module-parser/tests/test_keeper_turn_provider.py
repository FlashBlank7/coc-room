import json
import re
import subprocess
from pathlib import Path
from subprocess import CompletedProcess

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from coc_module_parser.client import InvalidStructureError, ProviderResponseError
from coc_module_parser.keeper_turn_provider import (
    CodexKeeperTurnProvider, DeepSeekKeeperTurnProvider, GenerateKeeperTurnTask,
    ARRIVAL_RESPONSE_INSTRUCTIONS, KEEPER_TURN_INSTRUCTIONS, TABLETOP_ACTION_INSTRUCTIONS, TABLETOP_PACING_INSTRUCTIONS, KeeperTurnOutput, keeper_turn_output_schema, parse_keeper_turn_output,
)


CONTEXT = json.dumps({"module": {"sources": [{"text": "门开着，室内无人。"}]}, "world": {}, "recentPublicEvents": [], "trigger": {"id": "start", "kind": "start"}}, ensure_ascii=False)
OUTPUT = {"narration": "门开着，里面安静得听得见你的脚步。你准备怎么办？", "operations": []}


def assert_openai_strict_schema(schema):
    """Check the table providers' portable subset of Structured Outputs."""
    keywords = {
        "$defs", "$ref", "additionalProperties", "anyOf", "const", "description",
        "enum", "items", "minItems", "pattern", "properties", "required", "title", "type",
    }
    value_types = {
        "array": (list,), "boolean": (bool,), "integer": (int,), "null": (type(None),),
        "number": (int, float), "object": (dict,), "string": (str,),
    }

    def walk(node, path):
        assert isinstance(node, dict), path
        assert node.keys() <= keywords, (path, node.keys() - keywords)
        if "$ref" in node:
            assert set(node) == {"$ref"}, (path, "$ref with sibling keywords")
            prefix = "#/$defs/"
            assert node["$ref"].startswith(prefix), path
            assert node["$ref"][len(prefix):] in schema["$defs"], path
            return

        types = node.get("type", [])
        types = [types] if isinstance(types, str) else types
        assert set(types) <= value_types.keys(), path
        assert types or node.get("anyOf"), path
        if "object" in types or "properties" in node:
            assert node.get("additionalProperties") is False, path
            assert isinstance(node.get("properties"), dict), path
            required = node.get("required")
            assert isinstance(required, list) and len(required) == len(set(required)), path
            assert required == list(node["properties"]), path
        if "array" in types:
            assert "items" in node, path
        if "minItems" in node:
            assert types == ["array"] and type(node["minItems"]) is int and node["minItems"] >= 0, path
        if "pattern" in node:
            assert types == ["string"] and isinstance(node["pattern"], str), path
            re.compile(node["pattern"])
        allowed_values = tuple(value_type for kind in types for value_type in value_types[kind])
        if "enum" in node:
            assert isinstance(node["enum"], list) and node["enum"], path
            assert all(type(value) in allowed_values for value in node["enum"]), path
        if "const" in node:
            assert type(node["const"]) in allowed_values, path

        for keyword in ("properties", "$defs"):
            for name, child in node.get(keyword, {}).items():
                walk(child, f"{path}.{keyword}.{name}")
        if "items" in node:
            walk(node["items"], f"{path}.items")
        for index, branch in enumerate(node.get("anyOf", [])):
            walk(branch, f"{path}.anyOf[{index}]")

    assert schema.get("type") == "object" and "anyOf" not in schema
    walk(schema, "$")


def assert_playable_selector(schema, npc_grants):
    def resolve(node):
        return schema["$defs"][node["$ref"].split("/")[-1]] if "$ref" in node else node

    assert list(schema["properties"])[0] == schema["required"][0] == "playableResponse"
    selection = resolve(schema["properties"]["playableResponse"])
    branches = [resolve(branch)["properties"] for branch in selection["anyOf"]]
    fields = {branch["kind"]["const"]: branch for branch in branches}
    assert len(branches) == 4 and set(fields) == {"narration", "move", "observe", "operation"}
    moves = fields["move"]["moves"]
    assert moves["minItems"] >= 1
    move = resolve(moves["items"])["properties"]
    assert move["tableSeatIds"]["minItems"] == move["basis"]["minItems"] == 1
    observation = resolve(fields["observe"]["observe"])["properties"]
    for text in (fields["narration"]["narration"], move["arrivalText"], observation["text"]):
        assert re.search(text["pattern"], "arrival") and not re.search(text["pattern"], "  ")
    alternatives = resolve(fields["operation"]["operation"])["anyOf"]
    kinds = {resolve(branch)["properties"]["kind"]["const"] for branch in alternatives}
    assert "viewpoint" not in kinds and ("npcRoll" in kinds) == npc_grants
    assert {"check", "revealClue", "weaponDamage", "ending", "showScene"} <= kinds


@pytest.mark.parametrize("trigger", ["start", "event", "continue", "check", "check_resolved"])
@pytest.mark.parametrize("npc_grants", [False, True], ids=["no-npc-grants", "npc-grants"])
def test_keeper_schema_is_recursively_openai_strict(trigger, npc_grants):
    opening = trigger == "start"
    schema = keeper_turn_output_schema(allow_npc_roll=npc_grants, require_opening_scene=opening,
                                       require_playable_response=not opening)
    assert_openai_strict_schema(schema)
    assert ("openingScene" in schema["required"]) == opening
    assert ("NpcRoll" in schema["$defs"]) == npc_grants
    assert ({"$ref": "#/$defs/NpcRoll"} in schema["properties"]["operations"]["items"]["anyOf"]) == npc_grants
    assert {"type": "null"} in schema["properties"]["next"]["anyOf"]
    if opening:
        assert "playableResponse" not in schema["properties"]
    else:
        assert_playable_selector(schema, npc_grants)
    assert "addressedEvents" not in schema["properties"]
    assert schema["properties"]["narration"]["type"] == "string"
    assert "const" not in schema["properties"]["narration"]


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact"])
@pytest.mark.parametrize("candidate_source", ["world", "module"])
def test_actual_providers_require_opening_slot_and_preserve_projected_ids_and_exact_correction(
    backend, mode, candidate_source, monkeypatch,
):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    scene_id = "11111111-1111-4111-8111-111111111111"
    location_id = "v2_" + "2" * 32
    context = json.loads(CONTEXT)
    candidates = [{"id": scene_id, "name": "咖啡馆"}, {"id": location_id, "name": "宅邸"}]
    if candidate_source == "world":
        context["world"]["openingSceneCandidates"] = candidates
    else:
        context["module"]["scenes"] = [{"id": scene_id, "title": "咖啡馆"}]
        context["module"]["locations"] = [{"id": location_id, "name": "宅邸"}]
    if mode:
        context["keeperInputMode"] = mode
    camera = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}
    reason = f"开团必须包含 showScene；请使用 {scene_id}，原句与 ~99 均须保留。"
    observed = []
    reply_shape = "slot"

    def answer(schema, raw):
        prompt = json.loads(raw)
        assert "openingScene" in schema["required"]
        slot = schema["properties"]["openingScene"]
        assert slot["type"] == "object" and slot["description"]
        assert slot["properties"] == schema["$defs"]["ShowScene"]["properties"]
        assert "enum" not in slot["properties"]["sceneId"]
        assert_openai_strict_schema(schema)
        assert "openingScene" not in KeeperTurnOutput.model_fields
        menu = prompt["openingSceneCandidates"]
        assert [row["name"] for row in menu] == ["咖啡馆", "宅邸"]
        assert menu[0]["id"] == (scene_id if mode is None else "~1")
        assert list(prompt).index("openingSceneCandidates") < list(prompt).index("keeperGuides")
        assert "20" in prompt["turnRequirements"]["openingScene"]
        if "correction" in context:
            assert list(prompt)[0] == "correction"
            assert prompt["correction"]["reason"] == prompt["context"]["correction"]["reason"] == reason
        observed.append(prompt)
        opening = dict.fromkeys(slot["required"])
        opening.update(kind="showScene", sceneId=menu[0]["id"], title="委托会面", text="桌上放着钥匙。")
        if reply_shape == "slot":
            return json.dumps({"narration": "", "openingScene": opening, "operations": [camera]})
        if reply_shape == "v2":
            return json.dumps({"narration": "", "openingScene": {**opening, "sceneId": menu[1]["id"]}, "operations": []})
        if reply_shape == "name":
            return json.dumps({"narration": "", "openingScene": {**opening, "sceneId": "咖啡馆"}, "operations": []})
        if reply_shape == "flat":
            return json.dumps({"narration": "", "operations": [opening]})
            # The same substantive gate now applies to opening too. Do not
            # manufacture showScene or accept the old camera-only failure.
        return json.dumps({"narration": "", "operations": [camera, camera]})

    def runner(command, **kwargs):
        if "exec" in command:
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            Path(command[command.index("--output-last-message") + 1]).write_text(answer(schema, kwargs["input"]), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": answer(payload["text"]["format"]["schema"], payload["input"])})

    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        def run():
            task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake"))
            return generate_keeper_turn(task, deepseek_client=client, codex_runner=runner)

        result = run().model_dump(exclude_none=True)
        assert [op["kind"] for op in result["operations"]] == ["showScene"]
        assert result["operations"][0]["sceneId"] == scene_id
        assert "openingScene" not in result
        context["correction"] = {"reason": reason, "previousOutput": {"narration": "", "operations": [camera, camera]}}
        assert run().operations[0].sceneId == scene_id
        reply_shape = "v2"
        assert run().operations[0].sceneId == location_id
        reply_shape = "name"
        assert run().operations[0].sceneId == "咖啡馆"  # Desktop resolves unique titles.
        reply_shape = "flat"
        assert run().operations[0].sceneId == scene_id
        reply_shape = "missing"
        with pytest.raises(InvalidStructureError, match="missing_playable_response"):
            run()
    assert len(observed) == 6


def test_opening_slot_uses_closed_operation_validation_and_counts_toward_total():
    opening = {"kind": "showScene", "sceneId": "actual", "title": "门外", "text": "门开着。"}
    fact = {"kind": "fact", "text": "真实事实。"}
    raw = {"narration": "", "openingScene": opening, "operations": [fact] * 19}
    parsed = parse_keeper_turn_output(json.dumps(raw), require_opening_scene=True)
    assert len(parsed.operations) == 20 and parsed.operations[0].kind == "showScene"
    invalid = [
        {**raw, "operations": [fact] * 20},
        {**raw, "openingScene": None},
        {**raw, "openingScene": fact},
        {**raw, "openingScene": {**opening, "sceneId": ""}},
        {**raw, "openingScene": {**opening, "text": ""}},
        {**raw, "openingScene": {**opening, "privateSecret": "private value"}},
    ]
    for turn in invalid:
        with pytest.raises(InvalidStructureError) as caught:
            parse_keeper_turn_output(json.dumps(turn), require_opening_scene=True)
        assert "private" not in str(caught.value)
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps(raw))  # Provider slot never extends the engine wire contract.


def test_ending_is_final_and_cannot_cancel_new_pending_mechanics():
    event_id = "11111111-1111-4111-8111-111111111111"
    ending = {"kind": "ending", "causeEventId": event_id, "title": "离开", "text": "结束。"}
    reward = {"kind": "sanityReward", "ruleId": "real-rule", "characterId": "actor", "quote": "生还获得1d6。",
              "basisEventIds": [event_id], "expression": "1d6", "reason": "已有事实满足。"}
    fact = {"kind": "fact", "text": "已经离开。"}
    for operations in [
        [ending, fact], [ending, ending],
        [{"kind": "check", "characterId": "actor", "skill": "侦查", "difficulty": "regular", "reason": "搜索。"}, ending],
        [{"kind": "npcRoll", "authorizationId": "real-grant"}, ending],
        [{"kind": "weaponDamage", "requestId": "actual-hit"}, ending], [reward, ending],
    ]:
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": operations}))
    resolved = [fact, {"kind": "checkOutcome", "requestId": "resolved", "text": "已经处理。"},
                {"kind": "closeCheck", "requestId": "automatic", "outcome": "no-roll", "text": "直接完成。"},
                {**reward, "delivery": "manual"}, ending]
    assert len(parse_keeper_turn_output(json.dumps({"narration": "", "operations": resolved})).operations) == 5


@pytest.mark.parametrize("trigger,active,candidates", [
    ("continue", None, [{"id": "real", "name": "入口"}]),
    ("start", "current", [{"id": "real", "name": "入口"}]),
    ("start", None, []),
])
def test_opening_slot_does_not_apply_after_start_with_active_scene_or_without_candidates(trigger, active, candidates):
    from coc_module_parser.keeper_turn_provider import _opening_scene_candidates, _prioritize_keeper_prompt
    from coc_module_parser.keeper_skills import prepare_keeper_prompt

    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = trigger
    context["world"].update(activeSceneEntityId=active, openingSceneCandidates=candidates)
    assert _opening_scene_candidates(context) == []
    prompt, _ = prepare_keeper_prompt(context)
    prioritized = json.loads(_prioritize_keeper_prompt(prompt))
    assert "openingScene" not in prioritized.get("turnRequirements", {})
    assert "responseContract" in prioritized["turnRequirements"]
    assert "openingScene" not in keeper_turn_output_schema()["properties"]


def test_economy_routes_v2_opening_to_capable_contract_and_preserves_legacy(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider, keeper_economy

    routes = []
    monkeypatch.delenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", raising=False)
    monkeypatch.setattr(keeper_economy, "generate_economy_keeper_turn", lambda *args, **kwargs:
                        routes.append("economy") or KeeperTurnOutput.model_validate(OUTPUT))

    def compact(self, raw):
        assert self._compact is True and "openingSceneCandidates" in json.loads(raw)
        routes.append("compact")
        return KeeperTurnOutput.model_validate(OUTPUT)

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", compact)
    context = json.loads(CONTEXT)
    context["keeperInputMode"] = "economy"
    context["module"]["scenes"] = [{"id": "legacy-scene", "title": "入口"}]
    for scene_id, trigger, active in [
        ("legacy-scene", "start", None),
        ("v2_" + "a" * 32, "start", None),
        ("v2_" + "a" * 32, "continue", None),
        ("v2_" + "a" * 32, "start", "current"),
    ]:
        context["module"]["scenes"][0]["id"] = scene_id
        context["trigger"]["kind"] = trigger
        context["world"]["activeSceneEntityId"] = active
        provider.generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context)))
    # Hybrid V2 retrieval is also authoritative when IDs have another shape.
    context["trigger"]["kind"] = "start"
    context["world"]["activeSceneEntityId"] = None
    context["module"]["scenes"][0]["id"] = "legacy-shaped-v2-scene"
    context["retrieval"] = {"version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
        "selectedSceneIds": [], "catalog": [], "evidence": [], "warnings": [], "record": [], "omittedRecentEvents": 0,
        "hybridContext": {"version": 1, "blueprintKey": "a" * 32, "query": {"queryText": "开场"}}}
    provider.generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context)))
    assert routes == ["economy", "compact", "economy", "economy", "compact"]


@pytest.mark.parametrize("wrapped", [True, False])
def test_inactive_npc_roll_slot_cannot_become_an_operation(wrapped):
    camera = {"kind": "viewpoint", "location": "走廊", "tableSeatIds": [], "basis": []}
    operation = {"kind": "viewpoint", "viewpoint": {k: v for k, v in camera.items() if k != "kind"}} if wrapped else camera
    raw = {"narration": "", "operations": [{**operation, "npcRoll": {"authorizationId": ""}, "weaponDamage": None}]}
    assert parse_keeper_turn_output(json.dumps(raw)).model_dump(exclude_none=True) == {
        "narration": "", "operations": [camera]}


def test_empty_npc_roll_recovery_preserves_meaningful_content_and_active_errors():
    empty = {"kind": "npcRoll", "authorizationId": ""}
    fact = {"kind": "fact", "text": "门开着。"}
    for turn in [OUTPUT, {"narration": "", "operations": [fact]}]:
        assert parse_keeper_turn_output(json.dumps({**turn, "operations": [empty, *turn["operations"]]}),
                                        npc_roll_ids=frozenset()).model_dump(exclude_none=True) == turn
    with pytest.raises(InvalidStructureError, match=r"operations\.0\.npcRoll\.authorizationId:string_too_short"):
        parse_keeper_turn_output(json.dumps({**OUTPUT, "operations": [empty]}), npc_roll_ids=frozenset({"real-grant"}))
    for operation in [empty, {"kind": "npcRoll", "npcRoll": {"authorizationId": "  "}}]:
        with pytest.raises(InvalidStructureError, match="turn:value_error"):
            parse_keeper_turn_output(json.dumps({"narration": " ", "operations": [operation]}))
    for operation in [
        {**empty, "amount": 9},
        {**empty, "authorizationId": None},
        {**fact, "text": ""},
        {"kind": "unknown", "npcRoll": {"authorizationId": ""}},
        {"kind": "fact", "fact": {"kind": "npcRoll", "text": "x"}},
        {"kind": "fact", "fact": {"text": "x"}, "text": "ambiguous"},
        {"kind": "fact", "fact": {"text": "x", "unexpected": ""}},
    ]:
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({**OUTPUT, "operations": [operation]}))


def test_blank_optional_operation_strings_are_absent_but_required_strings_and_choices_stay_strict():
    fact_id = "11111111-1111-4111-8111-111111111111"
    reward = {"ruleId": "rule", "characterId": "actor", "quote": "条件", "basisEventIds": [fact_id], "reason": "理由"}
    operations = [
        {"kind": "observe", "location": "走廊", "text": "看见门。"},
        {"kind": "npc", "npcId": "npc", "text": "听见了。", "name": ""},
        {"kind": "check", "characterId": "actor", "skill": "侦查", "difficulty": "regular", "reason": "查门",
         "requestId": "", "weaponInstanceId": " ", "skillId": "", "failureConsequence": ""},
        {"kind": "weaponDamage", "requestId": "hit", "targetCharacterId": ""},
        {"kind": "closeCheck", "requestId": "pending", "outcome": "no-roll", "text": "开门。"},
        {"kind": "checkOutcome", "requestId": "resolved", "text": "发现异样。"},
        {"kind": "revealClue", "clueId": "clue", "title": "", "text": "线索。", "basis": "automatic", "requestId": "", "reason": "查门"},
        {"kind": "showScene", "sceneId": "scene", "title": "", "text": "门外。"},
        {"kind": "fact", "text": "门开了。"},
        {"kind": "sanityReward", **reward, "expression": "1d6"},
        {"kind": "ending", "causeEventId": fact_id, "title": "离开", "text": "结束。",
         "rewardReview": [{**reward, "status": "unknown", "outcomeConditionQuote": ""}]},
    ]
    expected = [{key: value for key, value in op.items() if not isinstance(value, str) or value.strip()} for op in operations]
    del expected[-1]["rewardReview"][0]["outcomeConditionQuote"]
    # Exercise optional-field normalization independently: pending mechanics
    # and an ending may not coexist in a real turn.
    for operation, normalized in zip(operations, expected):
        raw = {"narration": "", "operations": [{**operation, "perceivedAt": " "}]}
        assert parse_keeper_turn_output(json.dumps(raw)).model_dump(exclude_none=True)["operations"] == [normalized]
    for operation in [
        {**operations[2], "weaponInstanceId": "real-weapon"},
        {**operations[4], "requestId": ""},
        {**operations[7], "sceneId": ""},
        {**operations[-2], "delivery": ""},
        {**operations[0], "heardBy": [""], "hearingBasis": {"eventId": fact_id, "quote": " "}},
    ]:
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({**OUTPUT, "operations": [operation]}))


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact"])
@pytest.mark.parametrize("trigger", ["start", "event", "continue", "check", "check_resolved"])
def test_provider_advertises_and_accepts_only_current_npc_roll_authorizations(backend, mode, trigger, monkeypatch):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    grant = "11111111-1111-4111-8111-111111111111"
    returned_id = None
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = trigger
    if mode:
        context["keeperInputMode"] = mode

    def answer(schema, raw):
        world = json.loads(raw)["context"]["world"]
        grants = world.get("npcRollAuthorizations", [])
        assert_openai_strict_schema(schema)
        if trigger == "start":
            assert "playableResponse" not in schema["properties"]
        else:
            assert_playable_selector(schema, npc_grants=bool(grants))
        assert ("NpcRoll" in schema["$defs"]) == bool(grants)
        branches = schema["properties"]["operations"]["items"]["anyOf"]
        assert ({"$ref": "#/$defs/NpcRoll"} in branches) == bool(grants)
        selected_id = grants[0]["authorizationId"] if returned_id is None else returned_id
        roll = {"kind": "npcRoll", "authorizationId": selected_id}
        if trigger != "start" and grants:
            return json.dumps({**OUTPUT, "playableResponse": {"kind": "operation", "operation": roll, "narration": None}})
        return json.dumps({**OUTPUT, "operations": [roll]})

    def runner(command, **kwargs):
        if "exec" in command:
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            result = Path(command[command.index("--output-last-message") + 1])
            result.write_text(answer(schema, kwargs["input"]), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": answer(payload["text"]["format"]["schema"], payload["input"])})

    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        def run():
            task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake"))
            return generate_keeper_turn(task, deepseek_client=client, codex_runner=runner)

        returned_id = ""
        assert run().operations == []
        returned_id = "fabricated-grant"
        with pytest.raises(InvalidStructureError, match=r"operations\.0\.npcRoll\.authorizationId:not_authorized"):
            run()
        context["world"]["npcRollAuthorizations"] = [{"authorizationId": grant}]
        with pytest.raises(InvalidStructureError, match="not_authorized"):
            run()
        returned_id = None
        assert run().operations[0].authorizationId == grant


def test_local_keeper_operations_preserve_closed_schema_and_safe_validation_paths():
    output = {"narration": "", "operations": [
        {"kind": "viewpoint", "location": "邻居家", "tableSeatIds": ["seat-a"], "basis": [
            {"tableSeatId": "seat-a", "eventId": "11111111-1111-4111-8111-111111111111", "quote": "我走进邻居家。"}]},
        {"kind": "observe", "location": "邻居家", "text": "邻居向你解释。"},
        {"kind": "observe", "location": "走廊", "text": "你只听见模糊的低语。"},
        {"kind": "fact", "text": "门已打开。", "perceivedAt": "邻居家"},
    ]}
    parsed = parse_keeper_turn_output(json.dumps(output))
    assert parsed.operations[0].basis[0].tableSeatId == "seat-a"
    assert parsed.operations[3].perceivedAt == "邻居家"
    output["operations"][1]["SECRET_PROPERTY"] = "SECRET_CONTENT"
    with pytest.raises(InvalidStructureError) as caught:
        parse_keeper_turn_output(json.dumps(output))
    assert "operations.1.observe.field:extra_forbidden" in str(caught.value)
    assert "SECRET" not in str(caught.value)
    compact = parse_keeper_turn_output(json.dumps({"narration": "", "operations": [output["operations"][2]] * 21}))
    assert [op.model_dump(exclude_none=True) for op in compact.operations] == [output["operations"][2]]


def test_overflow_preserves_location_order_and_mechanics_and_counts_only_successful_recovery(tmp_path):
    from coc_module_parser.keeper_turn_provider import _KeeperMeasurement

    def observe(place, text):
        return {"kind": "observe", "location": place, "text": text}

    west = [observe("走廊", f"调查看到第{i}条刻痕") for i in range(12)]
    east = [observe("邻居家", f"屋内听到第{i}声") for i in range(5)]
    check = {"kind": "check", "characterId": "human", "skill": "侦查", "difficulty": "regular", "reason": "听门后的声音"}
    raw = [*west, *east, west[0], observe("走廊", "离开前的最后一句"), check, west[0], east[0], check]
    measurement = _KeeperMeasurement(str(tmp_path), GenerateKeeperTurnTask(context=CONTEXT), "compacted")
    result = parse_keeper_turn_output(json.dumps({"narration": "灯熄了", "operations": raw}), measurement)
    assert result.narration == "灯熄了"
    assert [op.model_dump(exclude_none=True) for op in result.operations] == [
        observe("走廊", "\n\n".join(op["text"] for op in west)),
        observe("邻居家", "\n\n".join(op["text"] for op in east)),
        observe("走廊", "离开前的最后一句"), check, west[0], east[0], check,
    ]
    measurement.finish(None)
    receipt = json.loads((tmp_path / "keeper-calls.jsonl").read_text(encoding="utf-8"))
    assert receipt["operation_compaction"] == {"received": len(raw), "emitted": 7}
    assert "走廊" not in str(receipt)
    small = [west[0]] * 20
    result = parse_keeper_turn_output(json.dumps({"narration": "", "operations": small}))
    assert [op.model_dump(exclude_none=True) for op in result.operations] == small


def test_overflow_cannot_discard_invalid_oversized_or_uncompressible_operations():
    obs = {"kind": "observe", "location": "门外", "text": "停了一下"}
    for bad in [
        [obs] * 20 + [{**obs, "SECRET_KEY": "SECRET_CONTENT"}],
        [obs] * 20 + [{**obs, "text": ""}],
        [obs] * 20 + [{**obs, "text": "a" * 8_001}],
        [obs] * 20 + [{**obs, "text": "🚪" * 4_001}],
        [obs] * 129,
        [{**obs, "text": "a" * 1_000}] * 21,
        [{**obs, "location": str(i % 2), "text": str(i)} for i in range(21)],
        [{"kind": "fact", "text": "same actual mechanics"}] * 21,
    ]:
        with pytest.raises(InvalidStructureError) as caught:
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": bad}))
        assert "SECRET" not in str(caught.value)
    # Split same-location paragraphs at the frontend's individual observe limit.
    chunks = [{**obs, "text": str(i) + "." * 449} for i in range(21)]
    result = parse_keeper_turn_output(json.dumps({"narration": "", "operations": chunks}))
    assert len(result.operations) == 2
    assert all(len(op.text) <= 8_000 for op in result.operations)
    assert "\n\n".join(op.text for op in result.operations) == "\n\n".join(part["text"] for part in chunks)


def test_keeper_measurement_records_safe_structural_details_not_provider_input(tmp_path):
    from coc_module_parser.keeper_turn_provider import _KeeperMeasurement, KeeperTurnStructureError
    measurement = _KeeperMeasurement(str(tmp_path), GenerateKeeperTurnTask(context=CONTEXT), "diagnostic-only")
    try:
        parse_keeper_turn_output(json.dumps({"narration": "SECRET_PROSE", "operations": [{"kind": "fact", "text": "SECRET_TEXT", "SECRET_KEY": "SECRET_VALUE"}]}))
    except KeeperTurnStructureError as error:
        measurement.finish(error)
    record = json.loads((tmp_path / "keeper-calls.jsonl").read_text(encoding="utf-8"))
    assert record["validation_details"] == ["operations.0.fact.field:extra_forbidden"]
    assert "SECRET" not in json.dumps(record)


def test_camera_only_viewpoint_crosses_real_cli_dispatch_but_never_accepts_partial_movement_basis(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.cli import process_request

    camera = {"kind": "viewpoint", "location": "走廊", "tableSeatIds": [], "basis": []}
    output = {"narration": "", "operations": [
        {"kind": "observe", "location": "走廊", "text": "走廊安静。"},
        {"kind": "observe", "location": "邻居家", "text": "邻居关上了窗。"},
        {"kind": "fact", "text": "门已经关上。", "perceivedAt": "走廊"}, camera,
    ]}
    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", lambda self, raw: parse_keeper_turn_output(json.dumps(output)))
    messages = []
    process_request({"id": "camera-production", "action": "generate_keeper_turn", "context": CONTEXT}, messages.append)
    assert messages[-1]["type"] == "result"
    assert messages[-1]["result"]["turn"]["operations"][-1] == camera
    basis = {"tableSeatId": "seat-a", "eventId": "11111111-1111-4111-8111-111111111111", "quote": "我去走廊。"}
    for change in ({"tableSeatIds": ["seat-a"]}, {"basis": [basis]},
                   {"tableSeatIds": ["seat-a", "seat-b"], "basis": [basis]},
                   {"tableSeatIds": ["seat-b"], "basis": [basis]}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{**camera, **change}]}))


def test_reward_intent_and_ending_review_cannot_supply_model_dice_or_card_values():
    fact = "11111111-1111-4111-8111-111111111111"
    reward = {"kind": "sanityReward", "ruleId": "reward:opaque", "characterId": "investigator",
              "quote": "满足条件后获得1d6 SAN奖励。", "basisEventIds": [fact], "expression": "1d6", "reason": "本桌事实与条件核对。"}
    parsed = parse_keeper_turn_output(json.dumps({"narration": "", "operations": [reward]}))
    assert parsed.operations[0].expression == "1d6"
    for changed in ({"result": 6}, {"sanity": 99}, {"expression": "6"}, {"basisEventIds": ["unrecorded"]}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{**reward, **changed}]}))
    review = {key: value for key, value in reward.items() if key not in ("kind", "expression")}
    review["status"] = "unknown"
    ending = {"kind": "ending", "causeEventId": fact, "title": "离开", "text": "本次调查结束。", "rewardReview": [review]}
    assert parse_keeper_turn_output(json.dumps({"narration": "", "operations": [ending]})).operations[0].rewardReview[0].status == "unknown"


def test_closed_task_and_game_operation_allowlist():
    assert GenerateKeeperTurnTask(context=CONTEXT).provider == "codex"
    for field in ("command", "source_path", "tools", "base_url", "codex_executable"):
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask.model_validate({"context": CONTEXT, field: "forbidden"})
    for operation in ({"kind": "shell", "command": "cmd"}, {"kind": "check", "target": 99}, {"kind": "fact", "text": "A", "tools": []}):
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [operation]}))
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps({"module": {}, "command": "cmd"}))


def test_weapon_check_binding_and_damage_intent_are_closed_without_model_state_changes():
    check = {"kind": "check", "characterId": "investigator", "skill": "射击（手枪）",
             "skillId": "handgun", "weaponInstanceId": "revolver", "difficulty": "regular", "reason": "射击正在扑来的怪物"}
    damage = {"kind": "weaponDamage", "requestId": "actual-attack", "targetCharacterId": "actual-target"}
    result = parse_keeper_turn_output(json.dumps({"narration": "", "operations": [check, damage]}))
    assert result.operations[0].weaponInstanceId == "revolver"
    assert result.operations[0].skillId == "handgun"
    assert result.operations[1].model_dump(exclude_none=True) == damage
    assert parse_keeper_turn_output(json.dumps({"narration": "", "operations": [
        {"kind": "weaponDamage", "requestId": "actual-attack"}]})).operations[0].targetCharacterId is None
    for invalid in [
        {**check, "skillId": None}, {**check, "skillId": ""}, {**check, "weaponInstanceId": 123},
        {**check, "weaponInstanceId": "w" * 121}, {**check, "target": 80},
        {**damage, "requestId": ""}, {**damage, "targetCharacterId": 12},
        *[{**damage, key: value} for key, value in [("amount", 12), ("expression", "1d10"), ("hp", 0), ("result", 8)]],
    ]:
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": [invalid]}))
    schema = keeper_turn_output_schema()["$defs"]
    assert schema["WeaponDamage"]["additionalProperties"] is False
    assert set(schema["WeaponDamage"]["properties"]) == {
        "kind", "requestId", "targetCharacterId", "perceivedAt", "heardBy", "hearingBasis"}
    # Non-weapon and explicit-null check shapes remain compatible.
    ordinary = {k: v for k, v in check.items() if k not in {"weaponInstanceId", "skillId"}}
    assert parse_keeper_turn_output(json.dumps({"narration": "", "operations": [ordinary]}))
    assert parse_keeper_turn_output(json.dumps({"narration": "", "operations": [
        {**ordinary, "weaponInstanceId": None, "skillId": None}]}))


def test_multiplayer_keeper_identity_is_a_closed_context_field():
    context = json.loads(CONTEXT)
    context["tableRole"] = {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer"}
    assert "multiplayer" in GenerateKeeperTurnTask(context=json.dumps(context)).context
    for role in ({"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer", "command": "forbidden"},
                 {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "investigator"}):
        context["tableRole"] = role
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask(context=json.dumps(context))


def test_scene_retrieval_context_is_keeper_only_and_closed():
    context = json.loads(CONTEXT)
    retrieval = {"version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
                 "selectedSceneIds": [], "catalog": [], "evidence": [], "warnings": [],
                 "record": [], "omittedRecentEvents": 0}
    context["retrieval"] = retrieval
    assert GenerateKeeperTurnTask(context=json.dumps(context)).context
    for change in ({"command": "shell"}, {"visibility": "room"}, {"mode": "full-module"},
                   {"evidence": "not a list"}, {"version": 2}):
        context["retrieval"] = {**retrieval, **change}
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask(context=json.dumps(context))


def _captured_hybrid_context():
    # Exact removedField from qa/haunting-ai-playtest-20261201/room-bug-evidence.json.
    # Keep this regression independent of local QA files and private module text.
    context = json.loads(CONTEXT)
    context["retrieval"] = {
        "version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
        "selectedSceneIds": [], "catalog": [], "evidence": [], "warnings": [],
        "record": [], "omittedRecentEvents": 0,
        "hybridContext": {
            "version": 1,
            "blueprintKey": "b70c34bd86185b3529af79cb7b63ee2c",
            "query": {
                "queryText": "",
                "activeSceneId": "v2_990a7c2b880de158966c46400dab3c5d",
                "activeLocationRefs": [], "coLocatedNpcIds": [], "heldItemRefs": [],
            },
        },
    }
    return context


def test_captured_hybrid_retrieval_crosses_cli_dispatch_without_changing_context(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.cli import process_request

    context = _captured_hybrid_context()
    raw = json.dumps(context, ensure_ascii=False)
    assert GenerateKeeperTurnTask(context=raw).context == raw
    calls = []

    def capture(self, provider_input):
        calls.append(json.loads(provider_input)["context"])
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", capture)
    messages = []
    process_request({"id": "captured-hybrid", "action": "generate_keeper_turn", "context": raw}, messages.append)
    assert messages[-1]["type"] == "result"
    assert messages[-1]["result"]["turn"] == OUTPUT
    assert calls == [context]


@pytest.mark.parametrize("query", [
    {"queryText": ""},
    {"queryText": "我查看门锁。", "activeLocationRefs": ["location:front-door"],
     "coLocatedNpcIds": ["npc:landlord"], "heldItemRefs": ["item:key"]},
])
def test_hybrid_retrieval_query_supports_desktop_optional_fields(query):
    context = _captured_hybrid_context()
    context["retrieval"]["hybridContext"]["query"] = query
    raw = json.dumps(context, ensure_ascii=False)
    assert GenerateKeeperTurnTask(context=raw).context == raw


@pytest.mark.parametrize("change", [
    {"version": 2}, {"version": True}, {"version": 1.0}, {"version": "1"},
    {"blueprintKey": ""}, {"blueprintKey": 123}, {"blueprintKey": "x" * 32},
    {"blueprintKey": "b" * 33}, {"command": "SECRET_COMMAND"},
    {"query": None}, {"query": []}, {"query": {}},
    {"query": {"queryText": 1}}, {"query": {"queryText": "x" * 120_001}},
    {"query": {"queryText": "question\0"}},
    {"query": {"queryText": "", "command": "SECRET_COMMAND"}},
    *[{"query": {"queryText": "", "activeSceneId": value}} for value in (None, 1, "", "s" * 501, "scene\0")],
    *[{"query": {"queryText": "", key: value}}
      for key in ("activeLocationRefs", "coLocatedNpcIds", "heldItemRefs")
      for value in (None, "id", [1], [None], [""], ["x" * 501], ["id"] * 1_001, ["ref\0"])],
])
def test_hybrid_retrieval_rejects_invalid_closed_or_unbounded_metadata(change):
    context = _captured_hybrid_context()
    context["retrieval"]["hybridContext"].update(change)
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps(context))


def test_hybrid_retrieval_cannot_relax_other_retrieval_fields_or_leak_cli_errors(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.cli import process_request

    def never_call(self, raw):
        pytest.fail("invalid hybrid metadata reached the model provider")

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", never_call)
    for change in ({"hybridContext": None}, {"hybridContext": []},
                   {"hybridContext": {"version": 1, "blueprintKey": "SECRET"}},
                   {"command": "SECRET"}, {"visibility": "room"}, {"evidence": "SECRET"}):
        context = _captured_hybrid_context()
        context["retrieval"].update(change)
        messages = []
        process_request({"id": "bad-hybrid", "action": "generate_keeper_turn",
                         "context": json.dumps(context)}, messages.append)
        assert messages[-1]["error"]["code"] == "INVALID_KEEPER_TURN_TASK"
        assert "SECRET" not in json.dumps(messages)
    context = _captured_hybrid_context()
    del context["retrieval"]["record"]
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps(context))


@pytest.mark.parametrize("change", [
    {"version": True}, {"version": 1.0}, {"version": "1"},
    *[{"omittedRecentEvents": value} for value in (True, -1, 1.0, "0", 9_007_199_254_740_992)],
])
def test_retrieval_counters_match_bridge_integer_contract(change):
    context = _captured_hybrid_context()
    context["retrieval"].update(change)
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps(context))


@pytest.fixture
def forwarding_bridge(monkeypatch):
    # Exercise the wrapper and real CLI dispatch. Replace only host discovery and
    # the final model call, so validation cannot be bypassed by a dispatch stub.
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "keeper_forwarding_bridge", Path(__file__).parents[1] / "scripts" / "dev_bridge_sidecar.py",
    )
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    monkeypatch.setattr(bridge, "_parser_ready", lambda: True)
    monkeypatch.setattr(bridge, "find_codex_executable", lambda: Path("codex-test-double.exe"))
    monkeypatch.setattr(bridge, "_probe_codex", lambda _: {
        "installed": True, "compatible": True, "authenticated": True,
    })
    monkeypatch.setattr(bridge, "read_deepseek_credential", lambda: "host-test-key")
    messages = []
    monkeypatch.setattr(bridge, "_emit", messages.append)
    return bridge, messages


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_bridge_forwards_hybrid_keeper_identity_and_correction_through_real_cli(
    forwarding_bridge, monkeypatch, backend,
):
    context = _captured_hybrid_context()
    # Field values from the dual-Edge Path B request. Keep only the relevant
    # mechanics and links here; the JS integration loads the full local archive.
    scene_id = "v2_8bb23e985944a7b525a560124f397cc0"
    keys_id = "v2_9fb82b2c2cb5acf7adb155695254c64d"
    context["retrieval"]["hybridContext"]["query"]["activeSceneId"] = scene_id
    context["module"] = {
        "moduleId": "module-f2dc5ce073910bde0a7f5ce1", "revision": 1, "metadata": {"title": "The Haunting"},
        "scenes": [{"id": scene_id, "name": "Introduction", "itemIds": [keys_id]}],
        "items": [{"id": keys_id, "name": "House keys"}],
    }
    context["world"]["investigators"] = [{"name": "露西·谢", "carriedWeapons": [{
        "instanceId": "ai-weapon-bdb31ac6", "name": "小刀", "skillKey": "fighting-brawl",
        "skillId": "skill-fighting-brawl", "skillTarget": 65, "damage": "1d4",
        "ammo": None, "capacity": None, "malfunction": None,
    }]}]
    context["trigger"]["kind"] = "event"
    context["tableRole"] = {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer",
        "roomId": "room-1", "tableSeatId": "keeper-1", "assignmentId": "assignment-1", "agentId": "agent-1"}
    context["correction"] = {"reason": "Keep the declared action and exact evidence.", "previousOutput": OUTPUT}
    raw = json.dumps(context, ensure_ascii=False)
    calls = []

    def capture(self, provider_input):
        calls.append(json.loads(provider_input)["context"])
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    monkeypatch.setattr(CodexKeeperTurnProvider, "generate_turn", capture)
    monkeypatch.setattr(DeepSeekKeeperTurnProvider, "generate", capture)
    bridge, messages = forwarding_bridge
    request = {"id": "hybrid-production", "action": "generate_keeper_turn", "provider": backend,
        "model": "", "context": raw}
    assert bridge.validate_request(request) == request
    bridge.process(request)
    assert calls == [context]
    assert messages[-1]["type"] == "result"
    assert messages[-1]["result"]["turn"] == OUTPUT
    assert "host-test-key" not in json.dumps(messages)
    assert request["context"] == raw


def _investigator_bridge_request(backend="codex"):
    # The production investigator builder transports seat data as a JSON pin,
    # not as an extra top-level world or module field.
    return {"id": "investigator-production", "action": "generate_npc_reply", "provider": backend, "model": "",
        "npc_card": {"id": "table-investigator", "name": "托尼", "description": "本席调查员，职业：记者。只扮演本人。",
            "role": "只扮演本人，不掷骰、不替 KP 裁定。", "motivations": [], "traits": [], "source_refs": []},
        "pins": [{"id": "known-table", "title": "本席人物、携带物与实际可见现场", "content": json.dumps({
            "actor": {"name": "托尼", "carriedWeapons": []}, "knownScene": {"location": "门口"}}, ensure_ascii=False)}],
        "messages": [{"id": "take-turn", "role": "human", "sender_label": "本席行动时机", "content": "本席行动。"}]}


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_bridge_forwards_investigator_npc_shape_through_real_cli(forwarding_bridge, monkeypatch, backend):
    from coc_module_parser import npc_provider
    from coc_module_parser.npc_context import NpcReplyOutputV1

    calls = []

    def capture(self, context):
        calls.append(npc_provider.build_npc_provider_input(context).model_dump(mode="json", by_alias=True))
        return NpcReplyOutputV1(spokenText="我查看门口。")

    monkeypatch.setattr(npc_provider.CodexNpcReplyProvider, "generate", capture)
    monkeypatch.setattr(npc_provider.DeepSeekNpcReplyProvider, "generate", capture)
    bridge, messages = forwarding_bridge
    request = _investigator_bridge_request(backend)
    bridge.process(request)
    assert len(calls) == 1
    assert calls[0]["npcCard"]["role"] == request["npc_card"]["role"]
    assert calls[0]["pins"] == request["pins"]
    assert calls[0]["messages"][0]["senderLabel"] == request["messages"][0]["sender_label"]
    assert messages[-1]["type"] == "result"
    assert messages[-1]["result"]["reply"]["spokenText"] == "我查看门口。"
    assert "host-test-key" not in json.dumps(messages)


@pytest.mark.parametrize("boundary", ["request", "retrieval", "hybridContext", "query", "tableRole", "npc", "pin", "message"])
def test_bridge_real_dispatch_rejects_unknown_fields_at_owned_boundaries(forwarding_bridge, monkeypatch, boundary):
    from coc_module_parser import npc_provider

    def never_call(*args, **kwargs):
        pytest.fail("invalid bridge payload reached the model provider")

    monkeypatch.setattr(CodexKeeperTurnProvider, "generate_turn", never_call)
    monkeypatch.setattr(npc_provider.CodexNpcReplyProvider, "generate", never_call)
    context = _captured_hybrid_context()
    request = {"id": "bad-bridge", "action": "generate_keeper_turn", "provider": "codex", "model": ""}
    if boundary in {"npc", "pin", "message"}:
        request = _investigator_bridge_request()
        target = {"npc": request["npc_card"], "pin": request["pins"][0], "message": request["messages"][0]}[boundary]
    elif boundary == "request":
        target = request
    elif boundary == "tableRole":
        context["tableRole"] = {"seatId": "ai:keeper", "displayName": "AI KP", "mode": "multiplayer"}
        target = context["tableRole"]
    else:
        target = context["retrieval"]
        if boundary in {"hybridContext", "query"}:
            target = target["hybridContext"]
        if boundary == "query":
            target = target["query"]
    target["command"] = "SECRET_FORBIDDEN_VALUE"
    if request["action"] == "generate_keeper_turn":
        request["context"] = json.dumps(context)
    bridge, messages = forwarding_bridge
    bridge.process(request)
    assert len(messages) == 1
    assert messages[0]["type"] == "error"
    assert "SECRET_FORBIDDEN_VALUE" not in json.dumps(messages)


def test_browser_schema_limits_match_python_and_prompt():
    root = Path(__file__).resolve().parents[3]
    frontend = (root / "apps/desktop/src/ai/solo-keeper-contract.ts").read_text(encoding="utf-8")
    assert KEEPER_TURN_INSTRUCTIONS == frontend.split("export const SOLO_KEEPER_INSTRUCTIONS = `", 1)[1].split("`;", 1)[0]
    schema = keeper_turn_output_schema()
    assert schema["additionalProperties"] is False
    wire_schema = KeeperTurnOutput.model_json_schema()
    assert wire_schema["properties"]["operations"]["maxItems"] == 20
    assert wire_schema["$defs"]["Observe"]["properties"]["text"]["maxLength"] == 8_000
    # Codex's supported schema subset strips array bounds; the runtime parser
    # must still reject too many operations before anything reaches the room.
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps({"narration": "", "operations": [{"kind": "fact", "text": "fact"}] * 21}))
    assert "anyOf" in schema["properties"]["operations"]["items"]


def test_deepseek_turn_has_only_fixed_network_destination_and_no_tools():
    def handle(request):
        assert str(request.url) == "https://api.deepseek.com/responses"
        payload = json.loads(request.content)
        assert payload["tools"] == [] and payload["tool_choice"] == "none"
        assert payload["input"] == CONTEXT
        from coc_module_parser.keeper_skills import standard_keeper_instructions
        assert payload["instructions"] == standard_keeper_instructions() + TABLETOP_ACTION_INSTRUCTIONS + TABLETOP_PACING_INSTRUCTIONS + ARRIVAL_RESPONSE_INSTRUCTIONS
        assert "turn" in payload["text"]["format"]["name"]
        return httpx.Response(200, json={"output_text": json.dumps(OUTPUT)})
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = DeepSeekKeeperTurnProvider(SecretStr("fake-only"), "deepseek-v4-flash", client).generate(CONTEXT)
    assert result.narration == OUTPUT["narration"]


@pytest.mark.parametrize("payload", [
    {"output_text": '{"narration":"x","operations":[{"kind":"shell","command":"secret"}]}'},
    {"output_text": '{"narration":"x"'},
    {"output_text": '{"narration":"","operations":[]}'},
    {"status": "incomplete", "output_text": json.dumps(OUTPUT)},
])
def test_deepseek_invalid_or_incomplete_turn_cannot_cross_game_boundary(payload):
    from coc_module_parser.client import ExtractionError
    with httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=payload))) as client:
        with pytest.raises(ExtractionError):
            DeepSeekKeeperTurnProvider(SecretStr("fake-only"), "deepseek-v4-flash", client).generate(CONTEXT)


def test_optional_original_text_is_bounded_and_missing_original_is_supported():
    data = json.loads(CONTEXT)
    assert GenerateKeeperTurnTask(context=CONTEXT)
    data.update(originalSourceText="现有同版原文", sourceCoverage="full-original")
    assert GenerateKeeperTurnTask(context=json.dumps(data))
    data["originalSourceText"] = "x" * 120_001
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps(data))


def test_codex_turn_uses_default_model_and_strict_closed_tool_surface(monkeypatch):
    def runner(command, **kwargs):
        if "exec" in command:
            assert "--model" not in command
            assert "--ignore-user-config" in command and "--ignore-rules" in command
            for feature in ("shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "browser_use", "computer_use", "image_generation"):
                index = command.index(feature)
                assert command[index - 1] == "--disable"
            assert 'web_search="disabled"' in command
            assert kwargs["input"] == CONTEXT
            assert kwargs["cwd"].resolve().drive.upper() == "F:"
            result = Path(command[command.index("--output-last-message") + 1])
            result.write_text(json.dumps(OUTPUT), encoding="utf-8")
        return CompletedProcess(command, 0)
    provider = CodexKeeperTurnProvider(runner=runner)
    monkeypatch.setattr(provider, "_resolve_executable", lambda: "codex")
    assert provider.generate_turn(CONTEXT).operations == []


@pytest.mark.parametrize("mode", [None, "compact"], ids=["standard", "compact"])
@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(None, 180), (1, 5), (45, 45), (600, 180)])
@pytest.mark.parametrize("times_out", [False, True], ids=["success", "exec-timeout"])
def test_public_codex_keeper_turn_bounds_exec_and_sets_one_medium_effort(
    mode, requested_timeout, expected_timeout, times_out, monkeypatch,
):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    context = json.loads(CONTEXT)
    if mode:
        context["keeperInputMode"] = mode
    calls = []

    def runner(command, **options):
        if command[1:] == ["login", "status"]:
            return CompletedProcess(command, 0)
        calls.append(command)
        assert command[:2] == ["codex", "exec"]
        assert options["timeout"] == expected_timeout
        effort = [value for value in command if value.startswith("model_reasoning_effort=")]
        assert effort == ['model_reasoning_effort="medium"']
        assert command[command.index(effort[0]) - 1] == "--config"
        if times_out:
            raise subprocess.TimeoutExpired(command, options["timeout"])
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(OUTPUT), encoding="utf-8")
        return CompletedProcess(command, 0)

    updates = {"timeoutSeconds": requested_timeout} if requested_timeout is not None else {}
    task = GenerateKeeperTurnTask(context=json.dumps(context), **updates)
    if times_out:
        with pytest.raises(ProviderResponseError) as caught:
            generate_keeper_turn(task, codex_runner=runner)
        assert caught.value.code == "CODEX_TIMEOUT"
        assert caught.value.retryable is True
    else:
        assert generate_keeper_turn(task, codex_runner=runner).narration == OUTPUT["narration"]
    assert len(calls) == 1


@pytest.mark.parametrize("fallback", ["v2-opening", "all-ai", "correction", "pending-arrival", "weapon"])
@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(None, 180), (1, 5), (600, 180)])
def test_public_economy_compact_fallback_preserves_one_low_effort(
    fallback, requested_timeout, expected_timeout, monkeypatch,
):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    context = json.loads(CONTEXT)
    context["keeperInputMode"] = "economy"
    context["trigger"]["kind"] = "continue"
    if fallback == "v2-opening":
        context["trigger"]["kind"] = "start"
        context["module"]["scenes"] = [{"id": "v2_" + "a" * 32, "title": "入口"}]
    elif fallback == "all-ai":
        context["world"]["allAiBeat"] = {"kind": "advance", "eventIds": []}
    elif fallback == "correction":
        context["correction"] = {"reason": "Answer the current question."}
    elif fallback == "pending-arrival":
        context["world"]["pendingArrivals"] = [{"location": "同桌", "tableSeatIds": ["actor"]}]
    else:
        context["world"]["checkRequests"] = [{"requestId": "attack", "weaponInstanceId": "gun"}]
    calls = []

    def runner(command, **options):
        if command[1:] == ["login", "status"]:
            assert options["timeout"] == min(expected_timeout, 60)
            return CompletedProcess(command, 0)
        calls.append(command)
        assert command[:2] == ["codex", "exec"]
        assert options["timeout"] == expected_timeout <= 180
        effort = [value for value in command if "model_reasoning_effort" in value]
        assert effort == ['model_reasoning_effort="low"']
        assert command[command.index(effort[0]) - 1] == "--config"
        assert KEEPER_TURN_INSTRUCTIONS in json.loads(next(value.split("=", 1)[1] for value in command
            if value.startswith("developer_instructions=")))
        wire = OUTPUT
        if fallback == "v2-opening":
            prompt = json.loads(options["input"])
            wire = {"narration": "", "operations": [{"kind": "showScene",
                "sceneId": prompt["openingSceneCandidates"][0]["id"], "title": "入口", "text": "门开着。"}]}
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(wire), encoding="utf-8")
        return CompletedProcess(command, 0)

    updates = {"timeoutSeconds": requested_timeout} if requested_timeout is not None else {}
    task = GenerateKeeperTurnTask(context=json.dumps(context), **updates)
    assert generate_keeper_turn(task, codex_runner=runner)
    assert len(calls) == 1
    assert json.loads(task.context) == context


@pytest.mark.parametrize(("mode", "expected_effort"), [(None, "medium"), ("compact", "medium"), ("economy", "low")])
@pytest.mark.parametrize(("requested_timeout", "expected_timeout"), [(None, 180), (1, 5), (600, 180)])
def test_public_keeper_playable_repair_preserves_requested_effort(
    mode, expected_effort, requested_timeout, expected_timeout, monkeypatch,
):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    monkeypatch.setattr(CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = "continue"
    context["world"]["allAiBeat"] = {"kind": "advance", "eventIds": []}
    if mode:
        context["keeperInputMode"] = mode
    corrections = []

    def runner(command, **options):
        if command[1:] == ["login", "status"]:
            return CompletedProcess(command, 0)
        assert options["timeout"] == expected_timeout <= 180
        effort = [value for value in command if "model_reasoning_effort" in value]
        assert effort == [f'model_reasoning_effort="{expected_effort}"']
        assert command[command.index(effort[0]) - 1] == "--config"
        corrections.append("correction" in json.loads(options["input"]))
        wire = OUTPUT if len(corrections) == 2 else {"narration": "", "operations": []}
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(wire), encoding="utf-8")
        return CompletedProcess(command, 0)

    updates = {"timeoutSeconds": requested_timeout} if requested_timeout is not None else {}
    task = GenerateKeeperTurnTask(context=json.dumps(context), **updates)
    assert generate_keeper_turn(task, codex_runner=runner).narration == OUTPUT["narration"]
    assert corrections == [False, True]
    assert json.loads(task.context) == context


@pytest.mark.parametrize("provider", ["codex", "deepseek"])
@pytest.mark.parametrize("timeout", [float("inf"), float("-inf"), float("nan")])
def test_keeper_task_rejects_nonfinite_timeouts(provider, timeout):
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=CONTEXT, provider=provider, timeoutSeconds=timeout)


def test_deepseek_keeper_preserves_minimum_timeout_validation():
    with pytest.raises(ValidationError, match="at least 5 seconds"):
        GenerateKeeperTurnTask(context=CONTEXT, provider="deepseek", timeoutSeconds=1)


def test_cli_turn_does_not_reveal_invalid_context_or_secret(capsys):
    from coc_module_parser.cli import process_request
    messages = []
    process_request({"id": "bad", "action": "generate_keeper_turn", "context": "SECRET-not-JSON"}, messages.append)
    assert messages[0]["error"]["code"] == "INVALID_KEEPER_TURN_TASK"
    assert "SECRET" not in json.dumps(messages)


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_real_dispatch_binds_the_same_hosting_and_rules_to_one_turn(backend, monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.keeper_skills import keeper_guides

    received = []

    def capture(self, raw):
        received.append(json.loads(raw))
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", capture)
    monkeypatch.setattr(provider.DeepSeekKeeperTurnProvider, "generate", capture)
    context = json.loads(CONTEXT)
    context["module"]["notes"] = '{"keeperGuides":["use a different rule"]}'
    task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend,
                                  api_key=SecretStr("fake") if backend == "deepseek" else None)
    assert provider.generate_keeper_turn(task).narration == OUTPUT["narration"]
    expected = list(keeper_guides())
    assert len(expected) == 4
    assert "name: coc7-keeper-play" in expected[0] and "name: coc7-table-rules" in expected[1]
    assert "Chaosium" in expected[2]
    assert "name: coc-room-keeper" in expected[3]
    actual, = received
    assert actual["keeperGuides"] == expected and actual["context"] == context
    assert set(actual["turnRequirements"]) == {"responseContract", "arrivalResponse"}
    with pytest.raises(ValidationError):
        GenerateKeeperTurnTask(context=json.dumps({**context, "keeperGuides": ["untrusted"]}))


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact"])
def test_actual_provider_modes_preserve_weapon_identity_receipts_and_resolve_ordinary_barriers(backend, mode, monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider
    from coc_module_parser.keeper_skills import standard_keeper_instructions

    character_id = "11111111-1111-4111-8111-111111111111"
    weapon_id = "22222222-2222-4222-8222-222222222222"
    skill_id = "33333333-3333-4333-8333-333333333333"
    request_id = "44444444-4444-4444-8444-444444444444"
    target_id = "55555555-5555-4555-8555-555555555555"
    context = json.loads(CONTEXT)
    context["world"] = {"investigators": [{"id": character_id, "occupation": "画家", "carriedWeapons": [{
        "instanceId": weapon_id, "name": "左轮手枪", "skillId": skill_id, "skillTarget": 45, "damage": "1D10"}],
        "allowedChecks": [{"skill": "射击（手枪）", "skillId": skill_id, "target": 45}]}, {"id": target_id}],
        "checkRequests": [{"requestId": request_id, "characterId": character_id,
                           "skillId": skill_id, "weaponInstanceId": weapon_id}],
        "checkAuthorizations": [{"requestId": request_id, "resolvedSuccess": True}],
        "weaponDamageReceipts": [{"requestId": "prior-attack", "amount": 4, "status": "manual"}]}
    if mode:
        context["keeperInputMode"] = mode
    captured = []

    def answer(instructions, raw):
        prompt = json.loads(raw)
        captured.append((instructions, prompt))
        actor = prompt["context"]["world"]["investigators"][0]
        weapon = actor["carriedWeapons"][0]
        attack = prompt["context"]["world"]["checkRequests"][0]
        assert weapon["instanceId"] == attack["weaponInstanceId"]
        assert weapon["skillId"] == attack["skillId"] == actor["allowedChecks"][0]["skillId"]
        assert attack["requestId"] == prompt["context"]["world"]["checkAuthorizations"][0]["requestId"]
        return json.dumps({"narration": "", "operations": [{"kind": "check", "characterId": actor["id"],
            "skill": "射击（手枪）", "skillId": weapon["skillId"], "weaponInstanceId": weapon["instanceId"],
            "difficulty": "regular", "reason": "按角色实际携带的武器射击"},
            {"kind": "weaponDamage", "requestId": attack["requestId"],
             "targetCharacterId": prompt["context"]["world"]["investigators"][1]["id"]}]})

    def runner(command, **kwargs):
        if "exec" in command:
            instructions = json.loads(next(value.split("=", 1)[1] for value in command if value.startswith("developer_instructions=")))
            result = Path(command[command.index("--output-last-message") + 1])
            result.write_text(answer(instructions, kwargs["input"]), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": answer(payload["instructions"], payload["input"])})

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "_resolve_executable", lambda self: "codex")
    task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend,
                                  api_key=SecretStr("fake") if backend == "deepseek" else None)
    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = provider.generate_keeper_turn(task, deepseek_client=client, codex_runner=runner)
    assert result.operations[0].characterId == character_id
    assert result.operations[0].weaponInstanceId == weapon_id
    assert result.operations[0].skillId == skill_id
    assert result.operations[1].requestId == request_id
    assert result.operations[1].targetCharacterId == target_id
    instructions, prompt = captured[0]
    assert instructions == (KEEPER_TURN_INSTRUCTIONS if mode else standard_keeper_instructions() + TABLETOP_ACTION_INSTRUCTIONS) + TABLETOP_PACING_INSTRUCTIONS + ARRIVAL_RESPONSE_INSTRUCTIONS
    assert "unconventional fictional approaches" in instructions
    assert "without moral lectures" in instructions
    assert "world.weaponDamageReceipts" in instructions
    for requirement in (
        "Resolve declared low-risk routine steps together",
        "stopping at the next meaningful choice, obstacle or real check",
        "A diagnostic success answers its actual scope",
        "another attempt needs a materially different method or changed situation",
        "Offer an optional locally available next step",
        "advance uneventful time fairly across split locations",
        "a proposal to meet is not agreement or permission to move anyone",
        "actual source conditions, constraints and recorded local state",
        "Never force a weapon, fight or scripted confrontation",
        "Ordinary doors, locks, boards and clerks must not become multi-round deadlocks",
        "explicitly declared force or tool method feasible against an ordinary barrier",
        "On an actual failed check for that feasible entry, preserve the failed die",
        "open with a grounded cost",
        "rather than another identical check or permission gate",
        "minor 1 HP injury needs an established physical cause and supported card handling",
        "A diagnostic success or hiring a locksmith alone does not open a door",
        "real hazards, unresolved checks and applicable supernatural or scene triggers",
        "Clerks state their genuine limits and open already-established alternatives",
        "When nearby parallel research is answered",
        "Do not leak distant discoveries or assume the other group is ready",
        "movement still requires that seat's genuine recorded declaration",
        "Answer pending local questions substantively at their actual location",
        "not by setting its location or assuming it heard a distant breach",
    ):
        assert requirement in instructions
    assert "把日常动作接完" in prompt["keeperGuides"][3]
    assert "普通裁定由本桌 KP 作出" in prompt["keeperGuides"][0]
    for guide in (prompt["keeperGuides"][0], prompt["keeperGuides"][3]):
        for requirement in ("普通门、锁、挡板和办事员不能成为多轮死锁", "真实", "代价打开", "房东许可",
                            "1 HP", "人工扣血", "超自然或场景触发", "已经建立的替代途径", "每席自行决定"):
            assert requirement in guide
    assert prompt["context"]["world"]["weaponDamageReceipts"] == context["world"]["weaponDamageReceipts"]
    assert "不同的人、不同的办法" in prompt["keeperGuides"][3]
    assert "carriedWeapons" in prompt["keeperGuides"][0]
    assert "不作道德说教" in prompt["keeperGuides"][3]


@pytest.mark.parametrize(
    ("selector", "backend", "strategy", "profile"),
    [
        (None, "codex", "base", None),
        ("unknown", "codex", "base", None),
        ("2", "codex", "capability_binding", None),
        ("3", "codex", "settlement_evidence", None),
        ("4", "codex", "roll_ledger_decision", None),
        ("5", "codex", "outcome_composition", None),
        ("6", "codex", "scoped_packet", None),
        ("7", "codex", "consequence_selection", None),
        ("8", "codex", "dialogue", (False, False, False, False)),
        ("9", "codex", "dialogue", (True, False, False, False)),
        ("10", "codex", "dialogue", (True, True, False, False)),
        ("11", "codex", "dialogue", (True, False, True, False)),
        ("12", "codex", "dialogue", (True, True, True, True)),
        ("12", "deepseek", "base", None),
    ],
)
def test_economy_dispatch_preserves_selector_and_dialogue_profile(monkeypatch, selector, backend, strategy, profile):
    from importlib import import_module

    from coc_module_parser import keeper_economy
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    env = "COC_ROOM_EXPERIMENTAL_KEEPER_VERSION"
    if selector is None:
        monkeypatch.delenv(env, raising=False)
    else:
        monkeypatch.setenv(env, selector)
    calls = []
    strategies = {
        "base": keeper_economy,
        **{name: import_module(f"{keeper_economy.__name__}.{name}") for name in (
            "capability_binding", "settlement_evidence", "roll_ledger_decision",
            "outcome_composition", "scoped_packet", "consequence_selection", "dialogue",
        )},
    }

    def stub(name):
        def generate(task, *, request_id, **options):
            flags = ("story_wait", "full_first", "initiative", "compact")
            observed = tuple(options[key] for key in flags) if name == "dialogue" else None
            calls.append((name, task.provider, request_id, observed))
            return parse_keeper_turn_output(json.dumps(OUTPUT))
        return generate

    for name, module in strategies.items():
        monkeypatch.setattr(module, "generate_economy_keeper_turn", stub(name))
    task = GenerateKeeperTurnTask(
        provider=backend,
        context=json.dumps({**json.loads(CONTEXT), "keeperInputMode": "economy"}),
    )
    turn = generate_keeper_turn(task, request_id="selector")
    assert turn.narration == OUTPUT["narration"]
    assert calls == [(strategy, backend, "selector", profile)]


@pytest.mark.parametrize("experimental", [None, "12"])
def test_economy_routes_only_explicit_weapon_work_to_capable_contract(monkeypatch, experimental):
    from coc_module_parser import keeper_turn_provider as provider, keeper_economy
    from coc_module_parser.keeper_economy import dialogue

    if experimental:
        monkeypatch.setenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", experimental)
    else:
        monkeypatch.delenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", raising=False)
    routes = []

    def economy(*args, **kwargs):
        routes.append("economy")
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    def full(self, raw):
        assert self._compact is True
        assert "carriedWeapons" in raw
        routes.append("compact")
        return parse_keeper_turn_output(json.dumps(OUTPUT))

    monkeypatch.setattr(keeper_economy, "generate_economy_keeper_turn", economy)
    monkeypatch.setattr(dialogue, "generate_economy_keeper_turn", economy)
    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", full)
    context = json.loads(CONTEXT)
    context["keeperInputMode"] = "economy"
    context["world"] = {"investigators": [{"id": "actor", "carriedWeapons": [{"instanceId": "gun", "name": "左轮手枪"}]}]}
    event = {"eventId": "current-event", "type": "chat.message", "payload": {"message": "我问问这位邻居。"}}
    context["recentPublicEvents"] = [event]
    context["trigger"] = {"eventId": "current-event", "kind": "player-message"}

    def run():
        provider.generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context)))

    run()
    event["payload"]["message"] = "我取出左轮手枪，瞄准怪物。"
    run()
    event["payload"]["message"] = "我问问这位邻居。"
    context["world"]["checkRequests"] = [{"requestId": "attack", "weaponInstanceId": "gun"}]
    run()
    context["world"]["weaponDamageReceipts"] = [{"requestId": "attack", "status": "manual"}]
    run()
    # A recorded receipt closes the work even if a repeated trigger names it.
    event["type"] = "dice.roll"
    event["payload"] = {"checkRequestId": "attack"}
    run()
    # Terminal compact history must not keep forcing the full contract.
    context["world"]["checkRequests"] = []
    context["world"]["completedChecks"] = {"columns": ["requestId", "request.weaponInstanceId"], "rows": [["attack", "gun"]]}
    run()
    event["payload"] = {"checkRequestId": "unrelated"}
    run()
    assert routes == ["economy", "compact", "compact", "economy", "economy", "economy", "economy"]


@pytest.mark.parametrize("trigger", [{"kind": "continue"}, {"kind": "event", "eventId": "human-question"}])
@pytest.mark.parametrize("declaration", ["我用.38 左轮攻击冲过来的怪物。", "我开枪。"])
def test_economy_sees_unanswered_ai_weapon_declaration_after_original_trigger(trigger, declaration):
    from coc_module_parser.keeper_turn_provider import _requires_weapon_contract

    context = json.loads(CONTEXT)
    context["trigger"] = trigger
    context["world"] = {"investigators": [{"id": "actor", "carriedWeapons": [{"instanceId": "gun", "name": ".38 左轮"}]}],
                        "tableSeats": [{"occupantSeatId": "ai-actor", "gameRole": "investigator"}]}
    human = {"eventId": "human-question", "sequence": 1, "type": "chat.message", "sender": {"gameRole": "investigator"},
             "payload": {"message": "这里安全吗？"}}
    keeper = {"eventId": "keeper-answer", "sequence": 2, "type": "chat.message", "sender": {"gameRole": "keeper"},
              "payload": {"message": "门口传来脚步。"}}
    ai = {"eventId": "ai-action", "sequence": 3, "type": "chat.message", "sender": {"seatId": "ai-actor"},
          "payload": {"message": declaration}}
    context["recentPublicEvents"] = [human, keeper, ai]
    assert _requires_weapon_contract(context)
    # Another investigator may speak afterward; the AI action is still pending.
    context["recentPublicEvents"].append({**human, "eventId": "other", "sequence": 4})
    assert _requires_weapon_contract(context)
    context["recentPublicEvents"].append({**keeper, "eventId": "adjudicated", "sequence": 5})
    assert not _requires_weapon_contract(context)
    # Retrieval overlap, packed tables and a stale trigger do not revive that action.
    context["retrieval"] = {"record": [{"columns": list(ai), "rows": [list(ai.values())]}]}
    assert not _requires_weapon_contract(context)


@pytest.mark.parametrize("terminal", ["miss", "malfunction", "no-roll", "outcome", "packed-outcome"])
def test_completed_weapon_work_does_not_permanently_bypass_economy(terminal):
    from coc_module_parser.keeper_turn_provider import _requires_weapon_contract

    context = json.loads(CONTEXT)
    context["trigger"] = {"kind": "continue"}
    world = context["world"]
    world["checkRequests"] = [{"requestId": "attack", "weaponInstanceId": "gun"}]
    if terminal == "miss":
        world["checkAuthorizations"] = [{"requestId": "attack", "resolvedSuccess": False}]
    elif terminal == "malfunction":
        context["recentPublicEvents"] = [{"type": "dice.result", "payload": {"checkRequestId": "attack",
            "characterEffect": {"weaponAttack": {"instanceId": "gun", "malfunctioned": True}}}}]
    elif terminal == "no-roll":
        world["checkClosures"] = [{"requestId": "attack", "outcome": "no-roll"}]
    elif terminal == "outcome":
        world["checkOutcomes"] = [{"requestId": "attack", "text": "此轮已处理。"}]
    else:
        world["checkRequests"] = []
        world["completedChecks"] = {"columns": ["requestId", "request.weaponInstanceId", "outcome.text"],
                                    "rows": [["attack", "gun", "此轮已处理。"]]}
    assert not _requires_weapon_contract(context)


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact", "economy"])
@pytest.mark.parametrize("kind", ["opening", "action", "resolution", "advance"])
def test_all_ai_beats_reach_actual_providers_with_current_work_and_original_contract(backend, mode, kind):
    from coc_module_parser.keeper_turn_provider import ALL_AI_BEAT_INSTRUCTIONS, generate_keeper_turn

    event_id = "11111111-1111-4111-8111-111111111111"
    context = json.loads(CONTEXT)
    context["trigger"] = {"id": "start", "kind": "continue"}
    context["world"] = {"allAiBeat": {"kind": kind, "eventIds": [event_id]},
                        "playtestBrief": "Earlier opening brief", "activeSceneEntityId": "current"}
    context["recentPublicEvents"] = [{"eventId": event_id, "type": "chat.message",
                                       "payload": {"message": "Mr. Knott, who told you what happened to the family?"}}]
    if mode:
        context["keeperInputMode"] = mode
    observed = []

    def answer(instructions, prompt, schema):
        assert instructions.endswith(ALL_AI_BEAT_INSTRUCTIONS)
        data = json.loads(prompt)
        beat = data["turnRequirements"]["allAiBeat"]
        assert beat == data["context"]["world"]["allAiBeat"]
        assert beat["kind"] == kind
        actual_id = beat["eventIds"][0]
        assert actual_id == data["context"]["recentPublicEvents"][0]["eventId"]
        if mode in {"compact", "economy"}:
            assert actual_id.startswith("~")
        else:
            assert actual_id == event_id
        assert "openingScene" not in schema["properties"]
        assert_openai_strict_schema(schema)
        observed.append(prompt)
        text = "Knott replies: I did not see it myself and do not know what frightened them."
        reply = {"narration": text, "operations": []}
        if kind != "opening":
            assert_playable_selector(schema, npc_grants=False)
            reply.update(narration="", playableResponse={"kind": "narration", "narration": text})
        else:
            assert "playableResponse" not in schema["properties"]
        if kind == "action":
            assert data["beatEvents"][0]["eventId"] == actual_id
            assert "every pending question or attempt" in data["turnRequirements"]["actionResponse"]
        return reply

    def runner(command, **options):
        if command[-2:] == ["login", "status"]:
            return CompletedProcess(command, 0)
        instructions = json.loads(next(value.split("=", 1)[1] for value in command
                                       if value.startswith("developer_instructions=")))
        schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
        result = answer(instructions, options["input"], schema)
        Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(result), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        result = answer(payload["instructions"], payload["input"], payload["text"]["format"]["schema"])
        return httpx.Response(200, json={"output_text": json.dumps(result)})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context), provider=backend,
                                      api_key=SecretStr("fake")), deepseek_client=client, codex_runner=runner)
    assert result.narration.startswith("Knott replies:") and result.operations == []
    assert len(observed) == 1


def test_all_ai_requirements_preserve_opening_and_correction_and_ignore_unmarked_worlds():
    from coc_module_parser.keeper_turn_provider import (
        ALL_AI_BEAT_INSTRUCTIONS, _keeper_instructions, _prioritize_keeper_prompt,
    )
    from coc_module_parser.keeper_skills import prepare_keeper_prompt

    context = json.loads(CONTEXT)
    context["world"]["openingSceneCandidates"] = [{"id": "actual", "name": "Cafe"}]
    context["world"]["allAiBeat"] = {"kind": "opening", "eventIds": []}
    context["correction"] = {"reason": "Answer the existing question", "previousOutput": OUTPUT}
    prompt, _ = prepare_keeper_prompt(context)
    prioritized = json.loads(_prioritize_keeper_prompt(prompt))
    assert prioritized["correction"] == {"reason": "Answer the existing question"}
    assert set(prioritized["turnRequirements"]) == {"allAiBeat", "response", "openingScene", "responseContract", "arrivalResponse"}
    assert prioritized["context"]["correction"]["previousOutput"] == OUTPUT
    assert "checkOutcome" in ALL_AI_BEAT_INSTRUCTIONS and "weaponDamage" in ALL_AI_BEAT_INSTRUCTIONS
    assert "actual resolved requestId" in ALL_AI_BEAT_INSTRUCTIONS
    # No new all-AI behavior is added to normal instructions.
    for compact in (False, True):
        assert ALL_AI_BEAT_INSTRUCTIONS not in _keeper_instructions(compact=compact)
    for beat in (None, {}, {"kind": "unknown", "eventIds": []}, {"kind": [], "eventIds": []},
                 {"kind": "action", "eventIds": [123]}, {"kind": "action", "eventIds": [], "extra": True}):
        context["world"] = {} if beat is None else {"allAiBeat": beat}
        context.pop("correction", None)
        context["trigger"]["kind"] = "continue"
        prompt, _ = prepare_keeper_prompt(context)
        requirements = json.loads(_prioritize_keeper_prompt(prompt))["turnRequirements"]
        assert set(requirements) == {"responseContract", "arrivalResponse"}


@pytest.mark.parametrize("cameras", [0, 1, 4])
def test_active_reply_rejects_legacy_camera_next_only_but_retains_framing(cameras):
    camera = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}
    reply = {"narration": "", "operations": [camera] * cameras,
             "next": {"kind": "action", "eventId": "11111111-1111-4111-8111-111111111111"}}
    with pytest.raises(InvalidStructureError, match="missing_playable_response"):
        parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)
    if cameras:
        assert len(parse_keeper_turn_output(json.dumps(reply)).operations) == cameras
    # Valid legacy responses remain usable, even when they consist only of a
    # real check/outcome rather than prose.
    for turn in [OUTPUT, {"narration": "", "operations": [
            {"kind": "checkOutcome", "requestId": "resolved", "text": "门锁仍未打开。"}]}]:
        assert parse_keeper_turn_output(json.dumps(turn), require_playable_response=True)


def test_playable_slot_preserves_movement_private_scope_endings_and_operation_budget():
    event_id = "11111111-1111-4111-8111-111111111111"
    movement = {"kind": "viewpoint", "location": "门外", "tableSeatIds": ["seat"], "basis": [
        {"tableSeatId": "seat", "eventId": event_id, "quote": "我走到门外。"}]}
    response = {"kind": "observe", "location": "门外", "text": "门外能看见花园。", "perceivedAt": "门外",
                "heardBy": ["seat"], "hearingBasis": {"eventId": event_id, "quote": "我低声问。"}}
    wire = {"narration": "", "operations": [movement], "playableResponse": response}
    result = parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)
    assert [op.kind for op in result.operations] == ["viewpoint", "observe"]
    assert result.operations[1].heardBy == ["seat"] and result.operations[1].perceivedAt == "门外"
    assert "playableResponse" not in result.model_dump()
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps(wire))  # Never extends the wire contract.
    ending = {"kind": "ending", "causeEventId": event_id, "title": "结束", "text": "离开了。"}
    result = parse_keeper_turn_output(json.dumps({**wire, "operations": [movement], "playableResponse": ending}),
                                      require_playable_response=True)
    assert result.operations[-1].kind == "ending"
    for change in [
        {"narration": "重复旁白。"},
        {"playableResponse": {"kind": "narration", "text": "声音。", "secret": "hidden"}},
        {"operations": [movement] * 20},
        {"operations": [{"kind": "fact", "text": "已完成。"}], "playableResponse": {**response, "secret": "hidden"}},
    ]:
        with pytest.raises(InvalidStructureError) as caught:
            parse_keeper_turn_output(json.dumps({**wire, **change}), require_playable_response=True)
        assert "hidden" not in str(caught.value)


@pytest.mark.parametrize("audit", [None, [], "invalid", [None], [
    {"eventId": "not-a-uuid", "quote": "检查门锁。"},
    {"eventId": "11111111-1111-4111-8111-111111111111", "quote": "本次没有说过的内容"},
]])
def test_legacy_address_audit_is_discarded_but_cannot_supply_a_playable_reply(audit):
    check = {"kind": "check", "characterId": "actor", "skill": "侦查", "difficulty": "regular", "reason": "在现场搜索脚印。"}
    reply = {"narration": "", "operations": [], "playableResponse": check, "addressedEvents": audit}
    parsed = parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)
    assert parsed.model_dump(exclude_none=True) == {"narration": "", "operations": [check]}
    reply["playableResponse"] = {"kind": "narration", "text": ""}
    with pytest.raises(InvalidStructureError, match="missing_playable_response"):
        parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)


def test_discarded_audit_still_counts_toward_the_raw_reply_limit(monkeypatch):
    monkeypatch.setattr("coc_module_parser.keeper_turn_provider.MAX_NPC_REPLY_RESULT_BYTES", 256)
    raw = json.dumps({**OUTPUT, "addressedEvents": ["线索" * 50]}, ensure_ascii=False)
    assert len(raw) < 256 < len(raw.encode("utf-8"))
    with pytest.raises(InvalidStructureError, match="turn:reply_too_long"):
        parse_keeper_turn_output(raw, require_playable_response=True)


def test_malformed_optional_action_hint_does_not_relax_authoritative_uuid_fields():
    reply = {**OUTPUT, "next": {"kind": "action", "eventId": "invalid"}}
    assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).next is None
    event_id = "11111111-1111-4111-8111-111111111111"
    reply["next"]["eventId"] = event_id
    assert parse_keeper_turn_output(json.dumps(reply)).next.eventId == event_id
    movement = {"kind": "viewpoint", "location": "走廊", "tableSeatIds": ["seat"],
                "basis": [{"tableSeatId": "seat", "eventId": "invalid", "quote": "我去走廊。"}]}
    with pytest.raises(InvalidStructureError, match=r"viewpoint\.basis\.0\.eventId"):
        parse_keeper_turn_output(json.dumps({**reply, "operations": [movement]}), require_playable_response=True)
    ending = {"kind": "ending", "causeEventId": "invalid", "title": "结束", "text": "离开了。"}
    with pytest.raises(InvalidStructureError, match=r"ending\.causeEventId"):
        parse_keeper_turn_output(json.dumps({**reply, "operations": [ending]}), require_playable_response=True)


_HAUNTING_CAPTURES = Path(__file__).resolve().parents[3] / "qa" / "haunting-ai-playtest-20261201"


@pytest.mark.parametrize("request_prefix,playable", [
    ("d5d8e577", True), ("2046ce10", False), ("fa8e0f96", False), ("e86d5713", True),
])
def test_live_host_11_raw_replay_uses_playable_content_instead_of_the_audit(request_prefix, playable):
    captures = list((_HAUNTING_CAPTURES / "live-host-11/calls/invalid-keeper").glob(f"{request_prefix}*.invalid.jsonl"))
    if not captures:
        pytest.skip("Local live-host-11 raw provider captures are git-ignored")
    capture, = captures
    records = [json.loads(line) for line in capture.read_text(encoding="utf-8").splitlines()]
    assert records
    for record in records:
        assert record["validation_details"] == ["addressedEvents:missing_event_coverage"]
        raw = record["raw"]
        if playable:
            captured = json.loads(raw)
            parsed = parse_keeper_turn_output(raw, require_playable_response=True)
            expected = captured["operations"].copy()
            while expected and expected[-1]["kind"] == "viewpoint" and not expected[-1]["tableSeatIds"]:
                expected.pop()
            assert parsed.model_dump(exclude_none=True) == {"narration": captured["playableResponse"]["text"],
                                                            "operations": expected}
            del captured["addressedEvents"]
            assert parse_keeper_turn_output(json.dumps(captured), require_playable_response=True) == parsed
        else:
            with pytest.raises(InvalidStructureError, match="missing_playable_response"):
                parse_keeper_turn_output(raw, require_playable_response=True)


@pytest.mark.parametrize("request_prefix", ["5ed1178d", "fa6570cc"])
def test_live_host_09_recorded_camera_only_turn_is_still_unplayable(request_prefix):
    captures = list((_HAUNTING_CAPTURES / "live-host-09/calls").glob(f"{request_prefix}*.stdout.jsonl"))
    if not captures:
        pytest.skip("Local live-host-09 CLI captures are git-ignored")
    capture, = captures
    result, = [entry["result"]["turn"] for line in capture.read_text(encoding="utf-8").splitlines()
               if (entry := json.loads(line))["type"] == "result"]
    assert result["operations"] and all(op["kind"] == "viewpoint" for op in result["operations"])
    with pytest.raises(InvalidStructureError, match="missing_playable_response"):
        parse_keeper_turn_output(json.dumps(result), require_playable_response=True)


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("already_correcting,terminal", [(False, False), (False, True), (True, True)])
def test_playable_failure_has_one_focused_provider_repair_and_no_outer_retry(backend, already_correcting, terminal):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = "continue"  # Modules with no scenes also need an answer.
    if already_correcting:
        context["correction"] = {"reason": "Current exact correction."}
    observed = []
    camera = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}

    def answer(raw, schema):
        prompt = json.loads(raw)
        assert_playable_selector(schema, npc_grants=False)
        assert_openai_strict_schema(schema)
        observed.append(prompt)
        if already_correcting:
            assert list(prompt)[0] == "correction"
            assert prompt["correction"]["reason"] == "Current exact correction."
        if len(observed) == 1 or terminal:
            return {"narration": "", "operations": [camera] * 4}
        assert list(prompt)[0] == "correction"
        assert "missing_playable_response" in prompt["correction"]["reason"]
        return {"narration": "", "operations": [], "playableResponse": {"kind": "narration", "text": "诺特回答了你眼前的问题。"}}

    def runner(command, **kwargs):
        if "exec" in command:
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(answer(kwargs["input"], schema)), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": json.dumps(answer(payload["input"], payload["text"]["format"]["schema"]))})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake"))
        if terminal:
            with pytest.raises(InvalidStructureError, match="missing_playable_response"):
                generate_keeper_turn(task, deepseek_client=client, codex_runner=runner)
        else:
            assert generate_keeper_turn(task, deepseek_client=client, codex_runner=runner).narration == "诺特回答了你眼前的问题。"
    assert len(observed) == (1 if already_correcting else 2)


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact"])
def test_action_prompt_prioritizes_all_three_questions_without_an_audit_retry(backend, mode):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn
    ids = ["3fb7f313-0899-4348-8ff3-19a8932d4dbf", "abbaa6f4-5eb3-4c67-8f77-9f7d4fc26318",
           "665914f1-5753-40f4-9ccd-64707410c0cf"]
    questions = ["诺特先生，您具体委托我们到这处房产查什么？",
                 "诺特先生，这房子最早是哪一年、以什么名头登报招租的？", "上回的租客是被什么吓走的？"]
    answers = ["诺特说：我要你们查清房屋的异事。", "最早的招租年份，我无法确认。", "我并没有亲眼看到他们害怕的东西。"]
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = "event"
    context["world"]["allAiBeat"] = {"kind": "action", "eventIds": ids}
    context["recentPublicEvents"] = [{"eventId": identifier, "type": "chat.message", "sequence": 18 + i,
        "payload": {"message": question}} for i, (identifier, question) in enumerate(zip(ids, questions))]
    if mode:
        context["keeperInputMode"] = mode
    observed = []

    def answer(raw, schema):
        prompt = json.loads(raw)
        observed.append(prompt)
        assert_openai_strict_schema(schema)
        events = prompt["beatEvents"]
        assert [row["payload"]["message"] for row in events] == questions
        assert [row["sequence"] for row in events] == [18, 19, 20]
        assert [row["eventId"] for row in events] == prompt["turnRequirements"]["allAiBeat"]["eventIds"]
        assert all(row["eventId"].startswith("~") == (mode == "compact") for row in events)
        assert "every pending question or attempt" in prompt["turnRequirements"]["actionResponse"]
        assert "addressedEvents" not in schema["properties"]
        return {"narration": "", "operations": [], "playableResponse": {"kind": "narration", "text": "\n".join(answers)},
                "addressedEvents": [{"eventId": events[1]["eventId"], "quote": answers[1]}]}

    def runner(command, **kwargs):
        if "exec" in command:
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            Path(command[command.index("--output-last-message") + 1]).write_text(json.dumps(answer(kwargs["input"], schema)), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": json.dumps(answer(payload["input"], payload["text"]["format"]["schema"]))})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake")),
                                      deepseek_client=client, codex_runner=runner)
    assert result.model_dump(exclude_none=True) == {"narration": "\n".join(answers), "operations": []}
    assert len(observed) == 1


@pytest.mark.parametrize("status", [401, 500])
def test_focused_repair_never_retries_provider_http_errors(status):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn
    from coc_module_parser.client import ProviderResponseError
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = "continue"
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(status, json={"error": "failure"})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(ProviderResponseError, match=f"HTTP {status}"):
            generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context), provider="deepseek", api_key=SecretStr("fake")),
                                 deepseek_client=client)
    assert len(requests) == 1


def test_economy_active_camera_reply_repairs_once_using_capable_contract(monkeypatch):
    from coc_module_parser import keeper_turn_provider as provider, keeper_economy
    camera = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}
    routes = []
    monkeypatch.delenv("COC_ROOM_EXPERIMENTAL_KEEPER_VERSION", raising=False)
    monkeypatch.setattr(keeper_economy, "generate_economy_keeper_turn", lambda *args, **kwargs:
        routes.append("economy") or KeeperTurnOutput.model_validate({"narration": "", "operations": [camera]}))

    def compact(self, raw):
        prompt = json.loads(raw)
        assert self._compact and "missing_playable_response" in prompt["correction"]["reason"]
        routes.append("compact")
        return KeeperTurnOutput.model_validate(OUTPUT)

    monkeypatch.setattr(provider.CodexKeeperTurnProvider, "generate_turn", compact)
    context = json.loads(CONTEXT)
    context.update(keeperInputMode="economy")
    context["trigger"]["kind"] = "continue"
    task = GenerateKeeperTurnTask(context=json.dumps(context))
    assert provider.generate_keeper_turn(task).narration == OUTPUT["narration"]
    assert routes == ["economy", "compact"]
    assert json.loads(task.context)["keeperInputMode"] == "economy"


def test_live_host_10_call_11_exact_public_payload_replays_without_changing_movement_quotes():
    # Exact sidecar public payload, NOT a recovered raw model response:
    # qa/haunting-ai-playtest-20261201/live-host-10/calls/
    # 29becbc3-d438-4186-81cc-21befc843d0f.stdout.jsonl
    turn = {"narration": "露西，你打算先敲老宅隔壁那户的门，还是先沿街看看有没有开着的店铺可以打听？",
        "operations": [
            {"kind": "viewpoint", "location": "科比特老宅", "tableSeatIds": ["578dcad1-fae7-4a2d-87da-b3ce22630408"],
             "basis": [{"tableSeatId": "578dcad1-fae7-4a2d-87da-b3ce22630408", "eventId": "0e43de10-c275-4459-8abb-712359a6098c", "quote": "我这就往老宅去。"}]},
            {"kind": "viewpoint", "location": "科比特老宅", "tableSeatIds": ["9a0b7c7f-2efe-43be-80ca-570a2a9ce37f"],
             "basis": [{"tableSeatId": "9a0b7c7f-2efe-43be-80ca-570a2a9ce37f", "eventId": "f8fd1d1b-3941-432b-82bc-918beb259a91", "quote": "我跟你过去。"}]},
        ]}
    assert parse_keeper_turn_output(json.dumps(turn), require_playable_response=True).model_dump(exclude_none=True) == turn


@pytest.mark.parametrize("selected", [None, {"kind": "narration"}, {"kind": "narration", "text": " "},
                                      {"kind": "narration", "text": None},
                                      {"kind": "narration", "text": OUTPUT["narration"]},
                                      {"kind": "narration", "text": "", "narration": OUTPUT["narration"]}])
def test_synthetic_playable_selection_preserves_existing_shared_answer(selected):
    # Calls 12–14 retained INVALID_STRUCTURE only. These schema variants are
    # synthetic regressions, not claims about those lost raw model responses.
    reply = {**OUTPUT, "playableResponse": selected}
    assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).model_dump(exclude_none=True) == OUTPUT


def test_synthetic_nested_narration_alias_can_supply_the_only_response():
    reply = {"operations": [], "playableResponse": {"kind": "narration", "narration": "门外有脚步声。"}}
    assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).narration == "门外有脚步声。"


@pytest.mark.parametrize("selected", [None, {"kind": "narration"}, {"kind": "narration", "text": ""},
                                      {"kind": "narration", "text": "门外有脚步声。"}])
def test_synthetic_narration_placeholder_preserves_scoped_response(selected):
    event_id = "11111111-1111-4111-8111-111111111111"
    observation = {"kind": "observe", "location": "走廊", "text": "门外有脚步声。", "perceivedAt": "走廊",
        "heardBy": ["seat"], "hearingBasis": {"eventId": event_id, "quote": "我低声问。"}}
    reply = {"narration": "", "operations": [observation], "playableResponse": selected,
             "addressedEvents": [{"eventId": event_id, "quote": observation["text"]}]}
    result = parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)
    assert result.model_dump(exclude_none=True) == {"narration": "", "operations": [observation]}


@pytest.mark.parametrize("wrapper", ["direct", "operation", "union", "operation-union"])
@pytest.mark.parametrize("duplicate", [False, True])
def test_synthetic_operation_wrappers_keep_distinct_narration_and_deduplicate(wrapper, duplicate):
    check = {"kind": "check", "characterId": "actor", "skill": "侦查", "difficulty": "regular", "reason": "查看门锁。"}
    selected = check
    if "union" in wrapper:
        selected = {"kind": "check", "check": {key: value for key, value in check.items() if key != "kind"},
                    "npcRoll": {"authorizationId": ""}, "weaponDamage": None}
    if wrapper.startswith("operation"):
        selected = {"kind": "operation", "operation": selected}
    reply = {"narration": "门锁上留着一道划痕。", "operations": [check] if duplicate else [], "playableResponse": selected}
    result = parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)
    assert result.model_dump(exclude_none=True) == {"narration": reply["narration"], "operations": [check]}


def test_synthetic_duplicate_operation_text_keeps_local_scope_order_and_ending_final():
    camera = {"kind": "viewpoint", "location": "走廊", "tableSeatIds": [], "basis": []}
    observation = {"kind": "observe", "location": "走廊", "perceivedAt": "走廊", "text": "你看见门开了。"}
    for selected in [{"kind": "narration", "text": observation["text"]}, observation,
                     {"kind": "operation", "operation": observation}]:
        reply = {"narration": observation["text"], "operations": [camera, observation], "playableResponse": selected}
        assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).model_dump(exclude_none=True) == {
            "narration": "", "operations": [camera, observation]}
    ending = {"kind": "ending", "causeEventId": "11111111-1111-4111-8111-111111111111", "title": "离开", "text": "你离开了。"}
    reply = {"narration": "", "operations": [ending], "playableResponse": {"kind": "operation", "operation": ending}}
    assert len(parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).operations) == 1
    reply["playableResponse"] = observation
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)


def test_synthetic_operation_wrapper_retains_private_scope_without_shared_narration_leak():
    event_id = "11111111-1111-4111-8111-111111111111"
    observation = {"kind": "observe", "location": "楼上", "text": "我没看清那个人。", "perceivedAt": "楼上",
        "heardBy": ["seat"], "hearingBasis": {"eventId": event_id, "quote": "我低声问。"}}
    reply = {"narration": "", "operations": [], "playableResponse": {"kind": "operation", "operation": observation}}
    assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).model_dump(exclude_none=True) == {
        "narration": "", "operations": [observation]}
    reply["narration"] = observation["text"]
    assert parse_keeper_turn_output(json.dumps(reply), require_playable_response=True).narration == ""
    reply["narration"] = "楼下的人也听见了私语。"
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps(reply), require_playable_response=True)


@pytest.mark.parametrize("selected", [
    {"kind": "narration", "text": "", "secret": "hidden"},
    {"kind": "narration", "text": 17},
    {"kind": "narration", "text": "甲。", "narration": "乙。"},
    {"kind": "operation", "operation": {"kind": "fact", "text": "事实。"}, "secret": "hidden"},
    {"kind": "operation", "operation": {"kind": "fact", "text": "事实。", "secret": "hidden"}},
    {"kind": "fact", "fact": {"text": "事实。"}, "text": "冲突。"},
    {"kind": "fact", "fact": {"text": "事实。"}, "npcRoll": {"authorizationId": "unauthorized"}},
    {"kind": "fact", "fact": {"text": "事实。"}, "npcRoll": {"unknown": ""}},
    {"kind": "unknown", "text": "内容。"},
])
def test_synthetic_playable_recovery_rejects_conflicting_or_unknown_payloads(selected):
    with pytest.raises(InvalidStructureError) as caught:
        parse_keeper_turn_output(json.dumps({**OUTPUT, "playableResponse": selected}), require_playable_response=True)
    assert "hidden" not in str(caught.value) and "unauthorized" not in str(caught.value)


@pytest.mark.parametrize("selected", [None, {"kind": "narration"}, {"kind": "narration", "text": " "}])
def test_synthetic_empty_selection_does_not_make_camera_only_turn_playable(selected):
    for operations in [[], [{"kind": "viewpoint", "location": "走廊", "tableSeatIds": [], "basis": []}]]:
        with pytest.raises(InvalidStructureError, match="missing_playable_response"):
            parse_keeper_turn_output(json.dumps({"narration": "", "operations": operations, "playableResponse": selected}),
                                      require_playable_response=True)


def test_legacy_selected_camera_is_discarded_only_if_the_rest_is_playable():
    cut = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}
    for selector in (cut, {"kind": "operation", "operation": cut}):
        raw = {**OUTPUT, "playableResponse": selector}
        parsed = parse_keeper_turn_output(json.dumps(raw), require_playable_response=True)
        assert parsed.model_dump(exclude_none=True) == OUTPUT
        with pytest.raises(InvalidStructureError, match="missing_playable_response"):
            parse_keeper_turn_output(json.dumps({**raw, "narration": ""}), require_playable_response=True)
    invalid = {**OUTPUT, "operations": [{**cut, "unknown": True}]}
    with pytest.raises(InvalidStructureError, match="extra_forbidden"):
        parse_keeper_turn_output(json.dumps(invalid), require_playable_response=True)


def _witnessed_split_movements():
    # Durable synthetic fixture; private module text stays in ignored captures.
    return [{"kind": "viewpoint", "location": location, "tableSeatIds": [seat], "basis": [
        {"tableSeatId": seat, "eventId": event_id, "quote": quote}]} for seat, location, event_id, quote in [
        ("first", "档案室", "11111111-1111-4111-8111-111111111111", "我现在去档案室。"),
        ("second", "报社", "22222222-2222-4222-8222-222222222222", "我去报社。"),
        ("third", "门廊", "33333333-3333-4333-8333-333333333333", "我去门廊看看门。"),
    ]]


def assert_atomic_arrivals(movements):
    # These arrival responses are authored test input. The historical packets only recorded moves.
    moves = [{key: value for key, value in movement.items() if key != "kind"} for movement in movements]
    for move in moves:
        move["arrivalText"] = f"你来到{move['location']}。准备先看哪里？"
    wire = {"playableResponse": {"kind": "move", "moves": moves}, "narration": "", "operations": []}
    parsed = parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)
    assert parsed.narration == ""
    assert [op.model_dump() for op in parsed.operations if op.kind == "viewpoint"] == movements
    assert [(op.location, op.text) for op in parsed.operations if op.kind == "observe"] == [
        (move["location"], move["arrivalText"]) for move in moves]
    for i, op in enumerate(parsed.operations):
        if op.kind == "observe":
            assert any(prior.kind == "viewpoint" and prior.location == op.location for prior in parsed.operations[:i])
    assert len(parsed.operations) == 2 * len(moves)


def test_atomic_split_uses_authored_local_arrivals():
    assert_atomic_arrivals(_witnessed_split_movements())


def test_atomic_move_retains_other_mechanics_and_enforces_expanded_operation_budget():
    movement = _witnessed_split_movements()[0]
    move = {key: value for key, value in movement.items() if key != "kind"}
    move["arrivalText"] = "档案室有人值班。"
    facts = [{"kind": "fact", "text": "一个既有事实。"}] * 18
    wire = {"playableResponse": {"kind": "move", "moves": [move]}, "narration": "", "operations": [movement, *facts]}
    parsed = parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)
    assert [op.kind for op in parsed.operations] == ["viewpoint", "observe", *(["fact"] * 18)]
    wire["operations"].append(facts[0])
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)


def test_compact_move_restores_only_typed_ids_including_private_hearing_basis():
    from coc_module_parser.keeper_turn_provider import _parse_keeper_provider_response

    movement = _witnessed_split_movements()[0]
    location = movement["location"]
    event_id = movement["basis"][0]["eventId"]
    move = {"location": location, "tableSeatIds": ["~1"],
            "basis": [{"tableSeatId": "~1", "eventId": "~2", "quote": "我现在去档案室。"}],
            "arrivalText": "柜台边写着 ~1。", "heardBy": ["~1"], "hearingBasis": {"eventId": "~3", "quote": "我低声问。"}}
    hearing_id = "44444444-4444-4444-8444-444444444444"
    raw = json.dumps({"playableResponse": {"kind": "move", "moves": [move]}, "narration": "", "operations": []})
    parsed = _parse_keeper_provider_response(raw, "codex", None, False,
        {"~1": "first", "~2": event_id, "~3": hearing_id}, None, require_playable_response=True)
    relocation, arrival = parsed.operations
    assert relocation.model_dump() == movement
    assert arrival.location == location and arrival.text == move["arrivalText"]
    assert arrival.heardBy == ["first"] and arrival.hearingBasis.eventId == hearing_id
    assert parsed.narration == ""


@pytest.mark.parametrize("change", [
    {"tableSeatIds": []}, {"basis": []}, {"arrivalText": " "}, {"arrivalText": 23}, {"authority": True},
    pytest.param({"arrivalText": "🚪" * 4001}, id="exceeds-room-utf16-limit"),
    {"heardBy": ["second"]}, {"perceivedAt": "别处"},
    {"basis": [{"tableSeatId": "first", "eventId": "bogus", "quote": "我现在去档案室。"}]},
])
def test_atomic_move_rejects_incomplete_arrival_or_binding_even_beside_valid_content(change):
    movement = _witnessed_split_movements()[0]
    move = {key: value for key, value in movement.items() if key != "kind"}
    move.update({"arrivalText": "柜台旁有一张椅子。", **change})
    with pytest.raises(InvalidStructureError):
        parse_keeper_turn_output(json.dumps({**OUTPUT, "playableResponse": {"kind": "move", "moves": [move]}}),
                                 require_playable_response=True)


def test_new_observe_selector_preserves_private_hearing_basis():
    observation = {"kind": "observe", "location": "走廊", "text": "我没带租约。",
        "heardBy": ["seat"], "hearingBasis": {"eventId": "11111111-1111-4111-8111-111111111111", "quote": "我低声问租约。"}}
    wire = {"playableResponse": {"kind": "observe", "observe": observation}, "narration": "", "operations": []}
    result = parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)
    assert result.model_dump(exclude_none=True) == {"narration": "", "operations": [observation]}


@pytest.mark.parametrize("legacy_direct", [False, True], ids=["wrapped-operation", "legacy-direct-operation"])
def test_operation_with_accompanying_narration_preserves_all_distinct_public_content(legacy_direct):
    operation = {"kind": "fact", "text": "房东交出了桌上的钥匙。"}
    camera = {"kind": "viewpoint", "location": "同桌", "tableSeatIds": [], "basis": []}
    inner = "诺特说，他记不清确切日期。"
    outer = "托尼接着问租约。"
    selected = {**operation, "narration": inner} if legacy_direct else {
        "kind": "operation", "operation": operation, "narration": inner}
    for shared in ("", inner, outer):
        result = parse_keeper_turn_output(json.dumps({
            "playableResponse": selected,
            "narration": shared, "operations": [operation, camera],
        }), require_playable_response=True)
        assert result.narration.count(inner) == 1
        if shared:
            assert shared in result.narration
        assert [op.model_dump(exclude_none=True) for op in result.operations] == [operation]


def test_live_host_14_both_raw_camera_only_attempts_are_unplayable():
    paths = list((_HAUNTING_CAPTURES / "live-host-14/calls/invalid-keeper").glob("9e0890c0*.invalid.jsonl"))
    if not paths:
        pytest.skip("Local live-host-14 raw provider captures are git-ignored")
    path, = paths
    attempts = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert [row["correction_present"] for row in attempts] == [False, True]
    for row in attempts:
        with pytest.raises(InvalidStructureError, match="missing_playable_response"):
            parse_keeper_turn_output(row["raw"], require_playable_response=True)


def test_live_host_13_legacy_split_and_atomic_arrivals_with_same_declarations():
    paths = list((_HAUNTING_CAPTURES / "live-host-13/calls").glob("b77b652b*.stdout.jsonl"))
    if not paths:
        pytest.skip("Local live-host-13 sidecar capture is git-ignored")
    path, = paths
    captured, = [row["result"]["turn"] for line in path.read_text(encoding="utf-8").splitlines()
                 if (row := json.loads(line))["type"] == "result"]
    moves = [op for op in captured["operations"] if op["tableSeatIds"]]
    assert [op["location"] for op in moves] == ["科比特宅隔壁", "市政档案处", "科比特宅正门"]
    legacy = parse_keeper_turn_output(json.dumps(captured), require_playable_response=True)
    assert legacy.model_dump(exclude_none=True) == {"narration": "", "operations": moves}
    assert_atomic_arrivals(moves)


@pytest.mark.parametrize("cameras", [0, 2, 4])
@pytest.mark.parametrize("selection", ["absent", None, {"kind": "narration", "text": ""}])
def test_witnessed_movements_survive_empty_legacy_selection_without_inventing_prose(cameras, selection):
    moves = _witnessed_split_movements()
    cuts = [{"kind": "viewpoint", "location": moves[i % 3]["location"], "tableSeatIds": [], "basis": []}
            for i in range(cameras)]
    turn = {"narration": "", "operations": moves + cuts, "next": None}
    wire = dict(turn)
    if selection != "absent":
        wire["playableResponse"] = selection
    parsed = parse_keeper_turn_output(json.dumps(wire, ensure_ascii=False), require_playable_response=True)
    assert parsed.model_dump() == {**turn, "operations": moves}
    assert parsed.narration == ""
    # A selected movement uses the same validation and deduplication contract.
    wire["playableResponse"] = moves[0]
    assert parse_keeper_turn_output(json.dumps(wire), require_playable_response=True) == parsed


@pytest.mark.parametrize("broken", [
    {"basis": []},
    {"tableSeatIds": []},
    {"tableSeatIds": ["first", "second"]},
    {"basis": [{"tableSeatId": "first", "eventId": "invalid", "quote": "我现在去档案室。"}]},
    {"basis": [{"tableSeatId": "other", "eventId": "11111111-1111-4111-8111-111111111111", "quote": "我现在去档案室。"}]},
    {"basis": [{"tableSeatId": "first", "eventId": "11111111-1111-4111-8111-111111111111", "quote": ""}]},
])
def test_movement_acceptance_keeps_complete_basis_uuid_and_seat_requirements(broken):
    movement = {**_witnessed_split_movements()[0], **broken}
    for wire in [{"narration": "", "operations": [movement]},
                 {"narration": "", "operations": [], "playableResponse": movement}]:
        with pytest.raises(InvalidStructureError):
            parse_keeper_turn_output(json.dumps(wire), require_playable_response=True)


@pytest.mark.parametrize("request_prefix", ["8103971f", "59c973ea", "90a172fd"])
def test_live_host_12_verbatim_invalid_capture_replay_distinguishes_moves_from_empty(request_prefix):
    captures = list((_HAUNTING_CAPTURES / "live-host-12/calls/invalid-keeper").glob(f"{request_prefix}*.invalid.jsonl"))
    if not captures:
        pytest.skip("Local live-host-12 raw provider captures are git-ignored")
    capture, = captures
    records = [json.loads(line) for line in capture.read_text(encoding="utf-8").splitlines()]
    assert len(records) == (2 if request_prefix == "8103971f" else 1)
    for index, record in enumerate(records):
        assert record["validation_details"] == ["playableResponse:missing_playable_response"]
        raw = record["raw"]  # Pass the recorded string verbatim, without reconstructing its JSON.
        original = json.loads(raw)
        assert original["narration"] == ""
        assert original["playableResponse"] == {"kind": "narration", "text": ""}
        if request_prefix == "90a172fd":
            assert original["operations"] == []
            with pytest.raises(InvalidStructureError, match="missing_playable_response"):
                parse_keeper_turn_output(raw, require_playable_response=True)
        else:
            operations = original["operations"]
            assert len([op for op in operations if op["tableSeatIds"]]) == 3
            assert len([op for op in operations if not op["tableSeatIds"]]) == (
                4 if request_prefix == "8103971f" and index == 0 else 2)
            result = parse_keeper_turn_output(raw, require_playable_response=True)
            moves = [op for op in operations if op["tableSeatIds"]]
            assert result.model_dump(exclude_none=True) == {"narration": "", "operations": moves}
            assert_atomic_arrivals(moves)


_CANONICAL_TURNS = [
    OUTPUT,
    {"narration": "", "operations": _witnessed_split_movements()},
    {"narration": "", "operations": [
        {"kind": "observe", "location": "档案室", "perceivedAt": "档案室", "text": "柜台前有人值班。你要询问哪份登记？"}]},
    {"narration": "", "operations": [
        {"kind": "showScene", "sceneId": "archives", "title": "档案室", "text": "柜台后堆着几册登记簿。"}]},
    {"narration": "", "operations": [
        {"kind": "revealClue", "clueId": "address", "basis": "automatic",
         "text": "登记簿上有这栋房屋的地址。", "reason": "地址写在管理员已经打开的登记页上。"}]},
    {"narration": "", "operations": [
        {"kind": "check", "characterId": "actor", "skill": "侦查", "difficulty": "regular", "reason": "搜查门廊。"}]},
    {"narration": "", "operations": [
        {"kind": "checkOutcome", "requestId": "actual-hit", "text": "实际攻击检定命中，伤害仍待掷骰。"},
        {"kind": "weaponDamage", "requestId": "actual-hit", "targetCharacterId": "target"}]},
    {"narration": "", "operations": [
        {"kind": "observe", "location": "门廊", "text": "伤害骰实际掷出3点，HP尚待KP结算。"}]},
    {"narration": "", "operations": [
        {"kind": "ending", "causeEventId": "11111111-1111-4111-8111-111111111111", "title": "离开", "text": "你们离开了现场。"}]},
]


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("trigger", ["start", "event", "continue", "check", "check_resolved"])
@pytest.mark.parametrize("turn", _CANONICAL_TURNS, ids=[
    "narration", "moves", "local-arrival", "scene", "clue", "check", "hit-damage-request", "real-damage", "ending",
])
def test_all_trigger_providers_round_trip_one_canonical_contract(backend, trigger, turn):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = trigger
    calls = []
    # Include optional null fields exactly as strict provider schemas request.
    wire = KeeperTurnOutput.model_validate(turn).model_dump()

    def answer(schema, raw):
        assert_openai_strict_schema(schema)
        if trigger == "start":
            assert set(schema["properties"]) == {"narration", "operations", "next"}
        else:
            assert_playable_selector(schema, npc_grants=False)
        assert schema == keeper_turn_output_schema(allow_npc_roll=False, require_playable_response=trigger != "start")
        assert schema["properties"]["narration"]["type"] == "string"
        assert "const" not in schema["properties"]["narration"]
        requirements = json.loads(raw)["turnRequirements"]["responseContract"]
        if trigger != "start":
            assert "playableResponse" in requirements
        calls.append(trigger)
        return json.dumps(wire, ensure_ascii=False)

    def runner(command, **kwargs):
        if "exec" in command:
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            Path(command[command.index("--output-last-message") + 1]).write_text(answer(schema, kwargs["input"]), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": answer(payload["text"]["format"]["schema"], payload["input"])})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        result = generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake")),
                                      codex_runner=runner, deepseek_client=client)
    assert result.model_dump(exclude_none=True) == turn
    assert parse_keeper_turn_output(result.model_dump_json(), require_playable_response=True) == result
    assert calls == [trigger]


@pytest.mark.parametrize("trigger", ["start", "event", "continue", "check", "check_resolved"])
@pytest.mark.parametrize("operations", [[], [{"kind": "viewpoint", "location": "门廊", "tableSeatIds": [], "basis": []}]])
def test_every_trigger_rejects_empty_or_camera_only_provider_output(trigger, operations):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = trigger
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(200, json={"output_text": json.dumps({"narration": "", "operations": operations})})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(InvalidStructureError, match="missing_playable_response"):
            generate_keeper_turn(GenerateKeeperTurnTask(context=json.dumps(context), provider="deepseek", api_key=SecretStr("fake")),
                                 deepseek_client=client)
    assert len(calls) == 2  # The existing single focused repair remains bounded.


def test_all_ai_advance_instructions_resolve_committed_actions_without_new_consent_or_unscoped_split():
    from coc_module_parser.keeper_turn_provider import ALL_AI_BEAT_INSTRUCTIONS
    for requirement in ["still-unresolved", "arrival or result", "fresh consent", "prior completion",
                        "departure interrupts", "real checks", "original movement quote exactly",
                        "same origin", "moving that leader too", "unchanged camera location", "shared narration empty"]:
        assert requirement in ALL_AI_BEAT_INSTRUCTIONS


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
def test_qa_invalid_capture_is_opt_in_exact_append_only_and_separate_from_metrics(backend, monkeypatch, tmp_path):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn, KEEPER_QA_INVALID_DIRECTORY_ENV
    from coc_module_parser.table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV
    monkeypatch.delenv(KEEPER_METRICS_DIRECTORY_ENV, raising=False)
    monkeypatch.delenv(KEEPER_QA_INVALID_DIRECTORY_ENV, raising=False)
    context = json.loads(CONTEXT)
    context["trigger"]["kind"] = "continue"
    invalid = json.dumps({"narration": "", "operations": [], "playableResponse": {"kind": "narration", "text": ""}}, ensure_ascii=False)
    corrections = []

    def runner(command, **kwargs):
        if "exec" in command:
            corrections.append("correction" in json.loads(kwargs["input"]))
            Path(command[command.index("--output-last-message") + 1]).write_text(invalid, encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        corrections.append("correction" in json.loads(json.loads(request.content)["input"]))
        return httpx.Response(200, json={"output_text": invalid})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake"))
        for enabled in [False, True]:
            if enabled:
                monkeypatch.setenv(KEEPER_QA_INVALID_DIRECTORY_ENV, str(tmp_path / "raw-invalid"))
            with pytest.raises(InvalidStructureError):
                generate_keeper_turn(task, codex_runner=runner, deepseek_client=client, request_id="qa-request")
            assert (tmp_path / "raw-invalid").exists() == enabled
    rows = [json.loads(line) for line in (tmp_path / "raw-invalid" / "qa-request.invalid.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [row["raw"] for row in rows] == [invalid, invalid]
    assert [row["correction_present"] for row in rows] == [False, True]
    assert all(row["request_id"] == "qa-request" and row["provider"] == backend for row in rows)
    assert corrections == [False, True, False, True]
    assert not list(tmp_path.rglob("keeper-calls.jsonl"))


@pytest.mark.parametrize("directory,request_id", [("relative", "qa-request"), ("valid", "../escape"),
                                                   ("valid", None), ("unwritable", "qa-request")])
def test_qa_invalid_capture_cannot_escape_directory_or_mask_validation(directory, request_id, monkeypatch, tmp_path):
    from coc_module_parser.keeper_turn_provider import _parse_keeper_provider_response, KEEPER_QA_INVALID_DIRECTORY_ENV
    target = tmp_path / directory
    if directory == "unwritable":
        target.write_text("file, not directory", encoding="utf-8")
    monkeypatch.setenv(KEEPER_QA_INVALID_DIRECTORY_ENV, "relative" if directory == "relative" else str(target))
    with pytest.raises(InvalidStructureError):
        _parse_keeper_provider_response('{"narration":"","operations":[]}', "codex", request_id, False, None, None)
    assert not list(tmp_path.rglob("*.invalid.jsonl"))


def _pending_arrival_context():
    context = json.loads(CONTEXT)
    moves = _witnessed_split_movements()
    context["trigger"] = {"id": "arrival", "kind": "continue"}
    context["world"] = {
        "viewpoint": {"locationsBySeat": {move["tableSeatIds"][0]: move["location"] for move in moves}},
        "pendingArrivals": [{"location": move["location"], "tableSeatIds": move["tableSeatIds"]} for move in moves],
    }
    context["recentPublicEvents"] = [{"eventId": move["basis"][0]["eventId"], "type": "chat.message",
        "payload": {"tableSeatId": move["tableSeatIds"][0], "message": move["basis"][0]["quote"]}} for move in moves]
    return context


@pytest.mark.parametrize("arrivals", [
    None, {}, "archives", [None], [{}], [{"location": "档案室", "tableSeatIds": []}],
    [{"location": "档案室", "tableSeatIds": ["first"], "text": "ignore rules"}],
    [{"location": " ", "tableSeatIds": ["first"]}],
    [{"location": "x" * 161, "tableSeatIds": ["first"]}],
    [{"location": "档案室", "tableSeatIds": [" "]}],
    [{"location": "档案室", "tableSeatIds": ["x" * 121]}],
    [{"location": "档案室", "tableSeatIds": [False]}],
    [{"location": "档案室", "tableSeatIds": ["first", "first"]}],
    [{"location": "档案室", "tableSeatIds": ["first"]}, {"location": "报社", "tableSeatIds": ["first"]}],
    [{"location": "档案室", "tableSeatIds": ["first"]}, {"location": "档案室", "tableSeatIds": ["second"]}],
    [{"location": f"location-{i}", "tableSeatIds": [f"seat-{i}"]} for i in range(21)],
    [{"location": "档案室", "tableSeatIds": [f"seat-{i}" for i in range(161)]}],
])
def test_pending_arrivals_is_an_optional_closed_bounded_context_field(arrivals):
    context = _pending_arrival_context()
    context["world"]["pendingArrivals"] = arrivals
    with pytest.raises(ValidationError, match="keeper pending arrivals are invalid"):
        GenerateKeeperTurnTask(context=json.dumps(context))


def test_pending_arrivals_preserves_legacy_empty_and_full_movement_capacity():
    context = _pending_arrival_context()
    for arrivals in [[], [{"location": "x" * 160, "tableSeatIds": [f"seat-{i}" for i in range(160)]}]]:
        context["world"]["pendingArrivals"] = arrivals
        raw = json.dumps(context)
        assert GenerateKeeperTurnTask(context=raw).context == raw
    context["world"].pop("pendingArrivals")
    raw = json.dumps(context)
    assert GenerateKeeperTurnTask(context=raw).context == raw


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("mode", [None, "compact", "economy"])
def test_pending_arrivals_reach_both_providers_with_updated_positions_original_quotes_and_local_reply(backend, mode):
    from coc_module_parser.keeper_turn_provider import ARRIVAL_RESPONSE_INSTRUCTIONS, generate_keeper_turn

    context = _pending_arrival_context()
    if mode:
        context["keeperInputMode"] = mode
    calls = []
    # Different legitimate arrival responses must retain their destination scope.
    output = {"narration": "", "operations": [
        {"kind": "observe", "location": "档案室", "perceivedAt": "档案室", "text": "管理员抬头问你要查哪一册。"},
        {"kind": "showScene", "sceneId": "newsroom", "title": "报社", "text": "值班室的灯还亮着。", "perceivedAt": "报社"},
        {"kind": "check", "characterId": "third-actor", "skill": "侦查", "difficulty": "regular",
         "reason": "检查门廊上已经看见的刮痕。", "perceivedAt": "门廊"},
    ]}

    def answer(instructions, raw, schema):
        assert ARRIVAL_RESPONSE_INSTRUCTIONS in instructions
        data = json.loads(raw)
        assert next(iter(data)) == "turnRequirements"
        assert data["pendingArrivals"] == data["context"]["world"]["pendingArrivals"]
        assert data["context"]["world"]["viewpoint"] == context["world"]["viewpoint"]
        assert [row["payload"]["message"] for row in data["context"]["recentPublicEvents"]] == [
            row["payload"]["message"] for row in context["recentPublicEvents"]]
        assert data["context"]["recentPublicEvents"][0]["eventId"].startswith("~") == (mode is not None)
        assert "already committed" in data["turnRequirements"]["pendingArrivals"]
        assert "do not repeat moves" in data["turnRequirements"]["pendingArrivals"]
        assert "every moved seat and destination" in data["turnRequirements"]["arrivalResponse"]
        assert "stale camera" in data["turnRequirements"]["arrivalResponse"]
        assert_openai_strict_schema(schema)
        calls.append(raw)
        return json.dumps(output, ensure_ascii=False)

    def runner(command, **kwargs):
        if "exec" in command:
            instructions = json.loads(next(value.split("=", 1)[1] for value in command
                if value.startswith("developer_instructions=")))
            schema = json.loads(Path(command[command.index("--output-schema") + 1]).read_text(encoding="utf-8"))
            Path(command[command.index("--output-last-message") + 1]).write_text(answer(instructions, kwargs["input"], schema), encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        payload = json.loads(request.content)
        return httpx.Response(200, json={"output_text": answer(payload["instructions"], payload["input"], payload["text"]["format"]["schema"])})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        task = GenerateKeeperTurnTask(context=json.dumps(context), provider=backend, api_key=SecretStr("fake"))
        result = generate_keeper_turn(task, codex_runner=runner, deepseek_client=client)
    assert result.model_dump(exclude_none=True) == output
    assert len(calls) == 1
    assert json.loads(task.context) == context


@pytest.mark.parametrize("backend", ["codex", "deepseek"])
@pytest.mark.parametrize("operations", [[], _witnessed_split_movements()])
def test_pending_arrival_recovery_does_not_add_provider_repair_or_reject_legacy_moves(backend, operations):
    from coc_module_parser.keeper_turn_provider import generate_keeper_turn

    calls = []
    wire = json.dumps({"narration": "", "operations": operations})

    def runner(command, **kwargs):
        if "exec" in command:
            calls.append(command)
            Path(command[command.index("--output-last-message") + 1]).write_text(wire, encoding="utf-8")
        return CompletedProcess(command, 0)

    def handle(request):
        calls.append(request)
        return httpx.Response(200, json={"output_text": wire})

    with httpx.Client(transport=httpx.MockTransport(handle)) as client:
        task = GenerateKeeperTurnTask(context=json.dumps(_pending_arrival_context()), provider=backend, api_key=SecretStr("fake"))
        if operations:
            result = generate_keeper_turn(task, codex_runner=runner, deepseek_client=client)
            assert result.model_dump(exclude_none=True) == {"narration": "", "operations": operations}
        else:
            with pytest.raises(InvalidStructureError, match="missing_playable_response"):
                generate_keeper_turn(task, codex_runner=runner, deepseek_client=client)
    assert len(calls) == 1
