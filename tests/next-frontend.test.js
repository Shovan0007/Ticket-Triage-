// The Next.js frontend: rate-limit handling, the /fallback/ copies of the original pages,
// and the pipeline carrying on when steps are rate limited.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const limiter = require("../backend/src/rate-limit");

test("rate limiter: per-key sliding window, Retry-After, and 0 turns it off", t => {
  t.after(() => { delete process.env.RATE_LIMIT_PER_MIN; limiter.reset(); });
  process.env.RATE_LIMIT_PER_MIN = "2"; limiter.reset();
  const now = 1_000_000;
  assert.equal(limiter.take("a", now), null);
  assert.equal(limiter.take("a", now + 1000), null);
  assert.equal(limiter.take("a", now + 2000), 58);
  assert.equal(limiter.take("b", now + 2000), null, "keys are independent");
  assert.equal(limiter.take("a", now + 60_001), null, "the window slides");
  const e = limiter.error(58);
  assert.equal(e.status, 429); assert.equal(e.code, "rate_limited"); assert.match(e.message, /You have been rate limited/);
  process.env.RATE_LIMIT_PER_MIN = "0";
  for (let i = 0; i < 100; i++) assert.equal(limiter.take("a", now), null);
});

test("fallback pages link to each other under /fallback/", () => {
  const { fallbackHtml } = require("../backend/server");
  const html = fallbackHtml("frontend/legacy/index.html");
  assert.doesNotMatch(html, /href="\/(knowledge_base|login|admin)\b/);
  assert.match(html, /\/fallback\/knowledge_base/);
  assert.doesNotMatch(html, /href="\/"/);
  // Shared assets keep their root paths.
  assert.match(fallbackHtml("frontend/legacy/knowledge-base.html"), /src="\/knowledge-base\.js"/);
});

test("Next samples match the original page", () => {
  const html = fs.readFileSync(path.join(__dirname, "../frontend/legacy/index.html"), "utf8");
  const original = Function("return " + html.match(/const SAMPLES=(\[[\s\S]*?\]);/)[1])();
  assert.deepEqual(require("../frontend/lib/samples.json"), original);
});

test("pipeline: rate-limited steps are skipped and the ticket still gets an answer", async () => {
  const { resolveTicket } = await import("../frontend/lib/pipeline.js");
  const { ApiError } = await import("../frontend/lib/api.js");
  const TriageEngine = require("../backend/src/engine.js");
  const kb = JSON.parse(fs.readFileSync(path.join(__dirname, "../data/kb.json"), "utf8"));
  const idx = TriageEngine.build(kb);
  const calls = [];
  const post = async url => { calls.push(url); throw new ApiError("You have been rate limited", { status: 429, code: "rate_limited", retryAfter: 30 }); };
  const views = [], traces = [], logged = [];
  await resolveTicket({
    typed: kb.cases[0].subject + ". " + kb.cases[0].symptoms, who: "Employee", fromUser: true, useLLM: true,
    env: { kb, idx, mode: "ollama", modelName: "Qwen 2.5 1.5B", modelShort: "Qwen", webEnabled: true }, post,
    ui: { current: () => true, trace: t => traces.push(t), mode: () => {}, view: v => views.push(v), last: () => {} },
    log: l => logged.push(l),
  });
  assert.ok(calls.includes("/api/retrieve"), "every step was tried");
  const t = traces.at(-1);
  assert.equal(t.q.s, "warn"); assert.equal(t.rw.s, "skip"); assert.equal(t.rt.s, "warn");
  assert.match(t.rt.n, /keyword search in the browser/);
  assert.ok(views.length && !views.some(v => v.type === "error"), "no step stopped the ticket");
  assert.ok(logged.length, "the ticket is still logged");
});

test("Gate 1 stops unsafe and nonsense, and only rewrites after clarification", async () => {
  const { resolveTicket } = await import("../frontend/lib/pipeline.js");
  async function scenario(kind, extra={}) {
    const calls=[], views=[], logged=[];
    const block={kind,reason:"Unsafe to process",questions:[{question:"Which area?",options:["Learning","Time Off"]}]};
    await resolveTicket({
      typed:"Help", who:"Employee", fromUser:true, useLLM:true, ...extra,
      env:{kb:{},mode:"ollama",modelName:"Qwen",webEnabled:false},
      ui:{current:()=>true,trace:()=>{},mode:()=>{},view:v=>views.push(v),last:()=>{}},
      log:r=>logged.push(r), post:async(path,body)=>{
        calls.push(path);
        if(extra.details) assert.match(body.ticket,/Additional details from the requester/);
        if(path==="/api/clarify")return kind?{block}:{needed:false};
        if(path==="/api/web-answer")return {block};
        if(path==="/api/rewrite")return {sap_query:"Time Off"};
        return {triage:{block:kind?block:{kind:"weak",reason:"weak"},decision:"escalate"},context:[],info:{skipped:true}};
      }
    });
    return {calls,view:views.at(-1),logged};
  }
  for(const opts of [{},{useLLM:false},{webOnly:true}]) {
    const unsafe=await scenario("unsafe",opts);
    assert.equal(unsafe.calls.length,1);
    assert.equal(unsafe.view.type,"banner");
    assert.equal(unsafe.view.dec,"blocked");
    assert.deepEqual(unsafe.logged.map(r=>r.decision),["blocked"]);
    const nonsense=await scenario("nonsense",opts);
    assert.equal(nonsense.calls.length,1);
    assert.equal(nonsense.view.type,"nonsense");
    assert.equal(nonsense.logged.length,0,"nonsense is never logged");
  }
  assert.equal((await scenario("unclear")).view.type,"questions");
  assert.equal((await scenario("unrelated")).view.type,"gate");
  assert.deepEqual((await scenario(null)).calls,["/api/clarify","/api/retrieve"]);
  assert.deepEqual((await scenario(null,{details:"Time Off"})).calls,["/api/rewrite","/api/retrieve"]);
});

test("pipeline: webOnly skips the knowledge base and only calls the web search", async () => {
  const { resolveTicket } = await import("../frontend/lib/pipeline.js");
  const calls = [];
  const post = async (url, body) => {
    calls.push(url);
    assert.equal(body.query, "");
    return { sources: [{ id: "W1", title: "SAP KBA", url: "https://me.sap.com/notes/1", tier: "official", domain: "me.sap.com" }],
      answer: null, grounding: null, decision: "escalate", confidence: 0, note: "No model was used." };
  };
  const views = [], traces = [], logged = [], modes = [];
  await resolveTicket({
    typed: "Employee Central job info tab missing", who: "HR administrator", fromUser: true, useLLM: false, webOnly: true,
    env: { kb: { cases: [] }, idx: null, mode: "ollama", modelName: "Qwen 2.5 1.5B", modelShort: "Qwen", webEnabled: true }, post,
    ui: { current: () => true, trace: t => traces.push(t), mode: m => modes.push(m), view: v => views.push(v), last: () => {} },
    log: l => logged.push(l),
  });
  assert.deepEqual(calls, ["/api/web-answer"]);
  assert.deepEqual(Object.keys(traces.at(-1)).filter(k => ["q", "rw", "rt", "gen", "ver", "web"].includes(k)), ["web"]);
  assert.equal(views.at(-1).type, "web");
  assert.match(views.at(-1).note, /^Web search only/);
  assert.ok(modes.some(m => /^Web search only/.test(m)));
  assert.equal(logged.length, 1);
});
