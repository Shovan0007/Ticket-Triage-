// Gate 4: knowledge verification. Every case passes this gate before it enters the knowledge base.
//   inspect(): while a draft is reviewed. Qwen verifies the record against its source ticket and the most
//              similar existing cases, and may reword the subject/symptoms or fix the area when the
//              correction is grounded in the source. Deterministic checks catch near-duplicates and
//              area mismatches. The result is tied to a hash of the draft, so any later edit needs a rerun.
//   admit():   the final pre-upload gate inside importCases. All-or-nothing: if one case fails,
//              nothing is inserted.
const { createHash } = require("node:crypto");
const db = require("../../backend/src/db");
const llm = require("../../backend/src/llm");
const rag = require("../../backend/src/pipeline");
const gate1 = require("../gate-1");
const { embed, caseText } = require("../../backend/src/embed");
const { fields, normalize, resolveAreas, moduleName } = require("../../backend/src/case-sheet");

// New issue areas proposed during this server session, so drafts from one batch share an area:
// keyed by SF-NN prefix and by module name.
const pendingAreas = new Map();
const STOP = new Set(["a","an","the","in","on","of","for","to","is","are","not","no","after","before","when","with","and","or","from","does","do","cannot","can't","missing","error","issue","visible","showing","shown","working","appear","appears","appearing","loading","fails","failed","run"]);
const areaFromSubject = s => String(s || "").replace(/[^\p{L}\p{N} &/-]/gu, " ").split(/\s+/)
  .filter(w => w && !STOP.has(w.toLowerCase())).slice(0, 3).map(w => w[0].toUpperCase() + w.slice(1)).join(" ");
