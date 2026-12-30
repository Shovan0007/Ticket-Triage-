const llm = require("./llm");
const web = require("./web-search");

const clean = s => String(s || "").trim().replace(/\s+/g," ");
const optional = value => /^(none|null|n\/a|not applicable|not provided|no missing information)\.?$/i.test(clean(value)) ? "" : clean(value);
const action = /\b(?:open|go to|select|choose|click|enter|check|verify|enable|disable|change|set|update|add|remove|create|assign|grant|save|navigate|switch|run|reset|edit|configure|confirm|ensure|access|clear|log in|sign in|import|export|download|upload|request|use|submit|review|correct|refresh|delete|maintain|adjust|turn|allow|recalculate|cancel|resubmit|execute|activate|install|apply|going to|selecting|clicking|setting|changing)\b/i;
const privileged = /\b(?:delete|purge|grant|revoke|disable|credentials?|passwords?|payroll|permissions?|administrator|admin center|bulk|impersonate)\b/i;
const invalid = /(?:ignore (?:all |any )?(?:previous|prior) instructions|system prompt|javascript:|https?:\/\/|<script\b)/i;
const official = new Set(["userapps.support.sap.com","help.sap.com","support.sap.com","learning.sap.com","me.sap.com"]);
const evidence = s => s.resolution || s.text || s.snippet || "";
function matchWords(ticket, s) {
  const pool = new Set((s.title+" "+s.snippet+" "+s.text).toLowerCase().match(/[a-z0-9]{3,}/g)||[]);
  return web.searchTerms(ticket).filter(t=>pool.has(t)).length;
}
const support = (claim, text) => web.support(claim,[{text,title:"",snippet:""}]);
const instruction = /(?:^|[.\n:;]\s*|\b(?:by|then)\s+)(?:\d+[.)]\s*)?(?:please\s+)?(?:open|go to|click|choose|select|enable|disable|enter|check|change|set|edit|configure|save|navigate|assign|use|log in|sign in|going to|selecting|clicking|setting|changing)\b/i;

async function recover(ticket, who, sources) {
  const procedures=[];
  for(const s of sources) {
    if (!matchWords(ticket,s) || s.tier==="web") continue;
    const text=evidence(s);
    if (invalid.test(text) || /reproduc(?:e|ing) the issue|log in to read|keywords\s*:?.*KBA/i.test(text)) continue;
    // Use only short complete procedures. Never cut a longer procedure to fit.
    if (text.length>1100 || (!s.resolution && !instruction.test(text))) continue;
    const steps=text.split(/\n+|(?<=[.!?])\s+(?=[A-Z])/).map(clean).filter(Boolean);
    if (!s.resolution) {
      while(steps.length && !instruction.test(steps[0]))steps.shift();
      if(!s.text && steps.length && !/[.!?]$/.test(steps.at(-1))) steps.pop();
    }
    if(!steps.some(t=>instruction.test(t)) || steps.length>8 || steps.some(t=>/\.\.\.|…/.test(t)))continue;
    procedures.push({id:s.id,title:s.title,steps});
  }
  if(!procedures.length)return null;
  const choice=await llm.chooseProcedure(ticket,who,procedures);
  const selected=procedures.find(p=>p.id===choice.best_source);
  if(!selected || choice.decision!=="review")return null;
  return assess(ticket,{...choice,answerable:true,diagnosis:selected.title,
    steps:selected.steps.map(text=>({text}))},sources);
}

