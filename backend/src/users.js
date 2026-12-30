// User accounts: sign-up, login sessions and the admin's verify/unverify switch.
// Passwords are hashed with scrypt and a random 16-byte salt per user; the stored value is
// "scrypt$N$r$p$<salt>$<hash>" so the parameters can change later without breaking old hashes.
// Only verified users (and administrators) can use the app; server.js enforces this on every request.
// Roles: admin (everything), manager (uploads cases for admin approval) and user (resolves tickets).
// Managers and users cannot see the knowledge base until they ask for access and an administrator
// grants it (kb_access: none -> requested -> granted). The administrator can revoke it at any time.
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, scrypt, createHmac, timingSafeEqual } = require("node:crypto");
const db = require("./db");

const fail = (status, message) => Object.assign(new Error(message), { status });
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SESSION_DAYS = 7;
const COOKIE = "sd_session";
const ROLES = ["user", "manager", "admin"];
const KB_ACCESS = ["none", "requested", "granted"];
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/;

const TABLE = `
CREATE TABLE IF NOT EXISTS users (
  id            bigserial PRIMARY KEY,
  username      text NOT NULL,
  role          text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'manager', 'admin')),
  password_hash text NOT NULL,
  verified      boolean NOT NULL DEFAULT false,
  kb_access     text NOT NULL DEFAULT 'none' CHECK (kb_access IN ('none', 'requested', 'granted')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (lower(username));`;
// Databases created before roles and knowledge base access existed are upgraded in place.
const UPGRADE = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS kb_access text NOT NULL DEFAULT 'none';
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'manager', 'admin'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_kb_access_check;
ALTER TABLE users ADD CONSTRAINT users_kb_access_check CHECK (kb_access IN ('none', 'requested', 'granted'));`;
const init = async () => { await db.query(TABLE); await db.query(UPGRADE); };
const COLS = "id, username, role, verified, kb_access, created_at";

// ---- passwords
const derive = (password, salt, { N, r, p, keylen } = SCRYPT) => new Promise((resolve, reject) =>
  scrypt(password, salt, keylen, { N, r, p, maxmem: 64 * 1024 * 1024 }, (e, key) => e ? reject(e) : resolve(key)));

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), key.toString("base64")].join("$");
}
async function checkPassword(password, stored) {
  const [kind, N, r, p, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const key = await derive(password, Buffer.from(salt, "base64"), { N: +N, r: +r, p: +p, keylen: expected.length });
  return timingSafeEqual(key, expected);
}
// Unknown usernames still pay for one hash, so response time does not reveal which names exist.
let dummy;
const dummyHash = async () => dummy ||= await hashPassword(randomBytes(16).toString("hex"));

// ---- sessions: a signed cookie holding the user id and expiry. The user is reloaded on every
// request, so role and verification changes apply at once and deleted users are signed out.
function secret() {
  if (process.env.SESSION_SECRET?.trim()) return process.env.SESSION_SECRET.trim();
  const dir = path.resolve(__dirname, "../../.local");
  const file = path.join(dir, "session.key");
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
  }
  return fs.readFileSync(file, "utf8").trim();
}
const sign = data => createHmac("sha256", secret()).update(data).digest("base64url");
function issue(userId, now = Date.now()) {
  const data = Buffer.from(JSON.stringify({ uid: String(userId), exp: now + SESSION_DAYS * 864e5 })).toString("base64url");
  return data + "." + sign(data);
}
function readToken(token, now = Date.now()) {
  const [data, mac] = String(token || "").split(".");
  if (!data || !mac) return null;
  const a = Buffer.from(mac), b = Buffer.from(sign(data));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const s = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    return s.exp > now && /^\d+$/.test(s.uid) ? s : null;
  } catch { return null; }
}
const cookieOf = req => (String(req.headers.cookie || "").split(/;\s*/).find(c => c.startsWith(COOKIE + "=")) || "").slice(COOKIE.length + 1);
const sessionCookie = token => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

// ---- accounts
// kbAccess is what the app checks: administrators always have it; others need an administrator's grant.
const hasKbAccess = u => !!u && (u.role === "admin" || u.kb_access === "granted");
const publicUser = r => r && { id: String(r.id), username: r.username, role: r.role, verified: r.verified,
  kb_access: r.role === "admin" ? "granted" : (r.kb_access || "none"), kbAccess: hasKbAccess(r), created_at: r.created_at };

function validate(username, password) {
  username = typeof username === "string" ? username.trim() : "";
  if (!USERNAME.test(username)) throw fail(400, "Use a username of 3 to 32 letters, numbers, dots, dashes or underscores, starting with a letter or number.");
  if (typeof password !== "string" || password.length < 8) throw fail(400, "Use a password of at least 8 characters.");
  if (password.length > 200) throw fail(400, "Use a password of at most 200 characters.");
  return { username, password };
}

async function insert(username, password, role = "user", verified = false) {
  if (!ROLES.includes(role)) throw fail(400, "Role must be admin, manager or user.");
  const hash = await hashPassword(password);
  try {
    const r = await db.query(
      `INSERT INTO users (username, password_hash, role, verified) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
      [username, hash, role, verified]);
    return publicUser(r.rows[0]);
  } catch (e) {
    if (e.code === "23505") throw fail(409, "That username is taken.");
    throw e;
  }
}

