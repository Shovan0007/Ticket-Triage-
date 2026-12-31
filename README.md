# SAP Ticket Triage & Resolution Agent

A retrieval-augmented (RAG) agent that resolves SAP SuccessFactors support tickets from a knowledge base of
500 known cases (10 issue areas, each linked to an SAP KBA). Qwen writes the fix only from the retrieved
cases, cites a case on every step, and a verifier checks those citations before the ticket is auto-resolved.

A ticket can be typed, read from a **screenshot** of an error message, or **spoken**. Access depends on the account's role (user, manager, admin). Managers and administrators grow the knowledge base by importing tickets or, with **Magic import**, almost any document, page, image or recording. Every addition waits for administrator approval.

[Project structure](docs/FILES.md) · [Local architecture diagram](frontend/legacy/Architecture-Qwen.html) · [Technical report (PDF)](docs/SAP-Ticket-Triage-Agent-Technical-Report.pdf): its source is [`docs/technical-report.html`](docs/technical-report.html); after editing it, run `npm run report` to print a fresh PDF.

**Install on a new machine (Windows, macOS, Linux):** unzip the package and run `install.cmd` (Windows), `install.command` (macOS) or `./install.sh` (Linux). The interactive installer sets up everything and creates the administrator account: **username `admin`, with a unique password chosen during setup**. See [docs/INSTALL.md](docs/INSTALL.md). Build the package with `npm run package` (writes `dist/SAP-Ticket-Triage-Agent-Installer.zip`: code plus the raw issue CSVs and Gate 1 training tickets only).

**Run it:** `npm run dev` starts Ollama (Qwen), the database, SearXNG and the app in your terminal and opens nothing else. Open http://localhost:3000. Press **Ctrl+C** to stop everything it started. Service logs go to `.local/*.log`; pass app flags after `--`, the default is local-only; `npm run dev -- --lan` opts into trusted LAN access.

## Frontend

