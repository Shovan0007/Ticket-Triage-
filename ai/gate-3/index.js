// Only use the original request and case descriptions as evidence. Never use
// the rewrite, proposed fix or answer to establish that a ticket is relevant.
const E = require("../../backend/src/engine");
const topics = [
  /\b(leave|pto|absence|vacation|time off|accrual|time account|holiday)\b/i,
  /\b(hire|joiner|joinee|new starter|start date|job (details|information)|future.dated)\b/i,
  /\b(employee (search|profile|central)|direct reports?|people profile|rbp|role.based|permissions?|profile access|ec sections?)\b/i,
  /\b(learning|lms|courses?|training|learners?|curriculum)\b/i,
  /\b(recruit\w*|requisitions?|job req|hiring|candidate|onboarding|new hire|legal entity)\b/i,
  /\b(performance (form|review|management)|appraisal|goal plan|review form|route map)\b/i,
  /\b(compensation|merit|bonus|planner|worksheet|variable pay)\b/i,
  /\b(approvers?|approval workflow|workflow|delegation|auto.approved)\b/i,
  /\b(sap|successfactors|payroll|timesheet)\b/i
];
const symptoms = [
  /\b(missing|blank|empty|hidden|invisible|disappear\w*|gone|absent|zero|vanish\w*|unavailable|no|not (shown|visible|showing)|(?:cannot|can't|unable to) (see|find|locate|view))\b/i,
  /\b(reject\w*|declin\w*|insufficient|negative|exceed\w*)\b/i,
  /\b(denied|authori[sz]\w*|forbidden|restricted|access (error|warning))\b/i,
  /\b(stuck|pending|still|stays?|remain\w*|loading|never|stall\w*|hang\w*|frozen|spinning|not moving)\b/i,
  /\b(wrong|incorrect|unexpected\w*|different|duplicate\w*|mismatch\w*|skips?|skipped)\b/i
];

const key = s => String(s || "").trim().toLowerCase().replace(/\s+/g," ").replace(/[.!?]+$/, "");
const exact = (ticket,c) => [c.subject,c.symptoms].some(s => key(s) === key(ticket) && key(ticket).length > 0);
function evidence(ticket,c) {
  if (exact(ticket,c)) return 2;
  const description = c.subject + " " + c.symptoms;
  const subject = description + " " + c.module;
  if (!topics.some(re => re.test(ticket) && re.test(subject))) return 0;
  const signals = symptoms.filter(re => re.test(ticket));
  if (signals.length && !signals.some(re => re.test(description))) return 0;
  const terms = new Set(E.tokens(ticket));
  const evidence = new Set(E.tokens(description));
  const hits = [...terms].filter(t => evidence.has(t));
  return hits.length >= 2 && hits.length >= terms.size * 0.4 ? hits.length / terms.size : 0;
}

// A high-scoring neighbour with a different symptom must not compete with
// a more specific match. Ties stay visible but require human review.
function selectCases(ticket,cases) {
  const scored = cases.map(c => ({c, score:evidence(ticket,c)}));
  const best = Math.max(0,...scored.map(m=>m.score));
  const selected = scored.filter(m=>m.score && m.score===best).map(m=>m.c);
  return {selected, ambiguous:selected.length>1 || best<0.5};
}

function applyEvidence(ticket, context, r) {
  const {selected, ambiguous} = selectCases(ticket,context.map(m=>m.case));
  for (const m of context) m.relevant = !r.block && selected.includes(m.case);
  if (!r.block && !selected.length) {
    r.decision = "escalate";
    r.block = {kind:"mismatch",reason:"No case matches both the topic and the reported symptom. Confirm the affected screen and exact error with the requester."};
  }
  r.bestRelevant = !r.block && selected.some(c=>c.id===r.best.case.id);
  if (!r.block && (ambiguous || !r.bestRelevant)) r.decision = "review";
  else if (!r.block && exact(ticket,r.best.case)) { r.decision = "auto"; r.confidence = Math.max(r.confidence,90); }
}

module.exports = {selectCases, applyEvidence, exact};