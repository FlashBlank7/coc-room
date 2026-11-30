"""Opt-in native usage receipts. No prompts, story text or credentials are retained."""
from __future__ import annotations
import json
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from .client import ProviderResponseError

KEEPER_METRICS_DIRECTORY_ENV = "COC_ROOM_KEEPER_METRICS_DIR"


def identity_metadata(identity: Any) -> dict[str, str | None]:
    identity = identity if isinstance(identity, dict) else {}
    return {wire: value if isinstance(value := identity.get(name), str) and len(value) <= 500 else None
            for name, wire in (("roomId", "room_id"), ("seatId", "seat_id"), ("tableSeatId", "table_seat_id"),
                               ("assignmentId", "assignment_id"), ("agentId", "agent_id"))}


def _token_count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _usage_counts(usage: Any) -> dict[str, int | None]:
    """Allowlisted native counts only. Missing counts are unknown, never zero."""
    usage = usage if isinstance(usage, dict) else {}
    input_details = usage.get("input_tokens_details") or {}
    output_details = usage.get("output_tokens_details") or {}
    return {
        "input_tokens": _token_count(usage.get("input_tokens", usage.get("prompt_tokens"))),
        "cached_input_tokens": _token_count(usage.get("cached_input_tokens", input_details.get("cached_tokens") if isinstance(input_details, dict) else None)),
        "output_tokens": _token_count(usage.get("output_tokens", usage.get("completion_tokens"))),
        "reasoning_tokens": _token_count(usage.get("reasoning_tokens", output_details.get("reasoning_tokens") if isinstance(output_details, dict) else None)),
    }


class TableAiMeasurement:
    """Explicit local test sink; never accepts a destination from room data."""

    def __init__(self, directory: str, *, filename: str, scope: str, provider: str,
                 model: str, request_id: str | None, metadata: dict[str, Any] | None = None):
        path = Path(directory)
        if not path.is_absolute():
            raise ProviderResponseError("Keeper measurement directory must be absolute", code="KEEPER_METRICS_UNAVAILABLE", retryable=False)
        self.path = path / filename
        try:
            path.mkdir(parents=True, exist_ok=True)
            with self.path.open("a", encoding="utf-8"):
                pass
        except OSError as exc:
            raise ProviderResponseError("Keeper measurement sink unavailable", code="KEEPER_METRICS_UNAVAILABLE", retryable=False) from exc
        self.record: dict[str, Any] = {
            "schema_version": 1, "scope": scope, "call_id": str(uuid.uuid4()),
            "request_id": request_id,
            **(metadata or {}),
            "provider": provider, "requested_model": model or None,
            "actual_model": None, "service_tier": None,
            "started_at": datetime.now(timezone.utc).isoformat(),
            "usage_source": None, **_usage_counts(None),
            "native_thread_id": None, "session_mode": "ephemeral-event-reconstruction",
            "native_item_counts": {}, "native_tool_completed_events": None,
            "native_tool_started_events": None, "native_tool_reporting": None,
            "native_completed_events": 0, "native_error_events": 0,
        }
        self.started = time.perf_counter()

    def codex_events(self, raw: Any) -> None:
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="replace")
        if not isinstance(raw, str):
            return
        usages = []
        tool_types = {"command_execution", "mcp_tool_call", "web_search", "file_change", "collab_tool_call", "image_generation", "tool_call"}
        known_types = tool_types | {"agent_message", "reasoning", "todo_list", "error"}
        item_counts: dict[str, int] = {}
        tool_completed = tool_started = 0
        unknown_items = False
        seen_item_events = False
        for line in raw.splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            if event.get("type") in {"item.started", "item.completed"} and isinstance(event.get("item"), dict):
                seen_item_events = True
                kind = event["item"].get("type")
                safe_kind = kind if isinstance(kind, str) and kind in known_types else "unknown"
                if safe_kind == "unknown":
                    unknown_items = True
                if event["type"] == "item.completed":
                    item_counts[safe_kind] = item_counts.get(safe_kind, 0) + 1
                    tool_completed += int(safe_kind in tool_types)
                else:
                    tool_started += int(safe_kind in tool_types)
            if event.get("type") == "turn.completed":
                self.record["native_completed_events"] += 1
                usages.append(_usage_counts(event.get("usage")))
            elif event.get("type") == "thread.started" and isinstance(event.get("thread_id"), str):
                self.record["native_thread_id"] = event["thread_id"]
            elif event.get("type") in {"turn.failed", "error"}:
                self.record["native_error_events"] += 1
        if usages:
            self.record["usage_source"] = "codex.exec.turn.completed"
            for key in _usage_counts(None):
                values = [usage[key] for usage in usages]
                self.record[key] = sum(values) if all(value is not None for value in values) else None
        self.record["native_item_counts"] = item_counts
        if seen_item_events:
            self.record["native_tool_reporting"] = "codex.exec.item-events" if not unknown_items else "codex.exec.item-events-partially-unknown"
            self.record["native_tool_completed_events"] = tool_completed if not unknown_items else None
            self.record["native_tool_started_events"] = tool_started if not unknown_items else None

    def deepseek_body(self, body: Any) -> None:
        if not isinstance(body, dict):
            return
        if isinstance(body.get("usage"), dict):
            self.record.update(_usage_counts(body["usage"]))
            self.record["usage_source"] = "deepseek.responses.usage"
        if isinstance(body.get("model"), str):
            self.record["actual_model"] = body["model"]

    def finish(self, error: BaseException | None) -> None:
        self.record.update(
            elapsed_seconds=round(time.perf_counter() - self.started, 6),
            finished_at=datetime.now(timezone.utc).isoformat(),
            status="error" if error else "ok",
            error_type=type(error).__name__ if error else None,
            error_code=getattr(error, "code", None) if error else None,
            retryable=getattr(error, "retryable", None) if error else None,
        )
        try:
            with self.path.open("a", encoding="utf-8") as sink:
                sink.write(json.dumps(self.record, ensure_ascii=True, separators=(",", ":")) + "\n")
        except OSError as exc:
            raise ProviderResponseError("Keeper measurement could not be saved", code="KEEPER_METRICS_UNAVAILABLE", retryable=False) from exc
