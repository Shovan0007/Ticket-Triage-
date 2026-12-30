const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
process.env.KB_REVIEW_DIR = fs.mkdtempSync(path.join(os.tmpdir(),"kb-test-"));
process.env.KB_IMPORT_FILE = path.join(process.env.KB_REVIEW_DIR,"imported","cases.jsonl");
process.env.KB_ADMIN_TOKEN = require("node:crypto").randomUUID();
process.env.EMBED_PROVIDER = "hash";
const review = require("../backend/src/kb-review");
const gate = require("../ai/gate-1");
const db = require("../backend/src/db");
const llm = require("../backend/src/llm");
const rag = require("../backend/src/pipeline");
const source = {subject:"SuccessFactors onboarding",symptoms:"New employees cannot see the dashboard activity",
  fix:"Reassign the onboarding task from the dashboard.",status:"Resolved",id:"1234"};
test.after(()=>fs.rmSync(process.env.KB_REVIEW_DIR,{recursive:true,force:true}));

test("review validates before ingestion and stores only approved normalized cases", async t=>{
  const cases=[];
  t.mock.method(db,"loadKb",async()=>({categories:{"08":"Onboarding"},cases}));
  t.mock.method(db,"embeddingInfo",async()=>[]);
  t.mock.method(db,"insertUploaded",async rows=>{cases.push(...rows);return rows.map(r=>r.id);});
  t.mock.method(db,"vectorSearch",async()=>[]);
  const verify=t.mock.method(llm,"verifyCase",async({proposed_record:r})=>({symptoms_match_source:true,resolution_from_source:true,
    resolution_actionable:true,category_correct:true,suggested_cat:r.cat,duplicate_of:"none",conflicts_with:"none",
    subject:r.subject,symptoms:r.symptoms,issues:[],verdict:"pass"}));
  await rag.loadIndex();
  t.mock.method(gate,"classify",async text=>({label:text.includes("unsafe")?"unsafe":"genuine"}));
  const draft=t.mock.method(llm,"draftCase",async s=>({subject:s.subject,symptoms:s.symptoms,cat:"08",
    module:"Invented module",resolutionQuote:"Fabricated instructions",causeQuote:"Made up"}));
  const blocked=await review.prepare({...source,fix:""});
  assert.equal(blocked.state,"blocked");
  assert.equal(blocked.draft.fix,"");
  assert.equal(blocked.draft.module,"");
  assert.equal(blocked.draft.cause,"");
  // Every upload needs an administrator: a user cannot import directly, even a blocked draft.
  await assert.rejects(review.action({action:"save",ids:[blocked.id]}),{status:403});
  await assert.rejects(review.action({action:"save",ids:[blocked.id]},process.env.KB_ADMIN_TOKEN),{status:422});
  const edited=await review.action({action:"validate",ids:[blocked.id],draft:{...blocked.draft,fix:source.fix}},null,{username:"mia",role:"manager"});
  await assert.rejects(review.action({action:"validate",ids:[blocked.id],draft:blocked.draft},null,{username:"u",role:"user"}),{status:403});
  assert.equal(edited.state,"review");
  const unsafe=await review.prepare({...source,subject:"unsafe"});
  assert.equal(unsafe.state,"blocked");
  assert.equal(draft.mock.callCount(),1);
  await assert.rejects(review.action({action:"request",ids:[unsafe.id]},null,{username:"mia",role:"manager"}),{status:422});
  const flagged=await review.prepare({...source,status:"Open",notes:"a@example.org"});
  assert.equal(flagged.source.notes,"[redacted]");
  assert.equal(flagged.state,"review");
  const ids=[flagged.id],token=process.env.KB_ADMIN_TOKEN;
  await assert.rejects(review.action({action:"save",ids,approved:true}),{status:403});
  await review.action({action:"request",ids},null,{username:"mia",role:"manager"});
  await assert.rejects(review.action({action:"approve",ids},"wrong"),{status:403});
  assert.equal((await review.action({action:"queue"},token)).rows.length,1);
  assert.equal(cases.length,0);
  await review.action({action:"reject",ids},token);
  assert.equal((await review.action({action:"queue"},token)).rows.length,0);
  await review.action({action:"request",ids:[edited.id]},null,{username:"mia",role:"manager"});
  await review.action({action:"approve",ids:[edited.id]},token);
  assert.equal(cases.length,1);
  assert.equal(cases[0].fix,source.fix);
  assert.equal((await review.prepare(source)).state,"blocked");
  const ready=await review.prepare({...source,id:"2222",symptoms:"Another new hire cannot see payroll forms"});
  assert.equal(ready.state,"ready");
  assert.equal(ready.gate.status,"verified");
  // An administrator session (no key) may approve and import directly; a regular user may not.
  await assert.rejects(review.action({action:"save",ids:[ready.id]},null,{role:"user"}),{status:403});
  await assert.rejects(review.action({action:"queue"},null,{role:"user"}),{status:403});
  await review.action({action:"save",ids:[ready.id]},null,{role:"admin",username:"root"});
  assert.equal(cases.length,2);
  await assert.rejects(review.action({action:"save",ids:[ready.id]},token),{status:409});
  // Blocked and unsafe drafts never reach Qwen verification; every imported case is in the data folder.
  assert.ok(verify.mock.calls.every(c=>c.arguments[0].proposed_record.fix));
  const saved=require("../backend/src/kb-store").read().cases;
  assert.deepEqual(saved.map(c=>c.fix),cases.map(c=>c.fix));
  assert.equal(saved[0].origin,"review (administrator approved)");
  assert.equal(saved[1].verification.verdict,"pass");

  // The old demo switch no longer lets the uploader approve: every upload waits for an administrator.
  const demo=await review.prepare({...source,id:"3333",status:"Open",symptoms:"Onboarding tasks vanish for rehired employees"});
  process.env.KB_USER_REVIEW="1";
  try {
    assert.equal(review.mode(),"admin");
    await assert.rejects(review.action({action:"save",ids:[demo.id]}),{status:403});
    // Users cannot upload; managers can send drafts for approval.
    await assert.rejects(review.action({action:"request",ids:[demo.id]},null,{username:"jo",role:"user"}),{status:403});
    await review.action({action:"request",ids:[demo.id]},null,{username:"jo",role:"manager"});
    const queued=(await review.action({action:"queue"},token)).rows;
    assert.equal(queued.length,1);
    assert.equal(queued[0].submittedBy,"jo");
    assert.equal(cases.length,2);
  } finally { delete process.env.KB_USER_REVIEW; }
});

