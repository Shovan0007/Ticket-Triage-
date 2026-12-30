"""Faithfulness check with Ragas: are the agent's answers supported by the cases it retrieved?

For each gold ticket it runs the real pipeline on the running agent (rewrite -> hybrid retrieval ->
grounded generation), then Ragas splits the answer into individual claims and asks a judge model
whether each claim is supported by the retrieved cases. Faithfulness = supported claims / all claims.
It also checks the agent's own citations: are they all retrieved cases, and is the expected case cited?

    python faithfulness_eval.py --limit 10        # 10 tickets (default); about 4 local model calls each
    python faithfulness_eval.py --all
    python faithfulness_eval.py --dry-run         # run the agent, skip the Ragas judge (no judge calls)

Needs local Ollama and the agent started with `npm start`, not `npm run dev`.
Writes reports/faithfulness_<time>.md and .csv, and stores the summary in the eval_runs table.
"""
from __future__ import annotations

import argparse
import asyncio
import math
import os

from common import REPORTS, Agent, db_connect, db_status, load_gold, pct, previous_run, save_run, stamp, write_csv

JUDGE_MODEL = os.environ.get("RAGAS_JUDGE_MODEL", os.getenv("OLLAMA_MODEL", "qwen2.5:1.5b"))


def answer_text(ans: dict) -> str:
    """The part of the answer that makes factual claims: diagnosis, root cause and steps.
    (The friendly reply repeats these, plus greetings that are not claims.)"""
    parts = [ans.get("diagnosis", ""), ans.get("root_cause", "")]
    parts += [f"Step {i}: {s.get('text', '')}" for i, s in enumerate(ans.get("steps") or [], 1)]
    return "\n".join(p for p in parts if p)


def context_text(case: dict) -> str:
    return (f"Case {case['id']} (SAP KBA {case['kba']}): {case['subject']}. Symptoms: {case['symptoms']} "
            f"Root cause: {case['cause']} Resolution: {case['fix']}")


def make_judge(model: str = JUDGE_MODEL):
    from ragas.llms.base import InstructorBaseRagasLLM
    import requests

    if "cloud" in model.lower():
        raise ValueError("Select a local Ollama judge")

    class LocalJudge(InstructorBaseRagasLLM):
        def generate(self, prompt, response_model):
            with requests.Session() as session:
                session.trust_env = False
                response = session.post("http://127.0.0.1:11434/api/chat", json={
                    "model": model, "stream": False,
                    "format": response_model.model_json_schema(),
                    "messages": [{"role": "user", "content": prompt}],
                    "options": {"temperature": 0, "num_ctx": 8192, "num_predict": 4096},
                }, timeout=360, allow_redirects=False)
                response.raise_for_status()
                result = response.json()
                if result.get("done_reason") == "length":
                    raise ValueError("Truncated judge response")
                return response_model.model_validate_json(result["message"]["content"])

        async def agenerate(self, prompt, response_model):
            return await asyncio.to_thread(self.generate, prompt, response_model)

    return LocalJudge()


async def score_faithfulness(samples: list[dict], judge) -> list[float]:
    """Ragas Faithfulness for each sample {user_input, response, retrieved_contexts}."""
    from ragas.metrics.collections import Faithfulness
    metric = Faithfulness(llm=judge)
    scores = []
    for s in samples:
        try:
            r = await metric.ascore(user_input=s["user_input"], response=s["response"], retrieved_contexts=s["retrieved_contexts"])
            scores.append(float(r.value))
        except Exception as e:  # one bad judge reply shouldn't sink the run
            print(f"  judge failed on {s.get('id')}: {e}")
            scores.append(float("nan"))
    return scores


