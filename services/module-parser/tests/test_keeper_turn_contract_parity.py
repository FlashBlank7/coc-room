"""Exercise the real keeper input boundary and its Draft 2020-12 wire contract.

The independent schema oracle uses the test-only jsonschema package
(`uv run --with jsonschema pytest tests/test_keeper_turn_contract_parity.py`).
Provider acceptance cases also run in the ordinary parser environment.
"""
import json
from copy import deepcopy
from pathlib import Path

import pytest
from pydantic import ValidationError

from coc_module_parser.keeper_turn_provider import GenerateKeeperTurnTask


CONTRACT = Path(__file__).resolve().parents[3] / "apps/desktop/src/ai/keeper-turn-contract.json"
CONTEXT = {
    "module": {}, "world": {}, "recentPublicEvents": [], "trigger": {},
    "sourceCoverage": "structured-only",
    "retrieval": {
        "version": 1, "mode": "scene-retrieval", "visibility": "keeper-only",
        "selectedSceneIds": ["start"], "warnings": [], "evidence": [], "record": [],
        "catalog": [{"kind": "scene", "id": "start", "name": "Opening"}],
        "omittedRecentEvents": 0,
        "hybridContext": {
            "version": 1, "blueprintKey": "0123456789abcdef" * 2,
            "query": {"queryText": "", "activeSceneId": "start", "heldItemRefs": ["key"]},
        },
    },
    "tableRole": {"seatId": "kp", "displayName": "Keeper", "mode": "multiplayer"},
    "correction": {"reason": "Use the current scene.", "previousOutput": {
        "narration": "The door opens.", "operations": [],
    }},
}
DELETE = object()
CASES = [
    ("minimal", "", {k: CONTEXT[k] for k in ("module", "world", "recentPublicEvents", "trigger")}, True),
    ("complete", "", CONTEXT, True),
    ("unknown-context-key", "tools", [], False),
    ("missing-trigger", "trigger", DELETE, False),
    ("wrong-events-type", "recentPublicEvents", {}, False),
    ("compact-mode", "keeperInputMode", "compact", True),
    ("wrong-mode", "keeperInputMode", "standard", False),
    ("missing-retrieval-key", "retrieval.record", DELETE, False),
    ("unknown-retrieval-key", "retrieval.extra", True, False),
    ("private-retrieval", "retrieval.visibility", "room", False),
    ("scalar-catalog-entry", "retrieval.catalog", [7], False),
    ("missing-catalog-name", "retrieval.catalog", [{"kind": "npc", "id": "n"}], False),
    ("unknown-catalog-key", "retrieval.catalog", [
        {"kind": "clue", "id": "c", "name": "", "unknown": 1}], False),
    ("optional-summary", "retrieval.catalog", [
        {"kind": "rule", "id": "r", "name": "", "summary": "Rule text."}], True),
    ("null-summary", "retrieval.catalog", [
        {"kind": "rule", "id": "r", "name": "", "summary": None}], False),
    ("empty-catalog", "retrieval.catalog", [], True),
    ("packed-catalog-without-summary", "retrieval.catalog", [
        {"columns": ["kind", "id", "name"], "rows": [["npc", "n", "N"]]}], True),
    ("packed-catalog", "retrieval.catalog", [
        {"columns": ["kind", "id", "name", "summary"],
         "rows": [["npc", "n", "N", None], ["scene", "s", "S", "Opening scene."]]}], True),
    ("malformed-packed-row", "retrieval.catalog", [
        {"columns": ["kind", "id", "name"], "rows": [["npc", "n"]]}], False),
    ("null-required-packed-cell", "retrieval.catalog", [
        {"columns": ["kind", "id", "name", "summary"], "rows": [[None, "n", "N", None]]}], False),
    ("empty-packed-rows", "retrieval.catalog", [
        {"columns": ["kind", "id", "name"], "rows": []}], False),
    ("misordered-packed-columns", "retrieval.catalog", [
        {"columns": ["id", "kind", "name"], "rows": [["n", "npc", "N"]]}], False),
    ("mixed-catalog-shapes", "retrieval.catalog", [
        {"columns": ["kind", "id", "name"], "rows": [["npc", "n", "N"]]},
        {"kind": "scene", "id": "s", "name": "S"}], False),
    ("scene-id-type", "retrieval.selectedSceneIds", [False], False),
    ("warning-type", "retrieval.warnings", [None], False),
    ("max-count", "retrieval.omittedRecentEvents", 2**53 - 1, True),
    ("fractional-count", "retrieval.omittedRecentEvents", 1.25, False),
    ("count-overflow", "retrieval.omittedRecentEvents", 2**53, False),
    ("boolean-version", "retrieval.hybridContext.version", True, False),
    ("bad-blueprint-key", "retrieval.hybridContext.blueprintKey", "A" * 32, False),
    ("missing-query", "retrieval.hybridContext.query", DELETE, False),
    ("unknown-query-key", "retrieval.hybridContext.query.extra", {}, False),
    ("query-nul", "retrieval.hybridContext.query.queryText", "q\0", False),
    ("empty-reference", "retrieval.hybridContext.query.heldItemRefs", [""], False),
    ("too-many-references", "retrieval.hybridContext.query.heldItemRefs", ["k"] * 1001, False),
    ("optional-room-id", "tableRole.roomId", "r" * 500, True),
    ("room-id-overflow", "tableRole.roomId", "r" * 501, False),
    ("room-id-nul", "tableRole.roomId", "r\0", False),
    ("seat-id-nul", "tableRole.seatId", "kp\0", False),
    ("name-nul", "tableRole.displayName", "A\0B", False),
    ("unknown-role-key", "tableRole.extra", None, False),
    ("source-nul", "originalSourceText", "original\0", False),
    ("unknown-correction-key", "correction.extra", None, False),
    ("missing-reason", "correction.reason", DELETE, False),
    ("reason-nul", "correction.reason", "clarify\0", False),
    ("empty-output", "correction.previousOutput", {"narration": "", "operations": []}, False),
    ("blank-output", "correction.previousOutput.narration", " \n\t", False),
    ("operation-only", "correction.previousOutput", {
        "narration": "", "operations": [{"kind": "fact", "text": "The door opened."}]}, True),
    ("invalid-operation", "correction.previousOutput.operations", [{"kind": "unknown"}], False),
]


