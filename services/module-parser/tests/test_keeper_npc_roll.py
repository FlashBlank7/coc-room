import pytest
import json
from pydantic import ValidationError
from coc_module_parser.keeper_turn_provider import KeeperTurnOutput


def test_npc_roll_accepts_only_the_prebound_permission_handle():
    value = KeeperTurnOutput.model_validate({"narration": "", "operations": [{"kind": "npcRoll", "authorizationId": "npc-opposed:123"}]})
    assert value.operations[0].authorizationId == "npc-opposed:123"


@pytest.mark.parametrize("extra", [{"target": 90}, {"result": 1}, {"skill": "意志"}, {"requestIds": ["old-request"]}])
def test_npc_roll_cannot_choose_mechanics_or_claim_dice(extra):
    with pytest.raises(ValidationError):
        KeeperTurnOutput.model_validate({"narration": "", "operations": [{"kind": "npcRoll", "authorizationId": "npc-opposed:123", **extra}]})


def test_existing_public_attack_selects_the_exact_actor_and_reads_back_the_authority_hit():
    from coc_module_parser.keeper_economy.outcome_composition import build_economy_request, bind_economy_output
    from test_keeper_capability_binding import scenario, output
    value = scenario()
    value["world"]["pendingNpcMelee"] = {"npcId":"construct", "name":"守卫的塑像", "opponent":"梅", "skill":"斗殴",
                                        "declaration":"塑像对梅发起本轮挥拳攻击。", "sourceQuote":"战斗 63%(31/12)"}
    request = build_economy_request(value)
    hint = json.loads(request.prompt)["currentMelee"]
    assert hint["against"] == "梅" and hint["source"] == "战斗 63%(31/12)"
    action = {"ref":hint["actor"], "text":"结算塑像本轮挥拳，斗殴63%。", "detail":"", "evidence":[]}
    operation = bind_economy_output(output([action]), request).operations[0]
    assert operation.kind == "npc" and operation.npcId == "construct"
    value["world"]["npcRollReceipts"] = [{"npcId":"construct","skill":"斗殴","target":63,"roll":52,"requestIds":["defense"],
                                         "attack":{"characterId":"actor","defenderRollEventId":"actual","defense":"dodge","hit":False}}]
    packet = json.loads(build_economy_request(value).prompt)
    assert packet["opposedDice"][0]["melee"]["hit"] is False
