const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fetcher = require("../backend/src/fetch-page");
const rag = require("../backend/src/pipeline");
const llm = require("../backend/src/llm");
const gate1 = require("../ai/gate-1");
const verification = require("../ai/gate-4");
const ocr = require("../backend/src/ocr");
const stt = require("../backend/src/stt");
const gates = require("../backend/src/magic-gates");
const magic = require("../backend/src/magic-import");

const KB = { categories: { "02": "Role-Based Permissions", "03": "Time Off & Leave Balance" }, cases: [
  { id: "SF-02-001", cat: "02", module: "Employee Central / Role-Based Permissions", subject: "Manager cannot see job details", symptoms: "Manager cannot see job information of a new joiner", fix: "Grant the permission" }] };
const stubKb = t => { t.mock.method(rag, "kb", () => KB); t.mock.method(rag, "search", () => []); t.mock.method(rag, "triage", () => null); t.mock.method(rag, "getCase", () => undefined); };
const page = (t, handler) => new Promise(resolve => {
  const server = http.createServer(handler).listen(0, "127.0.0.1", () => { t.after(() => server.close()); resolve(`http://127.0.0.1:${server.address().port}`); });
});

test("web addresses: private and internal targets are refused before any connection", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.0.9", "172.20.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1"])
    assert.equal(fetcher.publicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(fetcher.publicAddress(ip), true, ip);
  for (const u of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://2130706433/", "http://0x7f.1/", "http://10.0.0.5/admin", "https://192.168.1.1/"])
    await assert.rejects(fetcher.fetchPage(u), { status: 400, message: /private or internal/ }, u);
  // The name is resolved inside the connection, so a name that points inward is refused too.
  await assert.rejects(fetcher.fetchPage("http://localhost/"), { status: 400, message: /private or internal/ });
  for (const [u, re] of [["file:///etc/passwd", /http and https/], ["ftp://example.com/", /http and https/], ["https://user:pw@example.com/", /user name/], ["https://example.com:8443/", /port/], ["not a url", /full web address/]])
    await assert.rejects(fetcher.fetchPage(u), { status: 400, message: re }, u);
});

test("web addresses: pages, text and PDFs are read; other content, errors, redirects and size are handled", async t => {
  const base = await page(t, (req, res) => {
    const routes = {
      "/page": () => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<title>KBA 1</title><p>Hello</p>"); },
      "/txt": () => { res.writeHead(200, { "content-type": "text/plain" }); res.end("plain text"); },
      "/pdf": () => { res.writeHead(200, { "content-type": "application/pdf" }); res.end("%PDF-1.4 fake"); },
      "/json": () => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); },
      "/missing": () => { res.writeHead(404); res.end("no"); },
      "/hop1": () => { res.writeHead(302, { location: "/hop2" }); res.end(); },
      "/hop2": () => { res.writeHead(302, { location: "/page" }); res.end(); },
      "/loop": () => { res.writeHead(302, { location: "/loop" }); res.end(); },
      "/file": () => { res.writeHead(302, { location: "file:///etc/passwd" }); res.end(); },
      "/big": () => { res.writeHead(200, { "content-type": "text/plain" }); res.end(Buffer.alloc(5 * 1024 * 1024 + 10, 97)); },
    };
    (routes[req.url] || routes["/missing"])();
  });
  const get = (p, o = { allowPrivate: true }) => fetcher.fetchPage(base + p, o);
  assert.deepEqual([(await get("/page")).type, (await get("/txt")).type, (await get("/pdf")).type], ["html", "text", "pdf"]);
  assert.equal((await get("/hop1")).type, "html");                                   // two redirects are followed
  await assert.rejects(get("/json"), { status: 415 });
  await assert.rejects(get("/missing"), { status: 502, message: /404/ });
  await assert.rejects(get("/loop"), { status: 502, message: /too many/ });
  await assert.rejects(get("/file"), { status: 400, message: /http and https/ });   // a redirect cannot leave http(s)
  await assert.rejects(get("/big"), { status: 413 });
  await assert.rejects(fetcher.fetchPage(base + "/page"), { status: 400 });          // without the test switch, loopback is refused
});

