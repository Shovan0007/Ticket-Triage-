// Durable copy of every case that passed the verification gate: data/imported/cases.jsonl.
// Postgres serves the cases; this file lets `npm run db:load` restore them on a fresh database
// and records how each case was verified. One JSON object per line, append-only.
const fs = require("node:fs");
const path = require("node:path");

const CASE = ["id", "kba", "cat", "module", "subject", "symptoms", "cause", "fix", "url"];
const file = () => process.env.KB_IMPORT_FILE || path.join(__dirname, "../..", "data", "imported", "cases.jsonl");

function append(records) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.appendFileSync(file(), records.map(r => JSON.stringify(r) + "\n").join(""), "utf8");
}

const record = (c, meta = {}) => ({ ...Object.fromEntries(CASE.map(k => [k, c[k] ?? ""])), imported_at: new Date().toISOString(), ...meta });

// Returns the stored cases, first entry per ID. Malformed lines are skipped and counted.
function read() {
  if (!fs.existsSync(file())) return { cases: [], bad: 0 };
  const seen = new Map();
  let bad = 0;
  for (const line of fs.readFileSync(file(), "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r.id !== "string" || !r.id || !r.fix || !(r.subject || r.symptoms) || !/^\d\d$/.test(r.cat)) { bad++; continue; }
      if (!seen.has(r.id)) seen.set(r.id, r);
    } catch { bad++; }
  }
  return { cases: [...seen.values()], bad };
}

module.exports = { append, read, record, file, CASE };
