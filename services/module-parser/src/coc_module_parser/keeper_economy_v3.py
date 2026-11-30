"""Composable V3 candidate: concrete mechanics plus exclusive reward delivery.

Source selection and model adjudication are separate from the settlement guard.
The guard can wrap another provider's ordinary KeeperTurnOutput as well.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import tempfile
import unicodedata
from copy import deepcopy
from pathlib import Path
from typing import Any

from . import keeper_economy_v2 as v2
from .keeper_economy import _dump, _pick, _rows, _source_blocks
from .keeper_turn_provider import GenerateKeeperTurnTask, KeeperTurnOutput, _KeeperMeasurement, parse_keeper_turn_output
from .table_ai_usage import KEEPER_METRICS_DIRECTORY_ENV
from .client import EmptyResponseError, InvalidStructureError, ProviderResponseError, TruncatedResponseError, _codex_environment


INSTRUCTIONS = v2.INSTRUCTIONS.replace(
    "eligible SAN奖励按原文骰式请求房间真实掷骰并写卡，读回receipt后才能end；其他奖励明确列出精确骰式、领取对象、手动掷骰及卡片更新待办，不捏造到账。end用旧fact锚点和全部review；本轮新fact下一轮才可锚定。",
    "本轮使用手动奖励：review只判断资格，具体逐人骰式/领取提示由本地协议生成，你的speech不要自行通知掷骰、宣称加点或等待自动回执。eligible可与end同轮，delivery由本地设manual；已提醒不等于已领取，真实receipts只按人按规则识别。end用旧fact锚点和全部review；本轮新fact下一轮才可锚定。"
) + "\nmechanisms是原文操作段，不是泛泛主持建议；同一场景不同阶段的触发、检定与成功/失败损失各自依据原文，不混用其他阶段的骰式。新触发若有角色合法技能就请求真实检定，精确损失分支可放在check的text理由里，让真人看见；不要只演出场景而漏掉检定。任何新正文也须核对每回合、护甲、对抗等操作段，不能由物件名称臆造机制。"
INSTRUCTIONS += "\nobjectEvidence按当前玩家/物件/NPC词检索了标题及邻接原文。物件可见外观、无需检定的产物与后续需检定的译读/理解必须分开；查看即可得到的道具应当给出，不能因尚未译懂而扣住原物，也不能把成功侦查当语言翻译。资料真有缺口才具体说明缺哪项，不能把未入选当作没有可公布内容。"

_REWARD_WORD = re.compile(r"奖[励勵]|獎勵|领取|領取|reward|(?:SAN|理智|心智).{0,30}(?:增加|加[到上]|恢复|恢復|獲得|获得)|(?:更新|改|寫|写).{0,12}(?:角色卡|SAN|理智|心智)|回[执執]", re.I)
_VARIANTS = str.maketrans("書櫃檢屍體間門開關離帶過處來這夢復甦結語獎勵還覺現觀察對話說與當時會讓請後頭裡線索查員張燒毀牆鑰鎖藥記帳擋聽聲見內從為個們無沒發傷損懼觸壞戰鬥槍劍櫥傳靈紙須譯給", "书柜检尸体间门开关离带过处来这梦复苏结语奖励还觉现观察对话说与当时会让请后头里线索查员张烧毁墙钥锁药记账挡听声见内从为个们无没发伤损惧触坏战斗枪剑橱传灵纸须译给")


def _fold(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold().translate(_VARIANTS)


def object_evidence(context: dict, *, char_budget: int = 1400) -> list[dict]:
    """Current-object lexical search with grouped appearance/product conditions.

    Orthographic folding is for search only. No object vocabulary, title,
    handout number or product is supplied by a particular scenario fixture.
    """
    seats = {s.get("occupantSeatId") for s in _rows(context["world"].get("tableSeats", [])) if s.get("gameRole") == "investigator"}
    player_events = [e for e in v2._records(context) if e.get("type") == "chat.message" and
                     (e.get("sender", {}).get("gameRole") == "investigator" or e.get("sender", {}).get("seatId", e.get("senderSeatId")) in seats)]
    focus = " ".join(str(e.get("payload", {}).get("message", "")) for e in player_events[-3:])
    query = v2._terms(_fold(focus))
    entities = [e for k in ("clues", "handouts", "items", "npcs", "locations") for e in _rows(context["module"].get(k, []))]
    entities.sort(key=lambda e: -len(v2._terms(_fold(_dump(e))) & query))
    for entity in entities[:2]:
        if len(v2._terms(_fold(_dump(entity))) & query) >= 2:
            query |= v2._terms(_fold(str(entity.get("name", entity.get("title", "")))))
    if not query:
        return []
    raw_sources = []
    if isinstance(context.get("originalSourceText"), str):
        raw_sources.append(("original", context["originalSourceText"], 0))
    raw_sources += [(str(e.get("sourceId", f"retrieved:{n}")), e["text"], e.get("start", 0))
                    for n, e in enumerate(_rows(context.get("retrieval", {}).get("evidence", []))) if isinstance(e.get("text"), str)]
    for collection in ("sources", "sourceDocuments"):
        raw_sources += [(str(e.get("id", collection)), e.get("text", e.get("content")), 0)
                        for e in _rows(context["module"].get(collection, [])) if isinstance(e.get("text", e.get("content")), str)]
    candidates = []
    boundary = re.compile(r"(?:无需|无须|不用|不需要|不需).{0,15}(?:检定|check)|(?:交给|给予|获得|提供|出示|展示).{0,30}(?:手稿|线索|道具|附件|handout)|handout", re.I)
    for source, text, base in raw_sources:
        folded_parts = [_fold(ch) if not ch.isspace() else "" for ch in text]
        positions = [i for i, part in enumerate(folded_parts) for _ in part]
        folded = "".join(folded_parts)
        hits = sorted({m.start() for term in query for m in list(re.finditer(re.escape(term), folded))[:8]})
        for folded_at in hits:
            at = positions[folded_at]
            start, end = max(0, at - 150), min(len(text), at + 470)
            excerpt = text[start:end]
            score = len(v2._terms(_fold(excerpt)) & query) + 10 * bool(boundary.search(re.sub(r"\s+", "", _fold(excerpt))))
            candidates.append({"source": source, "start": base + start, "end": base + end, "text": excerpt, "score": score})
    candidates.sort(key=lambda c: (-c["score"], c["start"]))
    chosen = []
    for item in candidates:
        if len(chosen) >= 3 or len(item["text"]) > char_budget:
            continue
        if any(re.sub(r"\s+", "", x["text"]) in re.sub(r"\s+", "", item["text"]) or
               x["source"] == item["source"] and max(x["start"], item["start"]) < min(x["end"], item["end"]) for x in chosen):
            continue
        chosen.append({k: v for k, v in item.items() if k != "score"})
        char_budget -= len(item["text"])
    return chosen


def concrete_mechanisms(context: dict, *, char_budget: int = 1100) -> list[dict]:
    """Select exact operational windows, preferring numbers and explicit branches.

    No outcome, module name, stat, threshold or dice amount is supplied by code.
    Whitespace is flattened for matching only; returned quotes are untouched.
    """
    patterns = {
        "sanity": re.compile(r"(?:心智(?:損失|损失)?|理智(?:損失|损失)?|SAN).{0,32}(?:檢定|检定|損失|损失|[：:])", re.I),
        "armor-damage": re.compile(r"護甲|护甲|傷害|伤害|\b(?:armor|damage)\b", re.I),
        "round": re.compile(r"每(?:一)?回合|每(?:一)?[轮輪]|[晕暈]眩.{0,35}[轮輪]|\b(?:each round|per round|stun)\b", re.I),
        "conditional-trigger": re.compile(r"(?:準備|准备|當|当|如果|一旦|若).{0,45}(?:離開|离开|復甦|复苏|復活|复活)|\b(?:before|when|if).{0,60}(?:leav|depart|reviv)", re.I),
    }
    candidates = []
    for block in _source_blocks(context):
        positions = [i for i, ch in enumerate(block["text"]) if not ch.isspace()]
        flat = "".join(block["text"][i] for i in positions)
        for kind, pattern in patterns.items():
            for match in pattern.finditer(flat):
                start = positions[max(0, match.start() - 28)]
                end = positions[min(len(positions) - 1, match.end() + 140)] + 1
                text = block["text"][start:end]
                score = 8 * bool(re.search(r"\d+[dD]\d+|\d+[%％]|[0-9].{0,8}[点點輪轮]", text))
                score += 5 * bool(re.search(r"成功|失敗|失败|success|failure", text, re.I))
                score += 3 * bool(re.search(r"檢定|检定|[：:]|check|roll", text, re.I))
                if kind == "armor-damage" and re.search(r"護甲|护甲|\barmor\b", text, re.I):
                    score += 12
                candidates.append({"kind": kind, "source": block["source"], "start": block["start"] + start,
                                   "end": block["start"] + end, "text": text, "score": score})
    chosen = []
    for kind, limit in (("sanity", 2), ("conditional-trigger", 1), ("round", 1), ("armor-damage", 1)):
        ordered = sorted((x for x in candidates if x["kind"] == kind), key=lambda x: (-x["score"], x["start"]))
        count = 0
        for candidate in ordered:
            if count >= limit:
                break
            if any(x["source"] == candidate["source"] and max(x["start"], candidate["start"]) < min(x["end"], candidate["end"])
                   and len(set(re.sub(r"\s+", "", x["text"])) & set(re.sub(r"\s+", "", candidate["text"]))) > 35 for x in chosen):
                continue
            if len(candidate["text"]) > char_budget:
                continue
            chosen.append({k: v for k, v in candidate.items() if k != "score"})
            char_budget -= len(candidate["text"])
            count += 1
    return chosen


def build_economy_request(context: dict | str, *, target_bytes: int = 13_500) -> v2.EconomyRequestV2:
    request = v2.build_economy_request(context, target_bytes=8500)
    data = json.loads(request.prompt)
    data["mechanisms"] = concrete_mechanisms(request.context)
    data["objectEvidence"] = object_evidence(request.context)
    settlement = request.context["world"].get("settlement", {})
    data["rewardExecution"] = {"mode": "manual", "notices": settlement.get("manualNotices", []), "receipts": settlement.get("receipts", [])}
    request.diagnostics.update(version=3, target_bytes=target_bytes, concrete_mechanisms=len(data["mechanisms"]))
    request.diagnostics["object_windows"] = len(data["objectEvidence"])
    # Do not drop concrete mechanics to fit a byte target. Ordinary lexical
    # candidate copies are the first removable duplication.
    while len(_dump(data).encode()) > target_bytes and data.get("source"):
        ordinary = [h for h, s in data["source"].items() if not str(s.get("source", "")).startswith("reward:")]
        if not ordinary: break
        del data["source"][ordinary[-1]]
    while len(_dump(data).encode()) > target_bytes and len(data["objectEvidence"]) > 1:
        data["objectEvidence"].pop()
    request.diagnostics["bytes"] = len(_dump(data).encode("utf-8"))
    data["omissions"] = request.diagnostics
    request.prompt = _dump(data)
    return request


def _strip_reward_claims(text: str) -> str:
    """Conservative deterministic filtering only around an actual settlement.

    The room generates the exact recipient, expression and status, so model text
    never supplies a second contradictory reward instruction or paid claim.
    """
    return "".join(part for part in re.findall(r"[^。！？!?\n]+[。！？!?\n]?", text)
                   if not _REWARD_WORD.search(part)).strip()


def guard_keeper_settlement(turn: KeeperTurnOutput | dict, context: dict | str, *, mode: str = "manual") -> KeeperTurnOutput:
    """Wrap any ordinary Keeper provider without changing its context selector.

    Actual mutations remain owned by the formal room planner. Public speech
    about settlement is regenerated there from source-qualified typed actions.
    Already-notified is never promoted to already-paid.
    """
    if mode not in {"manual", "automatic"}:
        raise ValueError("Unknown reward delivery mode")
    context = v2.unwrap_context(context)
    value = turn.model_dump(mode="json", exclude_none=True) if isinstance(turn, KeeperTurnOutput) else deepcopy(turn)
    settlement = context["world"].get("settlement", {})
    room_id = context.get("tableRole", {}).get("roomId")
    receipts = {(r["ruleId"], r["characterId"]) for r in _rows(settlement.get("receipts", []))
                if all(isinstance(r.get(k), str) and r[k] for k in ("ruleId", "characterId", "roomId", "rollEventId"))
                and v2._UUID.fullmatch(r["rollEventId"]) and (not room_id or r["roomId"] == room_id)
                and all(isinstance(r.get(k), int) and not isinstance(r[k], bool) and r[k] >= 0 for k in ("before", "after", "amount"))}
    notices = {(r["ruleId"], r["characterId"]) for r in _rows(settlement.get("manualNotices", []))
               if all(isinstance(r.get(k), str) and r[k] for k in ("ruleId", "characterId", "roomId", "expression"))
               and r.get("status") == "notified" and (not room_id or r["roomId"] == room_id)}
    active = any(op.get("kind") == "sanityReward" or op.get("kind") == "ending" and op.get("rewardReview") for op in value.get("operations", []))
    if not active and not receipts and not notices:
        return parse_keeper_turn_output(_dump(value))
    value["narration"] = _strip_reward_claims(value.get("narration", ""))
    output, settled_notices = [], set()
    for op in value.get("operations", []):
        kind = op.get("kind")
        if kind == "sanityReward":
            pair = (op.get("ruleId"), op.get("characterId"))
            if pair in settled_notices:
                continue
            settled_notices.add(pair)
            if pair in receipts:
                actor = next((a for a in _rows(context["world"].get("investigators", [])) if a.get("id") == pair[1]), {})
                output.append({"kind": "observe", "location": op.get("perceivedAt", "同桌"), "text": f"{actor.get('name', '该调查员')}：这项奖励已有真实掷骰和角色卡回执，本轮不再领取。"})
                continue
            if mode == "manual":
                op["delivery"] = "manual"
            elif pair in notices:
                raise InvalidStructureError("Manual reward notice already exists; automatic award requires explicit reconciliation")
            else:
                op.pop("delivery", None)
            output.append(op)
            continue
        if kind == "ending":
            for review in op.get("rewardReview", []):
                if review.get("status") == "eligible" and mode == "manual":
                    review["delivery"] = "manual"
                else:
                    review.pop("delivery", None)
        if kind in {"observe", "npc", "showScene", "fact", "checkOutcome", "ending"} and isinstance(op.get("text"), str):
            op["text"] = _strip_reward_claims(op["text"])
            if not op["text"]:
                if kind == "ending":
                    op["text"] = "本次调查在已记录的实际结果下结束；未查明的事实保持未定。"
                else:
                    continue
        output.append(op)
    value["operations"] = output
    if not output and not value["narration"]:
        # A repeated model assertion cannot produce another award or mutation.
        value["narration"] = "本项奖励按本桌已有领取记录处理；已提醒不等于已到账，不重复发放。"
    return parse_keeper_turn_output(_dump(value))


def bind_economy_output(raw: str, request: v2.EconomyRequestV2) -> KeeperTurnOutput:
    # V2's semantic capability binder is reused with only reward execution
    # deferred. This is an explicit candidate change, not a V2 global mutation.
    decision = json.loads(raw)
    transient = deepcopy(request)
    reward_actions = []
    for action in decision.get("actions", []):
        binding = transient.bindings.get(action.get("ref"), {})
        if binding.get("kind") != "review":
            continue
        if action.get("detail") == "eligible":
            # Prevent V2 from generating an automatic payout before guard code.
            binding["received"] = True
            rule = binding["rule"]
            evidence = action.get("evidence", [])
            facts = [request.facts[x] for x in evidence if x in request.facts]
            source = [request.sources[x] for x in evidence if x in binding["conditionSources"] and x in request.sources]
            expression = re.search(r"(?<![A-Za-z0-9])\d{1,2}[dD]\d{1,3}(?![A-Za-z0-9])", str(rule.get("clause", "")))
            if not facts or rule.get("requiresOutcomeEvidence") and not source or not expression:
                raise InvalidStructureError("Manual reward lacks exact source and actual outcome evidence")
            op = {"kind": "sanityReward", "ruleId": rule["id"], "characterId": binding["characterId"], "quote": rule["clause"],
                  "basisEventIds": [f["eventId"] for f in facts], "expression": expression.group(0), "reason": action["text"], "delivery": "manual"}
            if source:
                op["outcomeEvidence"] = {"sourceQuote": source[0]["text"], "factEventId": facts[0]["eventId"], "factQuote": facts[0]["text"]}
            at = next((request.locations[x] for x in evidence if x in request.locations), None)
            occupied = json.loads(request.prompt)["occupied"]
            if not at and len(occupied) == 1:
                at = request.locations[occupied[0]]
            if at:
                op["perceivedAt"] = at
            reward_actions.append(op)
    if reward_actions and not decision.get("speech") and all(transient.bindings.get(a.get("ref"), {}).get("kind") == "review" for a in decision.get("actions", [])):
        # V2 rejects a provisional empty turn before V3 adds typed manual
        # notices. This temporary settlement sentence is removed by the guard.
        decision["speech"] = [{"at": json.loads(request.prompt)["occupied"][0], "text": "奖励提示由本桌按逐人规则生成。"}]
    native = v2.bind_economy_output(_dump(decision), transient).model_dump(mode="json", exclude_none=True)
    if any(op["kind"] == "ending" for op in native["operations"]):
        # The ending planner itself emits each exact manual notice once.
        for op in native["operations"]:
            if op["kind"] == "ending":
                for review in op.get("rewardReview", []):
                    if review["status"] == "eligible":
                        review["delivery"] = "manual"
    else:
        native["operations"] += reward_actions
    return guard_keeper_settlement(native, request.context, mode="manual")


class EconomyCodexProviderV3(v2.EconomyCodexProviderV2):
    def generate_economy(self, request: v2.EconomyRequestV2) -> KeeperTurnOutput:
        from .economy_cli import game_cli_command
        with tempfile.TemporaryDirectory(prefix="coc-room-economy-v3-") as temporary:
            workdir = Path(temporary)
            schema_path, result_path = workdir / "output.schema.json", workdir / "output.json"
            schema_path.write_text(_dump(v2.economy_output_schema()), encoding="utf-8")
            command = self._command(self._resolve_executable(), schema_path=schema_path, result_path=result_path, workdir=workdir)
            for i, item in enumerate(command):
                if item.startswith("developer_instructions="):
                    command[i] = "developer_instructions=" + json.dumps(INSTRUCTIONS)
            command[2:2] = ["--json"]
            command = game_cli_command(command, workdir)
            options = dict(input=request.prompt, cwd=workdir, env=_codex_environment(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           text=True, encoding="utf-8", errors="replace", timeout=self.timeout_seconds, check=False)
            if os.name == "nt": options["creationflags"] = subprocess.CREATE_NO_WINDOW
            try:
                result = (self.runner or subprocess.run)(command, **options)
            except subprocess.TimeoutExpired as exc:
                if self._measurement: self._measurement.codex_events(exc.stdout)
                raise ProviderResponseError("Economy v3 timed out", code="CODEX_TIMEOUT") from exc
            except OSError as exc:
                raise ProviderResponseError("Economy v3 could not start", retryable=False, code="CODEX_EXEC_FAILED") from exc
            if self._measurement: self._measurement.codex_events(result.stdout)
            if result.returncode: raise ProviderResponseError("Economy v3 execution failed", retryable=False, code="CODEX_EXEC_FAILED")
            if not result_path.is_file(): raise EmptyResponseError("Economy v3 returned no output")
            if result_path.stat().st_size > 100_000: raise TruncatedResponseError("Economy v3 output too large")
            return bind_economy_output(result_path.read_text(encoding="utf-8"), request)


def generate_economy_keeper_turn(task: GenerateKeeperTurnTask, *, codex_runner: Any = None, request_id: str | None = None, **kwargs) -> KeeperTurnOutput:
    if task.provider != "codex": raise ProviderResponseError("Economy v3 candidate supports official Codex CLI only", retryable=False)
    directory = os.environ.get(KEEPER_METRICS_DIRECTORY_ENV)
    measurement = _KeeperMeasurement(directory, task, request_id) if directory else None
    error = None
    try:
        request = build_economy_request(task.context)
        if measurement: measurement.record.update(keeper_input_mode="economy-v3-candidate", economy_selection=request.diagnostics, request_utf8_bytes=len(request.prompt.encode()), requested_reasoning_effort="low")
        provider = EconomyCodexProviderV3(model=task.model or "gpt-6.2-sol", runner=codex_runner)
        provider._measurement = measurement
        return provider.generate_economy(request)
    except BaseException as exc:
        error = exc; raise
    finally:
        if measurement: measurement.finish(error)
