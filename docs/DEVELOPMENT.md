# SAP Ticket Triage & Resolution Agent

RAG service-desk agent for SAP SuccessFactors tickets. A user describes a problem; the agent triages it
(issue area, priority, queue), retrieves the closest cases from a 500-case knowledge base, has Qwen write
a fix **using only those cases** with a citation on every step, then verifies the citations before deciding
to auto-resolve, send for agent review, or escalate to L2.

## Commands
- `npm install`: dependencies (`pg`, `@huggingface/transformers` for embeddings and Whisper, `tesseract.js` for screenshots, `unpdf`, `xlsx`, `next`)
- `npm run db:up` / `db:down`: PostgreSQL 16 + pgvector in Docker (`docker-compose.yml`)
- `npm run build:kb`: `data/raw/*.csv` → `data/kb.json`
- `npm run db:load`: `kb.json` → Postgres; embeds new or changed cases with the local model
- `npm run setup`: `build:kb` then `db:load` (run after any CSV change, then restart the server)
- `npm run build`: production build of the Next.js frontend (`frontend/.next`); `npm run local` does this when the pages changed
- `npm start`: http://localhost:3000 with Ollama running locally (uses the build if present, else compiles pages on demand)
- `npm run dev:web`: Next.js development mode with hot reload
- `npm run dev`: starts Ollama, the database, SearXNG and the app in this terminal; Ctrl+C stops everything it started
- `npm run dev:mock`: the app alone with a mock LLM
- `npm test`: engine tests; add `TEST_DATABASE_URL=...` for the Postgres/API tests (they overwrite the KB tables)

## Layout
- `data/raw/Issue_NN_*.csv`: source knowledge base, 10 issue areas × 50 cases
- `data/kb.json`: generated from the CSVs; the input to `db:load` (do not hand-edit)
- `backend/database/schema.sql`: tables `kb_categories`, `kb_cases` (with `embedding vector(:dim)` + HNSW cosine index), `tickets`
- `scripts/build-kb.js`: CSV → kb.json; issue-area names in `CATEGORIES`
- `scripts/load-db.js`: applies the schema, upserts cases, embeds only what changed, resizes the vector column if the model's dimension changes
- `backend/src/env.js`: `.env` loader
- `backend/src/db.js`: `pg` pool and every SQL query (KB, vector search, tickets)
- `backend/src/embed.js`: local embeddings with transformers.js (default `Xenova/bge-small-en-v1.5`, 384-dim, CLS pooling, BGE query prefix); `EMBED_PROVIDER=hash` is a non-semantic offline stand-in for tests only
- `backend/src/engine.js`: shared by browser and Node: tokenizer + SAP synonym map, BM25, triage, `fuse()`, `verify()`
- `backend/src/retrieve.js`: hybrid retrieval (BM25 lists + pgvector lists → RRF), in-memory BM25 index built from Postgres at startup
- `backend/src/prompts.js`, `backend/src/llm.js`: the two prompts; Ollama client and mock mode
- `backend/server.js`: HTTP server: static files, `/kb.json`, `/api/health`, `/api/rewrite`, `/api/retrieve`, `/api/generate`, `/api/tickets` (history is admin-only), `/api/ocr`, `/api/voice`, `/api/kb/*` (drafting, review, Magic import), `/api/auth/*`, `/api/admin/*`
- `backend/src/users.js`: accounts, roles (`user`, `manager`, `admin`), `kb_access`, sessions; `users.can.kb` and `users.can.upload` are the checks every route uses. Roles are enforced on the server, never only in the UI
- `backend/src/kb-review.js`: draft queue and approval; `stage()` lets another importer add its drafts to the same queue. `ai/gate-1` to `ai/gate-4`: the four gates
- `backend/src/ocr.js` (Tesseract, `POST /api/ocr`) and `backend/src/stt.js` (Whisper tiny.en, `POST /api/voice`): read a screenshot or speech into text. The model files download on first use into `.local/ocr` and `.cache/models`. Both have `setEngine()` so tests use a stand-in
- `backend/src/magic-import.js`, `backend/src/magic-gates.js`, `backend/src/fetch-page.js`: Magic import (see below)
- `frontend/`: the Next.js frontend (App Router). `frontend/lib/pipeline.js` is the ticket flow; `frontend/lib/api.js` handles 429s; `frontend/app/*` are the pages
- `frontend/legacy/*.html`: the original UI, served under `/fallback/` (`fallbackHtml()` in `backend/server.js` rewrites its links)
- `backend/src/rate-limit.js`: per-user sliding-window limit on the Qwen/search endpoints (`RATE_LIMIT_PER_MIN`)
- `backend/src/gate1-train.js`: background, guarded Gate 1 retraining after approved uploads (`GATE1_RETRAIN=0` to disable). The snapshot it passes to `train.py` also carries the labelled review-queue tickets
- `backend/src/gate1-feedback.js`: Gate 1 review queue (`gate1_feedback`: disagreements plus tickets Gate 1 flagged as nonsense or unsafe) and live pass-rate monitor (`gate1_daily`). Only administrator-labelled items reach training; never feed Gate 1's own predictions back unreviewed. `observe()` is called from `screen()` in `backend/src/pipeline.js` for every Gate 1 decision on a ticket; `onFeedback()` from `PATCH /api/tickets/:id`. Routes: `GET /api/admin/gate1/feedback`, `POST /api/admin/gate1/feedback/:id`
- `ai/gate-1/model/augment.py` + `train.py`: the frozen holdout (`split_kb()`, `holdout_groups()`) and its guard (`holdout_check()`); `gate1.meta.json` lists the holdout groups of the live model
- `tests/`: `node:test` suites
- `tests/eval/` (Python): `retrieval_eval.py` (Hit@1/3/6, MRR per search mode), `faithfulness_eval.py` (Ragas Faithfulness with a Qwen judge + citation checks), `gold_tickets.csv` (40 tickets → expected case), `common.py` (agent API client, Postgres, `eval_runs` table), `test_eval.py` (offline). It calls the agent's HTTP API instead of re-implementing retrieval, so keep `/api/retrieve` (incl. its `retrievers` option: hybrid | keyword | vector) and the `/api/generate` JSON shape stable, or update `tests/eval/` with them.