// Sign-ups are always unverified: they get access once an administrator verifies them. A person may
// ask for the user or manager role; anything else (including admin) becomes user. Administrators are
// created by another administrator or with `npm run users -- create`.
async function signup(body) {
  const { username, password } = validate(body?.username, body?.password);
  return insert(username, password, body?.role === "manager" ? "manager" : "user");
}

// An administrator creates an account with any role. It is verified straight away.
async function createByAdmin(body) {
  const { username, password } = validate(body?.username, body?.password);
  if (!ROLES.includes(body?.role)) throw fail(400, "Choose a role: admin, manager or user.");
  return insert(username, password, body.role, body.verified !== false);
}

// For the command line: the operator picks the password, so only the username rules apply.
async function create(username, password, { admin = false, role = "", verified = false } = {}) {
  username = String(username || "").trim();
  if (!USERNAME.test(username)) throw fail(400, "Invalid username.");
  if (typeof password !== "string" || !password || password.length > 200) throw fail(400, "Give a password of 1 to 200 characters.");
  return insert(username, password, role || (admin ? "admin" : "user"), verified);
}

// Administrators cannot delete themselves or the last administrator, so the admin page stays reachable.
async function remove(id, by) {
  if (!/^\d+$/.test(String(id))) throw fail(400, "Expected a user id.");
  if (by && String(by.id) === String(id)) throw fail(409, "You cannot delete your own account.");
  const r = await db.query(
    `DELETE FROM users WHERE id = $1
       AND (role <> 'admin' OR (SELECT count(*) FROM users WHERE role = 'admin') > 1)
     RETURNING ${COLS}`, [id]);
  if (r.rows.length) return publicUser(r.rows[0]);
  const exists = await db.query("SELECT 1 FROM users WHERE id = $1", [id]);
  throw exists.rows.length ? fail(409, "You cannot delete the last administrator.") : fail(404, "No such user.");
}

// Failed logins are limited per address and username: 10 in 15 minutes.
const failures = new Map();
const WINDOW = 15 * 60e3, LIMIT = 10;
function throttled(key, now = Date.now()) {
  const f = failures.get(key);
  if (f && now - f.since > WINDOW) failures.delete(key);
  return (failures.get(key)?.count || 0) >= LIMIT;
}
function recordFailure(key, now = Date.now()) {
  const f = failures.get(key) || { count: 0, since: now };
  f.count++; failures.set(key, f);
  if (failures.size > 10000) failures.delete(failures.keys().next().value);
}

async function login(body, ip = "") {
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const key = ip + "|" + username.toLowerCase();
  if (throttled(key)) throw fail(429, "Too many failed sign-in attempts. Try again in 15 minutes.");
  const r = username && password.length <= 200
    ? await db.query("SELECT id, username, role, verified, kb_access, created_at, password_hash FROM users WHERE lower(username) = lower($1)", [username])
    : { rows: [] };
  const row = r.rows[0];
  const ok = row ? await checkPassword(password, row.password_hash) : (await checkPassword(password, await dummyHash()), false);
  if (!ok) { recordFailure(key); throw fail(401, "Wrong username or password."); }
  failures.delete(key);
  return publicUser(row);
}