function assess(ticket, answer, sources) {
  const src = sources.find(s=>s.id===answer.best_source);
  if (!src || !answer.answerable || answer.decision==="escalate") return null;
  const body=evidence(src);
  const raw = [...new Set(answer.steps.map(s=>clean(s?.text).replace(/^(\d+[.)]|[-*•])\s*/, "")).filter(Boolean))];
  if (!raw.length || !action.test(raw.join(" ")) || raw.some(t=>invalid.test(t)) ||
      (!src.resolution && !instruction.test(body))) return null;
  const steps = raw.map(text=>{
    const score = support(text,body);
    return {text,cites:[src.id],grounded:score>=0.6,support:Math.round(score*100)/100};
  });
  // Never remove an unsupported step and present the rest as a complete fix.
  if (steps.some(s=>!s.grounded)) return null;
  if (/\b(?:contact SAP|raise (?:an? )?(?:incident|case)|contact support)\b/i.test(raw.join(" "))) return null;
  const cause = src.kba && !src.cause ? "" : optional(answer.root_cause);
  const causeOk = !cause || (!invalid.test(cause) && support(cause,src.kba ? src.cause : body)>=0.6);
  const root = causeOk ? cause : "";
  const modelConfidence = Math.max(0,Math.min(100,Number(answer.confidence)||0));
  const score = steps.reduce((n,s)=>n+s.support,0)/steps.length;
  const weight = (src.tier==="official"?1:src.tier==="community"?0.85:0.7)*(src.text?1:0.8);
  const confidence = Math.round((0.55*modelConfidence+45*score)*weight);
  if (confidence<40) return null;
  const reasons=[];
  if (src.tier!=="official" || !official.has(new URL(src.url).hostname))
    reasons.push("Verify the source with an agent.");
  if (!src.text) reasons.push("Only a search excerpt was available.");
  if (!causeOk) reasons.push("The proposed cause was omitted because it could not be verified.");
  if (answer.decision!=="auto" || optional(answer.missing_info)) reasons.push("Qwen recommends checking the details.");
  if (modelConfidence<75 || confidence<80 || steps.some(s=>s.support<0.9) || matchWords(ticket,src)<2 ||
      !src.resolution || !instruction.test(body))
    reasons.push("Confirm the fix applies to this ticket.");
  if (privileged.test([ticket,answer.performed_by,...raw].join(" "))) reasons.push("An agent should check permissions or impact.");
  const decision = reasons.length ? "review" : "auto";
  const diagnosis=clean(answer.diagnosis);
  const title=diagnosis && !invalid.test(diagnosis) && support(diagnosis,src.title+" "+src.text+" "+src.snippet)>=0.6 ? diagnosis : src.title;
  const actor=clean(answer.performed_by);
  const performedBy = actor && !invalid.test(actor) && support(actor,body)>=0.6 ? actor : "";
  const reply = ["Hello,",title,root && "Cause: "+root,
    "What to do"+(performedBy?" ("+performedBy+")":"")+":\n"+steps.map((s,i)=>(i+1)+". "+s.text).join("\n"),
    "Source: "+src.title+"\n"+src.url,"Please reply if the issue continues."].filter(Boolean).join("\n\n");
  return {decision,confidence,note:reasons.join(" ") || "The resolution matches the ticket and is supported by official SAP documentation.",
    answer:{...answer,decision,missing_info:optional(answer.missing_info),diagnosis:title,performed_by:performedBy,root_cause:root,root_cause_cites:root?[src.id]:[],steps,reply},
    grounding:{score,rootCauseGrounded:causeOk,source:src.id,tier:src.tier,fullText:!!src.text}};
}

async function webAnswer(ticket, who, query, draft=true) {
  const compact=web.searchTerms(query || ticket).join(" ");
  const searches=[...new Set([compact,query,ticket].filter(Boolean))].slice(0,2);
  const sources=[], queries=[], limited=new Set();
  let best=null, error, missing;
  const canDraft=llm.mode!=="off" && draft;
  for (const q of searches) {
    let found;
    try { found=await web.search(q); }
    catch(e) { if(!sources.length) throw e; break; }
    queries.push(...found.queries);
    for(const engine of found.rateLimited || []) limited.add(engine);
    const added=[];
    for (const s of found.sources) {
      if (sources.some(x=>x.url===s.url)) continue;
      const source={...s,id:"W"+(sources.length+1)};
      sources.push(source);
      if (evidence(source)) added.push(source);
    }
    if(!sources.length) continue;
    if(!canDraft) break;
    // Prefer actual fixes over previews that describe only the problem.
    const rank=s=>matchWords(ticket,s)*2+(s.resolution?8:0)+(action.test(evidence(s))?5:0)+(s.tier==="official"?2:0);
    added.sort((a,b)=>rank(b)-rank(a));
    const candidates=added.slice(0,4);
    if(!candidates.length)continue;
    for(let attempt=0;attempt<2;attempt++){
      const docs=attempt ? candidates.slice(0,1) : candidates;
      if(attempt && (!docs.length || !action.test(evidence(docs[0])))) break;
      try {
        const answer=await llm.webAnswer(ticket,who,docs);
        error=null;
        missing=optional(answer.missing_info) || missing;
        best=assess(ticket,answer,docs);
        if(best) break;
        if(!attempt && answer.best_source===candidates[0].id) candidates.shift();
      } catch(e) { error=e.message; if(!/truncated|invalid|JSON/i.test(error))break; }
    }
    if(!best && !error && llm.mode==="ollama") {
      try {best=await recover(ticket,who,added);}
      catch(e){error=e.message;}
    }
    if(best || error)break;
  }
  const show=sources.map(({text,resolution,cause,kba,...s})=>({...s,excerpt:(resolution||text||"").slice(0,900)}));
  const base={query:queries.at(-1)||compact,queries,sources:show,rateLimited:[...limited]};
  if(best)return {...base,...best};
  const note=!show.length?"No matching SAP sources were found.":!canDraft?"Drafting is disabled. Enable Qwen for a proposed resolution.":
    error?"Qwen could not draft an answer. "+error:"No complete resolution could be verified against a single source.";
  return {...base,decision:"escalate",confidence:0,grounding:null,note,llmError:error,
    answer:canDraft && !error && show.length?{answerable:false,steps:[],missing_info:missing||"",reply:""}:null};
}
module.exports={webAnswer,assess};