test("documents: Qwen extracts cases, and only resolutions quoted from the document survive", async t=>{
  t.mock.method(db,"loadKb",async()=>({categories:{"08":"Onboarding"},cases:[]}));
  t.mock.method(db,"embeddingInfo",async()=>[]);
  t.mock.method(db,"vectorSearch",async()=>[]);
  t.mock.method(llm,"verifyCase",async({proposed_record:r})=>({symptoms_match_source:true,resolution_from_source:true,
    resolution_actionable:true,category_correct:true,suggested_cat:r.cat,duplicate_of:"none",conflicts_with:"none",
    subject:r.subject,symptoms:r.symptoms,issues:[],verdict:"pass"}));
  t.mock.method(llm,"nameArea",async()=>"");
  await rag.loadIndex();
  t.mock.method(gate,"classify",async()=>({label:"genuine"}));
  const text="Payroll note. Payslips are not visible in the self service tile after the payroll run. "+
    "Resolution: Correct the publication date in the payroll schedule and rerun the publication job.";
  t.mock.method(llm,"extractCases",async()=>[
    {subject:"Payslips not visible",symptoms:"Payslips are not visible in the self service tile after the payroll run.",cat:"00",
     newArea:"Payroll Payslips",module:"",resolutionQuote:"Correct the publication date in the payroll schedule and rerun the publication job.",causeQuote:""},
    {subject:"Payslip PDF blank",symptoms:"The payslip PDF is blank.",cat:"00",newArea:"",module:"Payroll",
     resolutionQuote:"Clear the browser cache and reinstall Adobe Reader.",causeQuote:"Invented cause text"}]);
  const out=await review.extract(text,"note.html");
  assert.equal(out.found,2);
  const [good,invented]=out.records;
  assert.equal(good.kind,"document");
  assert.equal(good.file,"note.html");
  assert.equal(good.draft.fix,"Correct the publication date in the payroll schedule and rerun the publication job.");
  assert.equal(good.draft.cat,"Payroll Payslips");          // new issue area from Qwen's name
  assert.notEqual(good.state,"blocked");
  assert.equal(invented.draft.fix,"");                       // not in the document: dropped
  assert.equal(invented.draft.cause,"");
  assert.equal(invented.draft.module,"");                    // quotes shorter than 8 characters are not trusted
  assert.equal(invented.state,"blocked");
  await assert.rejects(review.extract("  ","x"),{status:400});
});
