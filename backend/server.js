// Ticket triage & resolution agent: Next.js frontend (frontend/), API endpoints, and the original HTML
// pages kept under /fallback/. Run: npm start   (needs Postgres with the knowledge base loaded: see README)
require("./src/env");
const http = require("http");
const fs = require("fs");
const path = require("path");
const llm = require("./src/llm");
const { importCases } = require("./src/import-cases");
const review = require("./src/kb-review");
const files = require("./src/kb-files");
const users = require("./src/users");
const { maxBytes } = require("./src/case-sheet");
const db = require("./src/db");
const web = require("./src/web-search");
const retrain = require("./src/gate1-train");
const gate1Feedback = require("./src/gate1-feedback");
const gate1 = require("../ai/gate-1");
const limiter = require("./src/rate-limit");
const ocr = require("./src/ocr");
const stt = require("./src/stt");
const magic = require("./src/magic-import");
const rag = require("./src/pipeline");
const { selectCases } = rag;
const { rewritePrompt, generatePrompt, generationCases } = require("./src/prompts");

const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;
const WHO = ["Employee", "Manager", "HR administrator", "Recruiter", "Learning administrator"];
const DECISIONS = ["auto", "review", "escalate", "blocked"];
const FEEDBACK = ["Resolved", "Wrong answer", "Escalated"];

// Scripts and images used by both frontends (the spreadsheet worker and the fallback pages).
const STATIC = {
  "/knowledge-base.js": ["frontend/legacy/knowledge-base.js", "text/javascript; charset=utf-8"],
  "/case-sheet.js": ["backend/src/case-sheet.js", "text/javascript; charset=utf-8"],
  "/import.js": ["frontend/legacy/import.js", "text/javascript; charset=utf-8"],
  "/magic-import.js": ["frontend/legacy/magic-import.js", "text/javascript; charset=utf-8"],
  "/sheet-worker.js": ["frontend/legacy/sheet-worker.js", "text/javascript; charset=utf-8"],
  "/xlsx.js": ["node_modules/xlsx/dist/xlsx.full.min.js", "text/javascript; charset=utf-8"],
  "/architecture": ["frontend/legacy/Architecture-Qwen.html", "text/html; charset=utf-8"],
  "/assets/ink-business-solutions.png": ["frontend/assets/ink-business-solutions.png", "image/png"],
  "/assets/sap-gold-partner.png": ["frontend/assets/sap-gold-partner.png", "image/png"],
  "/favicon.ico": ["frontend/assets/ink-business-solutions.png", "image/png"],
  "/assets/qwen.png": ["frontend/assets/qwen.png", "image/png"],
  "/account.js": ["frontend/legacy/account.js", "text/javascript; charset=utf-8"],
  "/gate2.js": ["ai/gate-2/index.js", "text/javascript; charset=utf-8"],
  "/engine.js": ["backend/src/engine.js", "text/javascript; charset=utf-8"],
};

// The original HTML frontend, still available at /fallback/... Its links are rewritten to stay
// inside /fallback (API, script and image paths are shared and left alone).
const FALLBACK = {
  "/fallback": "frontend/legacy/index.html", "/fallback/": "frontend/legacy/index.html", "/fallback/index.html": "frontend/legacy/index.html",
  "/fallback/knowledge_base": "frontend/legacy/knowledge-base.html", "/fallback/knowledge_base/": "frontend/legacy/knowledge-base.html",
  "/fallback/login": "frontend/legacy/auth.html", "/fallback/signup": "frontend/legacy/auth.html", "/fallback/pending": "frontend/legacy/auth.html",
  "/fallback/admin/login": "frontend/legacy/auth.html", "/fallback/admin": "frontend/legacy/admin.html",
};
function fallbackHtml(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8")
    .replace(/(["'`(=])\/(?=(?:#|login|signup|pending|admin|knowledge_base)\b)/g, "$1/fallback/")
    .replace(/(["'`])\/\1/g, "$1/fallback/$1");
}
// Old addresses of pages that moved in the Next.js frontend.
const MOVED = { "/knowledge_base": "/knowledge-base/import", "/knowledge_base/": "/knowledge-base/import", "/index.html": "/" };

function send(res, code, body, type = "application/json", headers = {}) {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const fail = (status, message) => Object.assign(new Error(message), { status });

function readBody(req, limit = 50_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else reject(fail(413, "Request too large. Split the data into smaller batches."));
    });
    req.on("error", reject);
    req.on("end", () => {
      if (size > limit) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(fail(400, "Invalid JSON")); }
    });
  });
}
// PDF text for document drafting, extracted locally with pdf.js (unpdf). Nothing leaves the machine.
async function pdfText(data) {
  const bytes = Buffer.from(typeof data === "string" ? data : "", "base64");
  if (!bytes.length || bytes.length > maxBytes) throw fail(400, "Choose a PDF up to 5 MB.");
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw fail(400, "This file is not a PDF.");
  const { getDocumentProxy, extractText } = await import("unpdf");
  let result;
  try { result = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false }); }
  catch { throw fail(400, "Could not read this PDF. Use an unprotected PDF with selectable text."); }
  const pages = (Array.isArray(result.text) ? result.text : [result.text]).map(t => String(t || "").trim());
  if (!pages.join("").trim()) throw fail(400, "This PDF has no selectable text (it may be scanned). Paste its text instead.");
  return { text: pages.join("\n\n"), pages: result.totalPages };
}

