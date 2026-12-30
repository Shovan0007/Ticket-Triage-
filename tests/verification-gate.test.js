const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-gate4-"));
process.env.KB_IMPORT_FILE = path.join(tmp, "cases.jsonl");
process.env.EMBED_PROVIDER = "hash";
const db = require("../backend/src/db");
const llm = require("../backend/src/llm");
const rag = require("../backend/src/pipeline");
const gate1 = require("../ai/gate-1");
const gate4 = require("../ai/gate-4");
const store = require("../backend/src/kb-store");
const { importCases } = require("../backend/src/import-cases");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const kb = {
  categories: { "03": "Time Off & Leave Balance", "07": "Job Requisition Visibility" },
  cases: [
    { id: "SF-03-001", cat: "03", module: "Time Off", subject: "Leave balance shows zero", symptoms: "Employee leave balance shows zero on the time account.", cause: "Accrual rule not run.", fix: "Run the accrual calculation job for the time account." },
    { id: "SF-03-002", cat: "03", module: "Time Off", subject: "Time account balance missing", symptoms: "Time account balance is missing for leave in Employee Self Service.", cause: "Time account type not assigned.", fix: "Assign the time account type to the time profile." },
    { id: "SF-07-001", cat: "07", module: "Recruiting", subject: "Requisition not visible to recruiter", symptoms: "Recruiter cannot see the job requisition.", cause: "Operator not assigned.", fix: "Add the recruiter as an operator on the requisition." },
  ],
};
const source = { subject: "Leave balance zero", symptoms: "staff member sees zero leave balance on time account after the accrual period started", fix: "Ran the accrual recalculation for the employee time account." };
const draft = { id: "T-1", subject: "Balance problem", symptoms: source.symptoms, fix: source.fix, cause: "", cat: "07", module: "", kba: "", url: "" };
const reply = over => async ({ proposed_record: r }) => ({ symptoms_match_source: true, resolution_from_source: true, resolution_actionable: true,
  category_correct: true, suggested_cat: r.cat, duplicate_of: "none", conflicts_with: "none", subject: r.subject, symptoms: r.symptoms,
  issues: [], verdict: "pass", ...over });

test.beforeEach(async t => {
  t.mock.method(db, "loadKb", async () => kb);
  await rag.loadIndex();
});

test("Qwen corrections are applied only when grounded in the source, and the area only when search agrees", async t => {
  t.mock.method(db, "vectorSearch", async () => []);
  t.mock.method(llm, "verifyCase", reply({ verdict: "revise", category_correct: false, suggested_cat: "03",
    subject: "Leave balance zero on time account", symptoms: "Invented payroll outage across every company" }));
  const { draft: out, gate } = await gate4.inspect(draft, { source });
  assert.equal(gate.status, "verified");
  assert.equal(out.subject, "Leave balance zero on time account");
  assert.equal(out.symptoms, source.symptoms, "ungrounded rewrite is ignored");
  assert.equal(out.cat, "03");
  assert.deepEqual(Object.keys(gate.changes).sort(), ["cat", "subject"]);
  assert.equal(gate.errors.length, 0);
  assert.equal(gate.flags.length, 0);
  assert.equal(gate.hash, gate4.hash(out));
  assert.ok(out.fix === draft.fix, "Qwen never changes the resolution");

  const kept = await gate4.inspect(draft, { source, correct: false });
  assert.deepEqual(kept.draft, draft, "reviewer edits are never overwritten");
  assert.ok(kept.gate.flags.some(f => /suggests the area/.test(f)));
});

