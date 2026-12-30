"use client";
// Upload resolved tickets or documents. Local Qwen drafts and verifies each case; the uploader sends
// the drafts for administrator approval. Administrators can also approve their own drafts here.
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useApp } from "@/components/AppProvider";
import { PageHead } from "@/components/Header";
import { get, post } from "@/lib/api";
import { CaseSheet } from "@/lib/engine";
import { LABELS, RecordDetail, STATES, DRAFT_FIELDS } from "@/components/kb/Record";
import MagicImport from "@/components/kb/MagicImport";
import { clean, htmlText, objects, pdfBase64, sections, sheetWorker, suggestMapping, textRows, ticketFields } from "@/lib/sources";

const sleep = ms => new Promise(r => setTimeout(r, ms));

export default function ImportPage() {
  const { user, health, refreshPending } = useApp();
  const admin = user?.role === "admin";
  const [categories, setCategories] = useState({ "00": "General support" });
  const [source, setSource] = useState(null);       // {kind: "sheet"|"doc", name, sheet|chunks, names, index}
  const [mapping, setMapping] = useState({});
  const [offset, setOffset] = useState(0);
  const [drafting, setDrafting] = useState(false);
  const stopping = useRef(false);
  const fileRef = useRef(null);
  const [paste, setPaste] = useState("");
  const [over, setOver] = useState(false);
  const [records, setRecords] = useState([]);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState(() => new Set());
  const [current, setCurrent] = useState(null);
  const [edit, setEdit] = useState(null);            // draft being edited (unsaved)
  const [busy, setBusy] = useState(false);
  const [magicBusy, setMagicBusy] = useState(false);   // Magic import is reading or rewriting
  const [notice, setNotice] = useState({ text: "", kind: "" });
  const tell = (text, kind = "") => setNotice({ text, kind });

  useEffect(() => { get("/api/cases").then(kb => setCategories(c => ({ ...c, ...kb.categories }))).catch(() => {}); }, []);
  useEffect(() => {
    const warn = e => { if (records.length || drafting || magicBusy) { e.preventDefault(); e.returnValue = true; } };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [records.length, drafting, magicBusy]);

  const visible = useMemo(() => records.filter(r => !filter || r.state === filter), [records, filter]);
  const rec = visible.find(r => r.id === current) || visible[0];
  const chosen = records.filter(r => selected.has(r.id));
  const dirty = !!edit;

  async function task(fn) {
    if (busy) return;
    setBusy(true);
    try { await fn(); } catch (e) { tell(e.message, "error"); } finally { setBusy(false); }
  }

  function showSheet(data, name, index = 0, f = null) {
    if (!data.rows?.length || data.rows.length > 1000 || data.headers.length > 100) throw Error(data.error || "Use 1–1,000 tickets with up to 100 columns.");
    setSource({ kind: "sheet", name, sheet: data, names: data.names || [], index, file: f });
    setMapping(suggestMapping(data.headers)); setOffset(0);
    tell("Check the column mapping before running local Qwen.");
  }
  function showDocument(text, name) {
    const all = sections(text);
    if (!all.length) throw Error("No readable text found in " + name + ".");
    setSource({ kind: "doc", name, chunks: all.slice(0, 60), total: all.length, length: text.length }); setOffset(0);
    tell("Document mode: Qwen will find the support issues in this document and quote each resolution from it. Every case is verified before review.");
  }
  async function openFile(f, index = 0) {
    if (!f || !f.size || f.size > CaseSheet.maxBytes) throw Error("Choose a non-empty file up to 5 MB.");
    const ext = f.name.split(".").pop().toLowerCase();
    if (["xls", "xlsx", "csv", "tsv"].includes(ext)) return showSheet(await sheetWorker({ file: f, sheetIndex: index }), f.name, index, f);
    if (ext === "pdf") { tell("Reading PDF text locally…"); return showDocument((await post("/api/kb/pdf", { data: await pdfBase64(f), file: f.name })).text, f.name); }
    const text = await f.text();
    if (text.includes("\0") || !["txt", "log", "md", "json", "jsonl", "html", "htm"].includes(ext)) throw Error("Use CSV, Excel, JSON, text, a web page (HTML) or a PDF, or paste the contents.");
    if (["html", "htm"].includes(ext)) return showDocument(htmlText(text), f.name);
    if (["txt", "md", "log"].includes(ext) && !ticketFields.test(text)) return showDocument(text, f.name);
    showSheet(objects(ext === "json" ? JSON.parse(text) : ext === "jsonl" ? text.split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s)) : textRows(text)), f.name);
  }
  const usePaste = () => task(async () => {
    const text = paste;
    if (new Blob([text]).size > CaseSheet.maxBytes) throw Error("Paste up to 5 MB.");
    if (/^\s*[\[{]/.test(text)) { try { return showSheet(objects(JSON.parse(text)), "Pasted JSON"); } catch { /* not JSON */ } }
    const first = text.split("\n")[0];
    if (/[,;\t]/.test(first) && /subject|description|resolution/i.test(first) && !/^\s*\w+\s*:/.test(text)) return openFile(new File([text], "Pasted.csv"));
    if (/^\s*<(!doctype|html|body|div|p|h\d)\b/i.test(text)) return showDocument(htmlText(text), "Pasted page");
    if (!ticketFields.test(text)) return showDocument(text, "Pasted document");
    showSheet(objects(textRows(text)), "Pasted tickets");
  });
  const template = () => task(async () => {
    const { buffer } = await sheetWorker({ template: true });
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([buffer]));
    a.download = "Knowledge-base-template.xlsx"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  // Draft one row (or document section) at a time. A rate-limited request waits and retries.
  async function draftAll() {
    if (drafting) return;
    const map = source.kind === "doc" ? [] : Object.entries(LABELS).map(([k]) => [k, Number(mapping[k] ?? -1)]).filter(([, i]) => i >= 0);
    if (source.kind !== "doc" && !map.some(([k]) => ["subject", "symptoms", "notes"].includes(k))) return tell("Map a subject, symptoms or notes column.", "error");
    const total = source.kind === "doc" ? source.chunks.length : source.sheet.rows.length;
    stopping.current = false; setDrafting(true);
    let i = offset, found = 0;
    try {
      while (i < total && !stopping.current) {
        tell(source.kind === "doc" ? `Qwen is reading section ${i + 1} of ${total} · ${found} case${found === 1 ? "" : "s"} found so far. Finished drafts can be reviewed below.`
          : `Checking ticket ${i + 1} of ${total} · Local Qwen is drafting and verifying. Finished drafts can be reviewed below.`);
        try {
          if (source.kind === "doc") {
            const out = await post("/api/kb/extract", { text: source.chunks[i], file: source.name }, { what: `Drafting section ${i + 1}` });
            setRecords(r => [...r, ...out.records]); found += out.records.length;
          } else {
            const row = source.sheet.rows[i];
            const ticket = Object.fromEntries(map.map(([k, c]) => [k, clean(row.cells[c] || "")]));
            const draft = await post("/api/kb/draft", { ticket, file: source.name }, { what: `Drafting ticket ${i + 1}` });
            setRecords(r => [...r, draft]);
          }
        } catch (e) {
          if (e.rateLimited) {
            // Carry on as usual once the limit allows: wait, then retry the same row.
            const wait = Math.max(1, e.retryAfter || 10);
            for (let s = wait; s > 0 && !stopping.current; s--) { tell(`You have been rate limited. Drafting continues automatically in ${s} s.`, "error"); await sleep(1000); }
            continue;
          }
          throw Error((source.kind === "doc" ? "Section " + (i + 1) : "Row " + source.sheet.rows[i].number) + " · " + e.message + " Resume to retry, or correct and reload the source.");
        }
        i++; setOffset(i);
      }
      tell(stopping.current ? "Paused. Completed drafts are available below."
        : source.kind === "doc" ? (found ? `Qwen extracted ${found} case${found === 1 ? "" : "s"} from ${source.name}. Review them, then request administrator approval.` : `Qwen found no support issues with a documented fix in ${source.name}.`)
        : "Validation complete. Review the drafts, then request administrator approval.");
    } catch (e) { tell(e.message, "error"); }
    finally { setDrafting(false); }
  }

  function commit(action) {
    if (dirty) return tell("Revalidate the edited draft before continuing.", "error");
    const ids = chosen.map(r => r.id);
    if (!ids.length) return;
    const verb = { request: "Send for administrator approval", discard: "Discard", save: "Approve and import" }[action];
    if (!confirm(`${verb} · ${ids.length} selected draft${ids.length === 1 ? "" : "s"}?${action === "save" ? "\n\nThe cases are added to the knowledge base and Gate 1 retrains." : ""}`)) return;
    task(async () => {
      const out = await post("/api/kb/review", { action, ids });
      setRecords(r => r.filter(x => !selected.has(x.id))); setSelected(new Set()); setCurrent(null);
      const created = Object.values(out.newAreas || {});
      tell(out.pending ? `${out.pending} sent for administrator approval. The cases join the knowledge base, and Gate 1 retrains, once an administrator approves them.`
        : out.removed ? `${out.removed} removed from review.`
        : `${out.imported} imported after the verification gate · ${out.skipped} skipped · ${out.total} cases in the knowledge base.${created.length ? " New issue area: " + created.join(", ") + "." : ""}${out.retrain?.running ? " Gate 1 is retraining in the background." : ""}`, "ok");
      if (out.pending && admin) refreshPending();
    });
  }
  const validate = () => task(async () => {
    const updated = await post("/api/kb/review", { action: "validate", ids: [rec.id], draft: Object.fromEntries(Object.keys(CaseSheet.fields).map(k => [k, edit[k] ?? ""])) });
    setRecords(r => r.map(x => x.id === updated.id ? updated : x)); setEdit(null);
    tell("Draft revalidated and verified again. Check its flags, then request approval.");
  });

  const total = source ? (source.kind === "doc" ? source.chunks.length : source.sheet.rows.length) : 0;
  // Uploading is for managers and administrators. A manager's uploads always wait for an administrator.
  if (user === undefined) return <main><PageHead title="Ticket Import & Review" /><div className="body"><p className="lbl">Loading…</p></div></main>;
  if (!user || (user.role !== "admin" && user.role !== "manager")) return (
    <main><PageHead title="Ticket Import & Review" /><div className="body">
      <p className="msg error">Only managers and administrators can upload to the knowledge base.{user ? ` You are signed in as ${user.username} (${user.role}).` : ""}</p>
    </div></main>);
  return (
    <main>
      <PageHead title="Ticket Import & Review" lead={admin ? "Turn resolved tickets or documents into new knowledge base cases. Qwen drafts and checks each case, then you approve it." : "Turn resolved tickets or documents into new knowledge base cases. Qwen drafts and checks each case. Nothing is added until an administrator approves it."}>
        <span className={"status" + (health?.llm === "ollama" ? "" : " off")}><i />{health?.llm === "ollama" ? "Drafting with " + health.models.generate : "Local Qwen unavailable"}</span>
      </PageHead>
      <div className="body" style={{ maxWidth: 1240 }}>
      <details><summary>How imports work</summary><p className="msg"> 1. Add your tickets. 2. Check the drafts Qwen writes. 3. Send them for approval. Once an administrator approves them, they join the knowledge base and Gate 1 retrains.
        {admin ? <> As an administrator you can also approve your own drafts here, or review everyone&apos;s on <Link href="/admin/approvals">Upload approvals</Link>.</> : ""}</p></details>

      <div className="split">
      <section className="panel" inert={drafting || busy ? true : undefined}>
        <div className="row"><h3 style={{ margin: 0 }}>Upload Files</h3><button className="push small" onClick={template}>Download template</button></div>
        <div className={"zone" + (over ? " over" : "")} onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={e => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) task(() => openFile(f)); }}>
          <svg width="38" height="38" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M16 22V4m-7 7 7-7 7 7M4 20v5q0 3 3 3h18q3 0 3-3v-5" /></svg>
          <h3>Drop tickets or a document here</h3>
          <p className="lbl">Ticket exports: CSV, TSV, Excel, JSON, JSONL · Documents: web page (HTML), PDF or text · 5 MB</p>
          <input ref={fileRef} type="file" hidden accept=".csv,.tsv,.xls,.xlsx,.json,.jsonl,.txt,.md,.log,.html,.htm,.pdf" onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) task(() => openFile(f)); }} />
          <button className="primary" onClick={() => fileRef.current.click()}>Browse Files</button>
        </div>
        <details><summary>Or paste tickets or document text</summary>
          <p className="lbl">For tickets, use Subject:, Description: and Resolution: lines and separate tickets with a line of three dashes. Any other text or HTML is treated as a document, and Qwen extracts the cases from it.</p>
          <textarea rows={6} value={paste} onChange={e => setPaste(e.target.value)} placeholder={"Subject: New hire missing from People Profile\nDescription: …\nResolution: …"} />
          <button style={{ marginTop: 8 }} onClick={usePaste}>Use pasted tickets</button>
        </details>
        <p className="lbl">Only mapped fields go to the local service. Remove private details before submitting.</p>
        {source && <div style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <div className="row"><b>{source.name}</b>
            {source.kind === "sheet" && source.names.length > 1 && <select aria-label="Worksheet" value={source.index} onChange={e => task(() => openFile(source.file, Number(e.target.value)))}>{source.names.map((n, i) => <option key={i} value={i}>{n}</option>)}</select>}</div>

          <div className="row">
            {offset < total && <button className="primary" disabled={drafting} onClick={draftAll}>{offset ? "Resume validation" : source.kind === "doc" ? "Extract cases with Qwen" : "Draft and validate"}</button>}
            <span className="lbl">{source.kind === "doc" ? `${total} section${total > 1 ? "s" : ""} · ${source.length.toLocaleString()} characters${source.total > 60 ? " · first 60 sections only" : ""}` : `${total} tickets`}</span>
          </div>
          {drafting && <progress max={total} value={offset} />}
        </div>}
      </section>
      <div className="import-tools">
        {source?.kind === "sheet" && <section className="panel" inert={drafting || busy ? true : undefined}>
          <h3>Column Mapping</h3><p className="lbl">Match columns to case fields</p><div className="fields">
            {Object.entries(LABELS).map(([k, label]) => (
              <label key={k}>{label}<select value={mapping[k] ?? -1} onChange={e => { setMapping(m => ({ ...m, [k]: Number(e.target.value) })); setOffset(0); }}>
                <option value={-1}>Skip field</option>{source.sheet.headers.map((h, i) => <option key={i} value={i}>{h || "Column " + (i + 1)}</option>)}</select></label>))}
          </div>
        </section>}
        <MagicImport health={health} onBusy={setMagicBusy}
          onDrafts={recs => { setRecords(r => [...r, ...recs]); setSelected(s => new Set([...s, ...recs.filter(x => x.state !== "blocked").map(x => x.id)])); }} />
      </div>
      </div>
      {drafting && <p><button onClick={() => { stopping.current = true; }}>Stop after this ticket</button></p>}

      {notice.text && <p className={"msg " + notice.kind} role="status">{notice.text}</p>}

      {records.length > 0 && <section className="panel">
        <div className="row"><h3 style={{ margin: 0 }}>Gate 4 Verification Queue ({records.length} drafts)</h3>
          <select className="push" aria-label="Filter records" value={filter} disabled={dirty} onChange={e => { setFilter(e.target.value); setSelected(new Set()); }}>
            <option value="">All records</option>{Object.entries(STATES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        <p className="lbl">{Object.entries(STATES).map(([k, v]) => `${v} ${records.filter(r => r.state === k).length}`).join("   ·   ")}</p>
        <div className="list">{visible.length ? visible.map(r => (
          <div key={r.id} className={"item" + (r.id === rec?.id ? " active" : "")}>
            <input type="checkbox" aria-label={"Select " + r.draft.subject} checked={selected.has(r.id)} onChange={() => setSelected(s => { const n = new Set(s); n.has(r.id) ? n.delete(r.id) : n.add(r.id); return n; })} />
            <button onClick={() => { if (dirty) return tell("Revalidate the edited draft before continuing.", "error"); setCurrent(r.id); }}>{[r.draft.id, r.draft.subject || r.source.subject || "Untitled ticket"].filter(Boolean).join(" · ")}</button>
            <span className={"pill " + r.state}>{STATES[r.state]}</span>
          </div>)) : <p className="lbl">No matching drafts.</p>}
        </div>
        <div className="row">
          <button className="small" onClick={() => setSelected(new Set(visible.filter(r => r.state !== "blocked").map(r => r.id)))}>Select all that can be sent</button>
          <button className="small" onClick={() => setSelected(new Set())}>Clear selection</button>
          <strong className="push">{selected.size} selected</strong>
        </div>
        {rec && <RecordDetail r={rec} categories={categories} draft={edit && edit.__id === rec.id ? edit : null}
          onEdit={(k, v) => setEdit(e => ({ ...(e && e.__id === rec.id ? e : { ...Object.fromEntries(DRAFT_FIELDS.map(f => [f, rec.draft[f] ?? ""])), __id: rec.id }), [k]: v }))}
          extra={rec.label !== "unsafe" && <div className="row"><button disabled={!dirty || busy} onClick={validate}>Revalidate edits</button>{dirty && <button className="small" onClick={() => setEdit(null)}>Undo edits</button>}</div>} />}
        <p className="lbl" style={{ marginTop: 14 }}>Send drafts for administrator approval. Correct blocked drafts first. Unsent drafts expire after four hours or a server restart.</p>
        <div className="row">
          <button className="primary" disabled={dirty || busy || !chosen.length || chosen.some(r => r.state === "blocked")} onClick={() => commit("request")}>Request admin approval</button>
          {admin && <button disabled={dirty || busy || !chosen.length || chosen.some(r => r.errors.length)} onClick={() => commit("save")}>Approve and import (administrator)</button>}
          <button className="danger" disabled={dirty || busy || !chosen.length} onClick={() => commit("discard")}>Discard selected</button>
        </div>
      </section>}
      </div>
    </main>
  );
}
