const test = require("node:test");
const assert = require("node:assert/strict");
process.env.NEXT_DISABLE = "1";
const users = require("../backend/src/users");
const db = require("../backend/src/db");
const { server, start } = require("../backend/server");

const ACCOUNTS = {
  "u=user": { id: "1", username: "una", role: "user", verified: true, kb_access: "none", kbAccess: false },
  "u=granted": { id: "2", username: "gus", role: "user", verified: true, kb_access: "granted", kbAccess: true },
  "u=manager": { id: "3", username: "mia", role: "manager", verified: true, kb_access: "none", kbAccess: false },
  "u=admin": { id: "4", username: "boss", role: "admin", verified: true, kb_access: "granted", kbAccess: true },
};

test("Magic import routes: only managers and administrators, same-origin JSON only, bad input is refused", async t => {
  // The knowledge base comes from the bundled file, so this test needs no database.
  t.mock.method(db, "loadKb", async () => require("../data/kb.json"));
  t.mock.method(users, "init", async () => {});
  t.mock.method(users, "current", async req => ACCOUNTS[req.headers.cookie] || null);
  await start(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (route, cookie, body, headers = {}) => fetch(base + route, { method: "POST", headers: { cookie, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  for (const route of ["/api/kb/magic/read", "/api/kb/magic/draft"]) {
    assert.equal((await call(route, undefined, { kind: "text", text: "x" })).status, 401, "no session " + route);
    for (const who of ["u=user", "u=granted"]) assert.equal((await call(route, who, { kind: "text", text: "x" })).status, 403, who + " " + route);
    assert.equal((await call(route, "u=manager", { kind: "text", text: "x" }, { origin: "http://evil.example" })).status, 403, "cross-site " + route);
    assert.equal((await call(route, "u=manager", { kind: "text", text: "x" }, { "Content-Type": "text/plain" })).status, 415, "not json " + route);
  }
  // Managers and administrators reach the handlers, which validate their input.
  for (const who of ["u=manager", "u=admin"]) {
    assert.equal((await call("/api/kb/magic/read", who, { kind: "movie" })).status, 400, who);
    assert.equal((await call("/api/kb/magic/read", who, { kind: "text", text: "short" })).status, 422, who);
    assert.equal((await call("/api/kb/magic/read", who, { kind: "url", url: "http://127.0.0.1/admin" })).status, 400, who + " internal address");
    assert.equal((await call("/api/kb/magic/read", who, { kind: "url", url: "http://169.254.169.254/latest/meta-data/" })).status, 400, who + " metadata address");
    assert.equal((await call("/api/kb/magic/draft", who, { text: " " })).status, 400, who);
  }
  const health = await (await fetch(base + "/api/health")).json();
  assert.equal(health.magic, true);
});
