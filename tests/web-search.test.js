// Web fallback: source tiers, SAP grounding filter, KBA parsing, fetch safety and the grounding check.
// No network: these are the pure functions behind backend/src/web-search.js.
const test = require("node:test");
const assert = require("node:assert");
const w = require("../backend/src/web-search");

test("official SAP sources rank above SAP Community and other sites", () => {
  assert.equal(w.tierOf("https://userapps.support.sap.com/sap/support/knowledge/en/2643204"), "official");
  assert.equal(w.tierOf("https://help.sap.com/docs/successfactors-employee-central/x.html"), "official");
  assert.equal(w.tierOf("https://community.sap.com/t5/hcm-q-a/x/qaq-p/1"), "community");
  assert.equal(w.tierOf("https://github.com/SAP/some-repo"), "community");
  assert.equal(w.tierOf("https://github.com/sapper/x"), "web");
  assert.equal(w.tierOf("https://example.com/successfactors"), "web");
});

test("only SAP-related results are kept", () => {
  assert.ok(w.sapGrounded({ title: "Time off balance", content: "SAP SuccessFactors Employee Central", url: "https://help.sap.com/x" }, "official"));
  assert.ok(w.sapGrounded({ title: "SuccessFactors RBP tips", content: "", url: "https://blog.example.com" }, "web"));
  assert.ok(!w.sapGrounded({ title: "Online banking login", content: "State bank", url: "https://bank.example.com" }, "web"));
  // A non-SAP site needs SuccessFactors itself, not just the letters "SAP".
  assert.ok(!w.sapGrounded({ title: "SAP B1 inventory", content: "Business One", url: "https://x.example.com" }, "web"));
  assert.equal(w.sapQuery("leave balance wrong"), "SAP SuccessFactors leave balance wrong");
  assert.equal(w.sapQuery("SuccessFactors leave"), "SuccessFactors leave");
});

test("KBA sections are parsed, reproduction steps dropped, empty Cause handled", () => {
  const text = "2643204 - Title\nSymptom\nBalance card not shown.\nEnvironment\nSAP SuccessFactors Employee Central\nReproducing the Issue\nLog in as the employee.\nCause\nResolution\nGo to Admin Center > Manage Permission Roles.\nSee Also\nKeywords\nTime account";
  assert.deepEqual(w.kbaSections(text), { symptom: "Balance card not shown.", cause: "", resolution: "Go to Admin Center > Manage Permission Roles." });
  const window = w.bestWindow(text, "balance");
  assert.match(window, /^Symptom: Balance card not shown\./);
  assert.doesNotMatch(window, /Log in as the employee/);
  assert.equal(w.kbaSections("Just a blog post about Resolution of things"), null);
});

test("HTML is reduced to text with entities decoded", () => {
  assert.equal(w.htmlText("<p>Time&#x20;Account &amp; Balance</p><script>evil()</script>"), "Time Account & Balance");
});

test("only public https pages from search results are fetched", () => {
  assert.ok(w.fetchable("https://userapps.support.sap.com/sap/support/knowledge/en/1"));
  for (const u of ["http://example.com", "https://127.0.0.1/x", "https://localhost/x", "https://intranet/x",
    "https://[::1]/x", "https://user:pw@example.com", "https://printer.local/x", "https://help.sap.com/docs/x"]) {
    assert.ok(!w.fetchable(u), u);
  }
});

test("grounding check rewards copied steps and rejects invented ones", () => {
  const src = [{ title: "", snippet: "", text: "Go to Admin Center > Manage Permission Roles, open the role and grant View permission for Time Account." }];
  assert.ok(w.support("Go to Admin Center > Manage Permission Roles and grant View permission for Time Account.", src) >= 0.6);
  assert.ok(w.support("Navigate to Manage Employee Central Settings and switch off Time Off for Leave of Absence.", src) < 0.6);
  assert.equal(w.support("", src), 0);
});
