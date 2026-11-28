"""Adapters for the fixed-history comparison. No production settings are changed."""
import json

from coc_module_parser.keeper_skills import prepare_keeper_prompt, standard_keeper_instructions
from coc_module_parser.keeper_turn_provider import keeper_turn_output_schema, parse_keeper_turn_output

from dialogue import FAST_INSTRUCTIONS, admit, dialogue_schema, render_dialogue


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def prepare_request(arm, context):
    arm = arm.lower()
    if arm not in {"standard", "a", "b"}:
        raise ValueError("unknown comparison arm")
    binding, reason = admit(context) if arm == "b" else (None, "")
    if arm == "standard" or (arm == "b" and binding is None):
        prompt, _ = prepare_keeper_prompt(context, compact=False)
        route = "standard" if arm == "standard" else f"direct-standard/{reason}"
        return route, prompt, standard_keeper_instructions(), keeper_turn_output_schema(), None

    from dossier import build_dossier
    dossier = build_dossier(context)
    if arm == "b":
        task = {"location": binding.current, "declaredDestination": binding.destination, "utterance": binding.quote}
        return "local-dialogue", dump({"task": task, "evidence": dossier}), FAST_INSTRUCTIONS, dialogue_schema(binding), binding

    prompt, _ = prepare_keeper_prompt(dossier, compact=False)
    instructions = standard_keeper_instructions() + (
        " The supplied context is a bounded, KP-private situation dossier. Source slices and references are evidence; "
        "absence from this selection does not establish absence from the adventure. If indispensable source text, "
        "evidence, seat identity or an applicable rule is missing, return no narration and the sole operation "
        "{kind:refer} to request the full Keeper context. Otherwise play this turn normally."
    )
    schema = keeper_turn_output_schema()
    schema["properties"]["operations"]["items"]["anyOf"].append({
        "type": "object", "properties": {"kind": {"type": "string", "const": "refer"}},
        "required": ["kind"], "additionalProperties": False,
    })
    return "dossier", prompt, instructions, schema, None


def decode_result(route, raw_text, binding):
    if route == "local-dialogue":
        proposal = render_dialogue(json.loads(raw_text), binding)
        if proposal is None:
            return None
        raw_text = dump(proposal)
    elif route == "dossier" and json.loads(raw_text) == {"narration": "", "operations": [{"kind": "refer"}]}:
        return None
    # Same provider validation as the game; the subsequent real room planner
    # additionally checks recipient, movement testimony, rolls and authority.
    return parse_keeper_turn_output(raw_text).model_dump(mode="json", exclude_none=True)