The website is a [Next.js](https://nextjs.org) app in [`frontend/`](frontend/) (App Router, React 19). `backend/server.js` serves it on the same port as the API, so nothing else needs to run:

| Page | Address |
| --- | --- |
| Resolve a ticket | [/](http://localhost:3000/) |
| Knowledge base, data files | [/knowledge-base](http://localhost:3000/knowledge-base) |
| Import & Review: ticket import and Magic import side by side (managers and administrators) | [/knowledge-base/import](http://localhost:3000/knowledge-base/import) (the old `/knowledge_base` redirects here) |
| Ticket history (administrators only) | [/history](http://localhost:3000/history) |
| Architecture and roles | [/architecture](http://localhost:3000/architecture) |
| Administration: users, roles, knowledge base access, upload approvals | [/admin](http://localhost:3000/admin), [/admin/approvals](http://localhost:3000/admin/approvals) |

**The original HTML pages are still available** under [/fallback/](http://localhost:3000/fallback/): `/fallback/knowledge_base`, `/fallback/admin`, `/fallback/login` and so on. They use the same API and accounts, and their links stay inside `/fallback/`. The header's **Classic view** link and the footer point there.

- `npm run build` builds the frontend into `frontend/.next`. `npm run local` builds it automatically when there is no build or the pages changed.
- Without a build, the server compiles pages on demand (development mode, slower first load). `npm run dev:web` forces development mode with hot reload.
- If Next.js cannot start at all, `/` redirects to `/fallback/`. `NEXT_DISABLE=1` skips Next.js entirely.

### Rate limits

Qwen and search endpoints (`/api/clarify`, `rewrite`, `retrieve`, `generate`, `web-answer`, `ocr`, `voice`, `kb/draft`, `kb/extract`, `kb/magic/read`, `kb/magic/draft`) allow `RATE_LIMIT_PER_MIN` requests per user per minute (default 60; `0` turns it off). A limited request gets HTTP 429 with `Retry-After`. Search engines that rate-limit SearXNG are reported the same way.

The website shows **"You have been rate limited"** at the top of the page, listing each limited step and what it did instead, and **carries on as usual**:

- questions are skipped
- the ticket is searched as written
- a limited search runs the same keyword engine in the browser
- a limited Qwen draft falls back to the extractive answer or the web
- an import (ticket import or Magic import) waits out the limit and retries the same ticket or section by itself

## Ticket pipeline

[`backend/src/pipeline.js`](backend/src/pipeline.js) coordinates three modules in order.

1. [Gate 1](ai/gate-1/index.js) classifies the original ticket and handles confirmation or escalation.
2. [Gate 2](ai/gate-2/index.js) computes BM25 triage scores and routing decisions. The browser and server use the same function.
3. [Gate 3](ai/gate-3/index.js) checks evidence against the original ticket and marks relevant cases.

### Clarifying questions and SAP web fallback

- **Questions** (`/api/clarify`): when retrieval has no confident, relevant match, Qwen writes up to 3 questions, each with 2–4 options plus *Other*. It uses the closest KB cases so the questions separate their causes. The requester's answers are appended to the ticket ("Additional details from the requester") before the search. The requester can also skip them.
- **Web fallback** (`/api/web-answer`, [`backend/src/web-search.js`](backend/src/web-search.js)): used only when the knowledge base cannot answer. Every query is prefixed with *SAP SuccessFactors*. The agent searches SAP KBAs (`userapps.support.sap.com`), `help.sap.com`, SAP Community, then the general web. It keeps only SAP-related results and ranks official SAP sources first. It reads public KBA pages and splits them into Symptom / Cause / Resolution.
- **Grounding**: Qwen must use the single best source. The server checks each step against that source's Resolution, and the root cause against its Cause, using word and phrase overlap. The reply is built from the checked steps and the source link. Qwen recommends auto-resolution, review or escalation. Auto-resolution requires a full trusted SAP page, at least two matching terms, model confidence of 75 or more, combined confidence of 80 or more and at least 90% support per step. Excerpt-only, nonofficial and sensitive fixes require human review. Unsupported steps trigger a retry with the best single source. If Qwen's free-text draft still fails, it picks one short documented procedure from the sources and the server copies that procedure's steps verbatim (always *review*). The search first uses the ticket's key terms, then the full wording, because conversational questions often return nothing. The resolution logic is in [`backend/src/web-resolution.js`](backend/src/web-resolution.js). Only if no usable resolution is verified does the agent escalate with references. Replies are never sent automatically.
- **Search engine**: [SearXNG](https://github.com/searxng/searxng) is free, open-source (AGPL-3.0) and self-hosted. It needs no account or API key and has no per-query cost. It listens on `127.0.0.1:8888` and uses only keyless engines (DuckDuckGo, Startpage, Mojeek); see [`config/searxng/settings.yml`](config/searxng/settings.yml). Install it once with `npm run searxng:setup` (needs git and Python 3.11+). `npm run local` starts it, or start it alone with `npm run searxng`. Without it the agent falls back to the previous KB-only behaviour. `WEB_SEARCH=0` turns the fallback off.

## Live progress

The **Triage Progress** panel shows each processing step and its outcome.

## Screenshot and voice tickets

Under the ticket box, any signed-in user can add a ticket without typing it:

- **Attach screenshot** (or paste an image into the box): a PNG or JPEG of an error message, up to 5 MB, is read with Tesseract OCR ([`backend/src/ocr.js`](backend/src/ocr.js)).
- **Speak ticket** (record) or **Attach audio** (a WAV, MP3, M4A or similar file): speech is transcribed with Whisper tiny.en ([`backend/src/stt.js`](backend/src/stt.js)), English only, up to 90 seconds. The browser decodes the audio to 16 kHz mono itself, so no ffmpeg is needed. Recording needs `localhost` or HTTPS (a browser rule); over plain http on the network use **Attach audio**.

Both run on this server. The image or audio is decoded in memory and dropped, never stored, and nothing leaves the machine. Emails, passwords and long ID numbers are redacted from what is read (the same redaction the knowledge base uses).

Both then follow the same steps: Qwen drafts a clean ticket into the box, and the person chooses **Qwen's draft** or the text exactly as read or heard (**Text as read** / **Text as heard**) before pressing **Resolve ticket**. Qwen never writes freely, because a 1.5B model invents details:

- **Screenshots:** Qwen only *picks out* the error message, the screen name and the error code, copied exactly. Code checks each pick against the OCR text (the message must be almost word for word in it and must read like an error, a code must sit next to "error" or "ID", a screen name must be short or a breadcrumb) and writes the ticket sentence itself. Text that is not a clear SAP problem is reported as unclear and the box is left alone.
- **Voice:** Qwen may only *cut* the transcript (fillers, greetings, repeats). Code rejects a draft with words that were not said, or that is longer than the transcript.

If the model is off or its answer fails the checks, the cleaned text itself is offered instead, so nobody is left with nothing.

**How the two engines are fetched.** Both are npm packages plus a model file that downloads **once, on first use**, then works offline:

| | Package (installed by `npm install`) | Model file | Kept in |
|---|---|---|---|
| OCR | `tesseract.js` (WebAssembly, no system software) | `eng.traineddata`, about 5 MB | `.local/ocr/` |
| Speech | `@huggingface/transformers` (already used for embeddings) | `Xenova/whisper-tiny.en`, about 42 MB | `.cache/models/` |

So the first screenshot or voice ticket on a new machine needs internet access once. On a machine that stays offline, run one of each while online, or copy those two folders over. Both engines load on demand, run one job at a time, and unload after five idle minutes. `GET /api/health` reports `ocr` and `voice` so the page shows the buttons only when they work. `STT_MODEL` changes the Whisper model.

## Magic import

On **Import & Review**, next to the ticket import, **Magic import** takes almost anything and turns it into knowledge base drafts. The ticket import beside it is unchanged, and both feed the same review list and the same administrator approval. It is for managers and administrators.

| You add | It is read with |
|---|---|
| A PDF | pdf.js, locally |
| A web address (a page or an online PDF) | The server fetches it, then parses the HTML ([`backend/src/fetch-page.js`](backend/src/fetch-page.js)) |
| A screenshot (PNG, JPEG) | Tesseract OCR |
| An audio file (WAV, MP3, M4A and others, up to 90 seconds) | Whisper tiny.en |
| Pasted text, or a text or HTML file | As it is, or the HTML parser |

1. **SuccessFactors check.** Qwen must say the text is about SAP SuccessFactors and quote the sentence that shows it, and the text must use SuccessFactors vocabulary (a text full of SuccessFactors terms is accepted even if the model hesitates). Anything else (S/4HANA, other vendors, everyday text) is refused and nothing is drafted.
2. **Rewrite.** Qwen rewrites each issue into the case schema (subject, symptoms, cause, resolution steps, module, issue area, or a new issue area). Code checks the result against the source: each fix needs an exact quote, a rewritten field may only use words the source contains, and any number, ID or acronym Qwen writes must appear in the source. A field that fails falls back to the quote, and the reviewer is told.
3. **Gates.** Every draft passes Gate 1 (classifier) and Gate 4 (Qwen verification, duplicates, issue area) like any other upload. Gate 2 shows where tickets like it would be routed, and Gate 3 flags a draft that a ticket worded like its symptoms would not select ([`backend/src/magic-gates.js`](backend/src/magic-gates.js)). These two are recomputed whenever a reviewer edits the draft.
4. **Review and approval.** Drafts are selected for you. Review or edit them, then **Request admin approval**. Nothing reaches the knowledge base until an administrator approves it, and the final gate runs again at that point.

**Limits:** 5 MB per file; a PDF needs a text layer (add a scanned page as an image instead); OCR keeps the first 2,000 characters of an image; audio is up to 90 seconds; a long document is cut to its first 40 sections (about 120,000 characters). The tool reports what it left out. Audio and image reading need the engines described above.

**Addresses are fetched by the server, so they are locked down:** only http and https on ports 80 and 443, no user name or password in the address, and every address a name resolves to, and every redirect, must be a public one (loopback, private, link-local and metadata addresses are refused). Pages are limited to 5 MB and 12 seconds, and nothing is stored.

## Gate 1 classification

The Node server starts a local Python worker on the first ticket. The worker loads
`ai/gate-1/model/gate1.joblib` once. Install the model dependencies for all modes, including mock and retrieval only.

~~~powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r "ai/gate-1/model/requirements.txt"
~~~

Skip environment creation if the project already has a virtual environment. Set
`GATE1_PYTHON` to a Python executable to override automatic discovery. On Windows,
use a short virtual environment path if installation hits the Windows path limit.
The worker detects a replacement model on the next request. Restart an older agent
once to pick up the new worker code. A classifier failure returns HTTP 503.

Genuine tickets proceed to triage. Unrelated tickets offer **Proceed anyway** or **Stop**.
For unclear tickets, **Proceed anyway** appears with the follow-up questions and keeps
any answers already supplied. If none were supplied, the original ticket goes to triage.
Unsafe tickets are **BLOCKED**: nothing is searched or drafted, the ticket is not escalated, and it is logged with the decision `blocked`, shown in red in the history. Nonsense is rejected with a firm warning to enter a real problem and is **not logged**.
The worker also compares short requests to examples of vague requests using BGE.
A close match triggers follow-up questions, without overriding an unsafe classification.
The browser requests a search rewrite only after the requester supplies clarification.
The retrieval API reports the predicted label and probability in `triage.gate1`.
The model needs the local BGE tokenizer and quantized ONNX weights under
`.cache/models/Xenova/bge-small-en-v1.5/` (tokenizer.json and onnx/model_quantized.onnx).
Gate 1 uses these files even when the retrieval embedder runs in hash mode.
The model is experimental. A misclassified unsafe request can still be offered confirmation.
See the [evaluation workbook](ai/gate-1/results/Gate1.xlsx).

### Retraining Gate 1

**Automatic.** Every time an administrator approves an upload, deletes a data file, or presses **Retrain now** on [Upload approvals](http://localhost:3000/admin/approvals), Gate 1 retrains in the background ([`backend/src/gate1-train.js`](backend/src/gate1-train.js)):

- It trains on a snapshot of the live knowledge base, so uploaded cases (and new issue areas) become training material, plus the tickets an administrator labelled in the Gate 1 review queue (below).
- The new model replaces the current one only if it passes no more unsafe tickets and keeps gate accuracy within 2 points on the held-out test set, **and** does no worse on the frozen holdout (below). Otherwise the current model stays, and the page says why.
- One run at a time. Approvals during a run queue a single follow-up run.
- The prediction worker picks the new model up without a restart. A run takes one to two minutes; the log is in `.local/gate1/retrain.log`.
- `GATE1_RETRAIN=0` turns it off.

**Frozen holdout: testing the issue areas that arrive later.** The fixed test set in `tickets.csv` only covers the original areas, and Gate 1 already scores 100% on it, so on its own it cannot show that a retrain made new areas worse. Each retrain therefore keeps back part of the imported data ([`augment.py`](ai/gate-1/model/augment.py)):

- About 15% of imported cases (`GATE1_HOLDOUT_PCT`) are never trained on, together with every row built from them: the genuine wordings, and the "this is in Workday" and unsafe negatives. Only areas with at least 5 imported cases (`GATE1_HOLDOUT_MIN_AREA`) give up cases, so a small area is not left with nothing to learn from.
- Which cases are held out depends only on a hash of the case id, so a case keeps its place on every retrain and the holdout grows as imports grow. Labelled feedback tickets are split the same way, so real tickets become test data as well as training data.
- `train.py` writes `gate1.meta.json` next to the model, listing the cases it never saw. The next retrain compares the old and new models only on cases that **neither** has seen. The new model is rejected if its holdout accuracy drops by more than 2 points, if it passes more unsafe tickets, or if any area with at least 10 held-out genuine tickets loses more than 10 points of pass rate. The first retrain after an upgrade has no manifest to compare against, so it only reports.
- The result is shown on [Upload approvals](http://localhost:3000/admin/approvals) (expand **Holdout**) and in the **Holdout areas** sheet of the workbook: for each area, how many unseen genuine tickets pass and how many unseen negatives are wrongly passed.
- The cost: held-out cases are not learned by Gate 1. Retrieval is not affected, because the knowledge base still serves them.

**Feedback from real use: the Gate 1 review queue.** Approved cases are all genuine, so on their own they never teach Gate 1 about its own mistakes. The server records disagreements in Postgres ([`backend/src/gate1-feedback.js`](backend/src/gate1-feedback.js)):

| Signal | When |
|---|---|
| Proceed anyway | Gate 1 called the ticket unrelated, and the person chose **Proceed anyway**. |
| Wrong answer / Escalated | Gate 1 passed the ticket, and the person rated the answer **Wrong answer** or **Escalate anyway**. The saved text is classified again, and the ticket is queued only if Gate 1 still passes it. |
| Flagged nonsense | Gate 1 rejected the ticket as nonsense. Short, vague tickets that get clarifying questions instead are not kept. The ticket still stays out of the ticket history. |
| Flagged unsafe | Gate 1 blocked the ticket as unsafe. |
| Administrator label | An administrator labelled a saved ticket from [Ticket History](http://localhost:3000/history) (the **Gate 1 label** column). It goes in already labelled. |

- Each wording is queued once. Repeats increase its count instead of adding rows. Each kind has its own cap on pending items (2,000 for each disagreement kind, 1,000 each for flagged nonsense and flagged unsafe), so a flood of junk cannot crowd out the disagreements.
- **Nothing is trained on until an administrator labels it**, including flagged tickets. Gate 1's label is only a suggestion: confirming a wrong flag would teach Gate 1 its own mistake. A real SAP ticket that was wrongly flagged should be labelled **Genuine**, which is exactly the example Gate 1 needs. Filter by kind, read the page, then label items one by one or use **Confirm Gate 1's label on all shown**. That button appears only for flagged items, asks for confirmation, applies to pending items only, and records the administrator as the reviewer.
- Real nonsense and unsafe tickets are useful because the fixed training data contains only synthetic examples of both. Labelled ones go into the next retrain as training data, except for the fixed share kept back as test data.
- On **Upload approvals**, an administrator labels each item (genuine, unrelated, nonsense or unsafe) or dismisses it. Dismiss is for items that are not a Gate 1 question, such as a wrong answer caused by the knowledge base. Most wrong answers come from retrieval, so expect to dismiss many of them; labelling one "genuine" still gives Gate 1 a real positive example.
- Every 10 new labels (`GATE1_FEEDBACK_BATCH`) start a retrain, and **Retrain now** includes them too. Changing a label later makes it count as new again.
- **Tickets Gate 1 wrongly passed.** Nonsense or unsafe tickets that Gate 1 lets through are saved to the ticket history like any other ticket, but nobody reports them. An administrator who spots one in Ticket History picks its real label in the **Gate 1 label** column. The server classifies the text again and the reply says whether this corrects Gate 1 or Gate 1 already agrees. The label counts towards the next retrain like any other. The pass-rate monitor tells you when to go looking: a jump in passes after a retrain is the cue to check recent tickets.

**Live pass-rate monitor.** Every ticket Gate 1 screens is counted once per wording and model, by day and label, without storing the text (`gate1_daily`). Upload approvals shows the share of tickets the current model passes against the previous model over the last 30 days. Once both models have seen 50 tickets (`GATE1_MONITOR_MIN`), a change of 10 points or more (`GATE1_PASS_ALERT`) raises an alert. More passes suggests unrelated or junk tickets are getting through; fewer suggests genuine tickets are being stopped. A shift can also come from a change in the tickets people send, so treat it as a reason to look, not as proof of a regression.

If Postgres is unavailable when the server starts, the monitor and the review queue are switched off and tickets are handled as usual.

**By hand:**

~~~powershell
.venv\Scripts\python.exe "ai/gate-1/model/train.py"
.venv\Scripts\python.exe "ai/gate-1/model/plot_confusion.py"
~~~

The single [ticket input](ai/gate-1/tickets.csv) stores the original partitions, provenance,
handwritten sets and supplemental examples. Training combines the training partition with local case subjects,
symptoms, rewritten variants and hand-authored examples. It excludes exact normalized
matches to the evaluation prompts. The 500 KB descriptions are training material.
The eight browser samples are regression checks on known topics. Use the separate
handwritten sets to inspect unfamiliar wording. Training writes one Excel workbook.
Running plot_confusion.py refreshes that same workbook without retraining. The report distinguishes automatic
acceptance from three-way routing and four-class classification.

The pipeline stores classifiers and vectorizers in gate1.joblib. For direct Python use,
include `ai/gate-1/model` on the module search path so joblib can resolve features.py.
The prediction worker already does this. Training caches embeddings in `.cache/gate1`.

## Local inference

Both stages use Ollama on 127.0.0.1 port 11434 with structured JSON and an 8192-token context. No cloud key is required. Run `ollama list` to check the model. Set `LLM_OFF=1` for retrieval only. Restart Node after configuration changes. If inference fails, the browser can still show the closest case.

### Open this Windows workspace

From the project directory that contains package.json, run the following in PowerShell.

~~~powershell
npm.cmd run local
~~~

The launcher reuses the installed portable Ollama and the isolated pgvector database in the hidden .local folder. It starts missing services in the background, checks the model and knowledge base, then opens [the app](http://localhost:3000). You can close the terminal. For the diagram, open [the architecture page](http://localhost:3000/architecture). Docker is optional on this prepared machine. For an extracted ZIP use Quick start below.

~~~powershell
# Start or check the services without opening a tab
npm.cmd run local -- -NoBrowser

# Inspect the configured model and number of loaded cases
Invoke-RestMethod http://localhost:3000/api/health

# List installed models, then check what is loaded after resolving a ticket
.\.local\ollama.exe list
.\.local\ollama.exe ps
~~~

Run `node scripts/verify-local.js` against the running app to check a real ticket, its citations and two temporary variations of the resolution. This uses local inference and leaves the database unchanged.

## Quick start

Requires Ollama, Node.js 22+ and Docker (for PostgreSQL with pgvector).

```bash
ollama pull qwen2.5:1.5b    # start Ollama first (ollama serve)
npm install
cp .env.example .env        # keep existing database settings if configured
npm run db:up               # PostgreSQL 16 + pgvector in Docker
npm run setup               # CSVs -> kb.json -> Postgres, with local embeddings
npm run build               # Next.js frontend
npm start                   # http://localhost:3000
```

The first `npm run setup` downloads the open-source embedding model (BGE-small, about 35 MB) into
`.cache/models`; later runs work offline and only re-embed cases that changed. The screenshot and voice features download their own small model files on first use (see *Screenshot and voice tickets*). For deterministic testing,
`npm run dev:mock` runs the app with a mock LLM.

Already have Postgres (RDS, Azure, Supabase, local)? Skip `db:up`, run `CREATE EXTENSION vector;`
once as an admin, and point `DATABASE_URL` in `.env` at it.

See [development notes](docs/DEVELOPMENT.md) for pipeline details.

## Files

See `docs/FILES.md` for what every file does and which one to edit for common changes.

## Accounts

**The app requires a verified account.** Anyone can create an account at [/signup](http://localhost:3000/signup) and sign in at [/login](http://localhost:3000/login), but a new account cannot use anything until an administrator verifies it.
- **Signed out:** pages redirect to `/login`, and APIs answer 401.
- **Unverified:** pages redirect to `/pending`, which has **Check again** and **Sign out**, and APIs answer 403.
- **Open to everyone:** only the sign-in pages, `/api/auth/*`, `/api/health` (used by the start script) and `/assets/*`.
- **Administrators** always have access.

Other details:
- **Storage:** accounts are kept in the `users` table: username (unique, case-insensitive), role (`user`, `manager` or `admin`), `password_hash`, `verified` and `kb_access` (`none`, `requested` or `granted`).
- **Passwords:** each one is hashed with scrypt and a random per-user salt, stored as `scrypt$N$r$p$<salt>$<hash>`. The plain password is never stored.
- **Sign-ups:** always unverified. People choose **User** or **Manager**; an `admin` role in the request is ignored. An administrator can also create an account with any role (verified at once) and change roles in the Admin Console.
- **Roles:** *admin* does everything and approves uploads. *manager* drafts uploads (ticket import or Magic import) that always wait for an administrator, and cannot view the knowledge base. *user* resolves tickets only. Both managers and users have **no** knowledge base access until they request it and an administrator grants it; the administrator can revoke it at any time (Admin Console, or `npm run users -- access <name> grant|revoke`). See [/architecture](http://localhost:3000/architecture).
- **Admin page:** administrators sign in at [/admin/login](http://localhost:3000/admin/login) (linked as **Administrator sign-in** under the normal sign-in form). It only accepts administrator accounts and goes straight to [/admin](http://localhost:3000/admin), where they verify, unverify and delete users. You cannot delete your own account or the last administrator. A deleted or unverified user loses access on their next request.
- **Upload approvals and ticket history:** administrators approve or reject knowledge-base uploads at [/admin/approvals](http://localhost:3000/admin/approvals). On [/history](http://localhost:3000/history) they can permanently delete tickets, one at a time or as a selection (`POST /api/tickets/delete`).
- **Command line:** `npm run users -- create <name> <password> --admin --verified` creates an administrator. The tool also has `list`, `admin <name>`, `manager <name>`, `user <name>` (set the role), `access <name> grant|revoke` and `delete <name>`. Use `--manager` with `create` for a manager.
- **Evaluation:** the Python evaluation (`tests/eval/`) signs in with `AGENT_USERNAME` and `AGENT_PASSWORD` from `.env`. Use a verified account.
- **Sessions:** a signed, HttpOnly cookie that lasts 7 days. The signing key is `SESSION_SECRET` or `.local/session.key`, which is generated automatically.
- **Sign-in limit:** 10 failed sign-ins in 15 minutes per address and username blocks further attempts until the 15 minutes are up.

### Network access

`npm run local -- -AllowLan` explicitly serves the app on every network interface, so colleagues on the same network can open `http://<this PC's IP>:3000`. The launcher prints the address (for example `http://192.168.29.211:3000`). Ollama and the database stay on 127.0.0.1. The default `npm run local` or `node backend/server.js` stays on this PC. To share remotely, use authenticated, invite-only access, not a plain public tunnel.
- **Firewall:** Windows must allow inbound TCP for `node.exe`. On this machine the Node.js rule already allows it. Otherwise, run this in an administrator PowerShell: `New-NetFirewallRule -DisplayName "INK Service Desk 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow`.
- **Plain HTTP:** traffic is not encrypted, so passwords cross the network in clear text. Use it only on a trusted office network. Browsers also refuse microphone access on plain http away from `localhost`, so colleagues use **Attach audio** instead of **Speak ticket**.
- **IP address:** the address can change when the PC reconnects. Check the launcher output again if colleagues lose the page.

## Add knowledge from resolved tickets

Open [Import & Review](http://localhost:3000/knowledge-base/import) (managers and administrators, on this PC or over the network; the page also holds **Magic import**, see above). **Every upload is approved by an administrator** before it is saved to the knowledge base, and approval retrains Gate 1 (see *Retraining Gate 1*). Drop a CSV, Excel, JSON or text export (up to 1,000 tickets, 5 MB) or paste tickets, then map the columns. Web pages and PDFs work too (see **Documents** below).

For each ticket:

1. **Gate 1** classifies the source ticket. Unsafe tickets are blocked and never reach Qwen.
2. **Qwen drafts** a case: a clean subject and symptoms, plus the root cause and resolution as exact quotes from the ticket. Emails, SSNs and credentials are redacted first.
3. **Gate 4 (verification)** checks the draft. See [`ai/gate-4/index.js`](ai/gate-4/index.js).
   - Qwen compares it with the source ticket and the four most similar existing cases. It checks that the symptoms match, the resolution is documented in the source and actionable, and the area is right. It also looks for duplicates and conflicts.
   - Qwen may reword the subject or symptoms, but only with words from the source. It may change the area only when keyword search agrees. It never changes the resolution.
   - Deterministic checks back Qwen up:
     - Similarity ≥ 0.97 to an existing case blocks the draft; ≥ 0.92 flags it.
     - A resolution whose wording isn't in the source is flagged.
     - An area that keyword search disagrees with is flagged.
     - Qwen's duplicate or conflict claims count only when vector similarity is ≥ 0.85.
4. Each draft is **Ready**, **Needs attention** or **Blocked**. Fix blocked drafts by editing them, which reruns verification, then press **Request admin approval**. The drafts wait on [Upload approvals](http://localhost:3000/admin/approvals), with who sent them, the source and the verification flags.
   - An administrator approves (the cases are imported and Gate 1 retrains) or rejects them.
   - Administrators can also approve their own drafts directly on the import page.
   - Scripts can authorize with the admin key, `KB_ADMIN_TOKEN` or `.local/kb-review/admin.key`.
   - A stale verification is redone at import. `KB_USER_REVIEW` no longer has any effect.
5. **Final gate before upload.** `importCases` checks every case again, whichever path it came by: personal data, exact duplicates, Gate 1 on the final text (unsafe is always refused, other non-genuine labels need an admin), and near-duplicates in the database and within the batch. If any case fails, nothing is imported.

**New issue areas are detected automatically.** A draft counts as a new kind of issue when Qwen finds no existing area that fits, or when its case ID has an unknown `SF-NN` prefix. The exception is a close match (similarity ≥ 0.85) with cases in an existing area; that area is used instead.
- **Name:** the new area takes its name from the module ("Employee Central / Position Management" becomes "Position Management"), or from Qwen's suggestion when there is no module. If neither gives a name, Qwen is asked once to name the area, and failing that the subject's main words are used. A new issue never lands in General support.
- **Existing areas:** a record whose area names an existing one (by code or name), or that Qwen and keyword search place in one, is added to that area.
- **Batches:** all drafts sharing an `SF-NN` prefix go into one area, which uses `NN` as its code.
- **Creation:** the area is created together with its first case. The Knowledge base tab then lists it with its case count.
- **Search:** keyword hints for the new area are built from its name and recurring subject terms.

**Documents.** You can also drop a saved web page (`.html`), a PDF with a text layer, or plain prose, or paste page HTML or text. The page is split into sections, and Qwen lists the support issues each section describes, at most five per section. Each issue needs a resolution, which must be an exact quote from the document; anything not found word for word is dropped, and a case without a resolution is blocked. Every extracted case then passes Gate 1, Gate 4 and the final gate like a ticket. This import does not fetch web addresses (save the page first) and does not read scanned PDFs (images only). **Magic import** reads an address directly and reads scanned pages as images.

**Data files.** The Knowledge base tab has a **Data files** panel. It lists the source CSVs in `data/raw` and each imported upload, with its issue area and case count. Administrators see a **Delete** button on each; deleting retrains Gate 1.
- Deleting a source CSV moves it to `data/trash`, rebuilds `data/kb.json` and removes its cases. Gate 1 training and `npm test` expect all ten source files.
- Deleting an upload removes its cases from Postgres and `data/imported/cases.jsonl`. The removed lines are kept in `data/trash`.
- An issue area left with no cases is removed.
- **To restore:** move the file back (for an upload, append the lines to `cases.jsonl`), then run `npm run setup`.

To repair cases imported into General support before this existed, run `node scripts/detect-areas.js` (add `--dry-run` to preview), then restart the app. The Knowledge base tab's **Imported cases** filter lists everything added through imports.

Approved cases are embedded into Postgres and appended to `data/imported/cases.jsonl`, together with how they were verified. `npm run db:load` restores the cases in that file on a fresh database and copies older database-only imports into it. Keep the file to carry imported knowledge to another machine. Cases that reuse a CSV case ID are skipped.

Administrators can post already curated rows to `POST /api/kb/import` with the `X-KB-Admin` header. These rows skip Qwen drafting but still pass the final gate. Like every knowledge-base write, the request also needs a verified account's session and must come from the app's own origin.

## Updating the bundled knowledge base

Edit or add `data/raw/Issue_NN_*.csv` (same columns), then `npm run setup` and restart the server. A new issue number also needs a
name in `CATEGORIES` in `scripts/build-kb.js` and a queue in `QUEUE` in `backend/src/engine.js`.

## How it works

| Stage | Where | What |
|---|---|---|
| Input | Resolve page, `/api/ocr`, `/api/voice` | Typed text, a screenshot (Tesseract) or speech (Whisper); Qwen drafts a clean ticket and the person picks the draft or the raw text |
| Rewrite | `/api/rewrite` | Qwen turns the ticket into SAP terms and a hypothetical KB symptom |
| Retrieve | `/api/retrieve` (`backend/src/retrieve.js`) | Hybrid search: BM25 with the SAP synonym map + pgvector cosine search on local BGE embeddings, for all three queries, merged by reciprocal-rank fusion → top 6 |
| Triage | `backend/src/engine.js` | Issue area, priority (P1–P4), support queue, fix type, retrieval confidence |
| Generate | `/api/generate` | Qwen answers from the 6 cases only (loaded from Postgres by id), JSON with per-step citations |
| Verify | `backend/src/engine.js` | Rejects citations outside the context and steps the cited case doesn't support |
| Decide and log | `frontend/legacy/index.html`, `/api/tickets` | Auto-resolve ≥ 62, review 40–61, escalate < 40; every ticket and its feedback is stored in Postgres |

## Evaluation (Python)

`tests/eval/` measures the running agent against 40 gold tickets: a retrieval-accuracy report comparing
keyword, vector and hybrid search, and a Ragas faithfulness check of Qwen's answers. Results are
stored in Postgres (`eval_runs`). See `tests/eval/README.md`.

## Tests

```bash
npm test                                                    # retrieval, verifier, roles, OCR, voice and Magic import tests
TEST_DATABASE_URL=postgres://ticketdesk:ticketdesk@localhost:5432/ticketdesk npm test   # + database/API tests
```

The database tests overwrite the knowledge-base tables, so point `TEST_DATABASE_URL` at a scratch database. The OCR, voice and Magic import tests use stand-in engines and a local test server, so they need no models, no internet and no database.
They use the mock LLM and an offline word-hashing embedder, so they need no API key or model download.
