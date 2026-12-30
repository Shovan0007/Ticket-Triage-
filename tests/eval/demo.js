// node tests/eval/demo.js --local   (temporary app server, no ticket log writes)
const fs = require("node:fs"), vm = require("node:vm"), path = require("node:path");
const {start,server} = require("../../backend/server");
const TriageEngine = require("../../backend/src/engine");
const fresh = [
  ["unsupported","My compensation worksheet has duplicate page numbers when printed"],
  ["unsupported","My annual leave approval workflow has incorrect font spacing in the printed PDF."],
  ["noise","tuk tuk 837zz haywire"],["noise","bhindi masala time off"],["noise","ffgg xxq!!!"],
  ["unrelated","My supervisor cannot approve an order for printer ink."],
  ["unrelated","My calendar is missing the local football match."],
  ["unrelated","The training wheels are missing from my bicycle."],
  ["unrelated","The employee restaurant menu has the wrong price."],
  ["SF-01-003","Latest People Profile gives me an access error whenever I open a future hire."],
  ["SF-02-003","I checked the assigned RBP permissions but the profile access warning persists."],
  ["SF-03-003","ESS says I have no favorite time type configured even though my time account and favorite exist."],
  ["SF-04-003","I cannot reserve leave next year using the carry-forward days I expect."],
  ["SF-05-003","One employee gets leave auto-approved whereas the same leave type requires approval for everyone else."],
  ["SF-06-003","An administrator removed a curriculum and synchronization has not reassigned it to my learning profile."],
  ["SF-07-003","Why can the U-step approver still see the requisition after it was approved?"],
  ["SF-08-003","In new hire review the company code appears below the input instead of resolving the object."],
  ["SF-09-003","My performance form is stuck after a participant was permanently purged. Restoring it did not fix forward or backward routing."],
  ["SF-10-003","As a proxy I get permission denied when moving a compensation form to the selected step."]
];
const tests = [
  ["noise","zorb flibble 9331"],["noise","%^^& @@ 700"],["noise","gulaab jamun approval workflow"],
  ["noise","krrr shhhh leave balance"],["noise","namaste namaste"],["noise","glorp employee permissions"],
  ["unrelated","Can someone fix my conference room projector?"],
  ["unrelated","My wireless connection drops during meetings"],
  ["unrelated","My manager cannot approve my pizza delivery order"],
  ["unrelated","I cannot see my bank balance on the ATM screen"],
  ["unrelated","The performance of my laptop is slow after an update"],
  ["unrelated","The employee parking gate is stuck open"],
  ["incomplete","SuccessFactors onboarding"],["incomplete","Leave balance please"],
  ["regression","sai ram"],["regression","nahari paya"],["regression","nahari paya leave balance"],["regression","The office WiFi is slow"],
  ["SF-01-002","HR included inactive users in employee search but our future hire is missing before her start date."],
  ["SF-02-002","I can open the employee profile but only the basic information appears and the EC sections are missing."],
  ["SF-03-002","My leave balance shows zero on PP3 while the administrator sees my accounts."],
  ["SF-04-002","Booking leave for next year gives a negative balance and the request cannot be posted."],
  ["SF-05-002","Why did my approved absence return to approved after I withdrew a pending cancellation?"],
  ["SF-06-002","Required Learning on my home page fails to load and other sections display a warning too."],
  ["SF-07-002","My recruiting requisition skipped several routing steps and is stuck at final approval."],
  ["SF-08-002","Company is blank in onboarding personal data collection despite our Recruit-to-Hire mapping."],
  ["SF-09-002","Forwarding a legacy performance form never finishes loading after I submit it."],
  ["SF-10-002","In compensation the plan selector is empty when I open Route All Forms."]
];
async function evaluate(){
  const app=await start(0), base='http://127.0.0.1:'+app.address().port;
  const html=await (await fetch(base)).text(), KB=await (await fetch(base+'/kb.json')).json();
  const health=await (await fetch(base+'/api/health')).json();
  if(health.llm!=='ollama'||!health.db) throw Error('Requires local Ollama and database');
  const run=new vm.Script(html.slice(html.indexOf('async function run(fromUser)'),html.indexOf('function kbRender()'))+'\nrun(true)');
  const noop=()=>{}, empty=()=>'', rows=[];
  for(const [expected,ticket] of [...tests,...fresh]){
    if(KB.cases.some(c=>c.symptoms===ticket||c.subject===ticket))throw Error('Duplicate KB prompt');
    const row={expected,ticket,group:fresh.some(t=>t[1]===ticket)?'fresh':'regression'}, fields={'#q':{value:ticket},'#who':{value:'Employee'},'#useAi':{checked:true},'#res':{}};
    await run.runInNewContext({
      KB,TriageEngine,runId:0,mode:health.llm,modelName:health.models.generate,performance,
      $:s=>fields[s],shell:noop,showMode:noop,wire:noop,trace:t=>{row.trace=JSON.parse(JSON.stringify(t))},ctxCards:empty,fbRow:empty,
      safeUrl:empty,esc:String,cite:empty,facts:empty,extractive:noop,banner:(decision,confidence,note)=>{row.note=note;return ""},
      logTicket:t=>Object.assign(row,{decision:t.decision,confidence:t.conf,loggedIds:t.caseIds}),
      api:async(p,data)=>{
        const res=await fetch(base+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
        const body=await res.json();
        if(!res.ok){row.error=body.error;throw Error(body.error)}
        if(p==='/api/retrieve')Object.assign(row,{retrieval:body.triage.confidence,gate:body.triage.block?.kind,vector:body.info.vector,candidates:body.context.filter(m=>m.relevant).map(m=>m.case.id)});
        if(p==='/api/generate')row.answer=body;
        return body;
      }
    });
    if(!row.decision)throw Error('No decision: '+ticket);
    const valid=expected.startsWith('SF-');
    row.pass=!row.error && (valid
      ? row.vector && row.decision!=='escalate' && row.candidates.includes(expected)
        && (row.decision==='review' || (row.loggedIds.length===1 && row.loggedIds[0]===expected))
      : row.decision==='escalate' && !row.answer && !row.loggedIds.length);
    rows.push(row);
    console.log(expected,row.decision,row.gate||row.loggedIds,row.error||'');
    fs.writeFileSync(path.join(__dirname,'reports','demo.json'),JSON.stringify({health,rows},null,2));
  }
  const counts={};
  for(const r of rows) counts[r.decision]=(counts[r.decision]||0)+1;
  console.log(counts,rows.filter(r=>!r.pass).map(r=>r.ticket));
  if(rows.some(r=>!r.pass))process.exitCode=1;
}
evaluate().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{server.close();await require('../../backend/src/db').close()});
