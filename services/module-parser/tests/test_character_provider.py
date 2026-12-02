from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

import httpx
import pytest

from coc_module_parser.character_provider import (
    ACTION_INSTRUCTIONS,
    SCOPED_CHARACTER_INSTRUCTIONS,
    WEAPON_IDS,
    OCCUPATION_PROFILE_IDS,
    CharacterDraftProviderOutputV1,
    CHARACTER_DRAFT_INSTRUCTIONS,
    CodexCharacterDraftProvider,
    DeepSeekCharacterDraftProvider,
    GenerateCharacterDraftTaskV1,
    character_draft_output_schema,
    character_action_output_schema,
    generate_character_draft,
)
from coc_module_parser.cli import run_stream
from coc_module_parser.client import (
    EmptyResponseError,
    InvalidStructureError,
    ProviderResponseError,
    TruncatedResponseError,
)


def _draft_payload() -> dict[str, object]:
    return {
        "name": "Evelyn Ward",
        "occupation": "Antiquarian",
        "age": 32,
        "residence": "Boston",
        "birthplace": "Providence",
        "characteristics": {
            "str": 50,
            "con": 50,
            "siz": 60,
            "dex": 55,
            "app": 60,
            "int": 70,
            "pow": 60,
            "edu": 75,
            "luck": 50,
        },
        "skills": [
            {
                "name": "Library Use",
                "specialization": None,
                "baseValue": 20,
                "value": 70,
                "checked": False,
            },
            {
                "name": "Cthulhu Mythos",
                "specialization": None,
                "baseValue": 0,
                "value": 5,
                "checked": False,
            },
        ],
        "inventory": [
            {
                "name": "Notebook",
                "quantity": 1,
                "description": "Field notes.",
                "equipped": True,
            }
        ],
        "background": {
            "personalDescription": "Careful and impeccably dressed.",
            "ideologyAndBeliefs": "Knowledge should be preserved.",
            "significantPeople": "Professor Hale",
            "meaningfulLocations": "The university archive",
            "treasuredPossessions": "A brass bookmark",
            "traits": "Patient",
            "injuriesAndScars": "",
            "phobiasAndManias": "",
            "arcaneTomesSpellsAndArtifacts": "",
            "encountersWithStrangeEntities": "",
        },
        "notes": "AI draft; review before publishing.",
    }


def _task(**updates: object) -> GenerateCharacterDraftTaskV1:
    payload: dict[str, object] = {
        "provider": "deepseek",
        "model": "draft-test-model",
        "prompt": "Create a cautious 1920s antiquarian.",
        "playerName": "Alice",
        "ownerSeatId": "seat:alice",
        "apiKey": "CHARACTER-SECRET-KEY",
    }
    payload.update(updates)
    return GenerateCharacterDraftTaskV1.model_validate(payload)


def _completed(text: str) -> dict[str, object]:
    return {
        "status": "completed",
        "output": [
            {
                "type": "message",
                "status": "completed",
                "content": [{"type": "output_text", "text": text}],
            }
        ],
    }


def _events(stream: io.StringIO) -> list[dict[str, object]]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


@pytest.mark.parametrize("timeout_seconds, expected_timeout", [
    (None, 1_500.0), (45.5, 45.5), (900.0, 900.0), (2_400.0, 2_400.0),
])
def test_codex_character_batch_preserves_runner_timeout(
    monkeypatch: pytest.MonkeyPatch, timeout_seconds: float | None, expected_timeout: float,
) -> None:
    calls: list[tuple[list[str], dict[str, object]]] = []

    def runner(command: list[str], **options: object) -> subprocess.CompletedProcess[str]:
        calls.append((command, options))
        if command[1] == "exec":
            result_path = Path(command[command.index("--output-last-message") + 1])
            result_path.write_text(json.dumps(_draft_payload()), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)

    options = {} if timeout_seconds is None else {"timeout_seconds": timeout_seconds}
    provider = CodexCharacterDraftProvider(runner=runner, **options)
    monkeypatch.setattr(provider, "_resolve_executable", lambda: "codex")
    result = provider.generate_character('{"prompt":"Create an antiquarian.","playerName":"Alice"}')

    assert result.name == "Evelyn Ward"
    assert calls[0][0] == ["codex", "login", "status"]
    assert calls[0][1]["timeout"] == min(expected_timeout, 60.0)
    assert calls[1][0][1] == "exec"
    assert calls[1][1]["timeout"] == expected_timeout