def run_agent(agent: Agent, g: dict, rewrite: bool) -> dict:
    queries = agent.rewrite(g["ticket"], g["raised_by"]) if rewrite else []
    ret = agent.retrieve(g["ticket"], g["raised_by"], queries, "hybrid")
    ctx = [c["case"] for c in ret["context"]]
    ans = agent.generate(g["ticket"], g["raised_by"], [c["id"] for c in ctx])
    if "context_ids" in ans:
        ctx = [c for c in ctx if c["id"] in ans["context_ids"]]
    cites = {str(x) for x in (ans.get("root_cause_cites") or [])}
    for s in ans.get("steps") or []:
        cites |= {str(x) for x in (s.get("cites") or [])}
    ids = {c["id"] for c in ctx}
    return {
        "ctx": ctx, "ans": ans,
        "answerable": ans.get("answerable") is not False and bool(ans.get("steps")),
        "citations": len(cites), "outside": sorted(cites - ids),
        "expected_in_context": g["expected_case_id"] in ids, "expected_cited": g["expected_case_id"] in cites,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=10, help="number of gold tickets (default 10)")
    ap.add_argument("--all", action="store_true", help="use every gold ticket")
    ap.add_argument("--no-rewrite", action="store_true", help="skip the query-rewrite step")
    ap.add_argument("--dry-run", action="store_true", help="run the agent but not the Ragas judge")
    ap.add_argument("--judge-model", default=JUDGE_MODEL)
    args = ap.parse_args()

    agent, conn = Agent(), db_connect()
    health = agent.health()
    if health.get("llm") == "mock":
        print("Warning: the agent is in mock mode (npm run dev): answers are copies of the top case, so scores mean little.")
    if health.get("llm") == "off":
        raise SystemExit("The agent has no LLM configured: unset LLM_OFF in .env and restart it with `npm start`.")
    gold = load_gold()
    if not args.all:
        # spread the sample across issue areas rather than taking the first N
        gold = sorted(gold, key=lambda g: (int(g["ticket_id"][1:]) - 1) % 4)[: args.limit]
    print(f"Running {len(gold)} tickets through the agent ({'with' if not args.no_rewrite else 'without'} query rewrite)…")

    rows, samples = [], []
    for g in gold:
        try:
            r = run_agent(agent, g, rewrite=not args.no_rewrite)
        except Exception as e:
            print(f"  {g['ticket_id']}: agent error {e}")
            continue
        rows.append({"g": g, **r})
        if r["answerable"]:
            samples.append({"id": g["ticket_id"], "user_input": g["ticket"], "response": answer_text(r["ans"]),
                            "retrieved_contexts": [context_text(c) for c in r["ctx"]]})
        print(f"  {g['ticket_id']}: {'answered' if r['answerable'] else 'not answerable'}, {r['citations']} citations")

    scores = {}
    if samples and not args.dry_run:
        print(f"Judging {len(samples)} answers with Ragas Faithfulness ({args.judge_model})…")
        vals = asyncio.run(score_faithfulness(samples, make_judge(args.judge_model)))
        scores = dict(zip([s["id"] for s in samples], vals))

    # ---------- metrics ----------
    n = len(rows)
    if not n:
        raise SystemExit("No tickets ran: check the agent's log.")
    valid = [v for v in scores.values() if not math.isnan(v)]
    metrics = {
        "tickets": n,
        "judged": len(valid),
        "answered": sum(r["answerable"] for r in rows) / n,
        "faithfulness_mean": (sum(valid) / len(valid)) if valid else None,
        "faithful_ge_0.9": (sum(v >= 0.9 for v in valid) / len(valid)) if valid else None,
        "citations_all_in_context": sum(not r["outside"] for r in rows) / n,
        "expected_case_in_context": sum(r["expected_in_context"] for r in rows) / n,
        "expected_case_cited": sum(r["expected_cited"] for r in rows) / n,
    }
    prev = previous_run(conn, "faithfulness")
    status = db_status(conn)
    run_id = save_run(conn, "faithfulness", {"tickets": n, "rewrite": not args.no_rewrite, "judge": None if args.dry_run else args.judge_model,
                                             "generator": health.get("models", {}).get("generate"), "llm_mode": health.get("llm")}, metrics)

    table = []
    for r in rows:
        g, ans = r["g"], r["ans"]
        table.append({"ticket_id": g["ticket_id"], "expected": g["expected_case_id"], "answered": int(r["answerable"]),
                      "faithfulness": "" if g["ticket_id"] not in scores else round(scores[g["ticket_id"]], 3),
                      "expected_cited": int(r["expected_cited"]), "citations_outside_context": " ".join(r["outside"]),
                      "ticket": g["ticket"], "answer": answer_text(ans)})
    t = stamp()
    write_csv(REPORTS / f"faithfulness_{t}.csv", table)

    f = lambda k: "n/a" if metrics[k] is None else pct(metrics[k])
    fm = "n/a" if metrics["faithfulness_mean"] is None else f"{metrics['faithfulness_mean']:.2f}"
    L = [f"# Faithfulness report · {t}", "",
         f"- Agent: {agent.base} · LLM {health.get('llm')} · answer model {health.get('models', {}).get('generate')} · "
         f"judge {'not run (--dry-run)' if args.dry_run else args.judge_model}",
         f"- Knowledge base: {status.get('cases', '?')} cases, embeddings by {status.get('embed_model', 'n/a')}"
         + (f" · saved as eval_runs #{run_id}" if run_id else ""), "",
         "## Summary", "",
         "| Measure | Result | What it means |", "|---|---|---|",
         f"| Answers scored | {len(valid)}/{len(samples)} | Valid judgments out of answered tickets |",
         f"| Faithfulness (mean) | {fm} | Share of the answer's claims that the retrieved cases support (Ragas) |",
         f"| Answers with faithfulness ≥ 0.9 | {f('faithful_ge_0.9')} | High-scoring answers among successful judgments |",
         f"| Tickets answered | {f('answered')} | The rest were declared not answerable from the KB |",
         f"| Citations all inside the context | {f('citations_all_in_context')} | No case cited that wasn't retrieved |",
         f"| Expected case retrieved | {f('expected_case_in_context')} | Retrieval put the right case in the local model context |",
         f"| Expected case cited | {f('expected_case_cited')} | The local model used the right case |"]
    if prev and prev["metrics"].get("faithfulness_mean") is not None and metrics["faithfulness_mean"] is not None:
        L += ["", f"Mean faithfulness at the last run ({prev['at']:%Y-%m-%d %H:%M}): {prev['metrics']['faithfulness_mean']:.2f}"]
    low = sorted([x for x in table if x["faithfulness"] != "" and x["faithfulness"] < 0.9], key=lambda x: x["faithfulness"])
    L += ["", "## Answers to review (faithfulness below 0.9)", ""]
    if args.dry_run:
        L.append("Not judged (--dry-run).")
    elif not low:
        L.append("None among scored answers." if valid else "No valid scores available.")
    else:
        for x in low:
            L += [f"### {x['ticket_id']} · faithfulness {x['faithfulness']} · expected {x['expected']}", "", f"> {x['ticket']}", "", x["answer"], ""]
        L.append("Unsupported claims usually mean the prompt in `backend/src/prompts.js` needs a stricter rule, or the case's resolution text is ambiguous.")
    other = [x for x in table if not x["expected_cited"] or x["citations_outside_context"]]
    if other:
        L += ["", "## Citation problems", "", "| Ticket | Expected | Expected cited | Citations outside context |", "|---|---|---|---|"]
        L += [f"| {x['ticket_id']} | {x['expected']} | {'yes' if x['expected_cited'] else 'no'} | {x['citations_outside_context'] or '-'} |" for x in other]
    out = REPORTS / f"faithfulness_{t}.md"
    out.write_text("\n".join(L) + "\n", encoding="utf-8")
    print("\n".join(L[L.index("## Summary"):L.index("## Summary") + 10]))
    print(f"\nReport: {out}")


if __name__ == "__main__":
    main()