// Used when Qwen returns no usable questions: the areas offered are those of the closest cases.
function fallbackQuestions(candidates) {
  const areas = [...new Set(candidates.map(c => c.area).filter(a => a && a !== "General support"))].slice(0, 3);
  return [
    { question: "Which SAP SuccessFactors area is this about?", options: [...areas, "Something else"] },
    { question: "What exactly goes wrong?", options: ["An error message appears", "Data, a tab or a button is missing", "An approval or workflow goes to the wrong person", "A value or balance is wrong"] },
    { question: "Who is affected?", options: ["One user", "Several users with the same role", "Everyone"] },
  ].filter(q => q.options.length >= 2);
}

const { webAnswer } = require("./src/web-resolution");
const { documented } = require("./src/documented");

function validTicket(b) {
  const ticket = String(b.ticket || "").trim().slice(0, 4000);
  const who = WHO.includes(b.who) ? b.who : "Employee";
  if (!ticket) throw fail(400, "ticket is required");
  return { ticket, who };
}

// Open without an account: the sign-in pages (both frontends), the account API, the start script's
// health check, logos and the Next.js build assets.
const PUBLIC = new Set(["/login", "/admin/login", "/signup", "/pending", "/fallback/login", "/fallback/admin/login",
  "/fallback/signup", "/fallback/pending", "/api/auth/me", "/api/auth/signup", "/api/auth/login", "/api/auth/logout", "/api/health", "/favicon.ico"]);
const isPage = p => Object.hasOwn(FALLBACK, p) || (Object.hasOwn(STATIC, p) && STATIC[p][1].startsWith("text/html"))
  || (!p.startsWith("/api/") && !p.startsWith("/_next/") && !/\.[a-z0-9]+$/i.test(p));

// Everything else needs a verified account (administrators always pass). Pages redirect; APIs get 401/403.
// Returns the signed-in user (or {} for public paths), or false after redirecting to sign-in.
async function admit(req, res, p, search) {
  if (PUBLIC.has(p) || p.startsWith("/assets/") || p.startsWith("/_next/")) return {};
  const user = await users.current(req);
  if (user && (user.verified || user.role === "admin")) return user;
  if (req.method === "GET" && isPage(p)) {
    const pre = p.startsWith("/fallback") ? "/fallback" : "";
    const signIn = p === pre + "/admin" || p.startsWith(pre + "/admin/") ? pre + "/admin/login?next=" + encodeURIComponent(p + search)
      : pre + "/login?next=" + encodeURIComponent(p + search);
    res.writeHead(302, { Location: user ? pre + "/pending" : signIn, "Cache-Control": "no-store" });
    res.end();
    return false;
  }
  throw user ? fail(403, "Your account is waiting for an administrator to verify it.") : fail(401, "Sign in to continue.");
}

