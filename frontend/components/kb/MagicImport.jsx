"use client";
// Magic import: add anything (PDF, web address, screenshot, audio file, pasted text). The server reads it (pdf.js, HTML
// parsing, OCR, Whisper), checks it is about SAP SuccessFactors, and Qwen rewrites it into case drafts section by section.
// Drafts join the same review list as every other import, selected and ready to send for administrator approval.
import { useEffect, useRef, useState } from "react";
import { post } from "@/lib/api";
import { pdfBase64 } from "@/lib/sources";
import { audioBase64 } from "@/lib/voice";
import { Icon } from "@/components/Icon";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const AUDIO = /\.(wav|mp3|m4a|aac|ogg|oga|opus|webm|flac)$/i;
const TEXT = /\.(txt|md|log|html?|json)$/i;

// What kind of input a file is, and its request body.
async function fromFile(f) {
  if (!f || !f.size) throw Error("Choose a file that is not empty.");
  if (f.size > 5 * 1024 * 1024) throw Error("Choose a file up to 5 MB.");
  const n = f.name || "file";
  if (/pdf/i.test(f.type) || /\.pdf$/i.test(n)) return { kind: "pdf", data: await pdfBase64(f), file: n };
  if (/^image\/(png|jpeg)$/.test(f.type) || /\.(png|jpe?g)$/i.test(n)) return { kind: "image", data: await pdfBase64(f), file: n };
  if (f.type.startsWith("audio/") || AUDIO.test(n)) return { kind: "audio", data: await audioBase64(f), file: n };
  if (f.type.startsWith("text/") || TEXT.test(n)) return { kind: "text", text: await f.text(), file: n };
  throw Error("Use a PDF, a PNG or JPEG image, an audio file, or a text or HTML file.");
}

