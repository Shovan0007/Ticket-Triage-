const test = require("node:test");
const assert = require("node:assert/strict");
process.env.SESSION_SECRET = "test-secret-" + require("node:crypto").randomUUID();
const users = require("../backend/src/users");
const db = require("../backend/src/db");

test("passwords are salted scrypt hashes and verify only with the right password", async () => {
  const a = await users.hashPassword("correct horse"), b = await users.hashPassword("correct horse");
  assert.match(a, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.notEqual(a, b, "a fresh salt per hash");
  assert.ok(!a.includes("correct horse"));
  assert.equal(await users.checkPassword("correct horse", a), true);
  assert.equal(await users.checkPassword("wrong horse", a), false);
  assert.equal(await users.checkPassword("x", "garbage"), false);
});

test("session tokens are signed, expire and reject tampering", () => {
  const t = users.issue(42, 1000);
  assert.equal(users.readToken(t, 2000).uid, "42");
  assert.equal(users.readToken(t, 1000 + 8 * 864e5), null, "expired after 7 days");
  const [data, mac] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ uid: "1", exp: 9e15 })).toString("base64url");
  assert.equal(users.readToken(forged + "." + mac, 2000), null);
  assert.equal(users.readToken(data + ".x" + mac.slice(1), 2000), null);
  assert.equal(users.readToken("", 2000), null);
  assert.match(users.sessionCookie(t), /HttpOnly; SameSite=Lax/);
});

test("sign-up validates input, stores only the hash and maps duplicate names to 409", async t => {
  assert.throws(() => users.validate("ab", "longenough"), { status: 400 });
  assert.throws(() => users.validate("bad name", "longenough"), { status: 400 });
  assert.throws(() => users.validate("alice", "short"), { status: 400 });
  const q = t.mock.method(db, "query", async (sql, params) => ({ rows: [{ id: "1", username: params[0], role: params[2], verified: params[3], created_at: new Date() }] }));
  const u = await users.signup({ username: " alice ", password: "longenough", role: "admin", verified: true });
  assert.deepEqual([u.username, u.role, u.verified], ["alice", "user", false], "role and verified in the request are ignored");
  assert.ok(!("password_hash" in u));
  const [, params] = q.mock.calls[0].arguments;
  assert.deepEqual(params.slice(2), ["user", false], "sign-ups are always unverified ordinary users");
  assert.notEqual(params[1], "longenough");
  assert.ok(await users.checkPassword("longenough", params[1]));
  q.mock.mockImplementation(async () => { throw Object.assign(new Error("dup"), { code: "23505" }); });
  await assert.rejects(users.signup({ username: "Alice", password: "longenough" }), { status: 409 });
});

test("login checks the password, throttles repeated failures and admin routes need an admin", async t => {
  const hash = await users.hashPassword("longenough");
  const row = { id: "7", username: "bob", role: "user", verified: false, created_at: new Date(), password_hash: hash };
  t.mock.method(db, "query", async sql => ({ rows: /FROM users WHERE (lower|id)/.test(sql) ? [row] : [] }));
  const u = await users.login({ username: "BOB", password: "longenough" }, "ip1");
  assert.equal(u.id, "7");
  assert.ok(!("password_hash" in u));
  for (let i = 0; i < 10; i++) await assert.rejects(users.login({ username: "bob", password: "nope-nope" }, "ip2"), { status: 401 });
  await assert.rejects(users.login({ username: "bob", password: "longenough" }, "ip2"), { status: 429 });
  const req = cookie => ({ headers: { cookie } });
  await assert.rejects(users.requireAdmin(req("")), { status: 401 });
  await assert.rejects(users.requireAdmin(req("sd_session=" + users.issue(7))), { status: 403 });
  row.role = "admin";
  assert.equal((await users.requireAdmin(req("other=1; sd_session=" + users.issue(7)))).username, "bob");
  await assert.rejects(users.setVerified("7", "yes"), { status: 400 });
});

test("deleting users: never yourself or the last administrator", async t => {
  const admin = { id: "1", role: "admin" };
  await assert.rejects(users.remove("1", admin), { status: 409 });
  await assert.rejects(users.remove("abc", admin), { status: 400 });
  const q = t.mock.method(db, "query", async sql => /^\s*DELETE/.test(sql)
    ? { rows: [{ id: "5", username: "carol", role: "user", verified: true, created_at: new Date() }] } : { rows: [] });
  assert.equal((await users.remove("5", admin)).username, "carol");
  assert.match(q.mock.calls[0].arguments[0], /count\(\*\) FROM users WHERE role = 'admin'\) > 1/);
  q.mock.mockImplementation(async sql => ({ rows: /^\s*DELETE/.test(sql) ? [] : [{ "?column?": 1 }] }));
  await assert.rejects(users.remove("2", admin), { status: 409, message: /last administrator/ });
  q.mock.mockImplementation(async () => ({ rows: [] }));
  await assert.rejects(users.remove("9", admin), { status: 404 });
  const created = t.mock.method(db, "query", async (sql, p) => ({ rows: [{ id: "3", username: p[0], role: p[2], verified: p[3], created_at: new Date() }] }));
  const root = await users.create("admin", "root", { admin: true, verified: true });
  assert.deepEqual([root.role, root.verified], ["admin", true]);
  assert.ok(await users.checkPassword("root", created.mock.calls[0].arguments[1][1]));
});

test("roles: sign-up may ask for manager, never admin; role changes and kb access are guarded", async t => {
  const q = t.mock.method(db, "query", async (sql, p) => ({ rows: [{ id: "1", username: p?.[0], role: p?.[2], verified: p?.[3], kb_access: "none", created_at: new Date() }] }));
  assert.equal((await users.signup({ username: "mia", password: "longenough", role: "manager" })).role, "manager");
  assert.equal((await users.signup({ username: "ann", password: "longenough", role: "admin" })).role, "user");
  const made = await users.createByAdmin({ username: "root2", password: "longenough", role: "admin" });
  assert.deepEqual([made.role, made.verified], ["admin", true]);
  await assert.rejects(users.createByAdmin({ username: "x1y2", password: "longenough", role: "boss" }), { status: 400 });
  // Nobody can change their own role, and the last administrator cannot be demoted.
  await assert.rejects(users.setRole("4", "user", { id: "4" }), { status: 409 });
  await assert.rejects(users.setRole("4", "owner", { id: "1" }), { status: 400 });
  q.mock.mockImplementation(async sql => ({ rows: /^\s*UPDATE/.test(sql) ? [] : [{ "?column?": 1 }] }));
  await assert.rejects(users.setRole("5", "user", { id: "1" }), { status: 409, message: /last administrator/ });
  // Access: administrators always have it; others only once granted, and a request never grants it.
  assert.equal(users.hasKbAccess({ role: "admin" }), true);
  assert.equal(users.hasKbAccess({ role: "manager", kb_access: "requested" }), false);
  assert.equal(users.hasKbAccess({ role: "user", kb_access: "granted" }), true);
  await assert.rejects(users.setKbAccess("5", "requested"), { status: 400 });
  assert.equal(users.can.upload({ role: "user" }), false);
  assert.equal(users.can.upload({ role: "manager" }), true);
  assert.equal(users.can.kb({ role: "manager", kb_access: "none" }), false);
});
