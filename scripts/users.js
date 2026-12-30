// Manage accounts from the command line (the app's /admin page verifies, unverifies and deletes).
//   node scripts/users.js list
//   node scripts/users.js create <username> <password> [--admin|--manager] [--verified]
//   node scripts/users.js admin <username>     make an account an administrator
//   node scripts/users.js manager <username>   make an account a manager (uploads need admin approval)
//   node scripts/users.js user <username>      make an account a normal user
//   node scripts/users.js access <username> grant|revoke   knowledge base access for a user or manager
//   node scripts/users.js delete <username>
//   node scripts/users.js password <username> <password>   set a new password
require("../backend/src/env");
const db = require("../backend/src/db");
const users = require("../backend/src/users");

async function main([command, name, ...rest]) {
  await users.init();
  if (command === "create") {
    const password = rest.find(a => !a.startsWith("--"));
    if (!name || !password) { console.error("Usage: node scripts/users.js create <username> <password> [--admin|--manager] [--verified]"); process.exitCode = 2; return; }
    const u = await users.create(name, password, { role: rest.includes("--admin") ? "admin" : rest.includes("--manager") ? "manager" : "user", verified: rest.includes("--verified") });
    return console.log(`Created ${u.username} (${u.role}, ${u.verified ? "verified" : "unverified"}).`);
  }
  if (command === "password") {
    const password = rest[0];
    if (!name || !password || password.length > 200) { console.error("Usage: node scripts/users.js password <username> <password>"); process.exitCode = 2; return; }
    const r = await db.query("UPDATE users SET password_hash = $2 WHERE lower(username) = lower($1) RETURNING username",
      [name, await users.hashPassword(password)]);
    if (!r.rowCount) { console.error(`No user named ${name}.`); process.exitCode = 1; return; }
    return console.log(`Password changed for ${r.rows[0].username}.`);
  }
  if (command === "list") {
    const rows = await users.list();
    if (!rows.length) return console.log("No users.");
    for (const u of rows) console.log(`${u.username.padEnd(32)} ${u.role.padEnd(8)} ${u.verified ? "verified  " : "unverified"} kb:${u.kb_access.padEnd(9)} ${new Date(u.created_at).toISOString()}`);
    return;
  }
  if (command === "access") {
    const how = rest[0];
    if (!name || !["grant", "revoke"].includes(how)) { console.error("Usage: node scripts/users.js access <username> grant|revoke"); process.exitCode = 2; return; }
    const r = await db.query("UPDATE users SET kb_access = $2 WHERE lower(username) = lower($1) AND role <> 'admin' RETURNING username",
      [name, how === "grant" ? "granted" : "none"]);
    if (!r.rowCount) { console.error(`No non-administrator named ${name}.`); process.exitCode = 1; return; }
    return console.log(`${r.rows[0].username}: knowledge base access ${how === "grant" ? "granted" : "revoked"}.`);
  }
  if (!["admin", "manager", "user", "delete"].includes(command) || !name) {
    console.error("Usage: node scripts/users.js list | admin <username> | manager <username> | user <username> | access <username> grant|revoke | delete <username>");
    process.exitCode = 2; return;
  }
  const r = command === "delete"
    ? await db.query("DELETE FROM users WHERE lower(username) = lower($1) RETURNING username", [name])
    : await db.query("UPDATE users SET role = $2 WHERE lower(username) = lower($1) RETURNING username", [name, command]);
  if (!r.rowCount) { console.error(`No user named ${name}.`); process.exitCode = 1; return; }
  console.log(command === "delete" ? `Deleted ${r.rows[0].username}.` : `${r.rows[0].username} is now ${command === "admin" ? "an administrator" : command === "manager" ? "a manager" : "a normal user"}.`);
}

main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.close());
