// Web resolution decision: a grounded fix from an SAP source is resolved or sent for review,
// never escalated by default; unsupported or invented steps are rejected. No network or LLM.
const test = require("node:test");
const assert = require("node:assert");
const { assess } = require("../backend/src/web-resolution");

const ticket = "How do I change my display language in SuccessFactors?";
const kba = {
  id: "W1", title: "How to change the display language in SAP SuccessFactors", tier: "official", kba: true,
  url: "https://userapps.support.sap.com/sap/support/knowledge/en/2475303", snippet: "Change display language",
  cause: "", resolution: "Open Settings. Select Change Language. Choose a language and click Switch.",
  text: "Symptom: You want to change the display language.\nCause:\nResolution: Open Settings. Select Change Language. Choose a language and click Switch.",
};
const answer = (over = {}) => ({
  best_source: "W1", answerable: true, decision: "auto", confidence: 95, diagnosis: "", root_cause: "None",
  missing_info: "None", performed_by: "",
  steps: [{ text: "Open Settings." }, { text: "Select Change Language." }, { text: "Choose a language and click Switch." }],
  ...over,
});

test("a fully grounded official fix is auto-resolved, not escalated", () => {
  const r = assess(ticket, answer(), [kba]);
  assert.ok(r);
  assert.equal(r.decision, "auto");
  assert.ok(r.confidence >= 80);
  assert.equal(r.answer.root_cause, "", "\"None\" placeholders are cleared");
  assert.equal(r.answer.missing_info, "");
  assert.match(r.answer.reply, /2475303/);
});

test("a grounded fix Qwen marks for review stays a review, with a reason", () => {
  const r = assess(ticket, answer({ decision: "review" }), [kba]);
  assert.equal(r.decision, "review");
  assert.match(r.note, /Qwen recommends/);
});

test("community sources and excerpt-only evidence need review", () => {
  const community = { ...kba, tier: "community", url: "https://community.sap.com/t5/x/1" };
  assert.equal(assess(ticket, answer(), [community]).decision, "review");
  const excerpt = { ...kba, text: "" };
  assert.equal(assess(ticket, answer(), [excerpt]).decision, "review");
});

test("invented or unsupported steps are rejected instead of shown as a fix", () => {
  assert.equal(assess(ticket, answer({ steps: [{ text: "Open Admin Center and run the Language Sync job." }] }), [kba]), null);
  assert.equal(assess(ticket, answer({ steps: [...answer().steps, { text: "Restart the provisioning server." }] }), [kba]), null);
});

test("escalation, no source or no answer produce no resolution", () => {
  assert.equal(assess(ticket, answer({ decision: "escalate" }), [kba]), null);
  assert.equal(assess(ticket, answer({ best_source: "none" }), [kba]), null);
  assert.equal(assess(ticket, answer({ answerable: false }), [kba]), null);
});

test("privileged actions always go to an agent", () => {
  const src = { ...kba, resolution: "Grant the user the Manage Languages permission. Save the role.",
    text: "Resolution: Grant the user the Manage Languages permission. Save the role." };
  const r = assess(ticket, answer({ steps: [{ text: "Grant the user the Manage Languages permission." }, { text: "Save the role." }] }), [src]);
  assert.equal(r.decision, "review");
  assert.match(r.note, /permissions or impact/);
});