const nameOk = s => typeof s === "string" && s.trim().length >= 2 && s.trim().length <= 60 && /^[\p{L}\p{N}][\p{L}\p{N} &/,()'.-]*$/u.test(s.trim());

const SAME = 0.97;   // cosine similarity treated as the same case: blocked
const CLOSE = 0.92;  // very similar: needs a human to confirm it adds something new
const RELATED = 0.85; // Qwen's duplicate/conflict claims only count for neighbours at least this similar
const MAX = { subject: 500, symptoms: 2000 };

const sensitive = /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{3}-\d{2}-\d{4}\b|\b(?:password|api[_ -]?key|access[_ -]?token|secret)\s*[:=]\s*\S+|\b(?:sk-|ghp_)[\w-]{12,}/gi;
const scrub = s => String(s ?? "").replace(sensitive, "[redacted]");
const key = s => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const hash = d => createHash("sha256").update(JSON.stringify(Object.keys(fields).map(k => String(d?.[k] ?? "")))).digest("hex");
const terms = s => key(s).match(/[\p{L}\p{N}]{4,}/gu) || [];
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
// A rewrite is grounded when most of its content words already occur in the source ticket.
function grounded(text, source) {
  const t = terms(text), original = key(Object.values(source || {}).join(" "));
  return t.length > 0 && t.filter(x => original.includes(x)).length >= t.length * 0.6;
}

async function neighbours(c, k = 4) {
  const found = new Map();
  for (const r of rag.search(`${c.subject}. ${c.symptoms}`, k)) found.set(r.case.id, { case: r.case, similarity: null });
  let vector = true;
  try {
    const [v] = await embed([caseText(c)]);
    for (const h of await db.vectorSearch(v, k)) {
      const known = rag.getCase(h.id);
      if (!known) continue;
      found.set(h.id, { case: known, similarity: Math.round(h.similarity * 1000) / 1000 });
    }
  } catch { vector = false; }
  const list = [...found.values()].filter(n => n.case.id !== c.id)
    .sort((a, b) => (b.similarity ?? -1) - (a.similarity ?? -1)).slice(0, k);
  return { list, vector };
}

// Returns the (possibly corrected) draft and the gate result. With correct:false, Qwen only verifies:
// used after a reviewer edits, so their wording is never overwritten.
async function inspect(draft, { source = {}, label = "genuine", correct = true, areaHint = "" } = {}) {
  const d = { ...draft };
  const errors = [], flags = [], notes = [], changes = {};
  const known = rag.kb().categories;
  const areas = { ...known, "00": "General support" };
  const result = (status, verdict = null, similar = [], extra = {}) =>
    ({ draft: d, gate: { status, verdict, errors, flags, notes, changes, similar, hash: hash(d), at: Date.now(), ...extra } });

  let c;
  const resolved = resolveAreas([d], known).categories;
  try { c = normalize(d, resolved); } catch { return result("skipped"); }  // reported by the field checks
  if (label === "unsafe") return result("skipped");
  if (!c.fix) return result("skipped");

  const near = await neighbours(c);
  const similar = near.list.map(n => ({ id: n.case.id, subject: n.case.subject, similarity: n.similarity }));
  if (!near.vector) flags.push("Verification gate: the duplicate search could not reach pgvector.");
  for (const n of near.list) {
    if (n.similarity >= SAME) errors.push(`Verification gate: near-duplicate of ${n.case.id} (similarity ${n.similarity}).`);
    else if (n.similarity >= CLOSE) flags.push(`Verification gate: very similar to ${n.case.id} (similarity ${n.similarity}). Confirm it adds a different fix.`);
  }
  const tri = rag.triage(`${c.subject}. ${c.symptoms}`);
  const searchArea = tri && tri.categoryShare >= 60 ? tri.category : null;

  // New issue detection. A draft that fits no existing area (00) or whose ID carries an unknown SF-NN
  // prefix is a new kind of issue, unless it closely matches cases of an existing area.
  const prefix = String(c.id || "").match(/^SF-(\d\d)-/i)?.[1];
  const unknownPrefix = prefix && !Object.hasOwn(known, prefix) ? prefix : null;
  let newArea = !Object.hasOwn(known, c.cat) && c.cat !== "00" ? resolved[c.cat] : null;  // already named as new
  const shared = unknownPrefix && pendingAreas.get("SF-" + unknownPrefix);
  if (correct && newArea && !d.cat && shared && key(shared) !== key(newArea)) {
    changes.cat = { from: d.cat, to: shared }; d.cat = shared; newArea = shared;
  }
  if (newArea && unknownPrefix && !shared) pendingAreas.set("SF-" + unknownPrefix, newArea);
  if (correct && !newArea && (c.cat === "00" || unknownPrefix)) {
    const top = near.list[0];
    const existing = top && top.similarity >= RELATED && top.case.cat !== "00" && Object.hasOwn(known, top.case.cat)
      && (!searchArea || searchArea === top.case.cat) ? top.case.cat : null;
    if (existing && !unknownPrefix) {
      changes.cat = { from: d.cat, to: existing }; d.cat = existing;
      notes.push(`Not a new issue: it closely matches ${top.case.id} in ${areas[existing]}. Area set to ${areas[existing]}.`);
    } else {
      const fromModule = moduleName(c.module);
      let name = [unknownPrefix && pendingAreas.get("SF-" + unknownPrefix), fromModule && pendingAreas.get("module:" + key(fromModule)),
        fromModule, areaHint].map(s => String(s || "").trim()).find(nameOk);
      // Last resort: Qwen names the area from this record, else its subject's first words do.
      if (!name) {
        const asked = (await llm.nameArea?.(c.subject, c.symptoms, Object.values(known))) || "";
        name = [asked, areaFromSubject(c.subject)].map(s => String(s).trim()).find(nameOk);
      }
      const existingByName = name && Object.keys(known).find(k => key(known[k]) === key(name));
      if (existingByName) {
        changes.cat = { from: d.cat, to: existingByName }; d.cat = existingByName;
        notes.push(`Issue area set to ${known[existingByName]}.`);
      } else if (name) {
        if (unknownPrefix) pendingAreas.set("SF-" + unknownPrefix, name);
        if (fromModule) pendingAreas.set("module:" + key(fromModule), name);
        changes.cat = { from: d.cat, to: name }; d.cat = name; newArea = name;
      } else flags.push("Verification gate: this looks like a new kind of issue, but no area name could be derived. Choose an issue area.");
    }
  }
  if (newArea) notes.push(`New issue area detected: ${newArea}. It is created when this case is imported.`);
  // Deterministic grounding: the resolution's wording must come from the source ticket.
  if (Object.values(source).some(Boolean) && !grounded(c.fix, source))
    flags.push("Verification gate: the resolution's wording does not appear in the source ticket.");

  let review;
  try {
    review = await llm.verifyCase({
      source_ticket: source,
      proposed_record: { subject: c.subject, symptoms: c.symptoms, cause: c.cause, fix: c.fix, cat: c.cat, module: c.module },
      similar_existing_cases: near.list.map(n => ({ case_id: n.case.id, subject: n.case.subject, symptoms: n.case.symptoms, fix: n.case.fix })),
    }, areas, near.list.map(n => n.case.id));
  } catch (e) {
    flags.push(`Verification gate: Qwen could not verify this record (${e.message}). Administrator approval required.`);
    if (searchArea && searchArea !== d.cat && !newArea) flags.push(`Verification gate: search places this in ${areas[searchArea]}.`);
    return result("unverified", null, similar);
  }

  const issues = review.issues.map(s => scrub(s).trim().slice(0, 240)).filter(Boolean).slice(0, 5);
  let revised = false;
  for (const f of ["subject", "symptoms"]) {
    const v = String(review[f] || "").trim();
    if (!v || key(v) === key(d[f])) continue;
    if (!correct) continue;
    if (v.length <= MAX[f] && scrub(v) === v && grounded(v, source)) {
      changes[f] = { from: d[f], to: v }; d[f] = v; revised = true;
      notes.push(`Qwen revised the ${f}.`);
    } else notes.push(`Qwen suggested a different ${f} that was not grounded in the source. The original was kept.`);
  }
  if (newArea) {
    // Qwen and keyword search can only name existing areas, so they cannot confirm a new one.
    if (searchArea) notes.push(`Search would place it in ${areas[searchArea]}, but no case there is a close match.`);
  } else if (!review.category_correct && review.suggested_cat !== d.cat) {
    // Change the area only when Qwen and the keyword search agree.
    if (correct && review.suggested_cat === searchArea) {
      changes.cat = { from: d.cat, to: searchArea }; d.cat = searchArea; revised = true;
      notes.push(`Qwen and search both place this in ${areas[searchArea]}. Area updated.`);
    } else flags.push(`Verification gate: Qwen suggests the area ${areas[review.suggested_cat]}.`);
  }
  if (!newArea && searchArea && searchArea !== d.cat && !changes.cat) flags.push(`Verification gate: search places this in ${areas[searchArea]}.`);
  if (!review.symptoms_match_source) flags.push("Qwen: the symptoms may not match the source ticket.");
  if (!review.resolution_from_source) flags.push("Qwen: the resolution was not found in the source ticket.");
  if (!review.resolution_actionable) flags.push("Qwen: the resolution may not be actionable.");
  // A small model tends to name some neighbour; only trust the claim if vector search agrees they are close.
  const close = id => (near.list.find(n => n.case.id === id)?.similarity ?? 0) >= RELATED;
  for (const [id, text] of [[review.duplicate_of, "possible duplicate of"], [review.conflicts_with, "the resolution may contradict"]]) {
    if (id === "none") continue;
    if (close(id)) flags.push(`Qwen: ${text} ${id}.`);
    else notes.push(`Qwen: ${text} ${id}. Ignored because the cases are not similar enough.`);
  }
  if (review.verdict === "reject") {
    flags.push("Verification gate: Qwen rejected this record. Administrator approval required.");
    flags.push(...issues.map(s => "Qwen: " + s));
  } else if (review.verdict === "revise" && !revised) flags.push(...(issues.length ? issues : ["the record needs revision"]).map(s => "Qwen: " + s));
  else if (review.verdict === "revise") notes.push(...issues.map(s => "Qwen: " + s));
  return result("verified", review.verdict, similar, { model: llm.MAIN_MODEL });
}

// Final gate, run on normalized cases and their embeddings immediately before insertion.
async function admit(cases, vectors, { approved = false } = {}) {
  const problems = [];
  const known = rag.kb().cases;
  for (const [i, c] of cases.entries()) {
    const why = [];
    if (Object.values(c).some(v => typeof v === "string" && scrub(v) !== v)) why.push("contains personal identifiers or credentials");
    if (known.some(x => key(x.symptoms) === key(c.symptoms) && key(x.fix) === key(c.fix))) why.push("repeats an existing case's symptoms and resolution");
    const { label } = await gate1.classify([c.subject, c.symptoms, c.fix].join("\n"));
    if (label === "unsafe") why.push("Gate 1 flagged it as unsafe");
    else if (label !== "genuine" && !approved) why.push(`Gate 1 classified it as ${label}, so administrator approval is required`);
    const [top] = await db.vectorSearch(vectors[i], 1);
    if (top && top.similarity >= SAME) why.push(`near-duplicate of ${top.id} (similarity ${top.similarity.toFixed(3)})`);
    for (let j = 0; j < i; j++) if (dot(vectors[i], vectors[j]) >= SAME) why.push(`near-duplicate of ${cases[j].id} in this batch`);
    if (why.length) problems.push(`${c.id}: ${why.join("; ")}`);
  }
  if (problems.length) {
    throw Object.assign(new Error(`Verification gate rejected ${problems.length} case(s). Nothing was imported. ` +
      problems.slice(0, 5).join(". ") + (problems.length > 5 ? `. And ${problems.length - 5} more.` : ".")), { status: 422, problems });
  }
}

module.exports = { inspect, admit, hash, scrub, grounded, SAME, CLOSE, RELATED };
