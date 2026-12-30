const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, randomBytes, timingSafeEqual } = require("node:crypto");
const { fields, normalize, resolveAreas } = require("./case-sheet");
const { importCases, generatedId } = require("./import-cases");
const rag = require("./pipeline");
const llm = require("./llm");
const gate = require("../../ai/gate-1");
const verification = require("../../ai/gate-4");
const { scrub } = verification;

const dir = process.env.KB_REVIEW_DIR || path.resolve(__dirname, "../../.local/kb-review");
const drafts = new Map();
const fail = (status, message) => Object.assign(new Error(message), {status});
const key = s => s.toLowerCase().replace(/\s+/g," ").trim();
const file = id => path.join(dir, id+".json");
const names = [...Object.keys(fields), "status", "notes"];
// Every upload needs administrator approval: users draft and request approval, an administrator
// (signed in with an admin account, or holding the server key) approves or rejects.
const userReview = () => false;
const mode = () => "admin";

function adminKey() {
  if (process.env.KB_ADMIN_TOKEN?.trim()) return process.env.KB_ADMIN_TOKEN.trim();
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const filename = path.join(dir,"admin.key");
  if (!fs.existsSync(filename)) fs.writeFileSync(filename, randomBytes(32).toString("hex"), {flag:"wx",mode:0o600});
  return fs.readFileSync(filename,"utf8").trim();
}

function validKey(token) {
  const a=Buffer.from(adminKey()), b=Buffer.from(token || "");
  return a.length>0 && a.length===b.length && timingSafeEqual(a,b);
}
function authorize(token, user) {
  if (user?.role==="admin" || validKey(token)) return;
  throw fail(403,"Only an administrator can do this. Sign in with an administrator account.");
}

function sourceRow(row) {
  if (!row || typeof row!=="object" || Array.isArray(row)) throw fail(400,"Expected a ticket.");
  const source = {};
  for (const field of names) {
    const text = row[field] ?? "";
    if (typeof text!=="string" || text.includes("\0")) throw fail(400,"Each ticket field must be plain text.");
    source[field] = scrub(text.trim());
  }
  if (!source.subject && !source.symptoms && !source.notes) throw fail(400,"Map a subject, description or conversation.");
  if (JSON.stringify(source).length > 12000) throw fail(400,"Shorten this ticket to 12,000 characters before drafting.");
  return source;
}

function check(record) {
  const {source, draft, label} = record;
  const errors=[], flags=[];
  if (label==="unsafe") errors.push("Unsafe request: blocked. It cannot be added to the knowledge base.");
  else if (label!=="genuine") flags.push("Gate 1 classified the original ticket as "+label+".");
  if (source.status && !/^(resolved|closed|solved|completed|4|5)$/i.test(source.status))
    flags.push("Ticket status is "+source.status+".");
  if (Object.values(source).some(s=>s.includes("[redacted]"))) flags.push("Sensitive values were redacted. Check for remaining personal information.");
  if (Object.values(draft).some(s=>typeof s==="string" && scrub(s)!==s)) errors.push("Remove private identifiers and credentials.");
  if (record.edited) flags.push("A reviewer changed the draft.");
  // Gate 4 results only count for the exact draft they were computed on.
  const g = record.gate;
  if (!g) flags.push("Verification gate has not run. Revalidate this draft.");
  else if (g.hash !== verification.hash(draft)) flags.push("The draft changed after verification. Revalidate it.");
  else { errors.push(...g.errors); flags.push(...g.flags); }
  if (record.kind==="magic") { const m=require("./magic-gates").check(draft); errors.push(...m.errors); flags.push(...m.flags); }
  let normalized;
  try { normalized=normalize(draft,resolveAreas([draft],rag.kb().categories).categories); }
  catch(e) { errors.push(e.message); }
  if (normalized) {
    const c=normalized;
    c.id ||= generatedId(c);
    if (rag.getCase(c.id) || rag.kb().cases.some(x=>key(x.symptoms)===key(c.symptoms) && key(x.fix)===key(c.fix)))
      errors.push("Duplicate case ID or existing symptoms and resolution.");
    if (!source.fix || key(c.fix)!==key(source.fix)) flags.push("Verify the resolution against the original source.");
    if (c.fix.length<15 || /^(?:n\/a|none|resolved|done|closed|fixed|unknown|pending)[.!]?$/i.test(c.fix))
      flags.push("The resolution may lack actionable steps.");
    if (c.cat==="00") flags.push("No specific issue area was assigned.");
    if (c.symptoms.length<20) flags.push("The symptom description is short.");
    const original=key(source.subject+" "+source.symptoms+" "+source.notes);
    const terms = key(c.symptoms).match(/[\p{L}\p{N}]{4,}/gu)||[];
    if (!terms.length || terms.filter(t=>original.includes(t)).length < terms.length*0.5)
      flags.push("Check that the rewritten symptoms match the source.");
  }
  return {errors,flags,state:errors.length?"blocked":flags.length?"review":"ready"};
}

