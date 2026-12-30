// Create (or reset) the default administrator: username "admin", password "root".
// Used by the installer; needs the database running.  node installer/create-admin.js [username] [password]
require("../backend/src/env");
const db = require("../backend/src/db");
const users = require("../backend/src/users");

const [username = "admin", password = "root"] = process.argv.slice(2);

(async () => {
  await users.init();
  const hash = await users.hashPassword(password);
  const r = await db.query(
    `INSERT INTO users (username, password_hash, role, verified) VALUES ($1, $2, 'admin', true)
     ON CONFLICT DO NOTHING RETURNING username`, [username, hash]);
  if (r.rowCount) return console.log(`Administrator "${username}" created.`);
  await db.query("UPDATE users SET password_hash = $2, role = 'admin', verified = true WHERE lower(username) = lower($1)", [username, hash]);
  console.log(`Administrator "${username}" already existed: password reset and admin rights confirmed.`);
})().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.close());