def test_deepseek_character_input_is_narrow_and_result_matches_character_wire_shape() -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json=_completed(json.dumps(_draft_payload())))

    client = httpx.Client(transport=httpx.MockTransport(handler))
    result = generate_character_draft(_task(), deepseek_client=client)

    request_body = json.loads(requests[0].content)
    provider_input = json.loads(request_body["input"])
    assert provider_input == {
        "prompt": "Create a cautious 1920s antiquarian.",
        "playerName": "Alice",
    }
    assert "seat:alice" not in requests[0].content.decode("utf-8")
    assert "CHARACTER-SECRET-KEY" not in requests[0].content.decode("utf-8")
    assert request_body["tools"] == []
    assert request_body["tool_choice"] == "none"
    assert request_body["text"]["format"]["type"] == "json_schema"

    character = result.character.model_dump(mode="json", by_alias=True, exclude_none=True)
    assert set(character) == {
        "schemaVersion",
        "id",
        "ownerPeerId",
        "name",
        "playerName",
        "occupation",
        "age",
        "residence",
        "birthplace",
        "characteristics",
        "derived",
        "skills",
        "status",
        "inventory",
        "background",
        "notes",
        "updatedAt",
        "extensions",
    }
    assert character["schemaVersion"] == 1
    assert character["id"].startswith("character:")
    assert character["ownerPeerId"] == "seat:alice"
    assert character["playerName"] == "Alice"
    assert set(character["characteristics"]) == {
        "str",
        "con",
        "siz",
        "dex",
        "app",
        "int",
        "pow",
        "edu",
        "luck",
    }
    assert character["derived"] == {
        "hitPoints": 11,
        "maxHitPoints": 11,
        "magicPoints": 12,
        "maxMagicPoints": 12,
        "sanity": 60,
        "maxSanity": 94,
        "movementRate": 7,
        "build": 0,
        "damageBonus": "0",
    }
    assert all(skill["id"].startswith("skill:") for skill in character["skills"])
    assert character["skills"][0]["baseValue"] == 20
    assert character["inventory"][0]["id"].startswith("item:")
    assert character["status"] == {
        "temporaryInsanity": False,
        "indefiniteInsanity": False,
        "majorWound": False,
        "dying": False,
        "unconscious": False,
    }


@pytest.mark.parametrize(
    ("body", "error"),
    [
        (_completed(""), EmptyResponseError),
        (_completed('{"name":"unfinished"'), TruncatedResponseError),
        (_completed(json.dumps({"name": "Missing everything else"})), InvalidStructureError),
    ],
)
def test_character_provider_rejects_empty_truncated_and_invalid_drafts(
    body: dict[str, object], error: type[Exception]
) -> None:
    client = httpx.Client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body))
    )
    with pytest.raises(error):
        generate_character_draft(_task(), deepseek_client=client)


def test_codex_character_draft_keeps_same_toolless_isolation_and_narrow_input() -> None:
    captured: dict[str, object] = {}

    def runner(command: list[str], **options: object) -> subprocess.CompletedProcess[str]:
        if command[1:] == ["login", "status"]:
            return subprocess.CompletedProcess(command, 0)
        captured["command"] = command
        captured["options"] = options
        result_path = Path(command[command.index("--output-last-message") + 1])
        result_path.write_text(json.dumps(_draft_payload()), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)

    task = _task(provider="codex", model="", apiKey=None)
    result = generate_character_draft(task, codex_runner=runner)

    assert result.character.owner_peer_id == "seat:alice"
    command = captured["command"]
    options = captured["options"]
    assert isinstance(command, list)
    assert Path(command[0]).name.casefold() in {"codex", "codex.exe"}
    assert command[1] == "exec"
    assert "--ephemeral" in command
    assert command[command.index("--sandbox") + 1] == "read-only"
    assert command[-1] == "-"
    disabled = {
        command[index + 1]
        for index, value in enumerate(command)
        if value == "--disable"
    }
    assert {
        "shell_tool",
        "unified_exec",
        "apps",
        "plugins",
        "multi_agent",
        "multi_agent_v2",
        "memories",
        "hooks",
        "goals",
        "view_image",
        "image_generation",
        "browser_use",
        "browser_use_external",
        "browser_use_full_cdp_access",
        "computer_use",
        "in_app_browser",
    } == disabled
    assert isinstance(options, dict)
    assert json.loads(str(options["input"])) == {
        "prompt": "Create a cautious 1920s antiquarian.",
        "playerName": "Alice",
    }
    assert "seat:alice" not in str(options["input"])