@pytest.fixture(params=CASES, ids=[case[0] for case in CASES])
def wire_case(request):
    _, path, value, allowed = request.param
    context = deepcopy(CONTEXT)
    if not path:
        return value, allowed
    parts = path.split(".")
    parent = context
    for key in parts[:-1]:
        parent = parent[key]
    if value is DELETE:
        del parent[parts[-1]]
    else:
        parent[parts[-1]] = value
    return context, allowed


def test_provider_acceptance(wire_case):
    context, allowed = wire_case
    wire = json.dumps(context)
    if allowed:
        assert GenerateKeeperTurnTask(context=wire).context == wire
    else:
        with pytest.raises(ValidationError):
            GenerateKeeperTurnTask(context=wire)


@pytest.fixture(scope="module")
def wire_schema():
    jsonschema = pytest.importorskip("jsonschema", minversion="4.0")
    artifact = json.loads(CONTRACT.read_text(encoding="utf-8"))
    schema = {"$schema": artifact["$schema"], "$defs": artifact["$defs"], "$ref": "#/$defs/context"}
    validator = jsonschema.Draft202012Validator
    validator.check_schema(schema)
    return validator(schema, format_checker=validator.FORMAT_CHECKER)


def test_shared_schema_acceptance(wire_schema, wire_case):
    context, allowed = wire_case
    assert wire_schema.is_valid(context) == allowed
