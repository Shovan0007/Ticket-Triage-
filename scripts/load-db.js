#!/usr/bin/env node
// Load data/kb.json into Postgres and embed the cases with the local model.
// Usage: npm run db:load        (after `npm run build:kb`; safe to re-run)
// Only new or changed cases, or cases embedded with a different model, are re-embedded.
const fs = require("fs");
const path = require("path");
require("../backend/src/env");
const db = require("../backend/src/db");
const { embed, modelName, caseText } = require("../backend/src/embed");
const store = require("../backend/src/kb-store");

async function loadDb({ kbPath = path.join(__dirname, "..", "data", "kb.json"), log = console.log } = {}) {
  if (!fs.existsSync(kbPath)) throw new Error("data/kb.json missing: run `npm run build:kb` first");
  const kb = JSON.parse(fs.readFileSync(kbPath, "utf8"));
  const model = modelName();

  log(`Embedding model: ${model}${model.includes("hash") ? "" : " (downloads once on first run)"}`);
  const dim = (await embed(["dimension probe"]))[0].length;

  // Schema, with the vector column sized for this model
  await db.query(fs.readFileSync(path.join(__dirname, "..", "backend", "database", "schema.sql"), "utf8").replace(/:dim/g, String(dim)));
  const cur = await db.query("SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'kb_cases'::regclass AND attname = 'embedding'");
  if (cur.rows[0] && cur.rows[0].dim !== dim) {
    log(`Embedding size changed (${cur.rows[0].dim} -> ${dim}): resetting the vector column`);
    await db.query("DROP INDEX IF EXISTS kb_cases_embedding_hnsw");
    await db.query(`ALTER TABLE kb_cases ALTER COLUMN embedding TYPE vector(${dim}) USING NULL`);
    await db.query("UPDATE kb_cases SET embed_model = NULL");
    await db.query("CREATE INDEX kb_cases_embedding_hnsw ON kb_cases USING hnsw (embedding vector_cosine_ops)");
  }

  // What is already stored, to find cases that need (re-)embedding
  const before = new Map((await db.query("SELECT id, subject, symptoms, cause, imported, embed_model, embedding IS NOT NULL AS has FROM kb_cases")).rows.map(r => [r.id, r]));

  const uploaded = [...before.values()].filter(c => c.imported);
  const conflict = kb.cases.find(c => before.get(c.id)?.imported);
  if (conflict) throw new Error("CSV conflicts with uploaded case " + conflict.id + ". Use a different case ID.");
  for (const [code, name] of Object.entries(kb.categories)) {
    await db.query("INSERT INTO kb_categories (code, name) VALUES ($1,$2) ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name", [code, name]);
  }
  for (const c of kb.cases) {
    await db.query(
      `INSERT INTO kb_cases (id, kba, category, module, subject, symptoms, cause, fix, url, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
       ON CONFLICT (id) DO UPDATE SET kba=EXCLUDED.kba, category=EXCLUDED.category, module=EXCLUDED.module, subject=EXCLUDED.subject,
         symptoms=EXCLUDED.symptoms, cause=EXCLUDED.cause, fix=EXCLUDED.fix, url=EXCLUDED.url, updated_at=now()`,
      [c.id, c.kba, c.cat, c.module, c.subject, c.symptoms, c.cause, c.fix, c.url]);
  }
  const ids = kb.cases.map(c => c.id);
  const removed = await db.query("DELETE FROM kb_cases WHERE NOT imported AND NOT (id = ANY($1)) RETURNING id", [ids]);

  // Verified imports kept in data/imported: restore the ones this database is missing,
  // and copy imports that exist only in the database into the file.
  const saved = store.read();
  if (saved.bad) log(`! ${saved.bad} malformed line(s) skipped in ${path.relative(process.cwd(), store.file())}`);
  const csvIds = new Set(ids), savedIds = new Set(saved.cases.map(c => c.id));
  const clash = saved.cases.filter(c => csvIds.has(c.id));
  if (clash.length) log(`! Skipped saved imports that reuse CSV case IDs: ${clash.map(c => c.id).join(", ")}`);
  // Issue areas added by imports (codes beyond the CSV areas) come back from the area name stored with each case.
  const dbAreas = new Map((await db.query("SELECT code, name FROM kb_categories")).rows.map(r => [r.code, r.name]));
  for (const c of saved.cases) {
    if (c.cat !== "00" && !dbAreas.has(c.cat) && typeof c.area === "string" && c.area.trim()) {
      await db.query("INSERT INTO kb_categories (code, name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [c.cat, c.area.trim()]);
      dbAreas.set(c.cat, c.area.trim());
    }
  }
  const restore = saved.cases.filter(c => !csvIds.has(c.id) && !before.has(c.id))
    .map(c => ({ ...c, cat: dbAreas.has(c.cat) ? c.cat : "00" }));
  if (restore.some(c => c.cat === "00")) await db.query("INSERT INTO kb_categories (code, name) VALUES ('00','General support') ON CONFLICT DO NOTHING");
  for (const c of restore) {
    await db.query(
      `INSERT INTO kb_cases (id, kba, category, module, subject, symptoms, cause, fix, url, imported, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true, now())`,
      [c.id, c.kba, c.cat, c.module, c.subject, c.symptoms, c.cause, c.fix, c.url]);
  }
  const unsaved = uploaded.filter(c => !savedIds.has(c.id)).map(c => c.id);
  if (unsaved.length) {
    const rows = (await db.query("SELECT id, kba, category AS cat, module, subject, symptoms, cause, fix, url FROM kb_cases WHERE id = ANY($1) ORDER BY id", [unsaved])).rows;
    store.append(rows.map(r => store.record(r, { area: dbAreas.get(r.cat) || "", origin: "database backfill" })));
  }

  const allCases = kb.cases.concat(uploaded, restore);
  const todo = allCases.filter(c => {
    const b = before.get(c.id);
    return !b || !b.has || b.embed_model !== model || b.subject !== c.subject || b.symptoms !== c.symptoms || b.cause !== c.cause;
  });
  const t0 = Date.now();
  for (let i = 0; i < todo.length; i += 64) {
    const batch = todo.slice(i, i + 64);
    const vecs = await embed(batch.map(caseText));
    for (let j = 0; j < batch.length; j++) {
      await db.query("UPDATE kb_cases SET embedding = $2::vector, embed_model = $3 WHERE id = $1", [batch[j].id, db.toVector(vecs[j]), model]);
    }
    log(`  embedded ${Math.min(i + 64, todo.length)}/${todo.length}`);
  }
  const summary = { cases: allCases.length, embedded: todo.length, removed: removed.rowCount, restored: restore.length, backfilled: unsaved.length, dim, model, seconds: Math.round((Date.now() - t0) / 100) / 10 };
  log(`${summary.cases} cases in Postgres · ${summary.embedded} embedded (${summary.seconds}s) · ${summary.removed} removed · ` +
    `${summary.restored} restored from data/imported · ${summary.backfilled} saved to data/imported · ${dim}-dim vectors`);
  return summary;
}

if (require.main === module) {
  loadDb().then(() => db.close()).catch(e => { console.error(e.message); db.close(); process.exit(1); });
}
module.exports = { loadDb };