@pytest.mark.parametrize(
    "forbidden",
    [
        {"sourcePath": "C:/private.txt"},
        {"roomContext": {"chat": "not allowed"}},
        {"module": {"keeperNotes": "not allowed"}},
        {"tools": ["shell"]},
        {"baseUrl": "https://proxy.example"},
        {"codexExecutable": "C:/arbitrary.exe"},
    ],
)
def test_character_action_rejects_paths_tools_room_module_and_network_parameters(
    forbidden: dict[str, object],
) -> None:
    payload: dict[str, object] = {
        "provider": "codex",
        "prompt": "A journalist",
        "playerName": "Alice",
        "ownerSeatId": "seat:alice",
        **forbidden,
    }
    with pytest.raises(Exception, match="extra_forbidden"):
        GenerateCharacterDraftTaskV1.model_validate(payload)


def test_character_jsonl_action_returns_full_draft_without_echoing_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret = "CHARACTER-JSONL-SECRET"

    def fake_generate(
        self: DeepSeekCharacterDraftProvider,
        provider_input: str,
    ) -> CharacterDraftProviderOutputV1:
        assert json.loads(provider_input) == {
            "prompt": "A cautious antiquarian",
            "playerName": "Alice",
        }
        return CharacterDraftProviderOutputV1.model_validate(_draft_payload())

    monkeypatch.setattr(DeepSeekCharacterDraftProvider, "generate", fake_generate)
    request = {
        "id": "character-one",
        "type": "generate_character_draft",
        "payload": {
            "provider": "deepseek",
            "model": "draft-test-model",
            "prompt": "A cautious antiquarian",
            "playerName": "Alice",
            "ownerSeatId": "seat:alice",
            "apiKey": secret,
        },
    }
    output = io.StringIO()

    assert run_stream(io.StringIO(json.dumps(request) + "\n"), output) == 0

    assert secret not in output.getvalue()
    event = _events(output)[-1]
    assert event["type"] == "result"
    assert event["result"]["status"] == "draft"
    assert event["result"]["provider"] == "deepseek"
    character = event["result"]["character"]
    assert character["schemaVersion"] == 1
    assert character["ownerPeerId"] == "seat:alice"
    assert character["playerName"] == "Alice"
    assert character["extensions"] == {}


def test_character_provider_schema_is_closed_and_strict() -> None:
    schema = character_draft_output_schema()
    assert schema["additionalProperties"] is False
    assert schema["required"] == list(schema["properties"])
    assert set(schema["properties"]) == {
        "name",
        "occupation",
        "age",
        "residence",
        "birthplace",
        "characteristics",
        "skills",
        "creation",
        "inventory",
        "background",
        "notes",
        "gender",
        "weaponIds",
        "occupationProfileId",
    }


def test_browser_and_sidecar_share_the_character_draft_contract() -> None:
    root = Path(__file__).resolve().parents[3]
    contract = json.loads((root / "apps/desktop/src/ai/character-draft-contract.json").read_text(encoding="utf-8"))
    assert contract == {
        "instructions": CHARACTER_DRAFT_INSTRUCTIONS,
        "schema": character_draft_output_schema(),
        "scopedInstructions": SCOPED_CHARACTER_INSTRUCTIONS,
        "actionInstructions": ACTION_INSTRUCTIONS,
        "actionSchemas": {action: character_action_output_schema(action) for action in ACTION_INSTRUCTIONS},
        "weaponIds": list(WEAPON_IDS),
        "occupationProfileIds": list(OCCUPATION_PROFILE_IDS),
    }


def _draft_with_creation() -> dict[str, object]:
    draft = _draft_payload()
    draft["occupation"] = "Custom research doctor"
    draft["creation"] = {
        "occupationFormula": "edu4", "occupationBudget": None, "interestBudget": None,
        "creditMin": 0, "creditMax": 99, "occupationSkillIndexes": [0],
        "allocations": [{"skillIndex": 0, "occupation": 40, "interest": 10}, {"skillIndex": 1, "occupation": 0, "interest": 5}],
    }
    return draft


