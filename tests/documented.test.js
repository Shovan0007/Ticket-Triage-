// A ticket in a knowledge-base case's own words must resolve from that case. No network or LLM.
const test = require("node:test");
const assert = require("node:assert");
const { documented } = require("../backend/src/documented");

const c = { id: "SF-01-001", subject: "Future hire job information is blank", symptoms: "Manager cannot see job details.",
  cause: "The role lacks future-dated access.", fix: "Grant the manager role access to future-dated job information; then ask the manager to log in again." };
const draft = over => ({ answerable: true, decision: "review", confidence: 40, missing_info: "None", root_cause: "Something else",
  root_cause_cites: [c.id], steps: [{ text: "Restart the server.", cites: [c.id] }], reply: "Restart it.", ...over });

test("an exact match shows the documented fix and needs no review", () => {
  const out = documented(c.subject, draft(), [c]);
  assert.equal(out.decision, "auto");
  assert.equal(out.missing_info, "");
  assert.equal(out.root_cause, c.cause);
  assert.ok(out.steps.length && out.steps.every(s => c.fix.toLowerCase().includes(s.text.toLowerCase())));
});

test("a paraphrased ticket keeps Qwen's review flag but never shows unsupported steps", () => {
  const out = documented("Boss can't view the job info of a new starter", draft(), [c]);
  assert.equal(out.decision, "review");
  assert.ok(!out.steps.some(s => /restart/i.test(s.text)));
  assert.equal(out.reply, "");
});
