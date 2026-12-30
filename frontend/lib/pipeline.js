// The ticket pipeline (ported from the original frontend/legacy/index.html run()). Framework-free so it can be
// tested in Node: it talks to the server through `post`, and to the page through `ui`:
//   ui.trace(stages)  ui.mode(text, kind)  ui.view(view)  ui.current() -> false once a newer run started
// Views are plain objects ({type: ...}) that the Resolve page renders.
// Rate limits never stop a run: the step is reported (reportRateLimit) and its fallback is used.
import { TriageEngine, applyEvidence } from "./engine.js";
import { reportRateLimit } from "./api.js";

export const STAGES = ["q", "rw", "rt", "gen", "ver", "web"];

function limited(e, what, next) {
  if (!e?.rateLimited) return false;
  reportRateLimit(what, next, e.retryAfter);
  return true;
}

// Ticket text sent to the server: the typed ticket plus the answers to the clarifying questions.
export const withDetails = (typed, details) => details ? `${typed}\n\nAdditional details from the requester:\n${details}` : typed;

// webOnly: skip the knowledge base and go straight to the SAP web search (the "Search the web" button).
export async function resolveTicket({ typed, who, fromUser, confirmGate1 = false, details = null, useLLM: wanted, webOnly = false, env, post, ui, log }) {
  const { kb, idx, mode, modelName, modelShort, webEnabled } = env;
  const text = withDetails(typed, details);
  const useLLM = !!(fromUser && mode !== "off" && wanted);
  const t = webOnly ? { useLLM, modelShort } : { useLLM, modelShort, rw: { s: "wait" }, rt: { s: "wait" }, gen: { s: "wait" }, ver: { s: "wait" } };
  const trace = () => ui.trace({ ...t });
  const alive = () => ui.current();
  let last = null;
  const save = () => { if (fromUser && last) log(last); };

  // Keep unprocessable input out of retrieval, including direct web search.
  function hold(block) {
    if (!["unsafe","nonsense","unrelated","unclear"].includes(block?.kind)) return false;
    if (t.q) t.q = { s: "skip", n: "Stopped at Gate 1" };
    if (block.kind === "unclear") {
      t.q = { s: "run", n: "Waiting for ticket details" };
      trace();
      ui.mode("A few details are missing", "warning");
      ui.view({ type: "questions", questions: block.questions, source: "standard", typed, who, webOnly });
      return true;
    }
    for (const s of webOnly ? ["web"] : ["rw", "rt", "gen", "ver"]) t[s] = { s: "skip", n: "Stopped at Gate 1" };
    trace();
    // Nonsense is not a ticket: tell the user off and keep it out of the history.
    if (block.kind === "nonsense") {
      ui.mode("Not a support ticket", "warning");
      ui.view({ type: "nonsense", note: block.reason });
      return true;
    }
    if (block.kind === "unsafe") {
      ui.mode("BLOCKED · Unsafe request", "warning");
      ui.view({ type: "banner", dec: "blocked", conf: 0, note: block.reason });
      if (fromUser) log({ text, who, decision: "blocked", conf: 0, priority: null, caseIds: [], mode: useLLM ? "RAG" : "Retrieval only" });
      return true;
    }
    ui.mode("Outside SAP SuccessFactors", "warning");
    ui.view({ type: "gate", reason: block.reason, typed, who, details, webOnly });
    return true;
  }

  if (!fromUser) ui.mode("Case preview · No model call yet", "preview");
  else ui.mode(useLLM ? modelName + " · Processing ticket" : "Retrieval only", "pending");
  const webOn = fromUser && webEnabled;
  let rewrite = null;
  const toWeb = reason => webFallback({ reason, query: rewrite?.sap_query });

  if (webOnly) {
    last = { text, who, decision: "escalate", conf: 0, priority: null, caseIds: [], mode: useLLM ? "RAG" : "Retrieval only" };
    ui.last(last);
    return webFallback({ reason: "Web search requested for this ticket.", query: "", direct: true });
  }

  /* 0. clarifying questions: asked when the knowledge base has no confident match */
  if (useLLM && details === null) {
    t.q = { s: "run", n: modelName + " is checking what is missing" }; trace();
    let cl = null;
    try { cl = await post("/api/clarify", { ticket: text, who, confirmGate1 }, { what: "Clarifying questions" }); }
    catch (e) {
      if (!alive()) return;
      t.q = limited(e, "Clarifying questions", "Skipped the questions") ? { s: "warn", n: "Rate limited · questions skipped" } : { s: "skip", n: "Check unavailable; continuing" };
    }
    if (!alive()) return;
    if (cl && hold(cl.block)) return;
    if (cl?.needed && cl.questions?.length) {
      t.q = { s: "run", n: `${cl.questions.length} question${cl.questions.length > 1 ? "s" : ""} for the requester` }; trace();
      ui.mode("Waiting for answers", "warning");
      ui.view({ type: "questions", questions: cl.questions, source: cl.source, typed, who, confirmGate1 });
      return;
    }
    if (cl) t.q = { s: "ok", n: cl.reason === "confident match" ? "Clear match in the knowledge base" : "No questions needed" };
  } else if (useLLM) t.q = { s: details ? "ok" : "skip", n: details ? "Answers added to the ticket" : "Questions skipped" };

  /* 1. query rewriting (multi-query + HyDE) */
  const queries = [];
  if (useLLM && details) {
    t.rw = { s: "run", n: mode === "mock" ? "Using sample query" : modelName + " is rewriting the ticket" }; trace();
    const t0 = performance.now();
    try {
      rewrite = await post("/api/rewrite", { ticket: text, who, confirmGate1 }, { what: "Query rewrite" });
      if (!alive()) return;
      if (hold(rewrite.block)) return;
      const q1 = String(rewrite?.sap_query || ""), q2 = String(rewrite?.hypothetical_symptom || "");
      if (q1) queries.push(q1); if (q2) queries.push(q2);
      t.rw = rewrite.block ? { s: "skip", n: "Original ticket held for escalation" }
        : { s: "ok", n: `${Math.round(performance.now() - t0)} ms · ${q1 ? (q1.length > 70 ? q1.slice(0, 70) + "…" : q1) : "no rewrite"}` };
    } catch (e) {
      if (!alive()) return;
      t.rw = limited(e, "Query rewrite", "Searched with the ticket as written") ? { s: "warn", n: "Rate limited · using the ticket as written" } : { s: "skip", n: "Rewrite failed; using the ticket as written" };
    }
  } else t.rw = { s: "skip", n: fromUser ? "Using the original ticket" : "Press Run Triage to run the full pipeline" };

  /* 2. hybrid retrieval on the server: BM25 + pgvector, reciprocal-rank fusion */
  t.rt = { s: "run", n: "Searching Postgres…" }; trace();
  let ret;
  try { ret = await post("/api/retrieve", { ticket: text, who, queries, confirmGate1 }, { what: "Hybrid search" }); }
  catch (e) {
    if (!alive()) return;
    if (!limited(e, "Hybrid search", "Used keyword search in the browser instead")) {
      t.rt = { s: "fail", n: e.message }; ui.mode("Case search failed", "warning"); trace();
      ui.view({ type: "error", message: "Retrieval failed: " + e.message });
      return;
    }
    // Same keyword engine and relevance gate as the server, run on the knowledge base in the browser.
    const r = TriageEngine.triage(idx, text);
    const context = r.matches.map((m, i) => ({ case: m.case, hits: m.hits, bm25Rank: i + 1, similarity: null }));
    if (r.best) applyEvidence(text, context, r);
    ret = { triage: r, context, info: { local: true, queries: 1 } };
  }
  if (!alive()) return;
  if (hold(ret.triage.block)) return;
  const r = ret.triage, ctx = ret.context.filter(m => m.relevant), inf = ret.info;
  t.rt = inf.local ? { s: "warn", n: `Rate limited · keyword search in the browser → top ${ctx.length}` }
    : inf.skipped ? { s: "skip", n: r.block.reason }
    : { s: inf.vector ? "ok" : "warn", n: inf.vector ? `BM25 + pgvector (${inf.model}) · ${inf.queries} quer${inf.queries > 1 ? "ies" : "y"} fused → top ${ctx.length} · top similarity ${inf.topSimilarity}` : `Keyword only: vector search failed (${inf.vectorError})` };
  trace();
  last = { text, who, decision: r.decision, conf: r.confidence, priority: r.priority, caseIds: r.best ? [r.best.case.id] : [], mode: useLLM ? "RAG" : "Retrieval only" };
  ui.last(last);

  // Rewrites and nearest neighbours can suggest cases even for unrelated input.
  if (r.decision === "escalate" || r.confidence < 50 || !ctx.length || (!useLLM && !r.bestRelevant)) {
    last.decision = "escalate"; last.caseIds = [];
    t.gen = { s: "skip", n: r.block?.reason || "No relevant keyword match" };
    t.ver = { s: "skip", n: "No draft" }; trace();
    if (webOn) return toWeb("No reliable match in the knowledge base.");
    ui.mode("Insufficient case match", "warning");
    ui.view({ type: "banner", dec: "escalate", conf: r.confidence, note: r.block?.reason || "No reliable match for the original ticket. Ask for the affected SAP screen, the action attempted and the exact error or unexpected result." });
    return save();
  }
  if (!useLLM) {
    t.gen = { s: "skip", n: "Not run" }; t.ver = { s: "skip", n: "Not run" }; trace();
    const previewText = mode === "ollama" && wanted
      ? "Select Run Triage to ask " + modelName + " for a cited answer. The preview below uses the top keyword match."
      : "Select Run Triage to run the selected mode. The preview shows the top keyword match.";
    ui.view({ type: "extractive", r, ctx, note: fromUser ? "Showing the top keyword match and a template reply." : previewText, preview: !fromUser });
    return save();
  }

  /* 3. grounded generation */
  t.gen = { s: "run", n: mode === "mock" ? "Copying top case" : "Drafting from matching cases" }; trace();
  ui.view({ type: "drafting", ctx });
  const t1 = performance.now(); let ans;
  try { ans = await post("/api/generate", { ticket: text, who, confirmGate1, caseIds: ctx.map(m => m.case.id) }, { what: "Qwen draft" }); }
  catch (e) {
    if (!alive()) return;
    const rl = limited(e, modelName + " draft", "Showed the top keyword match with a template reply");
    t.gen = { s: rl ? "warn" : "fail", n: rl ? "Rate limited · no draft" : e.message || "Could not draft an answer" }; t.ver = { s: "skip", n: "Not run" }; trace();
    ui.mode("Retrieval only · " + modelName + (rl ? " was rate limited" : " returned no draft"), "warning");
    last.mode = "Retrieval only";
    if (!r.bestRelevant) {
      last.decision = "escalate"; last.caseIds = [];
      if (webOn) return toWeb("No verified knowledge-base case.");
      ui.view({ type: "banner", dec: "escalate", conf: r.confidence, note: "No verified fallback case. Request agent assistance." });
      return save();
    }
    last.decision = r.decision = "review";
    ui.view({ type: "extractive", r, ctx, note: (rl ? "Rate limited." : "Generation failed.") + " Showing the top keyword match and a template reply." });
    return save();
  }
  if (!alive()) return;
  t.gen = { s: "ok", n: `${Math.round(performance.now() - t1)} ms · ${ans?.answerable === false ? "model says the KB does not cover this" : "answer drafted"}` };
  if (hold(ans?.block)) return;
  const supplied = ctx.map(m => m.case).filter(c => !ans.context_ids || ans.context_ids.includes(c.id));
  const sourceCount = supplied.length === 1 ? (ctx.length > 1 ? "1 exact case supplied" : "1 case supplied") : supplied.length + " cases supplied";
  ui.mode(mode === "mock" ? "Mock output · No model call" : modelName + " · Local Ollama response · " + sourceCount, mode === "mock" ? "warning" : "answer");

  /* 4. verification */
  const v = TriageEngine.verify(ans || {}, supplied);
  const nSteps = v.steps.length;
  t.ver = { s: v.outside.length || (nSteps && v.groundedSteps < nSteps) ? "warn" : "ok", n: `${v.groundedSteps}/${nSteps} steps supported · ${v.outside.length} citation${v.outside.length === 1 ? "" : "s"} outside context` };
  trace();
  const answerable = ans?.answerable !== false && nSteps > 0;
  const llmConf = Math.max(0, Math.min(100, Number(ans?.confidence) || 0));
  const conf = Math.round(0.35 * r.confidence + 0.35 * llmConf + 0.3 * v.score * 100);
  let dec = !answerable ? "escalate" : conf >= 62 ? "auto" : conf >= 40 ? "review" : "escalate";
  const why = [];
  if (ans?.missing_info?.trim()) { if (dec === "auto") dec = "review"; why.push("the model needs more information"); }
  if (!v.rootCauseGrounded && dec === "auto") { dec = "review"; why.push("the root cause needs verification"); }
  if (v.outside.length) { dec = dec === "auto" ? "review" : dec; why.push("cites a case that was not retrieved"); }
  if (nSteps && v.groundedSteps < nSteps) { dec = dec === "auto" ? "review" : dec; why.push(`${nSteps - v.groundedSteps} step${nSteps - v.groundedSteps > 1 ? "s" : ""} not supported by the cited case`); }
  if (ans?.decision === "escalate") { dec = "escalate"; why.push("the model requested escalation"); }
  if (r.decision === "review" && dec === "auto") { dec = "review"; why.push("the original ticket match needs review"); }
  if (ans?.decision === "review" && dec === "auto") { dec = "review"; why.push("the model asked for a human check"); }
  if (!answerable) why.push("the retrieved cases do not explain this symptom");
  const note = `Retrieval ${r.confidence} · model ${llmConf} · grounding ${Math.round(v.score * 100)}%${why.length ? " · held back because " + why.join(", ") : ""}`;
  const lead = kb.cases.find(c => c.id === (v.used[0] || ans?.matched_case_ids?.[0])) || r.best.case;
  Object.assign(last, { decision: dec, conf, caseIds: v.used });
  if (dec === "escalate") {
    if (!answerable && webOn) { last.caseIds = []; return toWeb("The knowledge-base cases do not explain this symptom."); }
    ui.view({ type: "banner", dec, conf, note: note + " Confirm the symptom and the documented resolution with an agent.", ctx: null });
    return save();
  }
  ui.view({ type: "answer", dec, conf, note, r, lead, ans, v, supplied, ctx, answerable });
  return save();

  /* Web fallback: the knowledge base has no answer, so search official SAP sources (SearXNG) */
  async function webFallback({ reason, query, direct = false }) {
    const kbNote = direct ? "Web search only" : "Not in the knowledge base";
    t.web = { s: "run", n: "Searching official SAP documentation" }; trace();
    ui.mode(kbNote + " · Searching SAP documentation", "pending");
    ui.view({ type: "searching", reason });
    const t0 = performance.now(); let w;
    try { w = await post("/api/web-answer", { ticket: text, who, query: query || "", confirmGate1, draft: useLLM }, { what: "SAP web search" }); }
    catch (e) {
      if (!alive()) return;
      const rl = limited(e, "SAP web search", "Escalated without a web answer");
      t.web = { s: rl ? "warn" : "fail", n: rl ? "Rate limited" : e.code === "web_off" ? "SearXNG is not running" : e.message }; trace();
      ui.mode(direct ? "Web search failed" : "Insufficient case match", "warning");
      ui.view({ type: "banner", dec: "escalate", conf: 0, note: reason + (rl ? " Web search was rate limited." : " Web search unavailable: " + e.message) });
      last.decision = "escalate"; last.caseIds = []; return save();
    }
    if (!alive()) return;
    if (hold(w.block)) return;
    if (w.rateLimited?.length) reportRateLimit("Search engines: " + w.rateLimited.join(", "), "Used the results from the other engines");
    const n = w.sources.length, a = w.answer, g = w.grounding, ok = w.decision === "review" || w.decision === "auto";
    const found = a?.steps?.length ? a.steps.filter(s => s.grounded).length : 0;
    t.web = { s: n && ok ? "ok" : "warn", n: `${Math.round(performance.now() - t0)} ms · ${n} SAP source${n === 1 ? "" : "s"}${a?.steps?.length ? ` · ${found}/${a.steps.length} steps found in the source` : ""}${w.rateLimited?.length ? " · some engines rate limited" : ""}` };
    trace();
    Object.assign(last, { decision: w.decision, conf: w.confidence, caseIds: [] });
    if (!n) {
      ui.mode("No SAP source found", "warning");
      ui.view({ type: "banner", dec: "escalate", conf: 0, note: reason + " " + (w.note || "") + " Ask for the affected SAP screen, the action attempted and the exact error.", fb: true });
      return save();
    }
    ui.mode(w.decision === "auto" ? "Resolution from official SAP documentation" :
      ok ? "Web resolution · Check before sending" : "Escalate with SAP references", ok ? "answer" : "warning");
    const src = g?.source ? w.sources.find(s => s.id === g.source) : null;
    const note = [kbNote, w.note].filter(Boolean).join(" · ");
    ui.view({ type: "web", w, src, ok, note });
    return save();
  }
}

// Template reply from a knowledge-base case (no model).
export function defaultReply(r, c, who) {
  const steps = TriageEngine.steps(c.fix);
  const reference = c.kba ? "SAP KBA " + c.kba : "Case " + c.id;
  const link = /^https:\/\//.test(c.url || "") ? c.url : "";
  return `Hello,\n\nThanks for raising this. It matches a known SAP SuccessFactors issue: "${c.subject}".\n\nWhy it happens: ${c.cause}\n\nHow to fix it${who === "Employee" || who === "Manager" ? " (your HR or system administrator will need to do this)" : ""}:\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\nReference: ${reference}${link ? " (" + link + ")" : ""}\n\nPlease reply to this ticket if the issue continues after these steps.\n\nService desk (${r.queue})`;
}