export default function MagicImport({ health, onDrafts, onBusy, locked }) {
  const fileRef = useRef(null), stopping = useRef(false);
  const [over, setOver] = useState(false);
  const [url, setUrl] = useState("");
  const [paste, setPaste] = useState("");
  const [run, setRun] = useState(null);       // { phase, note, error, i, total, found, sap, name, via }
  const working = !!run?.phase;

  useEffect(() => { onBusy?.(working); }, [working, onBusy]);

  async function go(input) {
    if (working) return;
    stopping.current = false;
    const say = patch => setRun(r => ({ ...(r || {}), ...patch }));
    setRun({ phase: "reading", note: "Reading…" });
    try {
      const doc = await post("/api/kb/magic/read", input, { what: "Reading" });
      if (!doc.sap.related) return setRun({ error: true, sap: doc.sap, name: doc.name, via: doc.via, note: `This does not look like SAP SuccessFactors content, so nothing was added. ${doc.sap.reason}`.trim() });
      const total = doc.sections.length;
      let found = 0, skipped = [];
      say({ phase: "drafting", sap: doc.sap, name: doc.name, via: doc.via, total, i: 0, found: 0, note: `Read ${doc.name} with ${doc.via}. About SuccessFactors. Qwen is rewriting it…` });
      for (let i = 0; i < total && !stopping.current;) {
        say({ i, found, note: `Qwen is rewriting section ${i + 1} of ${total} · ${found} draft${found === 1 ? "" : "s"} so far. Finished drafts appear below.` });
        try {
          const out = await post("/api/kb/magic/draft", { text: doc.sections[i], kind: input.kind, file: doc.name, url: doc.url }, { what: `Rewriting section ${i + 1}` });
          if (out.records.length) onDrafts(out.records);
          found += out.records.length; skipped.push(...out.skipped);
        } catch (e) {
          if (e.rateLimited) {
            for (let s = Math.max(1, e.retryAfter || 10); s > 0 && !stopping.current; s--) { say({ error: true, note: `You have been rate limited. Continuing automatically in ${s} s.` }); await sleep(1000); }
            say({ error: false });
            continue;
          }
          throw Error(`Section ${i + 1} · ${e.message}`);
        }
        i++;
      }
      const more = doc.truncated ? ` Only the first ${total} of ${doc.total} sections were read.` : "";
      const why = skipped.length ? `\nNot added: ${skipped.slice(0, 3).join(" ")}${skipped.length > 3 ? ` (and ${skipped.length - 3} more)` : ""}` : "";
      setRun({ sap: doc.sap, name: doc.name, via: doc.via, ok: found > 0,
        note: (stopping.current ? "Stopped. " : "") + (found ? `Qwen wrote ${found} draft${found === 1 ? "" : "s"} from ${doc.name}. They passed Gate 1 and Gate 4 and the extra checks, and are selected below. Review them, then request administrator approval.` : `No support issue with a documented fix was found in ${doc.name}.`) + more + why });
    } catch (e) { setRun(r => ({ ...(r || {}), phase: "", error: true, note: e.message })); }
  }

  const choose = f => fromFile(f).then(go, e => setRun({ error: true, note: e.message }));
  const readUrl = () => { const u = url.trim(); if (!u) return setRun({ error: true, note: "Enter a web address first." }); go({ kind: "url", url: u }); };
  const readPaste = () => { if (!paste.trim()) return setRun({ error: true, note: "Paste some text first." }); go({ kind: "text", text: paste }); };

  return (
    <section className="panel magic" aria-label="Magic import">
      <div className="row"><h3 style={{ margin: 0 }}><span className="n"><Icon name="sparkle" size={16} /></span>Magic import</h3></div>
      <p className="lbl" style={{ marginTop: 6 }}>Add anything about SAP SuccessFactors. Qwen checks that it is about SuccessFactors, rewrites it into cases, and every draft goes through the gates and waits for administrator approval.</p>
      <div className={"zone" + (over ? " over" : "")} onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={e => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) choose(f); }}>
        <Icon name="upload" size={34} />
        <h3>Drop anything here</h3>
        <p className="lbl">PDF · screenshot (PNG, JPEG) · audio file (WAV, MP3, M4A…) · text or web page file · 5 MB</p>
        <input ref={fileRef} type="file" hidden accept=".pdf,.png,.jpg,.jpeg,.txt,.md,.log,.html,.htm,.json,audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac" onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) choose(f); }} />
        <button type="button" className="primary" disabled={working} onClick={() => fileRef.current.click()}>Choose file</button>
      </div>
      <label className="lbl" htmlFor="magic-url">Or read a web page or online PDF</label>
      <div className="row" style={{ marginTop: 4 }}>
        <input id="magic-url" type="url" style={{ flex: 1, minWidth: 180 }} placeholder="https://…" value={url} disabled={working}
          onChange={e => setUrl(e.target.value)} onKeyDown={e => e.key === "Enter" && readUrl()} />
        <button type="button" disabled={working} onClick={readUrl}><Icon name="globe" size={16} />Read page</button>
      </div>
      <details style={{ marginTop: 10 }}><summary>Or paste text</summary>
        <textarea rows={5} value={paste} disabled={working} onChange={e => setPaste(e.target.value)} placeholder="Paste an article, notes, a chat transcript or HTML…" />
        <button type="button" style={{ marginTop: 8 }} disabled={working} onClick={readPaste}>Add pasted text</button>
      </details>
      <p className="lbl">Web pages are fetched by the server, never from private networks. Names, e-mail addresses and passwords are redacted before Qwen reads anything. Nothing is stored until it is approved.</p>
      {run?.note && <p className={"msg " + (run.error ? "error" : run.ok ? "ok" : "")} role="status">{run.note}</p>}
      {run?.sap && <p className="lbl" style={{ margin: "6px 0 0" }}>SuccessFactors check ({run.sap.by}): {run.sap.related ? "passed" : "not related"}{run.sap.terms?.length ? ` · ${run.sap.terms.join(", ")}` : ""}</p>}
      {run?.phase === "drafting" && <div className="row" style={{ marginTop: 8 }}><progress max={run.total || 1} value={run.i || 0} style={{ flex: 1 }} /><button type="button" className="small" onClick={() => { stopping.current = true; }}>Stop after this section</button></div>}
    </section>
  );
}
