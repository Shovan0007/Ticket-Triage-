const test = require("node:test");
const assert = require("node:assert/strict");
const users = require("../backend/src/users");
const { server, start } = require("../backend/server");

// The cookie value names the kind of account; no database is needed.
const ACCOUNTS = {
  "u=user": { id: "1", username: "una", role: "user", verified: true, kb_access: "none", kbAccess: false },
  "u=granted": { id: "2", username: "gus", role: "user", verified: true, kb_access: "granted", kbAccess: true },
  "u=manager": { id: "3", username: "mia", role: "manager", verified: true, kb_access: "none", kbAccess: false },
  "u=admin": { id: "4", username: "boss", role: "admin", verified: true, kb_access: "granted", kbAccess: true },
};

test("roles are enforced on the server: knowledge base view, uploads and administration", async t => {
  t.mock.method(users, "init", async () => {});
  t.mock.method(require("../backend/src/db"), "listTickets", async () => []);
  t.mock.method(users, "current", async req => ACCOUNTS[req.headers.cookie] || null);
  t.mock.method(users, "requestKbAccess", async u => ({ ...u, kb_access: "requested" }));
  t.mock.method(users, "setKbAccess", async (id, access) => ({ id, kb_access: access }));
  await start(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (method, route, cookie, body) => fetch(base + route, { method, headers: { cookie, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

  // Screenshot reading is open to every signed-in role, refuses non-images, and needs a session.
  for (const who of ["u=user", "u=manager", "u=admin"]) assert.equal((await call("POST", "/api/ocr", who, { data: "bm90IGFuIGltYWdl" })).status, 400, "ocr as " + who);
  assert.equal((await call("POST", "/api/ocr", undefined, { data: "x" })).status, 401);
  // Voice tickets follow the same rules: any signed-in role, a session is needed, and no audio is a 400.
  for (const who of ["u=user", "u=manager", "u=admin"]) assert.equal((await call("POST", "/api/voice", who, { data: "" })).status, 400, "voice as " + who);
  assert.equal((await call("POST", "/api/voice", undefined, { data: "x" })).status, 401);

  // The ticket history is for administrators only; saving a ticket is still open to everyone.
  for (const [who, status] of [["u=user", 403], ["u=manager", 403], ["u=granted", 403], ["u=admin", 200]])
    assert.equal((await call("GET", "/api/tickets", who)).status, status, "history as " + who);

  // Viewing the data files: only with a grant (administrators always).
  for (const [who, status] of [["u=user", 403], ["u=manager", 403], ["u=granted", 200], ["u=admin", 200]])
    assert.equal((await call("GET", "/api/kb/files", who)).status, status, "kb/files as " + who);

  // Uploading: managers and administrators only. A user is refused before anything is read.
  for (const route of ["/api/kb/draft", "/api/kb/extract", "/api/kb/pdf"]) {
    assert.equal((await call("POST", route, "u=user", {})).status, 403, route + " as user");
    assert.equal((await call("POST", route, "u=granted", {})).status, 403, route + " as a user with kb access");
    assert.notEqual((await call("POST", route, "u=manager", {})).status, 403, route + " as manager");
  }
  // Approving, rejecting and the queue stay with administrators, even for a manager.
  assert.equal((await call("POST", "/api/kb/review", "u=manager", { action: "queue" })).status, 403);
  assert.equal((await call("POST", "/api/kb/review", "u=manager", { action: "approve", ids: [] })).status, 403);
  assert.equal((await call("POST", "/api/kb/review", "u=user", { action: "request", ids: [] })).status, 403);

  // Anyone verified can ask for access; only an administrator can grant, deny or revoke it, or change roles.
  const asked = await call("POST", "/api/auth/kb-request", "u=user");
  assert.equal(asked.status, 200);
  assert.equal((await asked.json()).user.kb_access, "requested");
  for (const who of ["u=user", "u=manager", "u=granted"]) {
    assert.equal((await call("POST", "/api/admin/users/1/kb-access", who, { access: "granted" })).status, 403, "grant as " + who);
    assert.equal((await call("POST", "/api/admin/users/1/role", who, { role: "admin" })).status, 403, "role as " + who);
    assert.equal((await call("POST", "/api/admin/users/create", who, { username: "abc", password: "longenough", role: "admin" })).status, 403, "create as " + who);
  }
  const granted = await call("POST", "/api/admin/users/1/kb-access", "u=admin", { access: "granted" });
  assert.equal(granted.status, 200);
  assert.equal((await granted.json()).user.kb_access, "granted");
  assert.equal((await call("POST", "/api/admin/users/1/kb-access", "u=admin", { access: "none" })).status, 200, "an administrator can revoke");
});