test("HTML is turned into the readable text and the scripts, menus and ads are left out", () => {
  const { title, text } = fetcher.htmlToText(`<html><head><title>Fix &amp; Guide</title><script>var x = "secret()"</script></head><body>
    <nav>Home | Products</nav><main><h1>Position <b>Management</b></h1><p>Managers cannot see the new&nbsp;joiner.</p>
    <ul><li>Open Admin Center</li><li>Select Manage Permission Roles</li></ul><table><tr><td>Role</td><td>HR admin</td></tr></table>
    <style>.x{color:red}</style><p>Done &#8211; &lt;saved&gt; &#x41;.</p>${"<p>filler text for length. </p>".repeat(10)}</main><footer>Copyright</footer></body></html>`);
  assert.equal(title, "Fix & Guide");
  for (const gone of ["secret()", "Home | Products", "color:red", "Copyright"]) assert.ok(!text.includes(gone), gone);
  for (const kept of ["Position Management", "Managers cannot see the new joiner.", "- Open Admin Center", "- Select Manage Permission Roles", "Role | HR admin", "<saved> A."])
    assert.ok(text.includes(kept), kept);
});

test("SuccessFactors relevance: needs the model's quoted evidence and the vocabulary, or a text full of SuccessFactors terms", async t => {
  stubKb(t);
  const sf = "The manager cannot see the job information of a new joiner in Employee Central. Grant the Role-Based Permissions access in Admin Center.";
  const ask = out => t.mock.method(llm, "sapRelated", async () => out);
  ask({ related: true, evidence: "cannot see the job information of a new joiner in Employee Central", reason: "" });
  assert.deepEqual((await magic.sapCheck(sf)).related, true);
  // Invented evidence is not accepted, unless the text itself is full of SuccessFactors vocabulary.
  ask({ related: true, evidence: "this sentence is not in the text", reason: "" });
  assert.equal((await magic.sapCheck("A note about Employee Central.")).related, false);
  ask({ related: false, evidence: "", reason: "It is about a recipe" });
  const recipe = await magic.sapCheck("Mix the flour and the sugar, then bake for forty minutes at 180 degrees.");
  assert.deepEqual([recipe.related, recipe.reason], [false, "It is about a recipe"]);
  // S/4HANA is SAP but not SuccessFactors: the model says no and the vocabulary has nothing.
  ask({ related: false, evidence: "", reason: "S/4HANA" });
  assert.equal((await magic.sapCheck("Fiori launchpad tiles in S/4HANA are missing after the upgrade of the ABAP system.")).related, false);
  // A cover page can mislead the model; a text full of SuccessFactors terms still counts.
  ask({ related: false, evidence: "", reason: "cover page" });
  assert.equal((await magic.sapCheck("SuccessFactors Employee Central Onboarding Recruiting Time Off guide for administrators")).related, true);
  // No model: the vocabulary alone decides, with a higher bar.
  t.mock.method(llm, "sapRelated", async () => null);
  assert.equal((await magic.sapCheck(sf)).related, true);
  assert.equal((await magic.sapCheck("A note about Employee Central.")).related, false);
});

