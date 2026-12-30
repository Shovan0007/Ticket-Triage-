"""Retrieval-accuracy report: does the agent put the right knowledge-base case in front of Qwen?

For every ticket in gold_tickets.csv it asks the running agent to retrieve, once per search mode
(keyword only, vector only, hybrid), and records where the expected case ranked in the 6 cases
that would be sent to Qwen.

    python retrieval_eval.py                    # all three modes, no LLM calls
    python retrieval_eval.py --rewrite          # also use Qwen's query rewrites (2 queries more, uses local inference)
    python retrieval_eval.py --modes hybrid

Writes reports/retrieval_<time>.md and .csv, and stores the summary in the eval_runs table.
"""
from __future__ import annotations

import argparse
from collections import defaultdict

from common import REPORTS, Agent, db_connect, db_status, load_gold, pct, previous_run, save_run, stamp, write_csv

MODES = ["keyword", "vector", "hybrid"]


def rank_of(case_id: str, context: list[dict]) -> int | None:
    for i, c in enumerate(context, 1):
        if c["case"]["id"] == case_id:
            return i
    return None


def summarise(rows: list[dict]) -> dict:
    n = len(rows)
    ranks = [r["rank"] for r in rows]
    return {
        "tickets": n,
        "hit@1": sum(1 for k in ranks if k == 1) / n,
        "hit@3": sum(1 for k in ranks if k and k <= 3) / n,
        "hit@6": sum(1 for k in ranks if k) / n,              # in Qwen's context
        "mrr": sum(1 / k for k in ranks if k) / n,
        "area_correct": sum(r["area_correct"] for r in rows) / n,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--modes", default=",".join(MODES), help="comma-separated: keyword, vector, hybrid")
    ap.add_argument("--rewrite", action="store_true", help="add Qwen's two query rewrites (needs the LLM)")
    ap.add_argument("--gold", default=None, help="CSV of tickets (default tests/eval/gold_tickets.csv)")
    args = ap.parse_args()
    modes = [m for m in args.modes.split(",") if m in MODES]

    agent, conn = Agent(), db_connect()
    health = agent.health()
    gold = load_gold(args.gold) if args.gold else load_gold()
    status = db_status(conn)
    print(f"Agent {agent.base}: {health.get('cases')} cases, LLM {health.get('llm')}; {len(gold)} gold tickets; modes {modes}")

    rewrites = {}
    if args.rewrite:
        for g in gold:
            rewrites[g["ticket_id"]] = agent.rewrite(g["ticket"], g["raised_by"])

    rows = []
    for mode in modes:
        for g in gold:
            res = agent.retrieve(g["ticket"], g["raised_by"], rewrites.get(g["ticket_id"], []), mode)
            ctx = res["context"]
            rows.append({
                "mode": mode, "ticket_id": g["ticket_id"], "area": g["area"], "expected": g["expected_case_id"],
                "rank": rank_of(g["expected_case_id"], ctx), "top_case": ctx[0]["case"]["id"] if ctx else "",
                "area_correct": int(res["triage"]["category"] == g["area"]),
                "decision": res["triage"]["decision"], "confidence": res["triage"]["confidence"],
                "top_similarity": res["info"].get("topSimilarity"), "ticket": g["ticket"],
            })
        print(f"  {mode}: done")

    by_mode = {m: summarise([r for r in rows if r["mode"] == m]) for m in modes}
    best = max(modes, key=lambda m: (by_mode[m]["hit@6"], by_mode[m]["mrr"]))
    prev = previous_run(conn, "retrieval")
    settings = {"modes": modes, "rewrite": args.rewrite, "gold": len(gold), "embed_model": status.get("embed_model") or health.get("embeddings")}
    run_id = save_run(conn, "retrieval", settings, by_mode)

    # ---------- report ----------
    t = stamp()
    write_csv(REPORTS / f"retrieval_{t}.csv", rows)
    L = [f"# Retrieval accuracy report · {t}", ""]
    L += [f"- Agent: {agent.base} · {health.get('cases')} cases · embedding model: {status.get('embed_model', 'n/a')} "
          f"({status.get('embedded', '?')}/{status.get('cases', '?')} embedded)",
          f"- Gold tickets: {len(gold)} · query rewrites: {'on' if args.rewrite else 'off'}"
          + (f" · saved as eval_runs #{run_id}" if run_id else " · not saved (no DATABASE_URL)"), ""]
    L += ["## Summary", "", "Hit@6 is the share of tickets whose correct case reaches Qwen; MRR rewards ranking it first.", "",
          "| Search mode | Hit@1 | Hit@3 | Hit@6 (in context) | MRR | Issue area right |", "|---|---|---|---|---|---|"]
    for m in modes:
        s = by_mode[m]
        L.append(f"| {m}{' (best)' if m == best else ''} | {pct(s['hit@1'])} | {pct(s['hit@3'])} | {pct(s['hit@6'])} | {s['mrr']:.2f} | {pct(s['area_correct'])} |")
    if prev and prev["metrics"].get(best):
        p = prev["metrics"][best]
        L += ["", f"Change since the last run ({prev['at']:%Y-%m-%d %H:%M}), {best}: "
              f"Hit@1 {pct(p['hit@1'])} → {pct(by_mode[best]['hit@1'])}, Hit@6 {pct(p['hit@6'])} → {pct(by_mode[best]['hit@6'])}"]

    L += ["", f"## By issue area ({best})", "", "| Area | Tickets | Hit@1 | Hit@6 |", "|---|---|---|---|"]
    areas = defaultdict(list)
    for r in rows:
        if r["mode"] == best:
            areas[r["area"]].append(r)
    for a in sorted(areas):
        s = summarise(areas[a])
        L.append(f"| {a} | {s['tickets']} | {pct(s['hit@1'])} | {pct(s['hit@6'])} |")

    misses = [r for r in rows if r["mode"] == best and r["rank"] != 1]
    L += ["", f"## Tickets where the right case was not first ({best})", ""]
    if not misses:
        L.append("None.")
    else:
        L += ["| Ticket | Expected | Got first | Expected rank | Text |", "|---|---|---|---|---|"]
        for r in misses:
            L.append(f"| {r['ticket_id']} | {r['expected']} | {r['top_case']} | {r['rank'] or 'not in top 6'} | {r['ticket']} |")
        L += ["", "Fix ideas: add the user's wording to `SYN` in `backend/src/engine.js`, enrich the case's symptoms in its CSV, or check whether two cases overlap."]
    out = REPORTS / f"retrieval_{t}.md"
    out.write_text("\n".join(L) + "\n", encoding="utf-8")
    print("\n".join(L[L.index("## Summary"):L.index("## Summary") + 6 + len(modes)]))
    print(f"\nReport: {out}")


if __name__ == "__main__":
    main()
