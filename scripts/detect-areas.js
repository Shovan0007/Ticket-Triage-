#!/usr/bin/env node
// Find imported cases that were filed under 00 General support but belong to a new issue area,
// create the area and move them, in Postgres and in data/imported/cases.jsonl.
// A group is the cases sharing an SF-NN ID prefix that no existing area uses; the area name is the
// most common module in the group ("Employee Central / Position Management" -> "Position Management").
// Usage: node scripts/detect-areas.js [--dry-run]     then restart the server.
require("../backend/src/env");
const fs = require("fs");
const db = require("../backend/src/db");
const store = require("../backend/src/kb-store");
const { moduleName } = require("../backend/src/case-sheet");

async function detectAreas({ dryRun = false, log = console.log } = {}) {
  const areas = new Map((await db.query("SELECT code, name FROM kb_categories")).rows.map(r => [r.code, r.name]));
  const rows = (await db.query("SELECT id, module FROM kb_cases WHERE imported AND category = '00' ORDER BY id")).rows;
  const groups = new Map();
  for (const r of rows) {
    const prefix = r.id.match(/^SF-(\d\d)-/i)?.[1];
    if (!prefix || areas.has(prefix)) continue;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(r);
  }
  const moved = [];
  for (const [code, cases] of groups) {
    const votes = new Map();
    for (const c of cases) { const m = moduleName(c.module); if (m) votes.set(m, (votes.get(m) || 0) + 1); }
    const name = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || "Issue area " + code;
    const ids = cases.map(c => c.id);
    log(`${dryRun ? "Would create" : "Creating"} issue area ${code} "${name}" for ${ids.length} case(s): ${ids[0]} … ${ids.at(-1)}`);
    if (!dryRun) moved.push({ code, name, ids: await db.setImportedArea(code, name, ids) });
  }
  if (!groups.size) log("No imported General support cases with a new SF-NN prefix were found.");
  const left = rows.filter(r => !moved.some(m => m.ids.includes(r.id)) && ![...groups.values()].flat().includes(r)).length;
  if (left) log(`${left} imported case(s) remain in General support (no SF-NN prefix to group them by).`);

  // Keep the data folder in step: same cases, new area code and name.
  if (!dryRun && moved.length && fs.existsSync(store.file())) {
    const update = new Map(moved.flatMap(m => m.ids.map(id => [id, m])));
    fs.copyFileSync(store.file(), store.file() + ".bak");
    const lines = fs.readFileSync(store.file(), "utf8").split(/\r?\n/).filter(l => l.trim()).map(line => {
      try {
        const r = JSON.parse(line), m = update.get(r.id);
        return m ? JSON.stringify({ ...r, cat: m.code, area: m.name }) : line;
      } catch { return line; }
    });
    fs.writeFileSync(store.file(), lines.join("\n") + "\n", "utf8");
    log(`Updated ${store.file()} (backup: cases.jsonl.bak)`);
  }
  return moved;
}

if (require.main === module) {
  detectAreas({ dryRun: process.argv.includes("--dry-run") })
    .then(() => db.close()).catch(e => { console.error(e.message); db.close(); process.exit(1); });
}
module.exports = { detectAreas };