def test_character_points_follow_the_generated_skill_ids_in_the_wire_result() -> None:
    draft = _draft_with_creation()
    client = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(200, json=_completed(json.dumps(draft)))))
    result = generate_character_draft(_task(), deepseek_client=client).character.model_dump(mode="json", by_alias=True, exclude_none=True)
    plan = result["creation"]
    assert plan["origin"] == "ai"
    assert plan["occupationFormula"] == "edu4"
    assert plan["occupationSkillIds"] == [result["skills"][0]["id"]]
    assert plan["allocations"][result["skills"][0]["id"]] == {"occupation": 40, "interest": 10}
    assert plan["allocations"][result["skills"][1]["id"]] == {"occupation": 0, "interest": 5}
    assert "occupationBudget" not in plan
    assert "skillIndex" not in json.dumps(result)


@pytest.mark.parametrize("change", [
    {"occupationSkillIndexes": [2]},
    {"occupationSkillIndexes": [0, 0]},
    {"allocations": [{"skillIndex": 0, "occupation": 40, "interest": 10}]},
    {"allocations": [{"skillIndex": 0, "occupation": 40, "interest": 10}, {"skillIndex": 0, "occupation": 0, "interest": 5}]},
])
def test_invalid_creation_references_cannot_attach_points_to_the_wrong_skill(change: dict) -> None:
    from pydantic import ValidationError
    draft = _draft_with_creation()
    draft["creation"].update(change)
    with pytest.raises(ValidationError):
        CharacterDraftProviderOutputV1.model_validate(draft)


def _scope(**updates: bool) -> dict[str, bool]:
    return {"identity": True, "characteristics": False, "occupationAndSkills": True,
            "weaponsAndGear": True, "backstory": True, **updates}


def _title_input() -> dict[str, object]:
    return {"moduleTitle": "The Haunting", "publicEnding": "调查员救出了住客。",
            "publicFacts": ["火灾被扑灭"], "characterName": "Evelyn", "occupation": "记者",
            "publicHighlights": ["在危急时刻救人"]}


def test_scoped_draft_preserves_locked_attributes_and_emits_validated_extensions() -> None:
    draft = _draft_payload()
    draft.update(age=16, gender="女性", weaponIds=["revolver-38"], occupationProfileId="journalist")
    requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        return httpx.Response(200, json=_completed(json.dumps(draft)))

    task = _task(prompt="帮我根据这个属性点车一个16岁女性", completionScope=_scope(),
                 lockedCharacteristics=draft["characteristics"], gender="女性", weaponIds=[],
                 eraHint="1920s", roomScenarioPublicContext={"moduleTitle": "旧宅", "publicIntro": "公开的邀请"})
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = generate_character_draft(task, deepseek_client=client).character
    assert result.characteristics.model_dump(by_alias=True) == draft["characteristics"]
    assert result.age == 16
    assert result.extensions["coc-room.chargen"] == {"version": 1, "identity": {"gender": "女性"}}
    assert result.extensions["coc-room.ai-draft"] == {"weaponIds": ["revolver-38"], "occupationProfileId": "journalist"}
    assert "publicIntro" in json.loads(requests[0]["input"])["roomScenarioPublicContext"]
    assert len(requests) == 1


@pytest.mark.parametrize("bad_change,feedback", [
    ({"characteristics": {**_draft_payload()["characteristics"], "str": 1}}, "lockedCharacteristics"),
    ({"background": {**_draft_payload()["background"], "significantPeople": " "}}, "backstory"),
    ({"weaponIds": ["made-up-gun"]}, "schema validation"),
])
def test_semantic_failure_retries_once_with_validation_feedback(bad_change: dict, feedback: str) -> None:
    original = _draft_payload()
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        draft = {**original, **bad_change} if len(calls) == 1 else original
        return httpx.Response(200, json=_completed(json.dumps(draft)))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        generate_character_draft(_task(completionScope=_scope(), lockedCharacteristics=original["characteristics"]), deepseek_client=client)
    assert len(calls) == 2
    assert feedback in json.loads(calls[1]["input"])["validationFeedback"]


