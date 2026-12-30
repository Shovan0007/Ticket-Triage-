const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const html = require("node:fs").readFileSync(require.resolve("../frontend/legacy/index.html"), "utf8");
const E = require("../backend/src/engine");
const idx = E.build(require("../data/kb.json"));
test("browser loads Gate 2 before the engine and matches Node triage", () => {
  const browser = vm.createContext({window:{}});
  const files = {"gate2.js":"../ai/gate-2/index.js", "engine.js":"../backend/src/engine.js"};
  for (const [,name] of html.matchAll(/<script src="(gate2\.js|engine\.js)"><\/script>/g)) {
    vm.runInContext(require("node:fs").readFileSync(require.resolve(files[name]), "utf8"), browser);
  }
  const engine = browser.window.TriageEngine;
  const browserIndex = engine.build(require("../data/kb.json"));
  for (const q of ["blank", "quick", "My leave balance is missing"]) {
    assert.equal(JSON.stringify(engine.triage(browserIndex,q)), JSON.stringify(E.triage(idx,q)));
  }
});
const run = new vm.Script(html.slice(html.indexOf("async function run(fromUser,"), html.indexOf("function kbRender()")) + "\nrun(true)");

test("Proceed anyway submits the original ticket or partial answers without repeating questions", async () => {
  for (const answer of ["","Time Off"]) {
    const nodes={"#q":{value:"help"},"#who":{value:"Employee"},"#useAi":{checked:true}};
    const $=key=>nodes[key]??={};
    const calls=[], noop=()=>{};
    await run.runInNewContext({
      $,runId:0,mode:"mock",modelName:"mock",webEnabled:false,performance,shell:noop,trace:noop,
      showMode:noop,logTicket:noop,banner:noop,
      askQuestions:(qs,source,done)=>{nodes.proceed=()=>done(answer,true);},
      api:async(path,body)=>{
        calls.push(path);
        if(path==="/api/clarify")return {block:{kind:"unclear",questions:[]}};
        assert.equal(body.confirmGate1,true);
        assert.equal(body.ticket,answer?"help\n\nAdditional details from the requester:\nTime Off":"help");
        if(path==="/api/rewrite")return {};
        return {triage:{decision:"escalate",block:{kind:"weak",reason:"weak"}},context:[],info:{skipped:true}};
      }
    });
    assert.deepEqual(calls,["/api/clarify"]);
    await nodes.proceed();
    assert.deepEqual(calls,answer?["/api/clarify","/api/rewrite","/api/retrieve"]:["/api/clarify","/api/retrieve"]);
  }
});

test("Unrelated tickets offer confirmation while unsafe and nonsense tickets stop", async () => {
  for (const checked of [true,false]) for (const kind of ["unsafe","unrelated","nonsense"]) {
    const nodes = {"#q":{value:"original"}, "#who":{value:"Employee"}, "#useAi":{checked}};
    const $ = key => nodes[key] ??= {};
    const calls=[], logs=[], noop=()=>{};
    const block={kind,canContinue:kind==="unrelated",reason:"This request was blocked as unsafe."};
    await run.runInNewContext({
      $, runId:0, mode:"mock", modelName:"mock", webEnabled:false, performance, shell:noop, trace:noop,
      showMode:noop, esc:s=>s, banner:(_d,_c,s)=>s, logTicket:r=>logs.push(r),
      api:async (path,body)=>{
        calls.push(body.confirmGate1);
        // Clarify and rewrite both screen with Gate 1 first, as the server does.
        if(path==="/api/clarify")return body.confirmGate1?{needed:false,questions:[]}:{block,needed:false,questions:[]};
        if(path==="/api/rewrite")return body.confirmGate1?{}:{block};
        return {triage:{decision:"escalate",block:body.confirmGate1?{kind:"weak",reason:"weak"}:block},
          context:[],info:{skipped:true}};
      }
    });
    assert.deepEqual(calls,[false]);
    if(kind==="unsafe"){
      assert.match($("#res").innerHTML,/blocked as unsafe/);
      assert.equal(nodes["#gateContinue"],undefined);
      assert.equal(logs[0].decision,"blocked");
    }else if(kind==="nonsense"){
      assert.match($("#res").innerHTML,/Seriously\?/);
      assert.equal(nodes["#gateContinue"],undefined);
      assert.equal(logs.length,0,"nonsense is never logged");
    }else{
      assert.equal(logs.length,0);
      assert.match($("#res").innerHTML,/Outside SAP SuccessFactors/);
      $("#q").value="changed";
      await $("#gateContinue").onclick();
      assert.deepEqual(calls,[false,false]);
      await $("#gateContinue").onclick();
      // Only clarified requests need a search rewrite.
      assert.deepEqual(calls,checked?[false,false,true,true]:[false,false,true]);
      assert.equal(logs.length,1);
    }
  }
});

test("retrieval requires at least 50 percent for review", () => {
  for (const [query, score, decision] of [["blank", 49, "escalate"], ["quick", 50, "review"]]) {
    const result = E.triage(idx, query);
    assert.equal(result.confidence, score);
    assert.equal(result.decision, decision);
  }
});

test("unsupported tickets escalate without a generated or template fix", async () => {
  for (const value of ["nahari paya", "sai ram", "printer is jammed on floor 3", "blank"]) {
    for (const checked of [true, false]) {
      const element = { value, checked };
      const noop = () => {};
      const logs = [], calls = [];
      await run.runInNewContext({
        $: () => element, runId: 0, mode: "mock", modelName: "mock", webEnabled: false, performance,
        shell: noop, trace: noop, showMode: noop, banner: decision => decision,
        logTicket: row => logs.push(row),
        api: async path => {
          calls.push(path);
          if (path === "/api/rewrite") return { queries: ["leave balance missing"] };
          return { triage: E.triage(idx, value), context: [], info: {} };
        }
      });
      assert.equal(element.innerHTML, "escalate");
      assert.equal(logs.length, 1);
      assert.equal(logs[0].decision, "escalate");
      assert.equal(logs[0].caseIds.length, 0);
      assert.ok(!calls.includes("/api/generate"));
    }
  }
});
