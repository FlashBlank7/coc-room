import json
import tempfile
import unittest
from pathlib import Path

from summarize_usage import distribution, normalized_meter_rows, reconcile_run, usage_summary


def row(**kwargs):
    return {"scope": "keeper_turn", "request_id": "request-1", "call_id": "call-1", "trigger_id": "trigger-1",
            "status": "ok", "input_tokens": 100, "cached_input_tokens": 80, "output_tokens": 10,
            "elapsed_seconds": 2, "usage_source": "fixture", **kwargs}


class UsageSummaryTests(unittest.TestCase):
    def test_missing_values_never_become_complete_total(self):
        summary = usage_summary(normalized_meter_rows([row(), row(request_id="request-2", input_tokens=None, cached_input_tokens=None)]))
        self.assertEqual(summary["tokens"]["input_tokens"], {"known_sum": 100, "known_calls": 1, "unknown_calls": 1, "total": None})
        self.assertEqual(summary["tokens"]["uncached_input_tokens"]["known_sum"], 20)
        self.assertIsNone(summary["tokens"]["reasoning_tokens"]["total"])
        self.assertEqual(summary["cache_unknown_calls"], 1)

    def test_distribution_linear_interpolation_and_empty(self):
        self.assertEqual(distribution([10, 30])["p95"], 29)
        self.assertIsNone(distribution([])["p50"])

    def test_scope_errors_and_retries(self):
        rows = normalized_meter_rows([row(), row(call_id="call-2", correction_present=True, status="error", error_code="TIMEOUT"), row(scope="npc_reply")])
        summary = usage_summary(rows)
        self.assertEqual(summary["kp_calls"], 2)
        self.assertEqual(summary["correction_calls"], 1)
        self.assertEqual(summary["error_calls"], 1)
        self.assertEqual(summary["repeated_trigger_calls"], 1)
        self.assertEqual(summary["tokens"]["input_tokens"]["total"], 200)

    def test_provider_reconciliation_detects_missing_and_excludes_investigator(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "run.json").write_text(json.dumps({"runId": "fixture", "status": "running"}))
            (path / "keeper-calls.jsonl").write_text(json.dumps(row()) + "\n")
            (path / "provider.jsonl").write_text("\n".join(json.dumps(item) for item in [
                {"route": "keeper-turn", "id": "request-1", "terminal": "result"},
                {"route": "keeper-turn", "id": "missing-request", "terminal": "result"},
                {"route": "npc-reply", "id": "investigator", "terminal": "result"}]))
            report, rows = reconcile_run(path)
            self.assertEqual(report["reconciliation"]["provider_requests_missing_meter"], ["missing-request"])
            self.assertEqual(report["reconciliation"]["provider_other_route_rows_excluded"], 1)
            self.assertFalse(report["reconciliation"]["complete_for_observed_terminal_requests"])

    def test_setup_failure_and_status_mismatch(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "run.json").write_text(json.dumps({"status": "interrupted", "actions": 0}))
            report, _ = reconcile_run(path)
            self.assertEqual(report["category"], "setup_failure")
            (path / "keeper-calls.jsonl").write_text(json.dumps(row()) + "\n")
            (path / "provider.jsonl").write_text(json.dumps({"route": "keeper-turn", "id": "request-1", "terminal": "error"}) + "\n")
            report, _ = reconcile_run(path)
            self.assertEqual(report["category"], "formal_game")
            self.assertEqual(report["reconciliation"]["status_mismatches"], ["request-1"])
            self.assertFalse(report["reconciliation"]["complete_for_observed_terminal_requests"])

    def test_incomplete_metadata_and_interrupted_after_setup_remain_unknown(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "run.json").write_text('{"status":')
            report, _ = reconcile_run(path)
            self.assertEqual(report["reconciliation"]["run_metadata_error"], "malformed_or_being_written")
            (path / "run.json").write_text(json.dumps({"status": "interrupted", "actions": 0}))
            (path / "events.jsonl").write_text(json.dumps({"type": "table.seat.character.assigned"}) + "\n")
            report, _ = reconcile_run(path)
            self.assertEqual(report["category"], "interrupted_without_measurements")

    def test_interruption_without_receipt_keeps_unknown_role(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "run.json").write_text(json.dumps({"status": "running"}))
            (path / "keeper-calls.jsonl").write_text(json.dumps(row()) + "\n")
            (path / "provider.jsonl").write_text(json.dumps({"route": "keeper-turn", "id": "request-1", "terminal": "result"}) + "\n")
            (path / "interruption-note.json").write_text(json.dumps({"interruptedInFlightCallUsage": None}))
            report, _ = reconcile_run(path)
            self.assertTrue(report["reconciliation"]["complete_for_observed_terminal_requests"])
            self.assertEqual(report["interruption_receipt_limits"]["unreceipted_interrupted_calls_lower_bound"], 1)
            self.assertEqual(report["interruption_receipt_limits"]["role_unresolved_calls"], 1)
            self.assertEqual(report["interruption_receipt_limits"]["explicit_keeper_calls"], 0)
            self.assertTrue(report["reconciliation"]["warnings"])

    def test_provider_starts_route_identity_and_question_scope(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "run.json").write_text(json.dumps({"status": "running", "scope": "generic player question"}))
            (path / "provider-starts.jsonl").write_text(json.dumps({"route": "npc-reply", "id": "unfinished-investigator", "at": "fixture"}) + "\n")
            report, _ = reconcile_run(path)
            self.assertEqual(report["category"], "question_example")
            self.assertEqual(report["reconciliation"]["provider_starts_without_terminal"], [{"route": "npc-reply", "request_id": "unfinished-investigator", "count": 1}])


if __name__ == "__main__":
    unittest.main()
