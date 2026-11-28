"""Room-owned Keeper guidance. Only the room context comes from a client."""
from functools import cache
from importlib.resources import files
import json
import re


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


@cache
def standard_keeper_instructions() -> str:
    resource = files("coc_module_parser").joinpath("skills", "coc-room-keeper", "standard-turn.txt")
    return resource.read_text(encoding="utf-8").rstrip("\r\n")


_OPAQUE_ID = re.compile(r"(?:[a-zA-Z][\w.-]*:)*(?:[0-9a-fA-F]{12,64}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})")


def _is_id(field: str) -> bool:
    name = field.rsplit(".", 1)[-1]
    return name == "id" or name.endswith(("Id", "Ids"))


def _map_ids(value, field: str, replace):
    """Map typed references, including table cells and maps keyed by opaque IDs.
    Quotes, scene text, skill names and other prose always keep their exact text.
    """
    if isinstance(value, str):
        return replace(value) if _is_id(field) else value
    if isinstance(value, list):
        return [_map_ids(item, field, replace) for item in value]
    if isinstance(value, dict):
        columns, rows = value.get("columns"), value.get("rows")
        if (set(value) == {"columns", "rows"} and isinstance(columns, list)
                and all(isinstance(c, str) for c in columns) and isinstance(rows, list)
                and all(isinstance(row, list) and len(row) == len(columns) for row in rows)):
            return {"columns": columns, "rows": [
                [_map_ids(cell, column, replace) for cell, column in zip(row, columns)] for row in rows
            ]}
        return {replace(k): _map_ids(v, k, replace) for k, v in value.items()}
    return value


def prepare_keeper_prompt(context: dict | str, *, compact: bool = True) -> tuple[str, dict[str, str]]:
    data = json.loads(context) if isinstance(context, str) else context
    if not compact:
        return json.dumps({"keeperGuides": keeper_guides(), "context": data},
                          ensure_ascii=False, separators=(",", ":")), {}
    retrieval = data.get("retrieval")
    if isinstance(retrieval, dict):
        # The catalog belongs to the module revision. Put it before the changing
        # room state so identical prefixes remain available to either provider.
        ordered = {k: retrieval[k] for k in ("version", "mode", "visibility", "catalog", "evidence") if k in retrieval}
        data = {"retrieval": {**ordered, **retrieval}, **{k: v for k, v in data.items() if k != "retrieval"}}
    original = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    reserved = set(re.findall(r"~[1-9][0-9]*", original))
    next_id = 1
    aliases: dict[str, str] = {}

    def shorten(value: str) -> str:
        nonlocal next_id
        if len(value) < 12 or len(value) > 120 or not _OPAQUE_ID.fullmatch(value):
            return value
        if value not in aliases:
            while f"~{next_id}" in reserved:
                next_id += 1
            aliases[value] = f"~{next_id}"
            next_id += 1
        return aliases[value]

    model_context = _map_ids(data, "", shorten)
    prompt = json.dumps({"keeperGuides": keeper_guides(), "context": model_context},
                        ensure_ascii=False, separators=(",", ":"))
    return prompt, {short: actual for actual, short in aliases.items()}


def restore_keeper_ids(raw: str, references: dict[str, str] | None) -> str:
    if not references:
        return raw
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        return raw  # The existing result validator supplies the normal error.
    # Operation fields, never arbitrary model-supplied property names, can
    # reference authority IDs. Unknown values proceed to ordinary validation.
    def restore(value, field=""):
        if isinstance(value, dict):
            return {k: restore(v, k) for k, v in value.items()}
        if isinstance(value, list):
            return [restore(item, field) for item in value]
        if isinstance(value, str) and _is_id(field):
            return references.get(value, value)
        return value

    return json.dumps(restore(data), ensure_ascii=False, separators=(",", ":"))
