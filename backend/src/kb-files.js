// Data files behind the knowledge base, for the Knowledge base tab: the source CSVs in data/raw
// and the uploads recorded in data/imported/cases.jsonl. Deleting moves files to data/trash
// (recoverable) and removes their cases from Postgres and the search index.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const db = require("./db");
const rag = require("./pipeline");
const store = require("./kb-store");

const ROOT = path.join(__dirname, "../..");
const RAW = path.join(ROOT, "data", "raw");
const TRASH = path.join(ROOT, "data", "trash");
const fail = (status, message) => Object.assign(new Error(message), { status });
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");

const rawFiles = () => fs.existsSync(RAW) ? fs.readdirSync(RAW).filter(f => /^Issue_\d+.*\.csv$/i.test(f)).sort() : [];
// Uploads are grouped by the file they came from; earlier imports without a file name by import time.
const groupKey = r => r.file ? "file:" + r.file : "batch:" + String(r.imported_at || "").slice(0, 16);
const groupLabel = r => r.file || "Upload of " + String(r.imported_at || "unknown date").slice(0, 16).replace("T", " ");

function list() {
  const kb = rag.kb(), live = new Set(kb.cases.map(c => c.id));
  const source = rawFiles().map(file => {
    const cat = file.match(/^Issue_(\d+)/i)[1].padStart(2, "0");
    return { kind: "source", key: file, label: file, area: kb.categories[cat] || cat,
      cases: kb.cases.filter(c => !c.imported && c.cat === cat).length };
  });
  const groups = new Map();
  for (const r of store.read().cases) {
    if (!live.has(r.id)) continue;
    const k = groupKey(r);
    if (!groups.has(k)) groups.set(k, { kind: "imported", key: k, label: groupLabel(r), areas: new Set(), cases: 0, at: r.imported_at });
    const g = groups.get(k); g.cases++; g.areas.add(kb.categories[kb.cases.find(c => c.id === r.id)?.cat] || r.area || r.cat);
  }
  const imported = [...groups.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .map(g => ({ kind: g.kind, key: g.key, label: g.label, cases: g.cases, area: [...g.areas].join(", ") }));
  return { source, imported };
}

// Imported areas (codes that the source CSVs do not define) are removed once they have no cases.
async function dropEmptyAreas() {
  const kbJson = path.join(ROOT, "data", "kb.json");
  const sourceAreas = fs.existsSync(kbJson) ? Object.keys(JSON.parse(fs.readFileSync(kbJson, "utf8")).categories || {}) : [];
  await db.query("DELETE FROM kb_categories WHERE code <> '00' AND NOT (code = ANY($1)) AND NOT EXISTS (SELECT 1 FROM kb_cases WHERE category = kb_categories.code)", [sourceAreas]);
}

async function removeSource(file) {
  if (!rawFiles().includes(file)) throw fail(404, "No such source file.");   // only names from the listing
  fs.mkdirSync(TRASH, { recursive: true });
  const moved = path.join(TRASH, stamp() + "-" + file);
  fs.renameSync(path.join(RAW, file), moved);
  try {
    execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-kb.js")], { cwd: ROOT, stdio: "pipe" });
  } catch (e) {
    fs.renameSync(moved, path.join(RAW, file));   // put it back; kb.json was not rewritten
    throw fail(500, "Could not rebuild the knowledge base without " + file + ": " + String(e.stderr || e.message).trim());
  }
  const keep = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "kb.json"), "utf8")).cases.map(c => c.id);
  const r = await db.query("DELETE FROM kb_cases WHERE NOT imported AND NOT (id = ANY($1)) RETURNING id", [keep]);
  await dropEmptyAreas();   // the file's area goes too, unless imported cases still use it
  await rag.loadIndex();
  return { removed: r.rowCount, file, trash: path.relative(ROOT, moved) };
}

async function removeImported(key) {
  const saved = store.read().cases.filter(r => groupKey(r) === key);
  if (!saved.length) throw fail(404, "No such upload.");
  const ids = new Set(saved.map(r => r.id));
  const r = await db.query("DELETE FROM kb_cases WHERE imported AND id = ANY($1) RETURNING id", [[...ids]]);
  await dropEmptyAreas();
  // Keep a copy of the removed records, then rewrite the data file without them.
  fs.mkdirSync(TRASH, { recursive: true });
  const lines = fs.readFileSync(store.file(), "utf8").split(/\r?\n/).filter(l => l.trim());
  const removed = [], kept = [];
  for (const line of lines) {
    let id; try { id = JSON.parse(line).id; } catch { /* keep unreadable lines */ }
    (ids.has(id) ? removed : kept).push(line);
  }
  const trash = path.join(TRASH, stamp() + "-imported.jsonl");
  fs.writeFileSync(trash, removed.join("\n") + "\n", "utf8");
  fs.writeFileSync(store.file(), kept.length ? kept.join("\n") + "\n" : "", "utf8");
  await rag.loadIndex();
  return { removed: r.rowCount, label: groupLabel(saved[0]), trash: path.relative(ROOT, trash) };
}

async function remove({ kind, key } = {}) {
  if (typeof key !== "string" || !key) throw fail(400, "Choose a file to delete.");
  if (kind === "source") return removeSource(key);
  if (kind === "imported") return removeImported(key);
  throw fail(400, "Unknown file type.");
}

module.exports = { list, remove };
