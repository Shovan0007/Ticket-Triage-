"""Offline tests for the evaluation tools (no API key, no running agent).
Run from the eval folder:  python -m unittest test_eval.py
"""
import asyncio
import json
import unittest
from unittest.mock import patch
from pathlib import Path

from common import load_gold
from faithfulness_eval import make_judge, answer_text, context_text, score_faithfulness
from retrieval_eval import rank_of, summarise

KB = {c["id"]: c for c in json.loads((Path(__file__).resolve().parent.parent.parent / "data" / "kb.json").read_text())["cases"]}


class FakeJudge:
    """Stands in for the Ragas judge model: a claim counts as supported when most of its words
    appear in the context. Enough to test the plumbing, not a real judge."""

    def __new__(cls):
        from ragas.llms.base import InstructorBaseRagasLLM

        class _Judge(InstructorBaseRagasLLM):
            def generate(self, prompt, response_model):
                return asyncio.run(self.agenerate(prompt, response_model))

            async def agenerate(self, prompt, response_model):
                fields = response_model.model_fields["statements"].annotation.__args__[0]
                if fields is str:  # step 1: split the answer into claims
                    answer = prompt.rsplit('"answer":', 1)[-1]
                    claims = [c.strip(' "{}\n\\') for c in answer.split("\\n") if len(c.strip(' "{}\n\\')) > 3]
                    return response_model(statements=claims)
                # step 2: verdict per claim
                ctx = prompt.rsplit('"context":', 1)[-1].split('"statements":')[0].lower()
                stmts = json.loads("[" + prompt.rsplit('"statements": [', 1)[-1].split("]", 1)[0] + "]")
                out = []
                for s in stmts:
                    words = [w for w in s.lower().replace(".", " ").split() if len(w) > 3]
                    ok = bool(words) and sum(w in ctx for w in words) / len(words) >= 0.6
                    out.append({"statement": s, "reason": "word overlap", "verdict": int(ok)})
                return response_model(statements=out)

        return _Judge()


class GoldSet(unittest.TestCase):
    def test_gold_tickets_point_at_real_cases_in_the_right_area(self):
        gold = load_gold()
        self.assertEqual(len(gold), 40)
        for g in gold:
            self.assertIn(g["expected_case_id"], KB, g["ticket_id"])
            self.assertEqual(KB[g["expected_case_id"]]["cat"], g["area"], g["ticket_id"])
        self.assertEqual(len({g["area"] for g in gold}), 10)


class RetrievalMetrics(unittest.TestCase):
    def test_rank_and_summary(self):
        ctx = [{"case": {"id": i}} for i in ["A", "B", "C"]]
        self.assertEqual(rank_of("B", ctx), 2)
        self.assertIsNone(rank_of("Z", ctx))
        s = summarise([{"rank": 1, "area_correct": 1}, {"rank": 3, "area_correct": 1}, {"rank": None, "area_correct": 0}])
        self.assertAlmostEqual(s["hit@1"], 1 / 3)
        self.assertAlmostEqual(s["hit@3"], 2 / 3)
        self.assertAlmostEqual(s["hit@6"], 2 / 3)
        self.assertAlmostEqual(s["mrr"], (1 + 1 / 3) / 3)


class Faithfulness(unittest.TestCase):
    @patch("requests.Session.post")
    def test_local_judge_uses_ragas_schema_and_validates_output(self, post):
        from pydantic import BaseModel, ValidationError

        class Claims(BaseModel):
            statements: list[str]

        result = post.return_value.json
        result.return_value = {"message": {"content": '{"statements":["A"]}'}}
        judge = make_judge("qwen2.5:1.5b")
        self.assertEqual(asyncio.run(judge.agenerate("prompt", Claims)).statements, ["A"])
        self.assertEqual(post.call_args.args[0], "http://127.0.0.1:11434/api/chat")
        self.assertEqual(post.call_args.kwargs["json"]["format"], Claims.model_json_schema())
        result.return_value = {"message": {"content": '{}'}}
        with self.assertRaises(ValidationError):
            judge.generate("prompt", Claims)
        with self.assertRaises(ValueError):
            make_judge("model:cloud")


    def test_grounded_answer_scores_higher_than_invented_one(self):
        case = KB["SF-04-001"]
        ctx = [context_text(case)]
        good = answer_text({"diagnosis": "The leave request spans December and January",
                            "root_cause": "The account booking window ends in December",
                            "steps": [{"text": "Have an authorized administrator extend the account bookable period if policy permits"}]})
        bad = answer_text({"diagnosis": "The leave request spans December and January",
                           "root_cause": "The browser cache holds stale balances",
                           "steps": [{"text": "Restart the tenant and reinstall the mobile application"}]})
        samples = [{"id": "good", "user_input": "Leave over new year rejected", "response": good, "retrieved_contexts": ctx},
                   {"id": "bad", "user_input": "Leave over new year rejected", "response": bad, "retrieved_contexts": ctx}]
        s_good, s_bad = asyncio.run(score_faithfulness(samples, FakeJudge()))
        self.assertEqual(s_good, 1.0)
        self.assertLess(s_bad, 0.5)


if __name__ == "__main__":
    unittest.main()