const isAdmin = user => user?.role === "admin";
const sameOrigin = req => { if (req.headers.origin && req.headers.origin !== "http://" + req.headers.host) throw fail(403, "Cross-site request refused."); };
const jsonOnly = req => { if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) throw fail(415, "Expected JSON."); };
// Expensive endpoints, limited per user (see src/rate-limit.js).
const LIMITED = new Set(["/api/clarify", "/api/rewrite", "/api/retrieve", "/api/generate", "/api/web-answer", "/api/kb/draft", "/api/kb/extract", "/api/ocr", "/api/voice", "/api/kb/magic/read", "/api/kb/magic/draft"]);
// Retrain Gate 1 after the knowledge base changes; the response reports the training status.
const retrainAfter = (result, reason) => ({ ...result, retrain: result.imported || result.removed ? retrain.trigger(reason) : retrain.status() });

async function handle(req, res, nextHandler) {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const user = await admit(req, res, p, url.search);
  if (!user) return;
  if (req.method === "POST" && LIMITED.has(p)) {
    const wait = limiter.take(user.id ? "u" + user.id : "ip" + req.socket.remoteAddress);
    if (wait) {
      // A browser may fall back to local keyword search on 429. Screen first.
      if (p === "/api/retrieve") {
        const body = await readBody(req);
        const r = await rag.screen(validTicket(body).ticket, body.confirmGate1);
        if (r.block && r.block.kind !== "weak")
          return send(res, 200, {triage:r,context:[],info:{skipped:true}});
      }
      throw limiter.error(wait);
    }
  }
  if (req.method === "GET" && Object.hasOwn(STATIC, p)) {
    const [file, type] = STATIC[p];
    return send(res, 200, fs.readFileSync(path.join(ROOT, file)), type);
  }
  if (req.method === "GET" && Object.hasOwn(FALLBACK, p)) return send(res, 200, fallbackHtml(FALLBACK[p]), "text/html; charset=utf-8");
  if (req.method === "GET" && Object.hasOwn(MOVED, p)) {
    res.writeHead(301, { Location: MOVED[p] + url.search });
    return res.end();
  }
  // Accounts and the admin's user management.
  if (req.method === "GET" && p === "/api/auth/me") return send(res, 200, { user: await users.current(req) });
  if (req.method === "GET" && p === "/api/admin/users") {
    await users.requireAdmin(req);
    return send(res, 200, { users: await users.list() });
  }
  const verifyRoute = p.match(/^\/api\/admin\/users\/(\d+)\/verified$/);
  const deleteRoute = p.match(/^\/api\/admin\/users\/(\d+)\/delete$/);
  const roleRoute = p.match(/^\/api\/admin\/users\/(\d+)\/role$/);
  const accessRoute = p.match(/^\/api\/admin\/users\/(\d+)\/kb-access$/);
  if (req.method === "POST" && (["/api/auth/signup", "/api/auth/login", "/api/auth/logout", "/api/auth/kb-request", "/api/admin/users/create"].includes(p)
      || verifyRoute || deleteRoute || roleRoute || accessRoute)) {
    // Cookie-authenticated writes: JSON only and same origin, so another site cannot submit them.
    if (req.headers.origin && req.headers.origin !== "http://" + req.headers.host) throw fail(403, "Cross-site request refused.");
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) throw fail(415, "Expected JSON.");
    const body = await readBody(req, 4000);
    if (p === "/api/auth/logout") return send(res, 200, { ok: true }, undefined, { "Set-Cookie": users.clearCookie() });
    if (verifyRoute) {
      await users.requireAdmin(req);
      return send(res, 200, { user: await users.setVerified(verifyRoute[1], body?.verified) });
    }
    if (deleteRoute) {
      const admin = await users.requireAdmin(req);
      return send(res, 200, { deleted: await users.remove(deleteRoute[1], admin) });
    }
    // Roles and knowledge base access: only administrators change them, and a user can only ask.
    if (roleRoute) {
      const admin = await users.requireAdmin(req);
      return send(res, 200, { user: await users.setRole(roleRoute[1], body?.role, admin) });
    }
    if (accessRoute) {
      await users.requireAdmin(req);
      return send(res, 200, { user: await users.setKbAccess(accessRoute[1], body?.access) });
    }
    if (p === "/api/admin/users/create") {
      await users.requireAdmin(req);
      return send(res, 201, { user: await users.createByAdmin(body) });
    }
    if (p === "/api/auth/kb-request") return send(res, 200, { user: await users.requestKbAccess(await users.current(req)) });
    const user = p === "/api/auth/signup" ? await users.signup(body) : await users.login(body, req.socket.remoteAddress);
    // The administrator sign-in only lets administrators in; nobody else gets a session from it.
    if (p === "/api/auth/login" && body?.admin === true && user.role !== "admin") throw fail(403, "This account is not an administrator. Use the normal sign-in.");
    return send(res, p === "/api/auth/signup" ? 201 : 200, { user }, undefined, { "Set-Cookie": users.sessionCookie(users.issue(user.id)) });
  }

  // Viewing the knowledge base needs an administrator's grant (administrators always have it).
  if (req.method === "GET" && p === "/api/kb/files") {
    if (!users.can.kb(user)) throw fail(403, "You do not have knowledge base access. Request it from an administrator.");
    return send(res, 200, { ...files.list(), canDelete: isAdmin(user) });
  }
  if (req.method === "POST" && ["/api/kb/import","/api/kb/draft","/api/kb/review","/api/kb/extract","/api/kb/pdf","/api/kb/files/delete"].includes(p)) {
    // admit() already required a verified account; colleagues on the network may import too.
    // Same-origin only, so another site cannot post into the knowledge base with their cookie.
    if (req.headers.origin && req.headers.origin !== "http://" + req.headers.host)
      throw fail(403, "Cross-site request refused.");
    if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || ""))
      throw fail(415, "Expected mapped cases as JSON.");
    // Drafting an upload is for managers and administrators. Users cannot add to the knowledge base.
    if (["/api/kb/draft", "/api/kb/extract", "/api/kb/pdf"].includes(p) && !users.can.upload(user)) throw fail(403, "Only managers and administrators can upload to the knowledge base.");
    const body = await readBody(req, p === "/api/kb/import" ? maxBytes : p === "/api/kb/pdf" ? Math.ceil(maxBytes * 4 / 3) + 4096 : 80000);
    if (!body || typeof body !== "object") throw fail(400,"Expected a JSON object.");
    if (p === "/api/kb/draft") return send(res,200,await review.prepare(body.ticket, body.file));
    if (p === "/api/kb/extract") return send(res,200,await review.extract(body.text, body.file));
    if (p === "/api/kb/pdf") return send(res,200,await pdfText(body.data));
    const who = user.username || "administrator key";
    if (p === "/api/kb/files/delete") {
      review.authorize(req.headers["x-kb-admin"], user);
      const removed = await files.remove(body);
      return send(res,200,retrainAfter(removed, `Deleted data file ${removed.label || ""} (${who})`.replace("  "," ")));
    }
    if (p === "/api/kb/review") {
      const result = await review.action(body, req.headers["x-kb-admin"], user);
      if (!["approve","save"].includes(body.action)) return send(res,200,result);
      return send(res,200,retrainAfter(result, `Approved ${result.imported} uploaded case${result.imported === 1 ? "" : "s"} (${who})`));
    }
    // Direct ingestion of already curated template records is administrator-only.
    review.authorize(req.headers["x-kb-admin"], user);
    const result = await importCases(body?.cases, { approved: true, origin: "direct (administrator)" });
    return send(res, result.imported ? 201 : 200, retrainAfter(result, `Imported ${result.imported} case${result.imported === 1 ? "" : "s"} directly (${who})`));
  }
  // Magic import: any input (PDF, web address, image, audio, text) -> checked for SuccessFactors relevance -> Qwen rewrites
  // it into drafts that join the same review queue and need the same administrator approval as every other upload.
  if (req.method === "POST" && (p === "/api/kb/magic/read" || p === "/api/kb/magic/draft")) {
    sameOrigin(req); jsonOnly(req);
    if (!users.can.upload(user)) throw fail(403, "Only managers and administrators can upload to the knowledge base.");
    const body = await readBody(req, p.endsWith("/read") ? Math.ceil(maxBytes * 4 / 3) + 4096 : 80000);
    if (!body || typeof body !== "object") throw fail(400, "Expected a JSON object.");
    return send(res, 200, p.endsWith("/read") ? await magic.read(body) : await magic.draft(body));
  }
  // Administrator: Gate 1 retraining status and a manual retrain.
  if (req.method === "GET" && p === "/api/admin/gate1") {
    await users.requireAdmin(req);
    const [monitor, feedback] = await Promise.all([gate1Feedback.monitor().catch(() => ({ available: false })), gate1Feedback.counts().catch(() => ({ available: false }))]);
    return send(res, 200, { ...retrain.status(), monitor, feedback });
  }
  // Administrator: the Gate 1 review queue (tickets where people disagreed with Gate 1).
  if (req.method === "GET" && p === "/api/admin/gate1/feedback") {
    await users.requireAdmin(req);
    return send(res, 200, await gate1Feedback.list(url.searchParams.get("status") || "pending", Number(url.searchParams.get("limit")) || 100, url.searchParams.get("signal") || ""));
  }
  // Administrator: label a saved ticket for Gate 1 from the ticket history (catches tickets Gate 1 wrongly passed).
  if (req.method === "GET" && p === "/api/admin/gate1/ticket-labels") {
    await users.requireAdmin(req);
    return send(res, 200, await gate1Feedback.ticketLabels());
  }
  if (req.method === "POST" && p === "/api/admin/gate1/ticket-label") {
    sameOrigin(req); jsonOnly(req);
    const admin = await users.requireAdmin(req);
    const body = await readBody(req, 2000);
    const out = await gate1Feedback.adminLabel(Number(body?.ticketId), body?.label, admin.username, gate1.classify);
    const due = out.untrained >= gate1Feedback.BATCH;
    return send(res, 200, { ...out, retrain: due ? retrain.trigger(`${out.untrained} new Gate 1 feedback labels (${admin.username})`) : retrain.status() });
  }
  if (req.method === "POST" && p === "/api/admin/gate1/feedback/confirm") {
    sameOrigin(req); jsonOnly(req);
    const admin = await users.requireAdmin(req);
    const body = await readBody(req, 20000);
    const out = await gate1Feedback.confirmMany(Array.isArray(body?.ids) ? body.ids.map(Number) : [], admin.username);
    const due = out.confirmed > 0 && out.untrained >= gate1Feedback.BATCH;
    return send(res, 200, { feedback: out, retrain: due ? retrain.trigger(`${out.untrained} new Gate 1 feedback labels (${admin.username})`) : retrain.status() });
  }
  const feedbackRoute = p.match(/^\/api\/admin\/gate1\/feedback\/(\d+)$/);
  if (req.method === "POST" && feedbackRoute) {
    sameOrigin(req); jsonOnly(req);
    const admin = await users.requireAdmin(req);
    const body = await readBody(req, 2000);
    const counts = await gate1Feedback.review(Number(feedbackRoute[1]), body || {}, admin.username);
    // Enough new labels: retrain so they take effect (one run at a time; trigger() queues otherwise).
    const due = body?.action === "label" && counts.untrained >= gate1Feedback.BATCH;
    return send(res, 200, { feedback: counts, retrain: due ? retrain.trigger(`${counts.untrained} new Gate 1 feedback labels (${admin.username})`) : retrain.status() });
  }
  if (req.method === "POST" && p === "/api/admin/gate1/retrain") {
    sameOrigin(req);
    const admin = await users.requireAdmin(req);
    return send(res, 202, retrain.trigger(`Manual retrain (${admin.username})`));
  }

  // Knowledge base for the browser (KB tab, live accuracy figures, citation check), served from Postgres
  if (req.method === "GET" && (p === "/kb.json" || p === "/api/cases")) return send(res, 200, rag.kb());

  if (req.method === "GET" && p === "/api/health") {
    let emb = [];
    try { emb = await db.embeddingInfo(); } catch { /* reported as db:false below */ }
    return send(res, 200, { ok: true, llm: llm.mode, models: { rewrite: llm.FAST_MODEL, generate: llm.MAIN_MODEL },
      db: emb.length > 0, cases: rag.kb().cases.length, embeddings: emb, review: review.mode(), web: await web.health(), ocr: ocr.available(), voice: stt.available(), magic: true,
      rateLimitPerMinute: limiter.limit(), gate1: { retraining: retrain.status().running } });
  }
  // Screenshot of an error message -> its text (OCR on this server). Any verified user may use it; the
  // image is read in memory and never stored. The person reviews the text before it joins the ticket.
  if (req.method === "POST" && p === "/api/ocr") {
    sameOrigin(req); jsonOnly(req);
    const body = await readBody(req, Math.ceil(maxBytes * 4 / 3) + 4096);
    const out = await ocr.read(body.data);
    if (!out.readable) return send(res, 200, out);
    // Qwen turns the noisy text into a clean ticket for the input bar. If the model is off or fails, the
    // cleaned text itself is offered instead, so the person is never left with nothing.
    const typed = String(body.typed || "").slice(0, 1000);
    // The person can choose between Qwen's draft (ticket) and the cleaned text exactly as read (asRead).
    const asRead = (typed.trim() ? typed.trim() + "\n\n" : "") + "Error shown on screen: " + out.text.slice(0, 500);
    try {
      const d = await llm.ticketFromScreenshot(out.text, typed);
      if (d.usable) return send(res, 200, { ...out, ticket: d.ticket, asRead, drafted: true });
      // Qwen's pick did not check out. If the text still looks like an error, offer it as it is; else say it is unclear.
      if (!d.errorLike) return send(res, 200, { ...out, ticket: "", drafted: false, unclear: true });
    } catch (e) {
      if (e.code !== "llm_off") console.error("[ocr ticket]", e.message);
    }
    return send(res, 200, { ...out, ticket: asRead, asRead, drafted: false });
  }
  // A spoken ticket -> its text (Whisper on this server), then Qwen cuts it down to the problem statement. Same flow
  // as screenshots: any verified user may use it, nothing is stored, and the person can choose between Qwen's
  // draft and the transcript exactly as heard before pressing Resolve.
  if (req.method === "POST" && p === "/api/voice") {
    sameOrigin(req); jsonOnly(req);
    const body = await readBody(req, Math.ceil(stt.MAX_BYTES * 4 / 3) + 4096);
    const out = await stt.transcribe(body.data);
    if (!out.readable) return send(res, 200, out);
    const typed = String(body.typed || "").slice(0, 1000);
    const asRead = (typed.trim() ? typed.trim() + "\n\n" : "") + out.text;
    try {
      const d = await llm.ticketFromSpeech(out.text, typed);
      if (d.usable) return send(res, 200, { ...out, ticket: d.ticket, asRead, drafted: true });
      if (!d.enough) return send(res, 200, { ...out, ticket: "", drafted: false, unclear: true });
    } catch (e) {
      if (e.code !== "llm_off") console.error("[voice ticket]", e.message);
    }
    return send(res, 200, { ...out, ticket: asRead, asRead, drafted: false });
  }
  // Clarifying questions with options, asked before retrieval when the ticket leaves the fix open.
  if (req.method === "POST" && p === "/api/clarify") {
    const body = await readBody(req);
    const { ticket, who } = validTicket(body);
    const r = await rag.screen(ticket, body.confirmGate1);
    // Unsafe, unrelated or nonsense tickets go through the Gate 1 flow; vague SAP tickets get questions.
    if (r.block?.kind === "unclear") return send(res, 200, {block:r.block, needed:true, questions:r.block.questions, source:"standard"});
    if (r.block && r.block.kind !== "weak") return send(res, 200, { block: r.block, needed: false, questions: [] });
    if (body.confirmGate1 === true && (r.gate1.needsDetails || r.gate1.label === "unrelated"))
      return send(res,200,{needed:false,questions:[],reason:"proceed anyway"});
    if (body.answered === true) return send(res, 200, { needed: false, questions: [], reason: "already answered" });
    // Same relevance gate as retrieval: a strong keyword score only counts if the case also matches the symptom.
    if (!r.block && r.decision === "auto" && r.confidence >= 75 && selectCases(ticket, r.matches.map(m => m.case)).selected.some(c => c.id === r.best.case.id))
      return send(res, 200, { needed: false, questions: [], reason: "confident match" });
    // Not confident: Qwen writes questions that tell the closest cases apart.
    const cats = rag.kb().categories || {};
    const candidates = rag.search(ticket, 5).map(x => ({ subject: x.case.subject, symptoms: x.case.symptoms, area: cats[x.case.cat] }));
    let questions = [];
    try { ({ questions } = await llm.clarify(ticket, who, candidates)); }
    catch (e) { if (e.code === "llm_off" || llm.mode === "mock") return send(res, 200, { needed: false, questions: [] }); console.error("[clarify]", e.message); }
    const source = questions.length ? "qwen" : "standard";
    if (!questions.length) questions = fallbackQuestions(candidates);
    return send(res, 200, { needed: true, questions, source });
  }
  // Web fallback: SearXNG over official SAP documentation first, then SAP-related web pages.
  if (req.method === "POST" && p === "/api/web-answer") {
    const body = await readBody(req);
    const { ticket, who } = validTicket(body);
    const r = await rag.screen(ticket, body.confirmGate1);
    if (r.block && r.block.kind !== "weak") return send(res, 200, { block: r.block, sources: [], answer: null, decision: r.decision, confidence: 0 });
    return send(res, 200, await webAnswer(ticket, who, String(body.query || "").slice(0, 300).trim(), body.draft !== false));
  }
  if (req.method === "POST" && p === "/api/rewrite") {
    const body = await readBody(req);
    const { ticket, who } = validTicket(body);
    const {block} = await rag.screen(ticket, body.confirmGate1);
    if (block) return send(res, 200, {block, sap_query:"", hypothetical_symptom:""});
    return send(res, 200, await llm.askJson(rewritePrompt(ticket, who), { fast: true, maxTokens: 400 }));
  }
  if (req.method === "POST" && p === "/api/retrieve") {
    const b = await readBody(req);
    const { ticket } = validTicket(b);
    const rewrites = (Array.isArray(b.queries) ? b.queries : []).map(q => String(q).slice(0, 1000)).slice(0, 2);
    const use = ["hybrid", "keyword", "vector"].includes(b.retrievers) ? b.retrievers : "hybrid";
    return send(res, 200, await rag.retrieve(ticket, rewrites, 6, use, b.confirmGate1));
  }
  if (req.method === "POST" && p === "/api/generate") {
    const body = await readBody(req);
    const { ticket, who } = validTicket(body);
    // Context comes from Postgres by case id, so the client can't inject its own "knowledge"
    const ids = (Array.isArray(body.caseIds) ? body.caseIds : []).map(String).slice(0, 8);
    const cases = generationCases(ticket, await db.casesByIds([...new Set(ids)]));
    if (!cases.length) return send(res, 400, { error: "caseIds must name knowledge-base cases" });
    const r = await rag.screen(ticket, body.confirmGate1);
    if (r.block) return send(res, 200, {answerable:false, decision:r.decision, block:r.block,
      confidence:0, steps:[], context_ids:[], matched_case_ids:[], root_cause_cites:[], missing_info:r.block.reason});
    const {selected:approved, ambiguous} = selectCases(ticket,cases);
    if (!approved.length) return send(res,200,{answerable:false,decision:"escalate",confidence:0,steps:[],context_ids:[],matched_case_ids:[],root_cause_cites:[],missing_info:r.block?.reason || "No supplied case supports this symptom."});
    const contextIds = approved.map(c => c.id);
    const answer = await llm.askJson(generatePrompt(ticket, who, approved), { maxTokens: 1800, ids: contextIds });
    if (answer.decision === "auto" && (ambiguous || r.decision !== "auto" || !contextIds.includes(r.best.case.id))) answer.decision = "review";
    return send(res, 200, { ...documented(ticket, answer, approved), context_ids: contextIds });
  }
  // Ticket log
  // The history is for administrators only. Everyone can still save their own ticket and its feedback below.
  if (req.method === "GET" && p === "/api/tickets") {
    if (!isAdmin(user)) throw fail(403, "Only administrators can view the ticket history.");
    return send(res, 200, await db.listTickets(Math.min(500, Number(url.searchParams.get("limit")) || 200)));
  }
  if (req.method === "POST" && p === "/api/tickets") {
    const b = await readBody(req);
    const { ticket, who } = validTicket({ ticket: b.text, who: b.raisedBy });
    const row = await db.saveTicket({
      text: ticket, raisedBy: who, mode: b.mode === "RAG" ? "RAG" : "Retrieval only",
      decision: DECISIONS.includes(b.decision) ? b.decision : null,
      confidence: Number.isFinite(+b.confidence) ? Math.round(+b.confidence) : null,
      priority: /^P[1-4]$/.test(b.priority) ? b.priority : null,
      caseIds: (Array.isArray(b.caseIds) ? b.caseIds : []).map(String).filter(id => rag.getCase(id)).slice(0, 8),
    });
    return send(res, 201, row);
  }
  // Administrator: delete tickets from the history.
  if (req.method === "POST" && p === "/api/tickets/delete") {
    sameOrigin(req); jsonOnly(req);
    await users.requireAdmin(req);
    const b = await readBody(req, 20000);
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number))] : [];
    if (!ids.length || ids.length > 1000 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw fail(400, "Select between 1 and 1,000 tickets.");
    const deleted = await db.deleteTickets(ids);
    return send(res, 200, { deleted, count: deleted.length });
  }
  const m = p.match(/^\/api\/tickets\/(\d+)$/);
  if (req.method === "PATCH" && m) {
    const b = await readBody(req);
    if (!FEEDBACK.includes(b.feedback)) throw fail(400, `feedback must be one of: ${FEEDBACK.join(", ")}`);
    if (!(await db.setFeedback(Number(m[1]), b.feedback))) return send(res, 404, { error: "No such ticket" });
    // A wrong answer or an escalation on a ticket Gate 1 passed goes to the Gate 1 review queue (in the background).
    gate1Feedback.onFeedback(Number(m[1]), b.feedback, gate1.classify);
    return send(res, 200, { ok: true });
  }
  if (p.startsWith("/api/") || !nextHandler) return send(res, 404, { error: "Not found" });
  // Every other page is the Next.js frontend.
  return nextHandler(req, res);
}