test("near-duplicates block, close matches and Qwen rejections need approval", async t => {
  const sims = t.mock.method(db, "vectorSearch", async () => [{ id: "SF-03-001", similarity: 0.985 }]);
  t.mock.method(llm, "verifyCase", reply({}));
  const d = { ...draft, cat: "03" };
  let { gate } = await gate4.inspect(d, { source });
  assert.match(gate.errors[0], /near-duplicate of SF-03-001/);

  sims.mock.mockImplementation(async () => [{ id: "SF-03-001", similarity: 0.93 }]);
  ({ gate } = await gate4.inspect(d, { source }));
  assert.equal(gate.errors.length, 0);
  assert.ok(gate.flags.some(f => /very similar to SF-03-001/.test(f)));

  sims.mock.mockImplementation(async () => [{ id: "SF-03-001", similarity: 0.88 }, { id: "SF-03-002", similarity: 0.6 }]);
  llm.verifyCase.mock.mockImplementation(reply({ verdict: "reject", resolution_from_source: false, issues: ["The fix is a guess"],
    conflicts_with: "SF-03-001", duplicate_of: "SF-03-002" }));
  ({ gate } = await gate4.inspect(d, { source }));
  assert.ok(gate.flags.some(f => /Qwen rejected/.test(f)));
  assert.ok(gate.flags.includes("Qwen: The fix is a guess"));
  assert.ok(gate.flags.some(f => /contradict SF-03-001/.test(f)), "claim backed by similarity");
  assert.ok(!gate.flags.some(f => /SF-03-002/.test(f)) && gate.notes.some(n => /SF-03-002. Ignored/.test(n)), "unbacked claim ignored");

  llm.verifyCase.mock.mockImplementation(reply({}));
  ({ gate } = await gate4.inspect({ ...d, fix: "Reinstall the server and reboot." }, { source }));
  assert.ok(gate.flags.some(f => /does not appear in the source/.test(f)), "invented fix flagged even when Qwen passes it");

  llm.verifyCase.mock.mockImplementation(async () => { throw new Error("Ollama HTTP 500"); });
  ({ gate } = await gate4.inspect(d, { source }));
  assert.equal(gate.status, "unverified");
  assert.ok(gate.flags.some(f => /could not verify/.test(f)));

  const skipped = await gate4.inspect({ ...d, fix: "" }, { source });
  assert.equal(skipped.gate.status, "skipped");
});

test("resolveAreas turns unknown area names and SF-NN prefixes into new issue areas", () => {
  const { resolveAreas, normalize } = require("../backend/src/case-sheet");
  const rows = [{ cat: "Position Management" }, { cat: "position  management" }, { cat: "Time Off & Leave Balance" }, { cat: "03" },
    { id: "SF-12-001", module: "Employee Central / Payroll Integration" }, { id: "SF-12-002", module: "Other" }];
  const { categories, added } = resolveAreas(rows, kb.categories);
  assert.deepEqual(added, { "11": "Position Management", "12": "Payroll Integration" });
  assert.equal(normalize({ subject: "x", fix: "y", cat: "Position Management" }, categories).cat, "11");
  assert.equal(normalize({ id: "SF-12-009", subject: "x", fix: "y" }, categories).cat, "12");
  assert.deepEqual(resolveAreas([{ cat: "Time Off & Leave Balance" }], kb.categories).added, {}, "existing names are reused");
});

test("the gate detects a new kind of issue and gives one SF-NN batch a single new area", async t => {
  const sims = t.mock.method(db, "vectorSearch", async () => [{ id: "SF-07-001", similarity: 0.62 }]);
  t.mock.method(llm, "verifyCase", reply({ category_correct: false, suggested_cat: "07" }));
  const pos = { subject: "Position sync does not update incumbent", symptoms: "Position changes do not update the incumbent's Job Information.",
    fix: "Run the position sync rule check.", cause: "", kba: "", url: "" };
  const first = await gate4.inspect({ ...pos, id: "SF-21-001", cat: "00", module: "Employee Central / Position Management" }, { source: pos });
  assert.equal(first.draft.cat, "Position Management");
  assert.ok(first.gate.notes.some(n => /New issue area detected: Position Management/.test(n)));
  assert.ok(!first.gate.flags.some(f => /area/.test(f)), "Qwen and search cannot veto a new area");
  const second = await gate4.inspect({ ...pos, id: "SF-21-002", cat: "07", module: "Employee Central / Workflow" }, { source: pos });
  assert.equal(second.draft.cat, "Position Management", "same SF-NN prefix, same area, even with another module or a wrong guess");

  // No prefix and a close match in an existing area: not new, use that area.
  sims.mock.mockImplementation(async () => [{ id: "SF-03-001", similarity: 0.9 }]);
  const leave = await gate4.inspect({ ...draft, cat: "00", module: "Time Off" }, { source });
  assert.equal(leave.draft.cat, "03");
  assert.ok(leave.gate.notes.some(n => /Not a new issue/.test(n)));

  // No prefix, nothing close, no module: Qwen's suggested name is used.
  sims.mock.mockImplementation(async () => []);
  const hinted = await gate4.inspect({ ...pos, id: "", cat: "00", module: "" }, { source: pos, areaHint: "Headcount Planning" });
  assert.equal(hinted.draft.cat, "Headcount Planning");

  // No name anywhere: Qwen is asked to name the area; if it cannot, the subject names it. Never General support.
  const named = t.mock.method(llm, "nameArea", async () => "Payroll Payslips");
  const pay = { subject: "Payslips not visible after payroll run", symptoms: "The payslip tile is empty.", fix: "Run the position sync rule check.", cause: "", kba: "", url: "" };
  assert.equal((await gate4.inspect({ ...pay, id: "", cat: "00", module: "" }, { source: pos })).draft.cat, "Payroll Payslips");
  named.mock.mockImplementation(async () => "");
  assert.equal((await gate4.inspect({ ...pay, id: "", cat: "00", module: "" }, { source: pos })).draft.cat, "Payslips Payroll");

  // Reviewer edits (correct:false) are never reassigned.
  const kept = await gate4.inspect({ ...pos, id: "SF-21-003", cat: "07", module: "Employee Central / Position Management" }, { source: pos, correct: false });
  assert.equal(kept.draft.cat, "07");
});