test("read(): every input type becomes text, is redacted, checked, and split into sections", async t => {
  stubKb(t);
  t.mock.method(llm, "sapRelated", async () => ({ related: true, evidence: "Employee Central", reason: "" }));
  const body = "The manager cannot see the new joiner in Employee Central. Contact jane.doe@example.com. Grant the Role-Based Permissions access.";
  const text = await magic.read({ kind: "text", text: body, file: "note.txt" });
  assert.equal(text.sap.related, true);
  assert.ok(text.sections.length === 1 && !text.sections[0].includes("jane.doe@example.com") && text.sections[0].includes("[redacted]"));
  const html = await magic.read({ kind: "text", text: "<div><h1>Fix</h1><p>" + body + "</p><script>x()</script></div>" });
  assert.deepEqual([html.via, html.sections[0].includes("x()")], ["HTML parser", false]);
  ocr.setEngine(async () => ({ text: "Error: " + body, confidence: 90 }));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]).toString("base64");
  assert.match((await magic.read({ kind: "image", data: png })).via, /OCR/);
  stt.setEngine(async () => body);
  assert.match((await magic.read({ kind: "audio", data: Buffer.alloc(64000, 1).toString("base64") })).via, /Whisper/);
  t.mock.method(fetcher, "fetchPage", async u => ({ url: u, type: "html", body: Buffer.from("<title>KBA</title><p>" + body + "</p>"), charset: "utf-8" }));
  const url = await magic.read({ kind: "url", url: "https://example.com/kba" });
  assert.deepEqual([url.name, url.url, url.sap.related], ["KBA", "https://example.com/kba", true]);
  // Not about SuccessFactors: no sections are returned, so nothing is drafted.
  t.mock.method(llm, "sapRelated", async () => ({ related: false, evidence: "", reason: "A recipe" }));
  const no = await magic.read({ kind: "text", text: "Mix the flour and the sugar, then bake for forty minutes at 180 degrees until golden." });
  assert.deepEqual([no.sap.related, no.sections], [false, []]);
  // Bad input.
  await assert.rejects(magic.read({ kind: "pdf", data: Buffer.from("not a pdf").toString("base64") }), { status: 400, message: /not a PDF/ });
  await assert.rejects(magic.read({ kind: "movie" }), { status: 400 });
  await assert.rejects(magic.read({ kind: "text", text: "  " }), { status: 400 });
  await assert.rejects(magic.read({ kind: "text", text: "too short" }), { status: 422 });
  ocr.setEngine(async () => ({ text: "", confidence: 5 }));
  await assert.rejects(magic.read({ kind: "image", data: png }), { status: 422 });
  t.mock.method(llm, "sapRelated", async () => ({ related: true, evidence: "Employee Central", reason: "" }));
  const long = Array.from({ length: 200 }, (_, i) => `Employee Central step ${i} ` + "word ".repeat(150)).join("\n");
  const big = await magic.read({ kind: "text", text: long });
  assert.ok(big.sections.length === magic.MAX_SECTIONS && big.truncated && big.sections.every(s => s.length <= 3100));
});

