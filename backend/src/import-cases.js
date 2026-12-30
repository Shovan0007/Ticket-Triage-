const { createHash } = require("node:crypto");
const db = require("./db");
const rag = require("./pipeline");
const store = require("./kb-store");
const verification = require("../../ai/gate-4");
const { caseText, embed, modelName } = require("./embed");
const { normalize, resolveAreas, maxRows } = require("./case-sheet");
const fail = (status, message) => Object.assign(new Error(message), { status });
let importing = false;

function generatedId(c) {
  const text = JSON.stringify([c.subject, c.symptoms, c.fix].map(x => x.toLowerCase().replace(/\s+/g, " ")));
  return "XL-" + createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// Every path into the knowledge base goes through here, and so through the Gate 4 final check.
// approved: an administrator authorized these rows. origin/provenance are recorded in data/imported.
async function importCases(rows, { approved = false, origin = "direct", provenance = [] } = {}) {
  if (!Array.isArray(rows) || !rows.length || rows.length > maxRows)
    throw fail(400, "Import between 1 and " + maxRows + " cases at a time.");
  if (importing) throw fail(409, "Another import is in progress. Please retry when it finishes.");
  importing = true;
  try {
    const pending = new Map(), meta = new Map();
    const kb = rag.kb();
    // New issue areas named in these rows (or implied by an unknown SF-NN ID prefix) are created with the cases.
    const { categories, added } = resolveAreas(rows, kb.categories);
    for (const [i, row] of rows.entries()) {
      let c;
      try { c = normalize(row, categories); }
      catch (e) { throw fail(400, "Case " + (i + 1) + ": " + e.message); }
      c.id ||= generatedId(c);
      if (!rag.getCase(c.id) && !pending.has(c.id)) { pending.set(c.id, c); meta.set(c.id, provenance[i]); }
    }
    const cases = [...pending.values()];
    if (!cases.length) return { imported: 0, skipped: rows.length, total: kb.cases.length };
    const model = modelName();
    if ((await db.embeddingInfo()).some(r => r.embed_model !== model))
      throw fail(409, "Embedding model changed. Run npm run db:load and restart the server first.");
    const vectors = await embed(cases.map(caseText));
    await verification.admit(cases, vectors, { approved });
    const used = Object.fromEntries(Object.entries(added).filter(([code]) => cases.some(c => c.cat === code)));
    const ids = await db.insertUploaded(cases, vectors, model, used);
    await rag.loadIndex();
    const result = { imported: ids.length, skipped: rows.length - ids.length, total: rag.kb().cases.length, ids, newAreas: used };
    try {
      store.append(cases.filter(c => ids.includes(c.id)).map(c => store.record(c, { area: categories[c.cat], origin, approved, ...(meta.get(c.id) || {}) })));
      result.saved = ids.length;
    } catch (e) {
      // The cases are in Postgres; report that the data-folder copy is missing rather than failing the import.
      console.error("[kb-store]", e.message);
      result.warning = "Imported, but could not write data/imported/cases.jsonl: " + e.message;
    }
    return result;
  } finally {
    importing = false;
  }
}

module.exports = { importCases, generatedId };