let nextHandler = null;
const server = http.createServer((req, res) => handle(req, res, nextHandler).catch(e => {
  const status = e.status || (e.code === "llm_off" || e.code === "db_off" || e.code === "web_off" ? 503 : 502);
  if (status >= 500) console.error(`[${req.url}]`, e.message);
  if (res.headersSent) return res.end();
  send(res, status, { error: e.message, code: e.code || (status === 429 ? "rate_limited" : undefined), retryAfter: e.retryAfter },
    undefined, e.retryAfter ? { "Retry-After": String(e.retryAfter) } : {});
}));

// The Next.js app in frontend/. A production build is used when one exists (npm run build), otherwise
// the development server compiles pages on demand. If Next.js cannot start, / sends people to /fallback/.
async function startNext() {
  if (process.env.NEXT_DISABLE === "1") return null;
  const dir = path.join(ROOT, "frontend");
  const dev = process.env.NEXT_DEV === "1" || !fs.existsSync(path.join(dir, ".next", "BUILD_ID"));
  try {
    // httpServer: Next attaches its own upgrade handler (development hot reload) to this server.
    const app = require("next")({ dev, dir, quiet: !dev, httpServer: server });
    await app.prepare();
    console.log(`Next.js frontend ready (${dev ? "development" : "production build"})`);
    return app.getRequestHandler();
  } catch (e) {
    console.error("[next] frontend unavailable, serving /fallback/:", e.message);
    return (req, res) => {
      const p = new URL(req.url, "http://localhost").pathname;
      if (p === "/") { res.writeHead(302, { Location: "/fallback/" }); return res.end(); }
      send(res, 404, "Not found. The Next.js frontend is unavailable: use /fallback/.", "text/plain; charset=utf-8");
    };
  }
}

server.on("close", rag.close);

async function start(port = PORT) {
  const kb = await rag.loadIndex();
  if (!kb.cases.length) throw new Error("The knowledge base table is empty: run `npm run build:kb && npm run db:load`");
  await users.init();   // creates the users table on databases loaded before it existed
  if (!(await gate1Feedback.init())) console.error("[gate1-feedback] tables unavailable: Gate 1 monitoring and the review queue are off");
  retrain.init(rag.kb);
  nextHandler = await startNext();
  // --local keeps the app on this machine; otherwise colleagues reach it at http://<this PC's IP>:3000.
  const host = process.argv.includes("--local") ? "127.0.0.1" : "0.0.0.0";
  await new Promise(r => server.listen(port, host, r));
  return server;
}

if (require.main === module) {
  start().then(s => console.log(`Ticket triage agent on http://localhost:${s.address().port}  (LLM: ${llm.mode}, ${rag.kb().cases.length} cases from Postgres)`))
    .catch(e => { console.error("Startup failed:", e.message); process.exit(1); });
}
module.exports = { server, start, fallbackHtml };