function preview(record) {
  const result = check(record);
  return {...record,...result};
}

const fileName = f => typeof f==="string" ? f.replace(/[\0-\x1f]/g,"").trim().slice(0,200) : "";
function capacity() {
  for (const [id,r] of drafts) if (Date.now()-r.created>4*3600000) drafts.delete(id);
  if (drafts.size>=2000) throw fail(429,"The draft queue is full. Submit or discard pending drafts.");
}

// Documents that are not ticket exports (web pages, PDFs, prose): Qwen extracts the cases one
// section at a time. The resolution and cause must be exact quotes of the section; anything else
// is dropped, which blocks the draft. The section is kept as the draft's source for review.
async function extract(text, file) {
  capacity();
  if (typeof text!=="string" || !text.trim()) throw fail(400,"Expected document text.");
  const doc = scrub(text.replace(/\0/g,"")).trim().slice(0,8000);
  const flat = s => String(s||"").replace(/\s+/g," ").trim();
  const inDoc = s => flat(s).length>=8 && flat(doc).toLowerCase().includes(flat(s).toLowerCase()) ? flat(s) : "";
  const found = await llm.extractCases(doc, rag.kb().categories);
  const records = [];
  for (const q of found) {
    const fix = inDoc(q.resolutionQuote), cause = inDoc(q.causeQuote), module = inDoc(q.module) ? flat(q.module) : "";
    const source = {id:"",subject:"",symptoms:"",fix,cause,module,cat:"",kba:"",url:"",status:"",notes:doc};
    const proposed = {id:"",module,cat:q.cat||"00",subject:flat(q.subject).slice(0,500),symptoms:flat(q.symptoms).slice(0,2000),cause,fix,url:"",kba:""};
    const {label} = await gate.classify([proposed.subject,proposed.symptoms,fix].join("\n"));
    const {draft, gate:result} = await verification.inspect(proposed,{source,label,areaHint:q.newArea});
    const record={id:randomUUID(),created:Date.now(),source,draft,label,gate:result,kind:"document",file:fileName(file),
      model:llm.MAIN_MODEL};
    drafts.set(record.id, record);
    records.push(preview(record));
  }
  return {records, found:found.length};
}