async function current(req) {
  const s = readToken(cookieOf(req));
  if (!s) return null;
  const r = await db.query(`SELECT ${COLS} FROM users WHERE id = $1`, [s.uid]);
  return publicUser(r.rows[0]) || null;
}

async function requireAdmin(req) {
  const user = await module.exports.current(req);   // through the export, so tests can stand in a user
  if (!user) throw fail(401, "Sign in as an administrator.");
  if (user.role !== "admin") throw fail(403, "Only administrators can manage users.");
  return user;
}

async function list() {
  const r = await db.query(`SELECT ${COLS} FROM users ORDER BY created_at, id`);
  return r.rows.map(publicUser);
}

async function setVerified(id, verified) {
  if (!/^\d+$/.test(String(id)) || typeof verified !== "boolean") throw fail(400, "Expected a user id and verified true or false.");
  const r = await db.query(`UPDATE users SET verified = $2 WHERE id = $1 RETURNING ${COLS}`, [id, verified]);
  if (!r.rows.length) throw fail(404, "No such user.");
  return publicUser(r.rows[0]);
}

// Administrator: change someone's role. The last administrator cannot be demoted, so the console stays reachable.
async function setRole(id, role, by) {
  if (!/^\d+$/.test(String(id)) || !ROLES.includes(role)) throw fail(400, "Expected a user id and a role: admin, manager or user.");
  if (by && String(by.id) === String(id) && role !== "admin") throw fail(409, "You cannot change your own role.");
  const r = await db.query(
    `UPDATE users SET role = $2 WHERE id = $1
       AND ($2 = 'admin' OR role <> 'admin' OR (SELECT count(*) FROM users WHERE role = 'admin') > 1)
     RETURNING ${COLS}`, [id, role]);
  if (r.rows.length) return publicUser(r.rows[0]);
  const exists = await db.query("SELECT 1 FROM users WHERE id = $1", [id]);
  throw exists.rows.length ? fail(409, "You cannot demote the last administrator.") : fail(404, "No such user.");
}

// A user or manager asks for knowledge base access. Nothing changes if they already have it.
async function requestKbAccess(user) {
  if (!user) throw fail(401, "Sign in to continue.");
  if (hasKbAccess(user)) return user;
  const r = await db.query(`UPDATE users SET kb_access = 'requested' WHERE id = $1 RETURNING ${COLS}`, [user.id]);
  return publicUser(r.rows[0]);
}

// Administrator: grant a request, or turn access off ("none" denies a request or revokes a grant).
async function setKbAccess(id, access) {
  if (!/^\d+$/.test(String(id)) || !["granted", "none"].includes(access)) throw fail(400, "Expected a user id and access granted or none.");
  const r = await db.query(`UPDATE users SET kb_access = $2 WHERE id = $1 AND role <> 'admin' RETURNING ${COLS}`, [id, access]);
  if (r.rows.length) return publicUser(r.rows[0]);
  const exists = await db.query("SELECT role FROM users WHERE id = $1", [id]);
  throw exists.rows.length ? fail(409, "Administrators always have access.") : fail(404, "No such user.");
}

const can = {
  kb: u => hasKbAccess(u),
  upload: u => !!u && (u.role === "admin" || u.role === "manager"),
};
// Throws unless the signed-in user may do this; "kb" = view the knowledge base, "upload" = draft uploads.
async function requireCan(req, what) {
  const user = await module.exports.current(req);
  if (!user) throw fail(401, "Sign in to continue.");
  if (!can[what](user)) throw fail(403, what === "kb"
    ? "You do not have knowledge base access. Request it from an administrator."
    : "Only managers and administrators can upload to the knowledge base.");
  return user;
}

module.exports = { init, signup, createByAdmin, setRole, requestKbAccess, setKbAccess, requireCan, can, hasKbAccess, ROLES, KB_ACCESS, create, remove, login, current, requireAdmin, list, setVerified, issue, readToken,
  sessionCookie, clearCookie, hashPassword, checkPassword, validate, TABLE, COOKIE };
