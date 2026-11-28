"""Reconcile KP-only native measurements with the live game runner's bridge log.

Run with Python 3.12+, standard library only. Never opens investigator-inputs.
Smoke results remain separate from formal game aggregates.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


TOKEN_FIELDS = ("input_tokens", "cached_input_tokens", "uncached_input_tokens", "output_tokens", "reasoning_tokens")


def read_jsonl(path: Path) -> tuple[list[dict[str, Any]], list[int]]:
    if not path.exists():
        return [], []
    rows, malformed = [], []
    for number, line in enumerate(path.read_text(encoding="utf-8-sig").splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            malformed.append(number)
            continue
        if isinstance(row, dict):
            rows.append(row)
        else:
            malformed.append(number)
    return rows, malformed


def number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0


def distribution(values: list[float]) -> dict[str, Any]:
    ordered = sorted(value for value in values if number(value))
    def percentile(fraction: float) -> float | None:
        if not ordered:
            return None
        offset = (len(ordered) - 1) * fraction
        low = int(offset)
        high = min(low + 1, len(ordered) - 1)
        return round(ordered[low] + (ordered[high] - ordered[low]) * (offset - low), 6)
    return {"n": len(ordered), "sum": round(sum(ordered), 6), "min": min(ordered) if ordered else None,
            "p50": percentile(.5), "p90": percentile(.9), "p95": percentile(.95), "max": max(ordered) if ordered else None}


def token_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    result = {}
    for field in TOKEN_FIELDS:
        values = [row.get(field) for row in rows if number(row.get(field))]
        result[field] = {"known_sum": sum(values) if values or not rows else None,
                         "known_calls": len(values), "unknown_calls": len(rows) - len(values),
                         "total": sum(values) if len(values) == len(rows) else None}
    return result


def normalized_meter_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for source in rows:
        if source.get("scope") != "keeper_turn":
            continue
        row = dict(source)
        input_count, cached = row.get("input_tokens"), row.get("cached_input_tokens")
        row["uncached_input_tokens"] = input_count - cached if number(input_count) and number(cached) and input_count >= cached else None
        result.append(row)
    return result


def interruption_evidence(directory: Path) -> dict[str, Any]:
    sources, unknown_routes, kp_routes, investigator_routes, malformed = [], 0, 0, 0, []
    for path in sorted(directory.glob("interruption-note*.json")):
        try:
            note = json.loads(path.read_text(encoding="utf-8-sig"))
        except ValueError:
            malformed.append(path.name)
            continue
        if not isinstance(note, dict):
            malformed.append(path.name)
            continue
        if "interruptedInFlightCallUsage" in note and note["interruptedInFlightCallUsage"] is None:
            sources.append(path.name)
            route = note.get("interruptedInFlightCallRoute")
            if route == "keeper-turn":
                kp_routes += 1
            elif route == "npc-reply":
                investigator_routes += 1
            else:
                unknown_routes += 1
    return {"sources": sources, "unreceipted_interrupted_calls_lower_bound": len(sources),
            "explicit_keeper_calls": kp_routes, "explicit_investigator_calls": investigator_routes,
            "role_unresolved_calls": unknown_routes, "malformed_files": malformed}


def usage_summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    triggers = Counter((row.get("trigger_id"), row.get("trigger_kind")) for row in rows if row.get("trigger_id"))
    latency = [row["elapsed_seconds"] for row in rows if number(row.get("elapsed_seconds"))]
    cache_hit = [row for row in rows if number(row.get("cached_input_tokens")) and row["cached_input_tokens"] > 0]
    no_cache_hit = [row for row in rows if row.get("cached_input_tokens") == 0]
    cache_unknown = [row for row in rows if not number(row.get("cached_input_tokens"))]
    pairs = [row for row in rows if number(row.get("input_tokens")) and number(row.get("cached_input_tokens"))]
    paired_input = sum(row["input_tokens"] for row in pairs)
    return {
        "kp_calls": len(rows), "success_calls": sum(row.get("status") == "ok" for row in rows),
        "error_calls": sum(row.get("status") == "error" for row in rows),
        "correction_calls": sum(row.get("correction_present") is True for row in rows),
        "repeated_trigger_calls": sum(count - 1 for count in triggers.values()),
        "native_error_events": sum(row.get("native_error_events", 0) for row in rows if number(row.get("native_error_events", 0))),
        "native_completed_events": sum(row.get("native_completed_events", 0) for row in rows if number(row.get("native_completed_events", 0))),
        "usage_unreported_calls": sum(row.get("usage_source") is None for row in rows),
        "tokens": token_summary(rows), "provider_elapsed_seconds": distribution(latency),
        "elapsed_unknown_calls": len(rows) - len(latency),
        "cache_hit_calls": len(cache_hit), "no_cache_hit_calls": len(no_cache_hit), "cache_unknown_calls": len(cache_unknown),
        "cache_hit_elapsed_seconds": distribution([row["elapsed_seconds"] for row in cache_hit if number(row.get("elapsed_seconds"))]),
        "no_cache_hit_elapsed_seconds": distribution([row["elapsed_seconds"] for row in no_cache_hit if number(row.get("elapsed_seconds"))]),
        "cache_fraction_of_known_pair_input": sum(row["cached_input_tokens"] for row in pairs) / paired_input if paired_input else None,
        "cache_fraction_known_pair_calls": len(pairs),
        "unknown_actual_model_calls": sum(row.get("actual_model") is None for row in rows),
        "unknown_service_tier_calls": sum(row.get("service_tier") is None for row in rows),
        "invalid_cache_counts": sum(number(row.get("input_tokens")) and number(row.get("cached_input_tokens")) and row["cached_input_tokens"] > row["input_tokens"] for row in rows),
        "errors_by_code": dict(Counter(str(row.get("error_code")) for row in rows if row.get("status") == "error")),
    }


def reconcile_run(directory: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    metadata_error = None
    try:
        metadata = json.loads((directory / "run.json").read_text(encoding="utf-8-sig"))
        if not isinstance(metadata, dict):
            metadata, metadata_error = {}, "invalid_object"
    except FileNotFoundError:
        metadata, metadata_error = {}, "missing"
    except ValueError:
        metadata, metadata_error = {}, "malformed_or_being_written"
    meter, meter_bad = read_jsonl(directory / "keeper-calls.jsonl")
    rows = normalized_meter_rows(meter)
    providers, provider_bad = read_jsonl(directory / "provider.jsonl")
    starts, starts_bad = read_jsonl(directory / "provider-starts.jsonl")
    started_ids = Counter((row.get("route"), row.get("id")) for row in starts if row.get("id"))
    terminal_ids = Counter((row.get("route"), row.get("id")) for row in providers if row.get("id"))
    starts_without_terminal = [{"route": route, "request_id": request_id, "count": count}
                              for (route, request_id), count in (started_ids - terminal_ids).items()]
    note_evidence = interruption_evidence(directory)
    kp = [row for row in providers if row.get("route") == "keeper-turn"]
    meter_ids = Counter(row.get("request_id") for row in rows if row.get("request_id"))
    provider_ids = Counter(row.get("id") for row in kp if row.get("id"))
    missing = list((provider_ids - meter_ids).elements())
    unmatched = list((meter_ids - provider_ids).elements())
    events, events_bad = read_jsonl(directory / "events.jsonl")
    event_by_id = {event.get("eventId"): event for event in events if event.get("eventId")}
    interruptions, interruptions_bad = read_jsonl(directory / "interruptions.jsonl")
    status = metadata.get("status", "unknown")
    category = "formal_game"
    if metadata.get("scope") == "generic player question":
        category = "question_example"
    elif str(metadata.get("scope", "")).startswith("selected checkpoint replay branch"):
        category = "checkpoint_replay_branch"
    if not rows and not kp and category == "formal_game":
        if status == "interrupted":
            assigned = any(event.get("type") == "table.seat.character.assigned" for event in events)
            category = "setup_failure" if metadata.get("actions") == 0 and not assigned else "interrupted_without_measurements"
        else:
            category = "setup_or_pending"
    warnings = []
    if note_evidence["sources"]:
        warnings.append("known killed in-flight call has no usage receipt; KP receipt sums are lower bounds, and unresolved call roles are not assigned to KP")
    if starts_without_terminal:
        warnings.append("provider start records have no terminal receipt; " +
                        ("may be in flight in this running snapshot" if status == "running" else "unreceipted calls remain after the run stopped"))
    if metadata_error:
        warnings.append("run metadata missing or incomplete")
    if missing:
        warnings.append("provider KP requests lack meter records")
    if unmatched:
        warnings.append("meter records lack provider terminal rows; may be in flight in a running snapshot")
    if any((meter_bad, provider_bad, events_bad, interruptions_bad, starts_bad, note_evidence["malformed_files"])):
        warnings.append("malformed JSONL lines excluded; snapshot may end during a write")
    if len(rows) != len(meter):
        warnings.append("out of scope meter rows excluded")
    if any(count > 1 for count in meter_ids.values()):
        warnings.append("repeated request IDs; compare counts rather than unique sets")
    call_ids = [row.get("call_id") for row in rows]
    if len(set(call_ids)) != len(call_ids):
        warnings.append("duplicate call IDs")
    terminal_counts = Counter(row.get("terminal", "unknown") for row in kp)
    status_mismatches = []
    for request_id in meter_ids.keys() & provider_ids.keys():
        measured = [row.get("status") for row in rows if row.get("request_id") == request_id]
        terminals = [row.get("terminal") for row in kp if row.get("id") == request_id]
        for meter_status, terminal in zip(measured, terminals):
            if (meter_status == "ok") != (terminal == "result"):
                status_mismatches.append(request_id)
    if status_mismatches:
        warnings.append("provider terminal status differs from measured provider status")
    summary = {
        "run_id": metadata.get("runId", directory.name), "category": category, "status": status,
        "run_scope": metadata.get("scope"), "active_player": metadata.get("activePlayer"),
        "module": metadata.get("module"), "requested_model": metadata.get("model"),
        "module_sha256": metadata.get("moduleSha256"), "source_text_sha256": metadata.get("sourceTextSha256"),
        "started_at": metadata.get("startedAt"), "finished_at": metadata.get("finishedAt") or None,
        "investigator_actions": metadata.get("actions"), "room_event_count": len(events),
        "ending_events": sum(row.get("type") == "table.action" and row.get("payload", {}).get("action", {}).get("kind") == "story.ending" for row in events),
        **usage_summary(rows),
        "accounting_basis": "KP native receipt subtotal; lower bound on full-run KP consumption",
        "interruption_receipt_limits": note_evidence,
        "calls": [{**row,
                   "trigger_event_sequence": event_by_id.get(row.get("trigger_id"), {}).get("sequence"),
                   "trigger_event_type": event_by_id.get(row.get("trigger_id"), {}).get("type")}
                  for row in rows],
        "reconciliation": {
            "run_metadata_error": metadata_error,
            "provider_kp_terminal_rows": len(kp), "provider_other_route_rows_excluded": len(providers) - len(kp),
            "provider_start_rows": len(starts), "provider_starts_without_terminal": starts_without_terminal,
            "provider_start_logging_coverage": "observed_starts_only" if starts else "unavailable",
            "terminal_counts": dict(terminal_counts), "meter_request_id_missing": sum(not row.get("request_id") for row in rows),
            "provider_request_id_missing": sum(not row.get("id") for row in kp),
            "provider_requests_missing_meter": missing, "meter_requests_missing_provider_terminal": unmatched,
            "status_mismatches": status_mismatches,
            "duplicate_meter_request_ids": {key: count for key, count in meter_ids.items() if count > 1},
            "provider_process_elapsed_seconds": distribution([row["elapsedMs"] / 1000 for row in kp if number(row.get("elapsedMs"))]),
            "engine_interruptions": len(interruptions),
            "malformed_lines": {"keeper-calls": meter_bad, "provider": provider_bad, "provider-starts": starts_bad, "events": events_bad, "interruptions": interruptions_bad},
            "warnings": warnings,
            "complete_for_observed_terminal_requests": not missing and not meter_bad and not provider_bad and not status_mismatches
                and len(rows) == len(kp) and sum(meter_ids.values()) == len(rows) and sum(provider_ids.values()) == len(kp),
        },
    }
    return summary, rows


def display_count(info: dict[str, Any]) -> str:
    if info["total"] is not None:
        return str(info["total"])
    return f"{info['known_sum'] if info['known_sum'] is not None else '?'} 已知 / {info['unknown_calls']} 次未知"


def render(report: dict[str, Any]) -> str:
    branch_only = bool(report["runs"]) and all(row["category"] == "checkpoint_replay_branch" for row in report["runs"])
    title = "检查点重演分支的 KP 增量与用时" if branch_only else "正式实跑的 KP 用量与用时"
    scope = "选定检查点重演分支，不是独立全本样本；公共前缀与复用的模型回答不重复计量。" if branch_only else "仅统计指定真实模组 runs 下的 KP 调用，调查员和独立 smoke 均不计入正式汇总。"
    lines = ["# " + title, "", f"快照时间：{report['generated_at']}。{scope}", "",
             "| 场次 | 状态/类别 | KP 回执/错误/纠正 | 输入回执小计 | 缓存输入小计 | 未缓存输入小计 | 输出回执小计 | provider p50 / p95 秒 | 对账 |",
             "|---|---|---:|---:|---:|---:|---:|---:|---|"]
    for row in report["runs"]:
        tokens, timing, reconciliation = row["tokens"], row["provider_elapsed_seconds"], row["reconciliation"]
        accounting = "终态日志内对齐" if reconciliation["complete_for_observed_terminal_requests"] else "有回执缺口/进行中"
        if row["interruption_receipt_limits"]["sources"]:
            accounting += "；另有中断调用用量未知"
        if reconciliation["provider_starts_without_terminal"]:
            accounting += "；有已启动未终态调用"
        lines.append(f"| {row['run_id']} | {row['status']} / {row['category']} | {row['kp_calls']}/{row['error_calls']}/{row['correction_calls']} | "
                     + " | ".join(display_count(tokens[key]) for key in TOKEN_FIELDS[:-1])
                     + f" | {timing['p50']} / {timing['p95']} | {accounting} |")
    total = report["checkpoint_branch_incremental_aggregate"] if branch_only else report["formal_aggregate"]
    total_label = "检查点分支新增已回执小计" if branch_only else "正式场次已回执小计"
    lines += ["", f"{total_label}：{total['kp_calls']} 次 KP 调用，{total['error_calls']} 次 provider 错误，{total['correction_calls']} 次纠正调用。以下为 KP 消耗下限，不是完整场次总账。",
              "输入 " + display_count(total["tokens"]["input_tokens"]) + "；缓存输入 " + display_count(total["tokens"]["cached_input_tokens"])
              + "；输出 " + display_count(total["tokens"]["output_tokens"]) + "。",
              f"已报告缓存命中 {total['cache_hit_calls']} 次，明确零命中 {total['no_cache_hit_calls']} 次，缓存未知 {total['cache_unknown_calls']} 次。",
              f"reasoning 未报告 {total['tokens']['reasoning_tokens']['unknown_calls']} 次；实际模型未知 {total['unknown_actual_model_calls']} 次；服务端调度未知 {total['unknown_service_tier_calls']} 次。", "",
              "重复触发调用不自动判为重试；纠正调用由 correction_present 明示。失败调用已知用量计入，未知费用与内部重连消耗不可推算。输出 token 已含 reasoning 时不能再相加。",
              "用时分位数采用线性插值。provider 用时含登录检查、启动和验证；bridge 用时另含 sidecar 启动。无缓存命中不等于冷启动，未缓存输入 = input - cached input。并发场次的用时不能作独占性能比较。",
              "对账只覆盖 provider.jsonl 中已经落盘的终态请求；runner 尚未记录的正在启动或被强制中止的请求无法由这些文件证明不存在。结束状态、错误和实际结局事件应一起阅读。", ""]
    for row in report["runs"]:
        note = row["interruption_receipt_limits"]
        if note["sources"]:
            lines.append(f"- {row['run_id']}：中断记录明示至少 {note['unreceipted_interrupted_calls_lower_bound']} 次在途调用未获用量回执。"
                         + f"明确 KP {note['explicit_keeper_calls']} 次、明确调查员 {note['explicit_investigator_calls']} 次、角色未定 {note['role_unresolved_calls']} 次；角色未定部分不分配为 KP。"
                         + "原生已回执行与 provider 终态一致，不能消除这项缺口。")
    for row in report["runs"]:
        if row["reconciliation"]["warnings"]:
            lines.append(f"- {row['run_id']}：" + "; ".join(row["reconciliation"]["warnings"]))
    branch = report.get("checkpoint_branch_incremental_aggregate", {})
    if branch.get("kp_calls") and not branch_only:
        lines += ["", "## 检查点重演分支的增量（不计独立全本样本）", "",
                  f"新增 KP 原生回执 {branch['kp_calls']} 次；输入 " + display_count(branch["tokens"]["input_tokens"])
                  + "，缓存输入 " + display_count(branch["tokens"]["cached_input_tokens"])
                  + "，输出 " + display_count(branch["tokens"]["output_tokens"]) + "。公共事件前缀和已复用的模型回答不重复计量。"]
    if report["smoke"]:
        lines += ["", "## 独立 smoke（不计正式汇总）", ""]
        for smoke in report["smoke"]:
            lines.append(f"- {smoke['path']}：{smoke['kp_calls']} 次，输入 {display_count(smoke['tokens']['input_tokens'])}，输出 {display_count(smoke['tokens']['output_tokens'])}。")
    return "\n".join(lines) + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=Path, default=Path(__file__).resolve().parent / "runs")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--smoke", action="append", type=Path, default=[])
    args = parser.parse_args()
    summaries, formal_rows, branch_rows = [], [], []
    for directory in sorted(args.runs.glob("*")):
        if directory.is_dir():
            summary, rows = reconcile_run(directory)
            summaries.append(summary)
            if summary["category"] == "formal_game":
                formal_rows.extend(rows)
            elif summary["category"] == "checkpoint_replay_branch":
                branch_rows.extend(rows)
    smoke = []
    for path in args.smoke:
        source = path / "keeper-calls.jsonl" if path.is_dir() else path
        rows, malformed = read_jsonl(source)
        smoke.append({"path": str(source), **usage_summary(normalized_meter_rows(rows)), "malformed_lines": malformed})
    report = {"schema_version": 1, "generated_at": datetime.now(timezone.utc).isoformat(),
              "runs": summaries, "formal_aggregate": usage_summary(formal_rows),
              "checkpoint_branch_incremental_aggregate": usage_summary(branch_rows), "smoke": smoke}
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "usage-summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (args.output / "usage-summary.md").write_text(render(report), encoding="utf-8")
    print(json.dumps({"runs": len(summaries), "formal_kp_receipts": len(formal_rows),
                      "checkpoint_branch_incremental_kp_receipts": len(branch_rows), "output": str(args.output)}, ensure_ascii=True))


if __name__ == "__main__":
    main()
