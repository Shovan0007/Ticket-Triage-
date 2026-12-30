# Evaluation (Python)

Two measurements of the running agent, using the same PostgreSQL database:

| Script | Question it answers | LLM cost |
|---|---|---|
| `retrieval_eval.py` | Does the right knowledge-base case reach Qwen, and how high is it ranked? Compares keyword, vector and hybrid search. | None (unless `--rewrite`) |
| `faithfulness_eval.py` | Is every claim in the agent's answer supported by the cases it retrieved? Uses Ragas Faithfulness with Qwen as the judge, and checks the agent's citations. | About 4 Qwen calls per ticket |

Both scripts call the agent's own API (`/api/rewrite`, `/api/retrieve`, `/api/generate`), so they measure the real
pipeline, not a copy of it. They read the knowledge-base status from Postgres and store every run's summary in
an `eval_runs` table, so each report can show the change since the previous run.

## Setup

The full evaluation and offline self-test require `tests/eval/gold_tickets.csv`. This dataset is excluded from installer packages.

Python 3.10 or later. From the project folder:

```bash
cd tests/eval
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m unittest test_eval.py    # offline self-test: no key, no agent needed
```

The scripts read the project's `.env` (`OLLAMA_MODEL`, `DATABASE_URL`, `PORT`). Set `AGENT_URL` if the agent
isn't on `http://localhost:3000`, and `RAGAS_JUDGE_MODEL` to change the judge (default `qwen2.5:1.5b`).

## Running

After setup, run these commands from the project root on Windows with the demo running.

    .\tests\eval\.venv\Scripts\python.exe -X utf8 tests\eval\retrieval_eval.py --rewrite
    .\tests\eval\.venv\Scripts\python.exe -X utf8 tests\eval\faithfulness_eval.py --limit 1

For a separate Docker installation start the agent first: `npm run db:up` and `npm start` in the project folder.

```bash
python retrieval_eval.py                 # all 40 gold tickets, three search modes
python retrieval_eval.py --rewrite       # include Qwen's query rewrites, as the app does
python faithfulness_eval.py              # 10 tickets, one per issue area
python faithfulness_eval.py --all        # all 40
python faithfulness_eval.py --dry-run    # run the agent, skip the judge
```

Reports go to `tests/eval/reports/` as Markdown, plus a CSV of every ticket.

## Reading the results

- **Hit@6**: the share of tickets whose correct case is among the 6 sent to Qwen. If it's missing, Qwen can't answer correctly, so this is the number to protect first.
- **Hit@1 and MRR**: how often the correct case ranks first. This matters for the retrieval-only fallback and for confidence.
- **Faithfulness**: the share of the answer's claims that the retrieved cases support. Below 0.9 means the answer added something the knowledge base doesn't say; those answers are listed in full in the report.
- **Expected case cited**: whether Qwen chose the right case from the six. It can be lower than Hit@6 when two cases look alike.

## Limits to keep in mind

- **The gold set is optimistic.** The 40 tickets in `gold_tickets.csv` were written by someone who knew the knowledge base, so they reuse its wording. Real tickets will score lower. Replacing them with anonymised real tickets is the most valuable improvement.
- **The judge is from the same model family** as the agent, which can make it lenient. Set `RAGAS_JUDGE_MODEL` to a different model to cross-check.
- **Run with the real embedding model.** `npm test` uses a word-hashing stand-in, so vector and hybrid numbers only mean something after `npm run setup` with the default `EMBED_PROVIDER=local`.
- **Faithfulness says nothing about relevance.** An answer can be faithful to the wrong case, which is why the report also checks that the expected case is cited.

## Intern task: weeks 3 and 4

**Week 3: measure**
1. Run both scripts on the current agent and record the baseline numbers.
2. Add 20 or more real tickets (anonymised) to `gold_tickets.csv`, each tagged with the case that resolves it, and run again. Compare the scores before and after.
3. Write up which issue areas and which wording fail most often.

**Week 4: improve, then prove it**
1. Choose one change: synonyms in `backend/src/engine.js`, the fusion weighting in `backend/src/retrieve.js`, a different `EMBED_MODEL`, or a stricter rule in `backend/src/prompts.js`.
2. Re-run both scripts. The `eval_runs` table shows before and after.
3. Keep the change only if Hit@6 and faithfulness don't drop. Commit it with the two reports.

The judge defaults to the same local model as generation. Treat these self-scores as diagnostic. For independent scoring pull a different local model and set RAGAS_JUDGE_MODEL.
