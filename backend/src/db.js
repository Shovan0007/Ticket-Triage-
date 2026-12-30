// PostgreSQL access (pgvector). Connection string from DATABASE_URL.
const { Pool } = require("pg");

let pool = null;
function getPool() {
  if (!process.env.DATABASE_URL) {
    const e = new Error("DATABASE_URL is not set. Start Postgres with `npm run db:up` and copy .env.example to .env");
    e.code = "db_off"; throw e;
  }
  if (!pool) pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
  return pool;
}
const query = (sql, params) => getPool().query(sql, params);
const toVector = arr => "[" + Array.from(arr, x => Number(x).toFixed(7)).join(",") + "]";
const fromRow = r => ({ id: r.id, kba: r.kba, cat: r.category, module: r.module, subject: r.subject, symptoms: r.symptoms, cause: r.cause, fix: r.fix, url: r.url,
  ...(r.imported ? { imported: true } : {}) });

async function loadKb() {
  const cats = await query("SELECT code, name FROM kb_categories ORDER BY code");
  const rows = await query("SELECT id, kba, category, module, subject, symptoms, cause, fix, url, imported FROM kb_cases ORDER BY id");
  return { categories: Object.fromEntries(cats.rows.map(r => [r.code, r.name])), cases: rows.rows.map(fromRow) };
}

async function casesByIds(ids) {
  const r = await query("SELECT id, kba, category, module, subject, symptoms, cause, fix, url FROM kb_cases WHERE id = ANY($1)", [ids]);
  const byId = new Map(r.rows.map(x => [x.id, fromRow(x)]));
  return ids.map(id => byId.get(id)).filter(Boolean);   // keep caller's order
}

// Nearest cases by cosine distance; similarity = 1 - distance
async function vectorSearch(embedding, k = 8) {
  const r = await query(
    "SELECT id, 1 - (embedding <=> $1::vector) AS similarity FROM kb_cases WHERE embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT $2",
    [toVector(embedding), k]);
  return r.rows.map(x => ({ id: x.id, similarity: Number(x.similarity) }));
}

async function embeddingInfo() {
  const r = await query("SELECT embed_model, vector_dims(embedding) AS dim, count(*)::int AS n FROM kb_cases WHERE embedding IS NOT NULL GROUP BY 1, 2");
  return r.rows;
}

// Precompute embeddings before opening the transaction. Preserve all existing IDs.
async function insertUploaded(cases, vectors, model, areas = {}) {
  const client = await getPool().connect();
  const ids = [];
  try {
    await client.query("BEGIN");
    if (cases.some(c => c.cat === "00")) {
      await client.query("INSERT INTO kb_categories (code, name) VALUES ('00','General support') ON CONFLICT DO NOTHING");
    }
    for (const [code, name] of Object.entries(areas)) {   // new issue areas created by this import
      await client.query("INSERT INTO kb_categories (code, name) VALUES ($1,$2) ON CONFLICT DO NOTHING", [code, name]);
    }
    for (const [i, c] of cases.entries()) {
      const result = await client.query(
        `INSERT INTO kb_cases (id, kba, category, module, subject, symptoms, cause, fix, url, embedding, embed_model, imported)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::vector,$11,true)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [c.id, c.kba, c.cat, c.module, c.subject, c.symptoms, c.cause, c.fix, c.url, toVector(vectors[i]), model]);
      if (result.rowCount) ids.push(c.id);
    }
    await client.query("COMMIT");
    return ids;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// Ticket log
async function saveTicket(t) {
  const r = await query(
    `INSERT INTO tickets (text, raised_by, mode, decision, confidence, priority, case_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at`,
    [t.text, t.raisedBy, t.mode, t.decision, t.confidence, t.priority, t.caseIds]);
  return r.rows[0];
}
async function setFeedback(id, feedback) {
  const r = await query("UPDATE tickets SET feedback = $2 WHERE id = $1 RETURNING id", [id, feedback]);
  return r.rowCount > 0;
}
async function listTickets(limit = 200) {
  const r = await query("SELECT id, created_at, text, raised_by, mode, decision, confidence, priority, case_ids, feedback FROM tickets ORDER BY created_at DESC LIMIT $1", [limit]);
  return r.rows;
}

// Administrator: permanently delete tickets from the history. Returns the deleted IDs.
async function deleteTickets(ids) {
  const r = await query("DELETE FROM tickets WHERE id = ANY($1::bigint[]) RETURNING id", [ids]);
  return r.rows.map(x => Number(x.id));
}

// Move imported cases into an issue area, creating the area if needed. Source CSV cases are not touched.
async function setImportedArea(code, name, ids) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO kb_categories (code, name) VALUES ($1,$2) ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name", [code, name]);
    const r = await client.query("UPDATE kb_cases SET category = $1, updated_at = now() WHERE imported AND id = ANY($2) RETURNING id", [code, ids]);
    await client.query("COMMIT");
    return r.rows.map(x => x.id);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

const close = () => pool && pool.end();
module.exports = { query, toVector, loadKb, insertUploaded, setImportedArea, casesByIds, vectorSearch, embeddingInfo, saveTicket, setFeedback, listTickets, deleteTickets, close };
