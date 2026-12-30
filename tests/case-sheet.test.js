const test = require("node:test");
const assert = require("node:assert/strict");
const { normalize, suggest } = require("../backend/src/case-sheet");
const { generatedId } = require("../backend/src/import-cases");

const categories = { "02": "Role-Based Permissions" };
const minimal = { symptoms: " No permission ", fix: "Grant access" };

test("maps the original case sheets and common ticket exports", () => {
  const m = suggest(["Case ID", "SAP KBA ID", "Module", "Subject", "Symptoms", "Root Cause / Explanation", "Resolution / Guidance", "Source URL"]);
  assert.deepEqual(m, { id: 0, kba: 1, module: 2, subject: 3, symptoms: 4, cause: 5, fix: 6, url: 7, cat: -1 });
  const csv = suggest(["Ticket_ID", "short description", "Close notes"]);
  assert.equal(csv.subject, 1);
  assert.equal(csv.fix, 2);
  assert.equal(csv.id, 0);
});

test("derives missing fields, categories and repeatable IDs", () => {
  const row = normalize(minimal, categories);
  assert.equal(row.subject, "No permission");
  assert.equal(row.cat, "00");
  assert.equal(generatedId(row), generatedId(normalize({ ...minimal, symptoms: "no permission" }, categories)));
  for (const patch of [{ id: "SF-02-901" }, { cat: "2" }, { cat: "role based permissions" }])
    assert.equal(normalize({ ...minimal, ...patch }, categories).cat, "02");
});

test("rejects incomplete, unsafe, unknown and oversized fields", () => {
  for (const patch of [{fix:" "},{cat:"88"},{symptoms:""},{url:"javascript:alert(1)"},{url:"http://example.com"},
    {id:"<script>"},{id:[]},{fix:"a".repeat(3001)},{subject:"\0"}]) {
    assert.throws(() => normalize({ ...minimal, ...patch }, categories));
  }
});

test("unique exact matches narrow the draft without choosing between ambiguous cases", () => {
  const { generationCases } = require("../backend/src/prompts");
  const a = { id: "A", subject: "Alpha", symptoms: "Access missing" };
  const b = { id: "B", subject: "Beta", symptoms: "Profile missing" };
  assert.deepEqual(generationCases("access   missing!", [b, a]), [a]);
  assert.deepEqual(generationCases("BETA", [a, b]), [b]);
  assert.equal(generationCases("missing", [a, b]).length, 2);
  assert.equal(generationCases("Access missing", [a, { ...b, symptoms: a.symptoms }]).length, 2);
});
