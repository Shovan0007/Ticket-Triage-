// Checks Magic import adds on top of Gate 1 and Gate 4 (which every draft already goes through):
//   SuccessFactors check: is the text (and later the drafted case) about SuccessFactors at all?
//   Gate 2: where would a ticket like this be routed? (shown to the reviewer)
//   Gate 3: would a ticket worded like the drafted symptoms select this case as evidence?
// Everything here is deterministic, so it is recomputed from the current draft each time a record is
// previewed: an edit by a reviewer is judged again and no stale result is kept.
const rag = require("./pipeline");
const { selectCases } = require("../../ai/gate-3");

// SuccessFactors vocabulary. Product-specific on purpose: "SAP" alone does not count, because S/4HANA and
// other SAP products are not SuccessFactors. Module and issue-area names from the knowledge base are added.
const FIXED = ["successfactors", "success factors", "employee central", "onboarding", "offboarding", "recruiting", "recruiting management", "learning management",
  "lms", "performance management", "performance & goals", "goal management", "succession", "compensation", "variable pay", "time off", "time management",
  "timesheet", "time sheet", "people analytics", "workforce analytics", "role-based permission", "role based permission", "role-based permissions", "rbp",
  "permission role", "permission group", "metadata framework", "mdf", "business rules", "picklist", "position management", "job information", "job requisition",
  "job profile", "people profile", "foundation object", "legal entity", "pay component", "employee profile", "integration center", "intelligent services",
  "admin center", "provisioning", "odata", "career development", "calibration", "form template", "route map", "approval workflow", "leave request",
  "time account", "global benefits", "hris sync", "story report", "learning assignment", "curriculum", "requisition", "candidate"];
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let built = { kb: null, re: null };
function vocabulary() {
  const kb = rag.kb();
  if (built.kb === kb && built.re) return built.re;
  const words = new Set(FIXED);
  for (const name of Object.values(kb?.categories || {})) if (!/general support/i.test(name)) words.add(name.toLowerCase());
  for (const c of kb?.cases || []) for (const part of String(c.module || "").split("/")) { const m = part.trim().toLowerCase(); if (m.length >= 4) words.add(m); }
  const re = new RegExp("(?<![\\p{L}\\p{N}])(?:" + [...words].sort((a, b) => b.length - a.length).map(esc).join("|") + ")(?![\\p{L}\\p{N}])", "giu");
  built = { kb, re };
  return re;
}

// The distinct SuccessFactors terms a text uses.
function sapTerms(text) {
  const found = new Set();
  for (const m of String(text || "").matchAll(vocabulary())) found.add(m[0].toLowerCase());
  return [...found];
}

function check(d) {
  const flags = [];
  if (!sapTerms([d.subject, d.symptoms, d.cause, d.fix, d.module].join("\n")).length)
    flags.push("SuccessFactors check: the drafted case names no SuccessFactors module or feature. Confirm it belongs in this knowledge base.");
  try {
    const own = { id: d.id || "(new case)", subject: d.subject || "", symptoms: d.symptoms || "", module: d.module || "" };
    const near = rag.search(`${own.subject}. ${own.symptoms}`, 5).map(r => r.case).filter(c => c.id !== own.id);
    // The ticket a person would write is the subject and the symptoms; a ticket that is word for word one field would match trivially.
    const { selected } = selectCases(`${own.subject}. ${own.symptoms}`, [own, ...near]);
    if (!selected.includes(own)) flags.push(selected.length
      ? `Gate 3: a ticket worded like these symptoms would be matched to ${selected.map(c => c.id).slice(0, 2).join(", ")} instead of this case. Check that it adds something new, or make its subject and symptoms more specific.`
      : "Gate 3: a ticket worded like these symptoms would not select this case as evidence. Make the subject and symptoms more specific.");
  } catch { /* the knowledge base is not loaded: nothing to compare with */ }
  return { errors: [], flags };
}

// What the reviewer is shown about Gate 2 and Gate 3 for a draft.
function summary(d) {
  const out = { terms: sapTerms([d.subject, d.symptoms, d.fix].join("\n")).slice(0, 8) };
  try {
    const t = rag.triage(`${d.subject}. ${d.symptoms}`);
    if (t) out.gate2 = { area: t.categoryName || "", share: t.categoryShare, queue: t.queue, priority: t.priority, decision: t.decision };
  } catch { /* no knowledge base */ }
  out.gate3 = check(d).flags.some(f => f.startsWith("Gate 3")) ? "would not select this case" : "selects this case";
  return out;
}

module.exports = { sapTerms, check, summary };
