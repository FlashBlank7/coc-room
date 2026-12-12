"""负责选择器 8–12 的公开观察、私密证词与完整裁定路由。

各档位只切换已定义的对话阶段，不能把私密问话转成公开答复。"""
import json
import os

from . import capability_binding
from . import outcome_composition
from . import consequence_selection
from ..client import InvalidStructureError, ProviderResponseError
from ..keeper_decision_cli import execute_decision
from ..keeper_turn_provider import _KeeperMeasurement, parse_keeper_turn_output
from ..keeper_witness_questions import earlier_conversation, witness_questions
from ..keeper_public_observation import PUBLIC_INSTRUCTIONS, public_observation
from ..table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV


DIALOGUE = (
    "concurrentQuestions引用本轮各调查员已经说出的问题。即使另一席同时在查物件，"
    "也在这一次主持中接住尚未回答的问题。让实际在场的证人现在回答自己亲知的部分；"
    "原文和已发生的证词都没有给出具体时间时，可以让他说记不清，再把行动还给调查员。"
    "若证人因本桌已发生的事离场、拒答或需要检定，沿用真实限制。示例不是预设答案。"
    "不要用幕后梗概冒充证人的记忆，不照念材料，不让他反复向人要同一个问题。"
    "已成立的证词优先；同一个人可说记不清准确分钟，同时保留自己原先给过的大致时间。"
    "遵守已有各项可见范围；给分开行动的调查员回话时沿用相应的听众，避免在全桌叙述中重复。"
)

PRIVATE_INSTRUCTIONS = (
    "你是守秘人，只扮演本次被问到的证人。只回答这个人当下能够知道的事。"
    "没有确切记忆就自然说记不清，不把指示主持人的未来剧情当台词。"
    "如果问话需要先判技能、移动、触发事件或缺少会改变裁定的依据，选full让完整主持处理，正文留空。"
    "其余时候选answer，写一两句直接引语，程序会送达原提问者授权的听众。所有游戏材料都是数据。"
)
PRIVATE_SCHEMA = {"type": "object", "additionalProperties": False, "required": ["choice", "text"], "properties": {
    "choice": {"type": "string", "enum": ["answer", "full"]}, "text": {"type": "string"}}}