test("importing a case with a new area creates the area with the case and records it in the data folder", async t => {
  t.mock.method(db, "embeddingInfo", async () => []);
  const insert = t.mock.method(db, "insertUploaded", async rows => rows.map(r => r.id));
  t.mock.method(db, "vectorSearch", async () => []);
  t.mock.method(gate1, "classify", async () => ({ label: "genuine" }));
  const r = await importCases([{ id: "SF-31-001", subject: "Succession plan nominee missing", symptoms: "A nominee is missing from the succession org chart.",
    fix: "Re-add the nominee in the succession org chart.", cat: "Succession Planning" }]);
  assert.deepEqual(r.newAreas, { "31": "Succession Planning" });
  assert.deepEqual(insert.mock.calls[0].arguments[3], { "31": "Succession Planning" });
  assert.equal(insert.mock.calls[0].arguments[0][0].cat, "31");
  const saved = store.read().cases.find(c => c.id === "SF-31-001");
  assert.equal(saved.cat, "31");
  assert.equal(saved.area, "Succession Planning");
});

test("the final gate is all-or-nothing and saved cases are restored from the data folder", async t => {
  const inserted = [];
  t.mock.method(db, "embeddingInfo", async () => []);
  t.mock.method(db, "insertUploaded", async rows => { inserted.push(...rows); return rows.map(r => r.id); });
  const search = t.mock.method(db, "vectorSearch", async () => [{ id: "SF-03-001", similarity: 0.5 }]);
  const labels = { "unsafe one": "unsafe", "odd one": "unrelated" };
  t.mock.method(gate1, "classify", async text => ({ label: Object.entries(labels).find(([k]) => text.includes(k))?.[1] || "genuine" }));
  const storedBefore = store.read().cases.length;
  const good = { id: "N-1", subject: "Leave request button greyed out", symptoms: "The leave request button is greyed out for part-time staff.", fix: "Assign the time profile to the part-time staff.", cat: "03" };

  await assert.rejects(importCases([good, { ...good, id: "N-2", subject: "unsafe one", symptoms: "unsafe one" }]), { status: 422 });
  await assert.rejects(importCases([{ ...good, id: "N-3", subject: "odd one", symptoms: "odd one" }]), /administrator approval/);
  await assert.rejects(importCases([{ ...good, id: "N-4", fix: "Email admin@example.com" }]), /personal identifiers/);
  await assert.rejects(importCases([{ ...good, id: "N-5", symptoms: kb.cases[0].symptoms, fix: kb.cases[0].fix }]), /repeats an existing case/);
  await assert.rejects(importCases([good, { ...good, id: "N-6" }]), /near-duplicate of N-1 in this batch/);
  search.mock.mockImplementationOnce(async () => [{ id: "SF-03-001", similarity: 0.99 }]);
  await assert.rejects(importCases([good]), /near-duplicate of SF-03-001/);
  assert.equal(inserted.length, 0, "nothing reaches the database when the gate rejects");
  assert.equal(store.read().cases.length, storedBefore);

  const r = await importCases([good, { ...good, id: "N-3", subject: "odd one", symptoms: "odd one but approved" }], { approved: true, origin: "test" });
  assert.equal(r.imported, 2);
  assert.equal(r.saved, 2);
  fs.appendFileSync(store.file(), "not json\n" + JSON.stringify({ ...store.record(good), fix: "later duplicate line" }) + "\n");
  const saved = store.read();
  assert.equal(saved.bad, 1);
  const mine = saved.cases.filter(c => c.id.startsWith("N-"));
  assert.deepEqual(mine.map(c => c.id), ["N-1", "N-3"]);
  assert.equal(mine[0].fix, good.fix, "first entry per ID wins");
  assert.equal(mine[1].origin, "test");
  assert.equal(mine[0].area, kb.categories["03"]);
});
