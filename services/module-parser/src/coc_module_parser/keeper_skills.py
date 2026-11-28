"""Room-owned Keeper guidance. Only the room context comes from a client."""
from functools import cache
from importlib.resources import files
import json


@cache
def keeper_guides() -> tuple[str, ...]:
    root = files("coc_module_parser").joinpath("skills")
    resources = (
        ("coc7-keeper-play", "SKILL.md"),
        ("coc7-table-rules", "SKILL.md"),
        ("coc7-table-rules", "references", "rules.md"),
        ("coc-room-keeper", "SKILL.md"),
    )
    return tuple(root.joinpath(*path).read_text(encoding="utf-8") for path in resources)


def keeper_model_input(context: str) -> str:
    return json.dumps({"keeperGuides": keeper_guides(), "context": json.loads(context)},
                      ensure_ascii=False, separators=(",", ":"))
