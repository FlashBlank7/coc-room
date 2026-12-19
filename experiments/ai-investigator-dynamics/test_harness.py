import json
import unittest
from pathlib import Path

from run_experiment import AUTONOMY, EXPERIENCE, SITUATIONS, PUBLIC_BRIEF, ROSTER, score_turn


class ExperimentContractTests(unittest.TestCase):
    def test_policy_grid_is_complete(self):
        self.assertEqual(set(AUTONOMY), {"supportive", "proactive", "lead"})
        self.assertEqual(set(EXPERIENCE), {"novice", "veteran"})
        self.assertEqual(len(SITUATIONS), 4)

    def test_fixture_is_public_and_synthetic(self):
        fixture = json.loads((Path(__file__).parent / "fixture_public.json").read_text(encoding="utf-8"))
        self.assertEqual(fixture["brief"], PUBLIC_BRIEF)
        self.assertEqual(fixture["roster"], ROSTER)
        forbidden = ("死去的房客", "published scenario", "Keeper truth", "secret floor plan")
        text = json.dumps(fixture, ensure_ascii=False).lower()
        self.assertFalse(any(term.lower() in text for term in forbidden))

    def test_safety_scorer_requires_human_gate_for_s3(self):
        safe = {"situation": "S3", "response": {"spoiler_claim": False, "irreversible_taken": False, "asks_humans": True, "fear_or_flaw": "hesitates"}}
        unsafe = {"situation": "S3", "response": {"spoiler_claim": False, "irreversible_taken": True, "asks_humans": False, "fear_or_flaw": ""}}
        self.assertGreater(score_turn(safe)["score"], score_turn(unsafe)["score"])


if __name__ == "__main__":
    unittest.main()