async function prepare(row, file) {
  capacity();
  const source = sourceRow(row);
  const {label} = await gate.classify([source.subject,source.symptoms,source.notes,source.fix].filter(Boolean).join("\n"));
  const q = label==="unsafe" ? {} : await llm.draftCase(source,rag.kb().categories);
  const quote = s => s && Object.values(source).some(t=>t.includes(s)) ? s : "";
  const proposed = {
    id:source.id.replace(/^#(?=\d)/,""), module:source.module || quote(q.module), cat:source.cat || q.cat || "00",
    subject:q.subject || source.subject, symptoms:q.symptoms || source.symptoms,
    cause:source.cause || quote(q.causeQuote), fix:source.fix || quote(q.resolutionQuote),
    url:source.url, kba:source.kba
  };
  // Gate 4: Qwen verifies the draft and may apply grounded corrections before anyone reviews it.
  // It also detects a new kind of issue and assigns it a new issue area.
  const {draft, gate:result} = await verification.inspect(proposed,{source,label,areaHint:q.newArea});
  const record={id:randomUUID(),created:Date.now(),source,draft,label,gate:result,file:fileName(file),model:label==="unsafe"?"":llm.MAIN_MODEL};
  drafts.set(record.id, record);
  return preview(record);
}

// Another importer (Magic import) adds its finished drafts to this same queue, so validation, approval and
// review work exactly as for every other draft.
function stage(record) {
  capacity();
  drafts.set(record.id, record);
  return preview(record);
}

function pending() {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  return fs.readdirSync(dir).filter(f=>/^[a-f0-9-]{36}\.json$/.test(f))
    .map(f=>JSON.parse(fs.readFileSync(path.join(dir,f),"utf8")));
}

function edit(record, patch) {
  if (!patch) return record;
  const draft = {...record.draft};
  for (const name of Object.keys(fields)) {
    if (typeof patch[name]!=="string") throw fail(400,"Invalid draft fields.");
    draft[name]=patch[name].trim();
  }
  return {...record,draft,edited:record.edited || Object.keys(draft).some(k=>draft[k]!==record.draft[k])};
}

// Re-run Gate 4 (verification only, no rewrites) when the draft differs from what was verified.
async function reverify(record, force=false) {
  if (!force && record.gate && record.gate.hash===verification.hash(record.draft)) return record;
  const {gate:result} = await verification.inspect(record.draft,{source:record.source,label:record.label,correct:false});
  record.gate = result;
  return record;
}

let saving=false;
async function action(body, token, user) {
  const {action, ids} = body;
  const admin = ["queue","approve","reject"].includes(action);
  if (admin) authorize(token, user);
  // Managers draft, validate and send uploads for approval. Users cannot upload at all.
  if (!admin && action!=="save" && !["manager","admin"].includes(user?.role) && !validKey(token)) throw fail(403,"Only managers and administrators can upload to the knowledge base.");
  // Importing directly (without the queue) is only for administrators reviewing their own drafts.
  if (action==="save") authorize(token, user);
  if (action==="queue") return {rows:pending().map(preview)};
  if (!["save","request","discard","approve","reject","validate"].includes(action)) throw fail(400,"Unknown action.");
  if (!Array.isArray(ids) || !ids.length || ids.length>1000 || new Set(ids).size!==ids.length ||
      ids.some(id=>typeof id!=="string" || !/^[a-f0-9-]{36}$/.test(id))) throw fail(400,"Select valid review IDs.");
  if (saving) throw fail(409,"Another review is being saved.");
  const store = admin ? new Map(pending().map(r=>[r.id,r])) : drafts;
  const records = ids.map(id=>{
    const r=store.get(id);
    if (!r || (!admin && Date.now()-r.created>4*3600000)) throw fail(409,"Draft expired or already handled. Refresh the queue.");
    return r;
  });
  if (action==="validate") {
    if (records.length!==1) throw fail(400,"Validate one draft at a time.");
    const r=await reverify(edit(records[0],body.draft),true);
    drafts.set(r.id,r);
    return preview(r);
  }
  if (action==="discard" || action==="reject") {
    for (const r of records) admin ? fs.unlinkSync(file(r.id)) : drafts.delete(r.id);
    return {removed:records.length};
  }
  saving=true;
  try {
    for (const r of records) await reverify(r);
    const checked=records.map(preview);
    for (const r of checked) if (r.errors.length) throw fail(422,r.errors.join(" "));
    if (action==="request") {
      adminKey();
      fs.mkdirSync(dir,{recursive:true,mode:0o700});
      const submitted={submittedBy:user?.username || "",submittedAt:new Date().toISOString()};
      for (const r of records) {
        fs.writeFileSync(file(r.id),JSON.stringify({...r,...submitted}),{flag:"wx",mode:0o600});
        drafts.delete(r.id);
      }
      return {pending:records.length};
    }
    // New issue areas stay as names here; importCases creates them together with the cases.
    const areasNow=resolveAreas(records.map(r=>r.draft),rag.kb().categories).categories;
    const normalized=records.map(r=>normalize(r.draft,areasNow));
    const keys=normalized.map(r=>key(r.symptoms)+"\0"+key(r.fix));
    if (new Set(keys).size!==normalized.length || new Set(normalized.map(r=>r.id || generatedId(r))).size!==normalized.length)
      throw fail(409,"Duplicate IDs or case content in this selection. Import only one copy.");
    const rows=records.map(r=>({...r.draft}));
    const provenance=records.map(r=>({file:r.file || "",kind:r.kind || "ticket",submitted_by:r.submittedBy || user?.username || "",
      approved_by:user?.username || "administrator key",verification:{verdict:r.gate?.verdict ?? null,status:r.gate?.status,model:r.gate?.model || "",
      gate1:r.label,edited:!!r.edited,qwen_changes:Object.keys(r.gate?.changes || {})}}));
    const result=await importCases(rows,{approved:true,
      origin:admin?"review (administrator approved)":"review (administrator import)",provenance});
    for (const r of records) admin ? fs.unlinkSync(file(r.id)) : drafts.delete(r.id);
    return result;
  } finally { saving=false; }
}

module.exports={prepare,extract,stage,action,authorize,check,sourceRow,mode,userReview};