test("draft(): Qwen's rewrite is verified against the source before it joins the review queue", async t => {
  stubKb(t);
  const doc = "Managers cannot see the job information of a new joiner who starts next month.\nCause: the Role-Based Permission for future-dated job information is missing.\nResolution: In Admin Center open Manage Permission Roles and grant the Future-dated Job Information permission, then ask the manager to sign in again.";
  const rewrite = (over = {}) => ({ subject: "Manager cannot see job information of a new joiner", symptoms: "A manager cannot see the job information of a new joiner who starts next month.",
    cause: "The role-based permission for future-dated job information is missing.",
    fix: "Open Manage Permission Roles in Admin Center\nGrant the Future-dated Job Information permission\nAsk the manager to sign in again",
    cat: "02", newArea: "", module: "", fixQuote: "In Admin Center open Manage Permission Roles and grant the Future-dated Job Information permission, then ask the manager to sign in again.",
    causeQuote: "the Role-Based Permission for future-dated job information is missing", ...over });
  const classified = []; let inspected;
  t.mock.method(gate1, "classify", async s => { classified.push(s); return { label: "genuine", probability: 0.9 }; });
  t.mock.method(verification, "inspect", async (d, o) => { inspected = o; return { draft: d, gate: { status: "verified", verdict: "pass", errors: [], flags: [], notes: [], changes: {}, similar: [], hash: verification.hash(d) } }; });
  let sent; const answer = list => t.mock.method(llm, "rewriteCases", async text => { sent = text; return list; });

  // A faithful rewrite is kept as Qwen wrote it, and goes through Gate 1, Gate 4 and the extra checks.
  answer([rewrite()]);
  const ok = await magic.draft({ text: doc + " Contact jane.doe@example.com", kind: "pdf", file: "kba.pdf", url: "https://example.com/kba" });
  assert.ok(!sent.includes("jane.doe@example.com"), "the text Qwen sees is redacted");
  assert.equal(ok.records.length, 1);
  const [r] = ok.records;
  assert.deepEqual([r.kind, r.file, r.label, r.draft.url, r.draft.cat], ["magic", "kba.pdf", "genuine", "https://example.com/kba", "02"]);
  assert.match(r.draft.fix, /^Open Manage Permission Roles in Admin Center\nGrant /);
  assert.equal(r.source.fix, rewrite().fixQuote, "the source keeps the exact quote for the reviewer");
  assert.equal(r.magic.via, "pdf");
  assert.ok(r.magic.terms.includes("role-based permission"));
  assert.ok(classified.length === 1 && inspected.source.notes === doc.replace(" Contact jane.doe@example.com", "") + " Contact [redacted]");
  assert.ok(["ready", "review"].includes(r.state));

  // A rewrite that adds an invented detail falls back to the quoted original, and says so.
  answer([rewrite({ fix: "Open Manage Permission Roles\nGrant permission 4471 to the HR administrator group\nRestart the instance" })]);
  const fell = (await magic.draft({ text: doc, kind: "text" })).records[0];
  assert.equal(fell.draft.fix, rewrite().fixQuote);
  assert.match(fell.magic.notes.join(" "), /quoted original/);
  // Invented symptoms, or a fix that is not quoted from the source, are dropped, and the reason is reported.
  answer([rewrite({ symptoms: "Everyone in the company lost access to payroll reports in production after patch 2201." }), rewrite({ fixQuote: "Reinstall the whole instance" })]);
  const dropped = await magic.draft({ text: doc, kind: "text" });
  assert.equal(dropped.records.length, 0);
  assert.equal(dropped.skipped.length, 2);
  assert.match(dropped.skipped.join(" "), /symptoms contain details/);
  assert.match(dropped.skipped.join(" "), /not quoted/);
  // An http address is not kept as the source link; a bad subject is rebuilt from the symptoms.
  answer([rewrite({ subject: "ZZ" })]);
  const plain = (await magic.draft({ text: doc, kind: "text", url: "http://example.com/x" })).records[0];
  assert.deepEqual([plain.draft.url, plain.draft.subject.startsWith("A manager cannot see")], ["", true]);
  await assert.rejects(magic.draft({ text: "  ", kind: "text" }), { status: 400 });
});

test("extra gates: SuccessFactors terms, Gate 2 routing and Gate 3 relevance", t => {
  stubKb(t);
  assert.ok(gates.sapTerms("Employee Central onboarding and Time Off, plus a Role-Based Permissions role").length >= 4);
  assert.deepEqual(gates.sapTerms("The cat sat on the mat"), []);
  const none = gates.check({ subject: "Fiori tile", symptoms: "Launchpad tile missing", fix: "Assign catalog" });
  assert.match(none.flags.join(" "), /names no SuccessFactors module/);
  const own = { id: "", subject: "Manager cannot see job information", symptoms: "Manager cannot see job information of a new joiner in Employee Central", fix: "Grant access" };
  assert.deepEqual(gates.check(own).flags.filter(f => /^SuccessFactors/.test(f)), []);
  // Gate 3: a case that a ticket worded like it would select passes, even next to an equally good neighbour;
  // a case whose topic Gate 3 cannot recognise would never be selected, and is flagged.
  assert.deepEqual(gates.check(own).flags.filter(f => /^Gate 3/.test(f)), []);
  t.mock.method(rag, "search", () => [{ case: { id: "SF-02-001", subject: own.subject, symptoms: own.symptoms, module: "Employee Central" } }]);
  assert.deepEqual(gates.check(own).flags.filter(f => /^Gate 3/.test(f)), []);
  assert.match(none.flags.join(" "), /Gate 3: .*would not select this case/);
  assert.equal(gates.summary(own).gate3, "selects this case");
  assert.equal(gates.summary({ subject: "Fiori tile", symptoms: "Launchpad tile missing", fix: "x" }).gate3, "would not select this case");
  t.mock.method(rag, "triage", () => ({ categoryName: "Role-Based Permissions", categoryShare: 80, queue: "Security", priority: "P2", decision: "auto" }));
  assert.deepEqual(gates.summary(own).gate2, { area: "Role-Based Permissions", share: 80, queue: "Security", priority: "P2", decision: "auto" });
});
