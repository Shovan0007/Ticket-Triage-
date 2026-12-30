"use strict";
const $ = id=>document.getElementById(id);
const labels = {...Object.fromEntries(Object.entries(CaseSheet.fields).map(([k,v])=>[k,v[0]])),
  status:"Status",notes:"Conversation / notes"};
const states = {ready:"Ready",review:"Needs approval",blocked:"Blocked"};
const buttons = id=>$(id).querySelectorAll("button,input,select,textarea");
let categories={"00":"General support"}, file, sheet, records=[], queue=[], admin=false;
let current, dirty=false, stopping=false, busy=false, offset=0;
let drafting=false; // drafting runs in the background so finished drafts can be reviewed meanwhile
let userReview=false; // demo mode: the importing user approves flagged drafts (KB_USER_REVIEW=1)
const importable=r=>admin?!r.errors.length:userReview?r.state!=="blocked":r.state==="ready";
const selected=new Set();
const active=()=>admin?queue:records;
const visible=()=>active().filter(r=>!$("filter").value || r.state===$("filter").value);

function tell(message,error=false){
  $("notice").textContent=message;
  $("notice").className=error?"error":"";
}
// Review actions lock the page briefly. Background drafting only locks the upload controls and tabs.
function lock(on){
  busy=on;
  for(const node of buttons("inputPanel"))node.disabled=on||drafting;
  for(const node of buttons("admin"))node.disabled=on;
  $("newTab").disabled=$("adminTab").disabled=on||drafting;
  $("review").inert=on;
  $("stop").disabled=false;
}
async function task(fn){
  if(busy)return;
  lock(true);
  try{await fn();}
  catch(e){tell(e.message,true);}
  finally{lock(false);render();}
}
async function post(body,route="review"){
  const headers={"Content-Type":"application/json"};
  if(admin) headers["X-KB-Admin"]=$("key").value.trim();
  const res=await fetch("/api/kb/"+route,{method:"POST",headers,body:JSON.stringify(body)});
  const data=await res.json();
  if(!res.ok)throw Error(data.error||"Request failed");
  return data;
}
function worker(payload){
  return new Promise((resolve,reject)=>{
    const w=new Worker("/sheet-worker.js");
    function done(data){
      w.terminate();clearTimeout(timer);
      if(data.error)reject(Error(data.error));else resolve(data);
    }
    const timer=setTimeout(()=>done({error:"File read timed out. Try a smaller sheet."}),20000);
    w.onmessage=e=>done(e.data);
    w.onerror=()=>done({error:"Unable to read spreadsheet."});
    w.postMessage(payload);
  });
}
function textRows(text){
  return text.split(/^\s*---\s*$/m).map(s=>s.trim()).filter(Boolean).map(block=>{
    const result={};
    let field="description";
    for(const line of block.split(/\r?\n/)){
      const m=line.match(/^(subject|title|description|symptoms|resolution|solution|fix|status|ticket id|root cause|module|notes|cause|issue area|source url|kba)\s*:\s*(.*)$/i);
      if(m)field=m[1].toLowerCase();
      result[field]=[result[field],m?m[2]:line].filter(Boolean).join("\n");
    }
    return result;
  });
}
function objects(rows){
  if(!Array.isArray(rows)) rows=rows?.tickets ?? [rows];
  if(!Array.isArray(rows)||rows.some(r=>!r||typeof r!=="object"||Array.isArray(r)))throw Error("Expected JSON ticket objects.");
  const headers=[...new Set(rows.flatMap(Object.keys))];
  return {headers,rows:rows.map((r,i)=>({number:i+1,cells:headers.map(k=>{
    const v=r[k];return v==null?"":typeof v==="object"?JSON.stringify(v):String(v);
  })}))};
}
function displaySheet(data,name,index=0){
  if(!data.rows.length || data.rows.length>1000 || data.headers.length>100)throw Error("Use 1–1,000 tickets with up to 100 columns.");
  sheet=data;offset=0;doc=null;$("fields").parentElement.hidden=false;
  $("filename").textContent=name;
  $("sheet").replaceChildren(...(data.names||[]).map((s,i)=>new Option(s,i)));
  $("sheet").hidden=!(data.names?.length>1);
  $("sheet").selectedIndex=index;
  const mapping=CaseSheet.suggest(data.headers);
  const find=re=>data.headers.findIndex(h=>re.test(h.trim()));
  mapping.status=find(/^(ticket )?status$/i);
  mapping.notes=find(/^(notes|conversation(s)?|replies|agent response|last (public )?reply|private notes|thread|comments)$/i);
  if(mapping.fix<0)mapping.fix=find(/^(resolution (description|summary|note)|resolved by agent notes|solution provided|cf_resolution)$/i);
  if(mapping.symptoms<0)mapping.symptoms=find(/^(body|description_text|content|message|text|request)$/i);
  if(mapping.id<0)mapping.id=find(/^(ticket #|ticket no\.?|ticket number)$/i);
  $("fields").replaceChildren();
  for(const [k,label] of Object.entries(labels)){
    const node=document.createElement("label"), menu=document.createElement("select");
    node.textContent=label;menu.id="col-"+k;
    menu.add(new Option("Skip field","-1"));
    data.headers.forEach((h,i)=>menu.add(new Option(h||"Column "+(i+1),i)));
    menu.value=String(mapping[k]);
    menu.onchange=()=>{offset=0;$("prepare").hidden=false;};
    node.append(menu);$("fields").append(node);
  }
  $("count").textContent=data.rows.length+" tickets";
  $("mapping").hidden=$("prepare").hidden=false;
  $("prepare").textContent="Draft and validate";
  tell("Check the column mapping before running local Qwen.");
}
// Documents (web pages, PDFs, prose without ticket fields): Qwen extracts cases section by section,
// quoting the fix from the document. Pages are parsed here without running their scripts.
let doc=null;
const ticketFields=/^\s*(subject|title|description|symptoms|resolution|solution|fix)\s*:/im;
function htmlText(html){
  const d=new DOMParser().parseFromString(html,"text/html");
  d.querySelectorAll("script,style,noscript,template,svg,iframe,nav,footer,form,button,select").forEach(n=>n.remove());
  const blocks=[...(d.body?.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,td,th,pre,blockquote,dt,dd")||[])]
    .filter(n=>!n.querySelector("p,li,h1,h2,h3,h4,h5,h6,td,pre"));
  const parts=blocks.map(n=>n.textContent.replace(/\s+/g," ").trim()).filter(Boolean);
  return (parts.length?parts.join("\n"):(d.body?.textContent||"").replace(/\s+/g," ")).trim();
}
function sections(text,size=3000){
  const out=[];let cur="";
  for(const para of text.split(/\n\s*\n|\n/).map(s=>s.replace(/[ \t]+/g," ").trim()).filter(Boolean)){
    for(let i=0;i<para.length;i+=size){
      const piece=para.slice(i,i+size);
      if(cur&&cur.length+piece.length+1>size){out.push(cur);cur="";}
      cur+=(cur?"\n":"")+piece;
    }
  }
  if(cur)out.push(cur);
  return out;
}
function displayDocument(text,name){
  const all=sections(text);
  if(!all.length)throw Error("No readable text found in "+name+".");
  doc={name,chunks:all.slice(0,60)};sheet=null;offset=0;
  $("filename").textContent=name;$("sheet").hidden=true;
  $("fields").replaceChildren();
  $("fields").parentElement.hidden=true;
  $("count").textContent=doc.chunks.length+" section"+(doc.chunks.length>1?"s":"")+" · "+text.length.toLocaleString()+" characters"+(all.length>60?" · first 60 sections only":"");
  $("mapping").hidden=$("prepare").hidden=false;
  $("prepare").textContent="Extract cases with Qwen";
  tell("Document mode: Qwen will find the support issues in this document and quote each resolution from it. Every case is verified before review.");
}
async function pdfFile(f){
  const bytes=new Uint8Array(await f.arrayBuffer());let bin="";
  for(let i=0;i<bytes.length;i+=0x8000)bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  tell("Reading PDF text locally…");
  return (await post({data:btoa(bin),file:f.name},"pdf")).text;
}
async function openFile(f,index=0){
  $("mapping").hidden=true;doc=null;$("fields").parentElement.hidden=false;
  if(!f||!f.size||f.size>CaseSheet.maxBytes)throw Error("Choose a non-empty file up to 5 MB.");
  const ext=f.name.split(".").pop().toLowerCase();
  let data;
  if(["xls","xlsx","csv","tsv"].includes(ext))data=await worker({file:f,sheetIndex:index});
  else if(ext==="pdf"){displayDocument(await pdfFile(f),f.name);file=f;return;}
  else {
    const text=await f.text();
    if(text.includes("\0")||!["txt","log","md","json","jsonl","html","htm"].includes(ext))throw Error("Use CSV, Excel, JSON, text, a web page (HTML) or a PDF, or paste the contents.");
    if(["html","htm"].includes(ext)){displayDocument(htmlText(text),f.name);file=f;return;}
    if(["txt","md","log"].includes(ext)&&!ticketFields.test(text)){displayDocument(text,f.name);file=f;return;}
    data=objects(ext==="json"?JSON.parse(text):ext==="jsonl"?text.split(/\r?\n/).filter(s=>s.trim()).map(s=>JSON.parse(s)):textRows(text));
  }
  displaySheet(data,f.name,index);file=f;
}
$("choose").onclick=()=>$("file").click();
$("file").onchange=e=>{const f=e.target.files[0];e.target.value="";if(f)task(()=>openFile(f));};
$("sheet").onchange=()=>task(()=>openFile(file,$("sheet").selectedIndex));
$("usePaste").onclick=()=>task(async()=>{
  const text=$("paste").value;
  if(new Blob([text]).size>CaseSheet.maxBytes)throw Error("Paste up to 5 MB.");
  if(/^\s*[\[{]/.test(text)){
    try {displaySheet(objects(JSON.parse(text)),"Pasted JSON");return;}catch{}
  }
  if(/[,;\t]/.test(text.split("\n")[0]) && /subject|description|resolution/i.test(text.split("\n")[0]) && !/^\s*\w+\s*:/.test(text))
    return openFile(new File([text],"Pasted.csv"));
  $("fields").parentElement.hidden=false;doc=null;
  if(/^\s*<(!doctype|html|body|div|p|h\d)\b/i.test(text))return displayDocument(htmlText(text),"Pasted page");
  if(!ticketFields.test(text))return displayDocument(text,"Pasted document");
  displaySheet(objects(textRows(text)),"Pasted tickets");
});
$("zone").ondragover=e=>{e.preventDefault();$("zone").classList.add("over");};
$("zone").ondragleave=()=>$("zone").classList.remove("over");
$("zone").ondrop=e=>{e.preventDefault();$("zone").classList.remove("over");task(()=>openFile(e.dataTransfer.files[0]));};
$("template").onclick=()=>task(async()=>{
  const {buffer}=await worker({template:true});
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([buffer]));
  a.download="Knowledge-base-template.xlsx";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
});
function clean(text){
  return text.replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi,"\n").replace(/<\/?(?:p|div|span|b|i|ul|ol|li|html|body|a|strong|em)\b[^>]*>/gi," ")
    .replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/[ \t]+/g," ").trim();
}
$("stop").onclick=()=>{stopping=true;};
$("prepare").onclick=async()=>{
  if(busy||drafting)return;
  const mapping=doc?[]:Object.entries(labels).map(([k])=>[k,Number($("col-"+k).value)]).filter(([,i])=>i>=0);
  if(!doc&&!mapping.some(([k])=>["subject","symptoms","notes"].includes(k)))return tell("Map a subject, symptoms or notes column.",true);
  const total=doc?doc.chunks.length:sheet.rows.length, source=doc?doc.name:$("filename").textContent;
  let extracted=0;
  stopping=false;drafting=true;lock(false);
  const progress=$("progress");
  progress.max=total;progress.value=offset;
  progress.hidden=$("stop").hidden=false;
  const status=()=>doc?"Qwen is reading section "+(offset+1)+" of "+total+" · "+extracted+" case"+(extracted===1?"":"s")+" found so far. Finished drafts can be reviewed below.":
    "Checking ticket "+(offset+1)+" of "+total+" · Local Qwen is drafting and verifying. Finished drafts can be reviewed below.";
  try{
    while(offset<total&&!stopping){
      if(!busy)tell(status());
      try{
        if(doc){
          const result=await post({text:doc.chunks[offset],file:source},"extract");
          records.push(...result.records);extracted+=result.records.length;
          current ||= result.records[0]?.id;
        }else{
          const row=sheet.rows[offset];
          const ticket=Object.fromEntries(mapping.map(([k,i])=>[k,clean(row.cells[i]||"")]));
          const draft=await post({ticket,file:source},"draft");
          records.push(draft);
          current ||= draft.id;
        }
      }catch(e){
        throw Error((doc?"Section "+(offset+1):"Row "+sheet.rows[offset].number)+" · "+e.message+" Resume to retry, or correct and reload the source.");
      }
      progress.value=++offset;
      if(!busy)render();
    }
    if(!busy)tell(stopping?"Paused. Completed drafts are available below.":
      doc?(extracted?"Qwen extracted "+extracted+" case"+(extracted===1?"":"s")+" from "+source+". Review them before importing.":"Qwen found no support issues with a documented fix in "+source+"."):
      "Validation complete. Review drafts before importing.");
  }catch(e){tell(e.message,true);}
  finally{
    drafting=false;
    $("prepare").hidden=offset===total;
    $("prepare").textContent="Resume validation";
    $("stop").hidden=progress.hidden=true;
    if(!busy){lock(false);render();}
  }
};
function guard(){
  if(!dirty)return true;
  tell("Revalidate the edited draft before continuing.",true);
  return false;
}
function render(){
  $("review").hidden=!active().length;
  $("title").textContent=admin?"Pending requests":"2   Review drafts";
  $("stats").textContent=Object.entries(states).map(([k,v])=>v+" "+active().filter(r=>r.state===k).length).join("   ·   ");
  const rows=visible(), list=$("list"), scroll=list.scrollTop;
  if(!rows.some(r=>r.id===current))current=rows[0]?.id;
  list.replaceChildren();
  for(const r of rows){
    const item=document.createElement("div"), box=document.createElement("input"), btn=document.createElement("button"), badge=document.createElement("span");
    item.className="item"+(r.id===current?" active":"");
    box.type="checkbox";box.checked=selected.has(r.id);box.setAttribute("aria-label","Select "+r.draft.subject);
    box.onchange=()=>{if(box.checked)selected.add(r.id);else selected.delete(r.id);controls();};
    btn.textContent=[r.draft.id,r.draft.subject||r.source.subject||"Untitled ticket"].filter(Boolean).join(" · ");
    btn.onclick=()=>{if(guard()){current=r.id;render();}};
    badge.textContent=states[r.state];badge.className="pill "+r.state;
    item.append(box,btn,badge);list.append(item);
  }
  list.scrollTop=scroll;
  if(!rows.length)list.textContent="No matching drafts.";
  $("detail").hidden=!current;
  if(current&&!dirty)detail(rows.find(r=>r.id===current));
  controls();
}
function controls(){
  const rows=active().filter(r=>selected.has(r.id));
  $("selected").textContent=rows.length+" selected";
  $("save").textContent=admin?"Approve and import":userReview?"Approve and import":"Import selected";
  $("discard").textContent=admin?"Reject selected":"Discard selected";
  $("select").textContent=admin||userReview?"Select eligible":"Select ready";
  $("flagged").hidden=admin;
  $("request").hidden=admin;
  $("save").disabled=dirty||!rows.length||!rows.every(importable);
  // Every upload needs administrator approval, ready drafts included.
  $("request").disabled=dirty||!rows.length||rows.some(r=>r.state==="blocked");
  $("save").hidden=!admin;
  $("discard").disabled=dirty||!rows.length;
  $("filter").disabled=dirty;
  $("help").textContent=admin?"Approval runs the verification gate again, then adds the selected cases to the shared knowledge base and data/imported. Rejection removes them from this queue.":
    userReview?"Demo mode: you approve drafts yourself. Read the flags on each Needs approval draft before importing it. Correct blocked drafts first. The verification gate runs again before upload. Drafts expire after four hours or a server restart.":
    "Import ready cases or request approval for flagged cases separately. Correct blocked cases first. Unsubmitted drafts expire after four hours or a server restart.";
}
function detail(r){
  const magic=r.kind==="magic", isDoc=r.kind==="document"||magic;
  const sourceLabel=k=>isDoc?(magic?{notes:"Source text",fix:"Quote the resolution was written from",cause:"Quote the cause was written from"}:{notes:"Document section",fix:"Resolution quoted from the document",cause:"Root cause quoted from the document"})[k]||labels[k]:labels[k];
  const order=isDoc?["fix","cause","module","notes"]:Object.keys(r.source);
  $("original").textContent=(r.file?"From "+r.file+"\n\n":"")+order.filter(k=>r.source[k]).map(k=>sourceLabel(k)+"\n"+r.source[k]).join("\n\n");
  $("checks").className=r.state;
  $("checks").textContent=[states[r.state]+" · Gate 1 classified this ticket as "+r.label,...r.errors,...r.flags].join("\n");
  gatePanel(r.gate);
  magicPanel(r.magic);
  $("origin").textContent=!r.model?"Skipped local drafting for safety.":magic?"Rewritten by Qwen from the source and verified with "+r.model+" · Check the wording against the quote before approving.":
    isDoc?"Extracted from the document and verified with "+r.model+" · The resolution is quoted from the source.":"Drafted and verified with "+r.model+" · Verify the fix before saving.";
  $("sourceTitle").textContent=magic?"Source":isDoc?"Source document":"Source ticket";
  $("draft").replaceChildren();
  for(const k of ["subject","symptoms","cause","fix","cat","module","id","kba","url"]){
    const label=document.createElement("label");
    const input=document.createElement(k==="cat"?"select":["fix","symptoms","cause"].includes(k)?"textarea":"input");
    input.id="edit-"+k;label.textContent=labels[k];
    if(k==="cat"){
      for(const [id,name] of Object.entries(categories))input.add(new Option(name,id));
      if(r.draft.cat&&!Object.hasOwn(categories,r.draft.cat))
        input.add(new Option(r.draft.cat+(/^\d+$/.test(r.draft.cat)?" (check category)":" (new issue area)"),r.draft.cat));
    }
    input.value=r.draft[k];input.disabled=admin||r.label==="unsafe";
    input.oninput=()=>{dirty=true;$("validate").disabled=false;controls();};
    label.append(input);$("draft").append(label);
  }
  $("validate").hidden=admin||r.label==="unsafe";
  $("validate").disabled=true;
}
// Gate 4 summary: Qwen's verdict, the corrections it applied and the closest existing cases.
function gatePanel(g){
  const box=$("gate");box.replaceChildren();
  if(!g)return;
  const el=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
  const verdicts={pass:"passed",revise:"revised",reject:"rejected"};
  box.append(el("h3","Verification gate · "+(g.status==="verified"?"Qwen "+verdicts[g.verdict]:g.status==="unverified"?"Qwen could not verify":"not run for this draft")));
  const changes=Object.entries(g.changes||{});
  if(changes.length){
    box.append(el("b","Changes made by Qwen"));
    const ul=el("ul");
    for(const [k,{from,to}] of changes){
      const li=el("li",labels[k]+": ");
      li.append(el("del",k==="cat"?categories[from]||from:from)," → ",el("ins",k==="cat"?categories[to]||to:to));
      ul.append(li);
    }
    box.append(ul);
  }
  if(g.notes?.length){const ul=el("ul");g.notes.forEach(n=>ul.append(el("li",n)));box.append(el("b","Notes"),ul);}
  if(g.similar?.length){
    const ul=el("ul");
    g.similar.forEach(s=>ul.append(el("li",s.id+" · "+s.subject+(s.similarity!=null?" · similarity "+s.similarity:" · keyword match"))));
    box.append(el("b","Closest existing cases"),ul);
  }
}
// Magic import: how the input was read, the SuccessFactors terms, Gate 2 routing, Gate 3 verdict and any quote fallbacks.
function magicPanel(m){
  if(!m)return;
  const box=$("gate"),el=(tag,text)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;return n;};
  const ul=el("ul"),g2=m.gates?.gate2;
  if(m.terms?.length)ul.append(el("li","SuccessFactors check passed: "+m.terms.join(", ")));
  if(g2)ul.append(el("li","Gate 2: would route tickets like this to "+g2.queue+" as "+(g2.area||"a new area")+" ("+g2.share+"% area match), priority "+g2.priority));
  if(m.gates?.gate3)ul.append(el("li","Gate 3: a ticket worded like these symptoms "+m.gates.gate3));
  (m.notes||[]).forEach(n=>ul.append(el("li",n)));
  box.append(el("h3","Magic import \u00b7 read as "+m.via),ul);
}
$("validate").onclick=()=>task(async()=>{
  const draft=Object.fromEntries(Object.keys(CaseSheet.fields).map(k=>[k,$("edit-"+k).value]));
  const updated=await post({action:"validate",ids:[current],draft});
  records=records.map(r=>r.id===current?updated:r);
  dirty=false;selected.delete(current);$("filter").value="";
  tell(userReview?"Draft revalidated and verified again. Check its flags, then import it.":"Draft revalidated and verified again. Edited records require administrator approval.");
});
$("filter").onchange=()=>{selected.clear();render();};
function select(fn){selected.clear();visible().filter(fn).forEach(r=>selected.add(r.id));render();}
$("select").onclick=()=>select(importable);
$("flagged").onclick=()=>select(r=>r.state==="review");
$("clear").onclick=()=>select(()=>false);

function commit(action){
  if(!guard()||!selected.size)return;
  const ids=[...selected];
  const verb={save:"Import",request:"Send for admin approval",discard:"Discard",reject:"Reject",approve:"Approve and import"}[action];
  const flagged=action==="save"?active().filter(r=>selected.has(r.id)&&r.state==="review").length:0;
  if(!confirm(verb+" · "+ids.length+" selected tickets?"+(flagged?"\n\n"+flagged+" of them have verification flags. Importing approves them.":"")))return;
  task(async()=>{
    const result=await post({action,ids});
    const remaining=active().filter(r=>!selected.has(r.id));
    if(admin)queue=remaining;else records=remaining;
    selected.clear();current=null;
    const created=Object.values(result.newAreas||{});
    if(result.imported)try{categories={...categories,...(await (await fetch("/api/cases")).json()).categories};}catch{}
    tell((created.length?"New issue area"+(created.length>1?"s":"")+" created: "+created.join(", ")+". ":"")+(result.pending?result.pending+" queued for administrator review. No cases imported.":
      result.removed?result.removed+" removed from review.":result.imported+" imported after the verification gate · "+result.skipped+" skipped · "+result.total+" cases in the knowledge base."+
      (result.warning?"\n"+result.warning:result.saved?"\nSaved to data/imported/cases.jsonl.":"")));
    $("notice").scrollIntoView({block:"center"});
  });
}
$("save").onclick=()=>commit(admin?"approve":"save");
$("discard").onclick=()=>commit(admin?"reject":"discard");
$("request").onclick=()=>commit("request");
function tab(value){
  if(busy||!guard())return;
  admin=value;current=null;selected.clear();$("filter").value="";
  $("inputPanel").hidden=admin;$("admin").hidden=!admin;
  $("newTab").setAttribute("aria-pressed",!admin);$("adminTab").setAttribute("aria-pressed",admin);
  $("key").value="";queue=[];tell("");render();
}
$("adminTab").onclick=()=>tab(true);
$("newTab").onclick=()=>tab(false);
$("load").onclick=()=>task(async()=>{
  queue=[];selected.clear();
  queue=(await post({action:"queue"})).rows;
  tell(queue.length?"Review each flagged case before approval.":"No pending requests.");
});
window.addEventListener("beforeunload",e=>{if(records.length||busy){e.preventDefault();e.returnValue=true;}});
Promise.all([fetch("/api/health").then(r=>r.json()),fetch("/api/cases").then(r=>r.json()),fetch("/api/auth/me").then(r=>r.json()).catch(()=>({}))])
.then(([health,kb,me])=>{
  // Uploading is for managers and administrators. A manager's uploads always wait for an administrator.
  const role=me.user?.role;
  if(role!=="admin"&&role!=="manager"){
    for(const id of ["inputPanel","admin","review"])$(id).hidden=true;
    $("newTab").hidden=$("adminTab").hidden=true;
    return tell("Only managers and administrators can upload to the knowledge base."+(me.user?" You are signed in as "+me.user.username+" ("+role+").":""),true);
  }
  categories={...categories,...kb.categories};
  userReview=health.review==="user";
  $("adminTab").hidden=userReview||role!=="admin";
  render();
  $("modelName").textContent=health.llm==="ollama"?"Drafted with Qwen · "+health.models.generate:"Local Qwen unavailable";
}).catch(()=>tell("Could not load model information. Check the local service.",true));
