"""Shared helpers for the evaluation scripts: settings, the running agent's API, the Postgres
database the agent uses, the gold ticket set, and report output."""
from __future__ import annotations

import csv
import datetime as dt
import json
import os
from pathlib import Path

import requests
from dotenv import load_dotenv

EVAL_DIR = Path(__file__).resolve().parent
ROOT = EVAL_DIR.parent.parent
REPORTS = EVAL_DIR / "reports"
load_dotenv(ROOT / ".env")  # same .env as the Node.js app
os.environ.setdefault("RAGAS_DO_NOT_TRACK", "true")  # no usage telemetry from Ragas

SERVER = os.environ.get("AGENT_URL", f"http://localhost:{os.environ.get('PORT', '3000')}")
DATABASE_URL = os.environ.get("DATABASE_URL")


# ---------- the running agent (npm start) ----------
class Agent:
    """Thin client for the Node.js server, so the evaluation measures the real pipeline."""

    def __init__(self, base: str = SERVER):
        self.base = base.rstrip("/")
        self.s = requests.Session()
        self._signed_in = False

    def _sign_in(self) -> None:
        """The API needs a verified account: set AGENT_USERNAME and AGENT_PASSWORD."""
        if self._signed_in:
            return
        user, password = os.environ.get("AGENT_USERNAME"), os.environ.get("AGENT_PASSWORD")
        if not user or not password:
            raise SystemExit("The agent needs a verified account. Set AGENT_USERNAME and AGENT_PASSWORD.")
        r = self.s.post(self.base + "/api/auth/login", json={"username": user, "password": password}, timeout=30)
        if r.status_code >= 400:
            raise SystemExit(f"Sign-in as {user} failed: {r.status_code} {r.text[:200]}")
        self._signed_in = True

    def _post(self, path: str, body: dict) -> dict:
        self._sign_in()
        r = self.s.post(self.base + path, json=body, timeout=260)
        if r.status_code >= 400:
            raise RuntimeError(f"{path} -> {r.status_code}: {r.text[:300]}")
        return r.json()

    def health(self) -> dict:
        try:
            return self.s.get(self.base + "/api/health", timeout=10).json()
        except requests.RequestException as e:
            raise SystemExit(f"Can't reach the agent at {self.base} ({e}). Start it with `npm start` (or `npm run dev`).")

    def rewrite(self, ticket: str, who: str) -> list[str]:
        rw = self._post("/api/rewrite", {"ticket": ticket, "who": who})
        return [q for q in (rw.get("sap_query"), rw.get("hypothetical_symptom")) if q]

    def retrieve(self, ticket: str, who: str, queries=(), retrievers: str = "hybrid") -> dict:
        return self._post("/api/retrieve", {"ticket": ticket, "who": who, "queries": list(queries), "retrievers": retrievers})

    def generate(self, ticket: str, who: str, case_ids: list[str]) -> dict:
        return self._post("/api/generate", {"ticket": ticket, "who": who, "caseIds": case_ids})


# ---------- the database ----------
def db_connect():
    if not DATABASE_URL:
        return None
    import psycopg
    return psycopg.connect(DATABASE_URL, autocommit=True)


def db_status(conn) -> dict:
    """What is in the knowledge base right now (reported at the top of each report)."""
    if conn is None:
        return {}
    with conn.cursor() as cur:
        cur.execute("SELECT count(*), count(embedding), max(embed_model) FROM kb_cases")
        n, emb, model = cur.fetchone()
        cur.execute("SELECT count(*), count(feedback) FROM tickets")
        t, fb = cur.fetchone()
    return {"cases": n, "embedded": emb, "embed_model": model, "tickets_logged": t, "tickets_with_feedback": fb}


def save_run(conn, kind: str, settings: dict, metrics: dict) -> int | None:
    """Keep every evaluation run in Postgres, so results can be compared over time."""
    if conn is None:
        return None
    with conn.cursor() as cur:
        cur.execute("""CREATE TABLE IF NOT EXISTS eval_runs (
            id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
            kind text NOT NULL, settings jsonb, metrics jsonb)""")
        cur.execute("INSERT INTO eval_runs (kind, settings, metrics) VALUES (%s, %s, %s) RETURNING id",
                    (kind, json.dumps(settings), json.dumps(metrics)))
        return cur.fetchone()[0]


def previous_run(conn, kind: str) -> dict | None:
    if conn is None:
        return None
    with conn.cursor() as cur:
        cur.execute("SELECT to_regclass('eval_runs')")
        if cur.fetchone()[0] is None:
            return None
        cur.execute("SELECT created_at, metrics FROM eval_runs WHERE kind = %s ORDER BY id DESC LIMIT 1", (kind,))
        row = cur.fetchone()
    return {"at": row[0], "metrics": row[1]} if row else None


# ---------- gold set and reports ----------
def load_gold(path: Path | str = EVAL_DIR / "gold_tickets.csv") -> list[dict]:
    with open(path, newline="", encoding="utf-8") as f:
        return [r for r in csv.DictReader(f) if r.get("ticket")]


def stamp() -> str:
    return dt.datetime.now().strftime("%Y%m%d_%H%M%S")


def write_csv(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)


def pct(x: float) -> str:
    return f"{100 * x:.0f}%"