def test_semantic_retry_cap_is_two_total_model_calls() -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json=_completed('{"age":"invalid"}'))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client, pytest.raises(InvalidStructureError):
        generate_character_draft(_task(), deepseek_client=client)
    assert len(calls) == 2


@pytest.mark.parametrize("failure", [401, 429, 500, "timeout", "network"])
def test_operational_failures_never_retry(failure: int | str) -> None:
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if failure == "timeout":
            raise httpx.ReadTimeout("test", request=request)
        if failure == "network":
            raise httpx.ConnectError("test", request=request)
        return httpx.Response(failure, json={"error": "test"})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client, pytest.raises(ProviderResponseError):
        generate_character_draft(_task(), deepseek_client=client)
    assert len(calls) == 1


@pytest.mark.parametrize("action,action_input,output", [
    ("backstory-field", {"field": "significantPeople", "characterName": "Evelyn", "currentValue": "手工文字"}, {"candidate": "曾在危难中伸出援手的老师。"}),
    ("session-titles", _title_input(), {"titles": ["旧宅救星", "破晓归人", "余烬寻踪者"]}),
])
def test_lightweight_actions_use_small_closed_output_and_public_input(action: str, action_input: dict, output: dict) -> None:
    calls: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content))
        return httpx.Response(200, json=_completed(json.dumps(output)))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = generate_character_draft(_task(prompt="", taskAction=action, actionInput=action_input), deepseek_client=client)
    assert result.model_dump() == output
    assert calls[0]["text"]["format"]["schema"] == character_action_output_schema(action)
    assert calls[0]["instructions"] == ACTION_INSTRUCTIONS[action]
    assert json.loads(calls[0]["input"]) == {"taskAction": action, "actionInput": action_input}
    assert "CHARACTER-SECRET-KEY" not in calls[0]["input"]


def test_title_action_retries_duplicate_or_empty_candidates() -> None:
    count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal count
        count += 1
        output = {"titles": ["重复", "重复", " "]} if count == 1 else {"titles": ["旧宅救星", "破晓归人", "余烬寻踪者"]}
        return httpx.Response(200, json=_completed(json.dumps(output)))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = generate_character_draft(_task(prompt="", taskAction="session-titles", actionInput=_title_input()), deepseek_client=client)
    assert len(result.titles) == 3
    assert count == 2


@pytest.mark.parametrize("updates", [
    {"prompt": ""}, {"randomMode": "true"}, {"completionScope": {**_scope(), "identity": 1}},
    {"lockedCharacteristics": {**_draft_payload()["characteristics"], "str": True}},
    {"weaponIds": ["invented"]}, {"weaponIds": ["small-knife", "small-knife"]},
    {"roomScenarioPublicContext": {"moduleTitle": "公开", "secretHook": "private"}},
    {"taskAction": "backstory-field", "actionInput": {"field": "significantPeople", "secretHook": "private"}},
    {"taskAction": "backstory-field", "actionInput": _title_input()},
    {"taskAction": "session-titles", "actionInput": {**_title_input(), "keeperTruth": "private"}},
    {"actionInput": {"field": "traits"}},
    {"prompt": "unrelated generation data", "taskAction": "backstory-field", "actionInput": {"field": "traits"}},
    {"prompt": "", "taskAction": "backstory-field", "actionInput": {"field": "traits"}, "gender": "female"},
    {"prompt": "", "taskAction": "session-titles", "actionInput": _title_input(), "completionScope": _scope()},
])
def test_new_input_is_strict_and_rejects_private_context(updates: dict) -> None:
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        _task(**updates)


def test_random_mode_allows_empty_prompt_without_inventing_room_context() -> None:
    captured: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(json.loads(json.loads(request.content)["input"]))
        return httpx.Response(200, json=_completed(json.dumps(_draft_payload())))

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        generate_character_draft(_task(prompt="", randomMode=True, eraHint="modern"), deepseek_client=client)
    assert captured[0]["prompt"] == ""
    assert "roomScenarioPublicContext" not in captured[0]


