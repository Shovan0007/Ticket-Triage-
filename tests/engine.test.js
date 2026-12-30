// Retrieval quality and grounding-check tests. Run: npm test
const test = require("node:test");
const assert = require("node:assert");
const E = require("../backend/src/engine");
const kb = require("../data/kb.json");
const idx = E.build(kb);

// Paraphrased tickets written the way users actually report problems -> expected KB case
const GOLD = [
  ["Manager can't see job details for a new joiner who starts next month", "SF-01-001"],
  ["Employee cannot see leave balance on time off page but admin can see the accounts", "SF-03-001"],
  ["Vacation request from 28 Dec to 3 Jan rejected for insufficient balance although I have 12 days", "SF-04-001"],
  ["Leave was auto approved for one employee without going to the manager, other employees need approval", "SF-05-003"],
  ["Learners can't see the courses assigned to them in their learning plan, admin can see them", "SF-06-001"],
  ["Hiring manager cannot see the Job Requisitions tab in Recruiting", "SF-07-009"],
  ["Legal entity company is blank in new hire data review even though mapped from recruiting", "SF-08-001"],
  ["Performance form not moving to the next step automatically after the due date", "SF-09-007"],
  ["Compensation worksheet still sitting with the old manager after the planner's manager changed", "SF-10-005"],
  ["Manager gets authorization warning opening direct report profile", "SF-02-001"],
  ["Employee cannot cancel a pending leave that HR admin entered", "SF-04-050"],
  ["Mandatory survey not showing in required learning", "SF-06-033"],
];

test("knowledge base loads 500 unique cases", () => {
  assert.strictEqual(kb.cases.length, 500);
  assert.strictEqual(new Set(kb.cases.map(c => c.id)).size, 500);
});

test("paraphrased tickets: right case first for >= 11/12, in top 3 for all", () => {
  let top1 = 0;
  for (const [q, id] of GOLD) {
    const ids = E.triage(idx, q).matches.map(m => m.case.id);
    if (ids[0] === id) top1++;
    assert.ok(ids.slice(0, 3).includes(id), `${id} not in top 3 for: ${q} (got ${ids.slice(0, 3)})`);
  }
  assert.ok(top1 >= 11, `top-1 hits ${top1}/12`);
});

test("issue area is right for >= 98% of KB symptoms", () => {
  const ok = kb.cases.filter(c => E.triage(idx, c.symptoms).category === c.cat).length;
  assert.ok(ok / kb.cases.length >= 0.98, `${ok}/500`);
});

test("off-topic ticket is escalated", () => {
  assert.strictEqual(E.triage(idx, "printer is jammed on floor 3").decision, "escalate");
});

test("rank fusion keeps the best case from any query", () => {
  const a = E.search(idx, "leave across new year rejected", 8).top;
  const b = E.search(idx, "absence request spanning December January booking window", 8).top;
  assert.strictEqual(E.fuse([a, b], 6)[0].case.id, "SF-04-001");
});

test("verifier rejects unsupported steps and out-of-context citations", () => {
  const ctx = kb.cases.filter(c => ["SF-04-001", "SF-04-002"].includes(c.id));
  const v = E.verify({
    root_cause: "The account booking window ends in December", root_cause_cites: ["SF-04-001"],
    steps: [
      { text: "Have an authorized administrator extend the account's bookable period if policy permits", cites: ["SF-04-001"] },
      { text: "Clear the browser cache and restart the tenant", cites: ["SF-04-001"] },
      { text: "Run the purge job", cites: ["SF-99-123"] },
    ],
  }, ctx);
  assert.deepStrictEqual(v.steps.map(s => s.grounded), [true, false, false]);
  assert.deepStrictEqual(v.outside, ["SF-99-123"]);
  assert.ok(v.rootCauseGrounded);
});
