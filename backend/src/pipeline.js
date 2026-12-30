// Hybrid retrieval: BM25 keyword search (in memory, with the SAP synonym map) + pgvector
// semantic search (local embeddings), run for the ticket and each LLM rewrite, merged with
// reciprocal-rank fusion. Triage (area, priority, queue, retrieval confidence) still comes
// from the BM25 engine, so the decision rules are unchanged.
const E = require("./engine");
const { applyEvidence, selectCases } = require("../../ai/gate-3");
const gate1 = require("../../ai/gate-1");
const gate1Feedback = require("./gate1-feedback");
const db = require("./db");
const { embed, modelName } = require("./embed");

let KB = null, IDX = null, BY_ID = new Map();

async function loadIndex() {
  KB = await db.loadKb();
  IDX = E.build(KB);
  BY_ID = new Map(KB.cases.map(c => [c.id, c]));
  return KB;
}
const kb = () => KB;
const getCase = id => BY_ID.get(id);
// Keyword neighbours and Gate 2 triage for an arbitrary text (used by the knowledge verification gate).
const search = (text, k = 6) => KB?.cases.length ? E.search(IDX, text, k).top.filter(r => r.score > 0) : [];
const triage = text => KB?.cases.length ? E.triage(IDX, text) : null;
async function screen(ticket, confirmed = false) {
  const prediction = await gate1.classify(ticket);
  gate1Feedback.observe(ticket, prediction, confirmed);   // live pass-rate monitor and "Proceed anyway" overrides
  const block = gate1.blockFor(prediction, confirmed);
  if (block) return {gate1:prediction, block, decision:block.kind==="unclear" ? "clarify" : block.canContinue ? "confirm" : block.kind === "nonsense" ? "rejected" : "blocked", confidence:0,
    category:null, priority:null, best:null, matches:[]};
  const r = {...E.triage(IDX, ticket), gate1:prediction};
  if (r.decision === "escalate") {
    return {...r, block:{kind:"weak", reason:"Insufficient evidence in the original ticket. Provide the SAP screen, action and exact error."}};
  }
  return r;
}

// use: "hybrid" (default), "keyword" (BM25 only) or "vector" (pgvector only): the last two are for evaluation
async function retrieve(ticket, rewrites = [], k = 6, use = "hybrid", confirmed = false) {
  const r = await screen(ticket, confirmed);
  if (r.block && (r.block.kind !== "weak" || use === "hybrid")) return {triage:r, context:[], info:{skipped:true}};
  const queries = [...new Set([ticket, ...rewrites].map(q => String(q || "").trim()).filter(Boolean))].slice(0, 3);

  const bm25 = use === "vector" ? [] : queries.map(q => E.search(IDX, q, 8).top);
  let vec = [], vectorError = null;
  if (use !== "keyword") try {
    const vecs = await embed(queries, { isQuery: true });
    for (const v of vecs) {
      const hits = await db.vectorSearch(v, 8);
      vec.push(hits.filter(h => BY_ID.has(h.id)).map(h => ({ case: BY_ID.get(h.id), score: h.similarity, hits: [] })));
    }
  } catch (e) { vectorError = e.message; vec = []; }

  const fused = E.fuse([...bm25, ...vec], k);
  // Record, for each fused case, how each retriever ranked it
  const context = fused.map(f => {
    const bmRank = Math.min(...bm25.map(l => { const i = l.findIndex(x => x.case.id === f.case.id); return i < 0 ? Infinity : i + 1; }));
    const sim = Math.max(...vec.map(l => (l.find(x => x.case.id === f.case.id) || { score: -1 }).score), -1);
    return { case: f.case, rrf: f.rrf, hits: f.hits, bm25Rank: Number.isFinite(bmRank) ? bmRank : null, similarity: sim >= 0 ? Math.round(sim * 1000) / 1000 : null };
  });
  applyEvidence(ticket, context, r);
  const topVec = vec[0] && vec[0][0];
  return {
    triage: r,
    context,
    info: {
      queries: queries.length, use, model: modelName(), vector: use !== "keyword" && !vectorError, vectorError,
      agree: !!topVec && topVec.case.id === r.best.case.id,
      topSimilarity: topVec ? Math.round(topVec.score * 1000) / 1000 : null,
    },
  };
}

module.exports = { loadIndex, retrieve, kb, getCase, search, triage, screen, selectCases, close: gate1.close };
