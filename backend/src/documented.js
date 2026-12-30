// Keep Qwen's draft tied to what the knowledge base actually says.
const E = require("./engine");
const { exact } = require("./relevance");

// Qwen writes "None" in empty fields; that is not missing information.
const optional = v => (/^\s*(none|null|n\/a|not applicable|not provided|no missing information)\.?\s*$/i.test(v || "") ? "" : v || "");

function documented(ticket, answer, cases) {
  const out = { ...answer, missing_info: optional(answer.missing_info) };
  const same = cases.length === 1 && exact(ticket, cases[0]);
  const check = E.verify(out, cases);
  const lead = cases.length === 1 ? cases[0] : cases.find(c => c.id === check.used[0]);
  const unsupported = out.answerable === false || !check.steps.length || check.groundedSteps < check.steps.length;
  // A loosely worded draft is replaced by the case's own resolution, word for word.
  if (lead && lead.fix && (same ? unsupported : unsupported && out.answerable !== false)) {
    Object.assign(out, { answerable: true, diagnosis: lead.subject, reply: "",
      steps: E.steps(lead.fix).map(text => ({ text, cites: [lead.id] })) });
  }
  if (lead && lead.cause && out.answerable !== false && (same || !check.rootCauseGrounded))
    Object.assign(out, { root_cause: lead.cause, root_cause_cites: [lead.id] });
  // The ticket is the case's own wording: the model's doubts do not apply.
  if (same && out.answerable !== false) Object.assign(out, { decision: "auto", missing_info: "", confidence: Math.max(90, Number(out.confidence) || 0) });
  return out;
}

module.exports = { documented };