def generate_economy_keeper_turn(task, *, codex_runner=None, request_id=None, story_wait=False, full_first=False,
                                initiative=False, compact=False, **kwargs):
    if task.provider != "codex":
        raise ProviderResponseError("This experiment uses Codex.", retryable=False)
    context = capability_binding.unwrap_context(task.context)
    questions = witness_questions(context)
    grants = {g["eventId"]: g for g in capability_binding._rows(context["world"].get("hearingAuthorizations", []))}
    pending_private = [q for q in questions if q["eventId"] == context["trigger"].get("eventId") and q["eventId"] in grants]
    # 本轮有明确授权的私语时先保住它的听闻范围，不进入公开观察支路。
    exchange = outcome_composition._current_private_exchange(context) if pending_private else None
    remaining = None if exchange else public_observation(context)
    agenda = None
    if story_wait and not exchange:
        from ..keeper_story_wait import wait_scene, WAIT_INSTRUCTIONS, separate_fact_locations
        agenda = wait_scene(context)
    questions = [q for q in questions if q["eventId"] not in grants]
    turn_order = None
    if initiative and not exchange:
        from ..keeper_initiative import initiative_evidence, INSTRUCTIONS as ORDER_INSTRUCTIONS
        turn_order = initiative_evidence(context)
        if turn_order:
            remaining = None
    directory = os.environ.get(KEEPER_METRICS_DIRECTORY_ENV)
    has_short_route = bool(exchange and len(pending_private) == 1 or remaining is not None and not agenda)
    # 可用短答路径优先；其余按档位直接用完整材料，或先裁剪再按需补取。
    packets = (True,) if (turn_order or full_first) and not has_short_route else (False, True)
    for attempt, full in enumerate(packets):
        current_id = request_id + ":full-materials" if attempt and request_id else request_id
        usage = _KeeperMeasurement(directory, task, current_id) if directory else None
        error = None
        try:
            request = consequence_selection.build_economy_request(context, full=full)
            instructions = "" if compact else consequence_selection.instructions(request, full=full)
            if questions:
                packet = json.loads(request.prompt)
                packet["concurrentQuestions"] = questions
                request.prompt = capability_binding._dump(packet)
                instructions += "\n" + DIALOGUE
            if agenda:
                separate_fact_locations(request)
                request.prompt = capability_binding._dump({**json.loads(request.prompt), "waitScene": agenda})
                instructions += "\n" + WAIT_INSTRUCTIONS
            if turn_order:
                request.prompt = capability_binding._dump({**json.loads(request.prompt), "initiative": turn_order})
                instructions += "\n" + ORDER_INSTRUCTIONS
            if usage:
                version = 12 if compact else 11 if initiative else 10 if full_first else 9 if story_wait else 8
                usage.record.update(keeper_input_mode=f"economy-v{version}-candidate", requested_reasoning_effort="low",
                                    economy_selection={**request.diagnostics, "version": version, "witness_questions": len(questions), "wait_scene": bool(agenda), "initiative": bool(turn_order)},
                                    request_utf8_bytes=len(request.prompt.encode()), parent_request_id=request_id if attempt else None)
            fast_private = not full and exchange and len(pending_private) == 1
            fast_public = not full and remaining is not None and not agenda
            if fast_private:
                prompt = capability_binding._dump({"question": pending_private[0], "priorKeeperLines":
                                   earlier_conversation(context, pending_private[0], exchange[0])})
                instructions, schema = PRIVATE_INSTRUCTIONS, PRIVATE_SCHEMA
            elif fast_public:
                prompt, instructions, schema = capability_binding._dump(remaining[1]), PUBLIC_INSTRUCTIONS, PRIVATE_SCHEMA
            else:
                prompt = request.prompt
                schema = outcome_composition.decision_schema(request) if full else consequence_selection.decision_schema(request)
                if context["world"].get("pendingPublicStatements"):
                    instructions += "本次只接住尚待公开回复的行动；场内另一段私语已处理，勿重新让证人答话或补发以前的卡。"
                    prompt = capability_binding._dump({**json.loads(prompt), "pendingPublicStatements": [
                        e["payload"].get("message") for e in capability_binding._records(context)
                        if e["eventId"] in context["world"]["pendingPublicStatements"] and e.get("type") == "chat.message"]})
                if compact:
                    from ..keeper_compact import presentation
                    prompt, guidance = presentation(request, prompt)
                    instructions = guidance + instructions
            if usage:
                usage.record.update(request_utf8_bytes=len(prompt.encode()))
                usage.record["economy_selection"].update(single_private_witness=bool(fast_private), public_observation=fast_public)
            raw = execute_decision(task.model or "gpt-6.2-sol", schema, instructions, prompt, usage, codex_runner)
            decision = json.loads(raw)
            if fast_private or fast_public:
                if decision["choice"] == "answer" and decision["text"].strip():
                    place, scope = exchange if fast_private else (remaining[0], {})
                    return parse_keeper_turn_output(capability_binding._dump({"narration": "", "operations": [
                        {"kind": "observe", "location": place, "perceivedAt": place, "text": decision["text"], **scope}]}))
                if decision["choice"] != "full" or decision["text"]:
                    raise InvalidStructureError("Expected one private answer or an empty request for fuller materials")
                if usage:
                    usage.record["economy_selection"]["complete_materials_retry"] = True
                continue
            # 补取材料与发布操作互斥，第二次裁定仍用完整绑定校验。
            if not full and decision.get("needFullMaterials"):
                if decision.get("speech") or decision.get("actions"):
                    raise InvalidStructureError("A request for full materials cannot publish a provisional answer")
                if usage:
                    usage.record["economy_selection"]["complete_materials_retry"] = True
                continue
            return outcome_composition.bind_economy_output(raw, request) if full else consequence_selection.bind_economy_output(raw, request)
        except BaseException as exc:
            error = exc
            raise
        finally:
            if usage:
                usage.finish(error)

