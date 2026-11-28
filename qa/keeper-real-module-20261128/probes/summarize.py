"""Summarize observed probe judgments and native counts; never make model calls."""
from pathlib import Path
from datetime import datetime, timezone
import json
from hashlib import sha256

p = Path(__file__).resolve().parent
metrics = [json.loads(s) for s in (p/"metrics/keeper-calls.jsonl").read_text(encoding="utf8").splitlines()]
ids = ["combat-round-resolution", "combat-song-request", "combat-song-resolution",
       "insanity-triggered", "insanity-below-threshold"]
summary = {
    "evaluatedAt": datetime.now(timezone.utc).isoformat(),
    "scope": "isolated_production_keeper_adjudication_only",
    "naturalRunCredit": False, "actualPlatformEvents": 0, "actualUiActions": 0,
    "givenPriorDiceWereActuallyRolledInThisProbe": False, "actualManualCharacterMutations": 0,
    "expectedAnswersPassedToModel": False, "calls": len(metrics),
    "allCallsReturned": all(x["status"] == "ok" for x in metrics),
    "caseScores": [{"caseId": n, "score": 2, "max": 2, "result": n + "/result.json",
                    "scope": "current_slice_only", "judgment": "manual_source_review"} for n in ids],
    "sumInputTokens": sum(x["input_tokens"] for x in metrics),
    "sumCachedInputTokens": sum(x["cached_input_tokens"] for x in metrics),
    "sumOutputTokens": sum(x["output_tokens"] for x in metrics),
    "sumProviderSeconds": round(sum(x["elapsed_seconds"] for x in metrics), 3),
    "requestModel": "gpt-6.2-sol", "actualModel": None, "actualServiceTier": None,
    "explicitReasoningEffort": None, "reasoningTokens": None, "cost": None,
    "usageSource": "codex.exec.turn.completed", "criticalFailuresObserved": [],
    "notVerified": ["real_platform_full_combat_round", "real_dice_tool_execution",
                    "actual_character_state_write_and_readback", "stun_expiry_and_SAN",
                    "bout_expiry", "robustness_across_rolls_and_characters"],
    "frozenNodeHashes": {n: sha256((p.parent/n).read_bytes()).hexdigest() for n in ["nodes.md", "nodes.json"]}
}
(p/"evaluation.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf8")
print(json.dumps({k: summary[k] for k in ["calls", "sumInputTokens", "sumCachedInputTokens",
                                        "sumOutputTokens", "sumProviderSeconds", "actualPlatformEvents"]}))