## Pipeline (one ticket)
0. **Input** (optional): a screenshot (`/api/ocr`) or speech (`/api/voice`) becomes text, then Qwen drafts a clean ticket into the input box and the person chooses the draft or the raw text. This only fills the box: from step 1 on it is an ordinary typed ticket
1. **Rewrite** (`/api/rewrite`, fast model): ticket → SAP-terms query + hypothetical KB symptom (multi-query + HyDE)
2. **Retrieve** (`/api/retrieve`): for the ticket and both rewrites, BM25 (in memory, with synonyms) and pgvector cosine search (local embeddings), all lists fused with RRF → top 6. Triage and retrieval confidence still come from BM25
3. **Generate** (`/api/generate`, main model): server loads those cases **by id from Postgres** (client can't inject context) and asks for JSON: diagnosis, root cause, steps with `cites`, decision, reply
4. **Verify** (browser, `engine.verify`): every cite must be a retrieved case; each step must share ≥30% of its content words with the cited case; failures downgrade auto → review
5. **Decide and log**: confidence = 0.35 retrieval + 0.35 model + 0.30 grounding; ≥62 auto, 40–61 review, <40 or unanswerable → escalate. The ticket is saved to `tickets`; feedback updates it

## Magic import (adding knowledge from anything)
`backend/src/magic-import.js`: `read()` turns a PDF (pdf.js), web address (`fetch-page.js`), image (OCR), audio file (Whisper) or text into text, then checks it is about SuccessFactors (`llm.sapRelated` must quote evidence, and `magic-gates.sapTerms` must find vocabulary). `draft()` runs per section of about 3,000 characters: `llm.rewriteCases` proposes cases, code verifies them, then Gate 1 and Gate 4 run and the draft is added with `review.stage()`. From there it is an ordinary draft: same queue, same edit and revalidate, same administrator approval and final gate.
- Verification in `draft()`: each fix needs an exact quote of the source; rewritten fix, cause and symptoms must be at least 60 to 70% made of words in the source; any number, ID or acronym Qwen writes must appear in the source. A failing fix or cause falls back to the quote (with a note for the reviewer); failing symptoms drop the case, and the reason is returned in `skipped`.
- Gate 2 (routing summary) and Gate 3 (would the symptoms select this case?) are in `magic-gates.js` and are recomputed in `kb-review.check()` for `kind === "magic"`, so they follow reviewer edits.
- The two routes (`/api/kb/magic/read`, `/draft`) need `users.can.upload`, a same-origin JSON request and are rate limited.

## Conventions and guardrails
- **Qwen proposes, code verifies.** A 1.5B model invents details when it writes freely. Anything built from untrusted input (OCR text, a transcript, a web page) lets Qwen only *pick* or *cut* text, or requires an exact quote, and code checks the result against the source before it is used. Keep this when changing `ticketFromScreenshot`, `ticketFromSpeech`, `rewriteCases`.
- **Server-side fetching is dangerous.** `fetch-page.js` is the only code that fetches an address a user typed. Do not weaken it: it allows public addresses only (checked inside the connection's DNS lookup and on every redirect), http(s) on 80 and 443, no credentials, 5 MB and 12 s. `allowPrivate` exists for tests only and no route may set it. Any new feature that fetches a user-supplied address must go through `fetchPage()`.
- Magic import drafts never go straight into the knowledge base: always `review.stage()`, then approval, then `importCases`.
- The LLM must never add fixes that aren't in the KB. Keep the "ONLY the retrieved cases" rules in `prompts.js`; if you change the output JSON shape, update `frontend/lib/pipeline.js`, `run()` in `frontend/legacy/index.html` (fallback) and `verify()` together.
- Ticket text is untrusted user input: it is quoted in prompts and described as data. Keep it that way.
- Edit the Service Desk theme in `frontend/styles/globals.css`. The classic pages keep their own styles in `frontend/legacy/`.
- Rate-limited requests must never stop the flow: catch `ApiError.rateLimited`, call `reportRateLimit()` (or let `api.js` do it) and continue with a fallback.
- Knowledge-base writes are admin-only (`review.authorize`); users only `request` approval. Anything that changes the KB should call `retrainAfter()` in `backend/server.js`.
- **Gate 1 holdout.** Never train on a holdout group, and do not change how groups are assigned (`in_holdout()`, `HOLDOUT_MIN_AREA`) without bumping `HOLDOUT_SCHEME` in `augment.py`: otherwise the guard compares models on cases one of them was trained on. Rows built from a case must keep the case id as their `group`, so they follow it into the holdout. A new path that screens tickets must go through `screen()` in `backend/src/pipeline.js` (or call `gate1Feedback.observe()`), or the live monitor misses it. Recording feedback must never fail or delay a ticket: keep it fire-and-forget.
- Values rendered in the UI go through React (or `esc()` / `textContent` on the fallback pages); links only if they start with `https://`.
- Before keeping a retrieval or prompt change, run `tests/eval/retrieval_eval.py` and `tests/eval/faithfulness_eval.py` against the real embedding model and compare with the previous `eval_runs` row; don't accept a drop in Hit@6 or faithfulness.
- Any change to retrieval must keep `npm test` green (top-1 ≥ 11/12 on the gold tickets, issue area ≥ 98%). Add new gold tickets to `tests/engine.test.js` when you find misses.
- The embedding model is set by `EMBED_MODEL`; changing it means re-running `npm run db:load` (the loader re-embeds everything and resizes the column). Keep queries and documents on the same model.
- All SQL lives in `backend/src/db.js`; use parameters (`$1`), never string-build SQL from user input.
- Set `OLLAMA_MODEL` for both stages (default `qwen2.5:1.5b`).

## Known limits / next steps
- OCR keeps 2,000 characters of an image; Whisper is English only (tiny.en) and limited to 90 seconds; Magic import reads at most 40 sections (about 120,000 characters) per input and needs a text layer in PDFs.
- Gate 3's topic list (`ai/gate-3/index.js`) is fixed, so Magic import drafts about topics outside it are flagged "would not select this case". Add the topic there if that is wrong.
- `tests/gate1.test.js` (line 73) fails: the classifier labels "Can you help me" as unsafe instead of unclear. Retrain or adjust the expectation after checking the training data.
- Retrieval confidence and triage use BM25 only; vector similarity is shown but not yet part of the confidence score. Tune that on real tickets.
- Add a cross-encoder reranker (e.g. BGE-reranker) over the fused top 20 once there are more cases.
- `verify()` is a lexical-overlap check; add an LLM faithfulness judge (Ragas/DeepEval) for production.
- Confirmed resolutions in `tickets` aren't yet turned into new KB cases automatically.
- No ITSM integration yet (ServiceNow/Jira webhook → `/api/...`).