def test_cli_action_result_and_sidecar_fields_match_shared_route(monkeypatch: pytest.MonkeyPatch) -> None:
    from coc_module_parser.character_provider import BackstoryActionOutputV1
    import importlib.util

    captured: list = []

    def generate(task):
        captured.append(task)
        return BackstoryActionOutputV1(candidate="信任在旧日危机中结下的友谊。")

    monkeypatch.setattr("coc_module_parser.cli.generate_character_draft", generate)
    request = {"id": "test_action", "action": "generate_character_draft", "provider": "codex", "prompt": "",
               "playerName": "Alice", "ownerSeatId": "seat:alice", "taskAction": "backstory-field",
               "actionInput": {"field": "ideologyAndBeliefs"}}
    output = io.StringIO()
    run_stream(io.StringIO(json.dumps(request) + "\n"), output)
    assert _events(output)[0]["result"] == {"candidate": "信任在旧日危机中结下的友谊。"}
    assert captured[0].action == "backstory-field"
    script = Path(__file__).parents[1] / "scripts/dev_bridge_sidecar.py"
    spec = importlib.util.spec_from_file_location("character_bridge_test", script)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    assert bridge.validate_request(request) == request


@pytest.mark.parametrize("action,action_input,output", [
    ("backstory-field", {"field": "traits"}, {"candidate": "越是危险，越能沉住气。"}),
    ("session-titles", _title_input(), {"titles": ["旧宅救星", "破晓归人", "余烬寻踪者"]}),
])
def test_codex_lightweight_actions_use_matching_schema_and_semantic_retry(
    monkeypatch: pytest.MonkeyPatch, action: str, action_input: dict, output: dict,
) -> None:
    from coc_module_parser.character_provider import CodexCharacterDraftProvider
    monkeypatch.setattr(CodexCharacterDraftProvider, "_resolve_executable", lambda self: "codex")
    model_calls: list[dict] = []
    schemas: list[dict] = []

    def runner(command: list[str], **options) -> subprocess.CompletedProcess:
        if command[1:] == ["login", "status"]:
            return subprocess.CompletedProcess(command, 0)
        model_calls.append(json.loads(options["input"]))
        schema_path = Path(command[command.index("--output-schema") + 1])
        schemas.append(json.loads(schema_path.read_text(encoding="utf-8")))
        result_path = Path(command[command.index("--output-last-message") + 1])
        result_path.write_text(json.dumps({} if len(model_calls) == 1 else output), encoding="utf-8")
        return subprocess.CompletedProcess(command, 0)

    result = generate_character_draft(_task(provider="codex", prompt="", taskAction=action, actionInput=action_input), codex_runner=runner)
    assert result.model_dump() == output
    assert len(model_calls) == 2
    assert "validationFeedback" in model_calls[1]
    assert schemas == [character_action_output_schema(action)] * 2


def test_contract_catalog_ids_match_current_source_catalogs() -> None:
    import re
    root = Path(__file__).resolve().parents[3]
    weapons = (root / "apps/desktop/src/lib/rules/weapon-catalog.ts").read_text(encoding="utf-8")
    weapon_ids = set(re.findall(r'(?:melee|handgun|rifle|shotgun)\("([^"\n]+)"', weapons))
    weapon_ids.update(re.findall(r'entry\(\{ id: "([^"\n]+)"', weapons))
    assert set(WEAPON_IDS) == weapon_ids
    occupations = (root / "apps/desktop/src/lib/rules/occupation-catalog.ts").read_text(encoding="utf-8")
    assert set(OCCUPATION_PROFILE_IDS) == set(re.findall(r'profile\("([^"\n]+)"', occupations))


def test_beliefs_alias_is_canonicalized_for_action_and_background() -> None:
    task = _task(prompt="", taskAction="backstory-field", actionInput={"field": "ideologyBeliefs"})
    assert task.actionInput.field == "ideologyAndBeliefs"
    payload = _draft_payload()
    payload["background"]["ideologyBeliefs"] = payload["background"].pop("ideologyAndBeliefs")
    output = CharacterDraftProviderOutputV1.model_validate(payload)
    background = output.background.model_dump(by_alias=True)
    assert background["ideologyAndBeliefs"] == "Knowledge should be preserved."
    assert "ideologyBeliefs" not in background


@pytest.mark.parametrize("changes", [
    {"age": True}, {"age": "16"},
    {"characteristics": {**_draft_payload()["characteristics"], "str": False}},
    {"skills": [{**_draft_payload()["skills"][0], "value": "70"}]},
])
def test_output_rejects_coerced_numeric_types(changes: dict) -> None:
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        CharacterDraftProviderOutputV1.model_validate({**_draft_payload(), **changes})
