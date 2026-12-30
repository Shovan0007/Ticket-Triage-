// End-to-end API tests against a real Postgres + pgvector database, with the mock LLM and the
// offline hash embedder (no API key or model download needed).
// Needs TEST_DATABASE_URL pointing at a database you can overwrite, e.g. with Docker running:
//   TEST_DATABASE_URL=postgres://ticketdesk:ticketdesk@localhost:5432/ticketdesk npm test
// Skipped when TEST_DATABASE_URL is not set.
const test = require("node:test");
const assert = require("node:assert");
const URL_ = process.env.TEST_DATABASE_URL;

if (!URL_) {
  test("API tests (set TEST_DATABASE_URL to run)", { skip: true }, () => {});
} else {
  process.env.DATABASE_URL = URL_;
  process.env.MOCK_LLM = "1";
  process.env.GATE1_RETRAIN = "0";      // approvals would otherwise retrain the real classifier
  process.env.EMBED_PROVIDER = "hash";
  process.env.KB_ADMIN_TOKEN = require("node:crypto").randomUUID();
  // Keep test imports out of the real data folder.
  process.env.KB_IMPORT_FILE = require("node:path").join(require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "kb-api-")), "cases.jsonl");
  const { loadDb } = require("../scripts/load-db");
  const { server, start } = require("../backend/server");
  const db = require("../backend/src/db");
  const { parseJson } = require("../backend/src/llm");

  let base, fetch;
  const users = require("../backend/src/users");
  async function signIn(username, password, admin = false) {
    const r = await globalThis.fetch(base + "/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password, admin })
    });
    assert.strictEqual(r.status, 200);
    const cookie = r.headers.get("set-cookie").split(";")[0];
    return (url, opts = {}) => globalThis.fetch(url, { ...opts, headers: { ...opts.headers, cookie } });
  }
  test.before(async () => {
    await loadDb({ log: () => {} });
    await start(0);
    base = `http://localhost:${server.address().port}`;
    // The app needs a verified account: sign one in and send its cookie with every request below.
    await db.query("DELETE FROM users WHERE username = 'api-test'");
    await users.create("api-test", "api-test-password", { verified: true });
    fetch = await signIn("api-test", "api-test-password");
  });
  test.after(async () => { server.close(); await db.close(); });
  const post = (p, body, method = "POST") => fetch(base + p, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  test("health: mock LLM, database with 500 embedded cases", async () => {
    const h = await (await fetch(base + "/api/health")).json();
    assert.strictEqual(h.llm, "mock"); assert.strictEqual(h.cases, 500); assert.ok(h.db);
    assert.strictEqual(h.embeddings[0].n, 500);
  });

  test("re-running the loader embeds nothing new", async () => {
    const s = await loadDb({ log: () => {} });
    assert.strictEqual(s.embedded, 0);
  });

  test("serves the app, engine and knowledge base from Postgres", async () => {
    for (const p of ["/", "/architecture", "/gate2.js", "/engine.js", "/case-sheet.js", "/import.js", "/sheet-worker.js", "/xlsx.js"]) assert.strictEqual((await fetch(base + p)).status, 200, p);
    const kb = await (await fetch(base + "/kb.json")).json();
    assert.strictEqual(kb.cases.length, 500);
  });

  test("hybrid retrieval returns triage and 6 fused cases from both retrievers", async () => {
    const r = await (await post("/api/retrieve", { ticket: "SF Vacation request from 28 Dec to 3 Jan rejected for insufficient balance", queries: ["leave request spanning December January booking window"] })).json();
    assert.equal(r.triage.gate1.label, "genuine");
    assert.strictEqual(r.context.length, 6);
    assert.strictEqual(r.context[0].case.id, "SF-04-001");
    assert.ok(r.info.vector, r.info.vectorError);
    assert.ok(r.context.some(c => c.similarity != null) && r.context.some(c => c.bm25Rank != null));
    assert.strictEqual(r.triage.category, "04");
  });

  test("generate answers only from cases loaded from Postgres", async () => {
    const res = await post("/api/generate", { ticket: "SuccessFactors leave rejected across new year", who: "Employee", caseIds: ["SF-04-001"] });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual((await res.json()).root_cause_cites, ["SF-04-001"]);
    assert.strictEqual((await post("/api/generate", { ticket: "x", caseIds: ["SF-99-999"] })).status, 400);
  });

  test("users can save tickets and feedback but only admins can read history", async ctx => {
    const row = await (await post("/api/tickets", { text: "test ticket", raisedBy: "Manager", mode: "RAG", decision: "auto", confidence: 88, priority: "P2", caseIds: ["SF-04-001", "SF-99-999"] })).json();
    assert.ok(row.id);
    assert.strictEqual((await post(`/api/tickets/${row.id}`, { feedback: "Resolved" }, "PATCH")).status, 200);
    assert.strictEqual((await post(`/api/tickets/${row.id}`, { feedback: "nonsense" }, "PATCH")).status, 400);
    assert.strictEqual((await fetch(base + "/api/tickets")).status, 403);
    const username = "history-" + require("node:crypto").randomUUID().slice(0, 12);
    const password = require("node:crypto").randomUUID();
    await users.create(username, password, { admin: true, verified: true });
    ctx.after(async () => { await db.query("DELETE FROM users WHERE username = $1", [username]); });
    const fetchAsAdmin = await signIn(username, password, true);
    const history = await fetchAsAdmin(base + "/api/tickets");
    assert.strictEqual(history.status, 200);
    const list = await history.json();
    const t = list.find(x => x.id === row.id);
    assert.ok(t, "Saved ticket should appear in administrator history");
    assert.deepStrictEqual(t.case_ids, ["SF-04-001"]);   // unknown case id dropped
    assert.strictEqual(t.feedback, "Resolved");
  });

  test("rejects empty tickets", async () => {
    assert.strictEqual((await post("/api/rewrite", { ticket: "  " })).status, 400);
    assert.strictEqual((await post("/api/retrieve", { ticket: "" })).status, 400);
  });

  test("parseJson extracts JSON from chatty model output", () => {
    assert.deepStrictEqual(parseJson('Sure! {"a": "b {c}", "n": [1]} hope that helps'), { a: "b {c}", n: [1] });
  });

  test("imports validate the whole batch, preserve existing IDs and refresh both indexes", async () => {
    const url = "/api/kb/import";
    const row = { id: "HR-992", symptoms: "SuccessFactors Zirconquartz export missing", fix: "Open the Zirconquartz export panel.", cat: "02" };
    const send = cases => fetch(base+url, {method:"POST", headers:{"Content-Type":"application/json",
      "X-KB-Admin":process.env.KB_ADMIN_TOKEN},body:JSON.stringify({cases})});
    assert.equal((await post(url,{cases:[row]})).status,403);
    assert.equal((await send([])).status, 400);
    assert.equal((await send([row, { ...row, id: "HR-993", fix: "" }])).status, 400);
    assert.equal((await db.casesByIds([row.id])).length, 0);
    assert.equal((await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://other.invalid" }, body: JSON.stringify({ cases: [row] }) })).status, 403);
    const r = await send([row, row, { ...row, id: "SF-01-001" }, { subject: "March payroll report", fix: "Enable the payroll report" }]);
    assert.equal(r.status, 201);
    const result = await r.json();
    assert.equal(result.total, 502);
    assert.equal(result.imported, 2);
    assert.equal(result.skipped, 2);
    assert.match(result.ids[1], /^XL-/);
    assert.equal((await send([{ subject: "March payroll report", fix: "Enable the payroll report" }])).status, 200);
    assert.equal((await send([{...row, fix:"Replace existing fix"}])).status, 200);
    const kb = await (await fetch(base + "/kb.json")).json();
    assert.equal(kb.cases.find(c => c.id === row.id).fix, row.fix);
    assert.notEqual(kb.cases.find(c => c.id === "SF-01-001").fix, row.fix);
    assert.equal(kb.categories["00"], "General support");
    for (const retrievers of ["keyword", "vector", "hybrid"]) {
      const ret = await (await post("/api/retrieve", { ticket: row.symptoms, retrievers })).json();
      assert.equal(ret.context[0].case.id, row.id);
    }
    const reload = await loadDb({ log: () => {} });
    assert.equal(reload.removed, 0);
    assert.equal(reload.cases, 502);
    assert.equal(reload.embedded, 0);
    assert.equal((await db.casesByIds(result.ids)).length, 2);
  });
}
