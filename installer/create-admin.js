// Create or deliberately reset the administrator. Passwords are never accepted as CLI arguments.
// Installer calls this with the password on stdin; an operator may invoke it from a terminal.
const fs = require("node:fs");
const { validateAdminPassword, selectAdminPassword } = require("./admin-password");

async function main() {
  if (process.argv.length > 2) throw new Error("Run node installer/create-admin.js without arguments; enter the password at the prompt.");
  const password = process.stdin.isTTY
    ? await selectAdminPassword({ interactive: true })
    : validateAdminPassword(fs.readFileSync(0, "utf8"));
  require("../backend/src/env");
  const db = require("../backend/src/db");
  const users = require("../backend/src/users");
  const username = "admin";
  try {
    await users.init();
    const hash = await users.hashPassword(password);
    const r = await db.query(
      `INSERT INTO users (username, password_hash, role, verified) VALUES ($1, $2, 'admin', true)
       ON CONFLICT DO NOTHING RETURNING username`, [username, hash]);
    if (r.rowCount) return console.log(`Administrator "${username}" created.`);
    await db.query("UPDATE users SET password_hash = $2, role = 'admin', verified = true WHERE lower(username) = lower($1)", [username, hash]);
    console.log(`Administrator "${username}" password reset.`);
  } finally { await db.close(); }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
