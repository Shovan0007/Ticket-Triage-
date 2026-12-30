"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useApp } from "@/components/AppProvider";
import { post } from "@/lib/api";
import { resolveTicket } from "@/lib/pipeline";
import { reportRateLimit } from "@/lib/api";
import SAMPLES from "@/lib/samples.json";
import { pdfBase64 as fileBase64 } from "@/lib/sources";
import { audioBase64, canRecord, MAX_SECONDS } from "@/lib/voice";
import { Answer, Banner, CtxCards, Extractive, Feedback, Questions, Trace, WebAnswer } from "@/components/resolve/Views";
import { ModelStatus, PageHead } from "@/components/Header";
import { Icon } from "@/components/Icon";

const WHO = ["Employee", "Manager", "HR administrator", "Recruiter", "Learning administrator"];
// Links into the original single-page app (/#history etc.) now have their own pages.
const OLD_HASH = { "#knowledge-base": "/knowledge-base", "#history": "/history" };

export default function ResolvePage() {
  const router = useRouter();
  const { kb, kbError, loadKb, model, health } = useApp();
  const [ticket, setTicket] = useState(SAMPLES[0]);
  const [who, setWho] = useState("HR administrator");
  const [useAi, setUseAi] = useState(true);
  const [run, setRun] = useState({ trace: null, mode: null, view: { type: "loading" } });
  const runId = useRef(0);
  const shotInput = useRef(null);
  const [shot, setShot] = useState(null);             // screenshot being read: { busy, text, note, error }
  const audioInput = useRef(null);
  const rec = useRef(null);                           // the MediaRecorder while a voice ticket is being recorded
  const [voice, setVoice] = useState(null);           // voice ticket: { recording, busy, raw, draft, asRead, choice, note, error }
  const last = useRef(null);
  const started = useRef(false);

  useEffect(() => { if (OLD_HASH[location.hash]) router.replace(OLD_HASH[location.hash]); }, [router]);
  useEffect(() => { loadKb().catch(() => {}); }, [loadKb]);

  const start = useCallback((fromUser, confirmGate1 = false, details = null, typed = ticket, by = who, webOnly = false) => {
    if (!kb) return;
    const id = ++runId.current;
    const text = typed.trim();
    if (!text) return setRun({ trace: null, mode: null, view: { type: "error", message: "Describe the problem first." } });
    last.current = null;
    setRun({ trace: null, mode: null, view: { type: "loading" } });
    const current = () => id === runId.current;
    const ui = {
      current,
      trace: t => current() && setRun(s => ({ ...s, trace: t })),
      mode: (text, kind) => current() && setRun(s => ({ ...s, mode: { text, kind } })),
      view: v => current() && setRun(s => ({ ...s, view: { ...v, confirmGate1 } })),
      last: l => { if (current()) last.current = l; },
    };
    const log = async t => {
      try {
        const row = await post("/api/tickets", { text: t.text, raisedBy: t.who, mode: t.mode, decision: t.decision, confidence: t.conf, priority: t.priority, caseIds: t.caseIds }, { what: "Saving to history" });
        t.id = row.id;
      } catch (e) { if (e.rateLimited) reportRateLimit("Saving to history", "This ticket was not saved to the history"); }
    };
    resolveTicket({
      typed: text, who: by, fromUser, confirmGate1, details, useLLM: useAi, webOnly, post, ui, log,
      env: { kb: kb, idx: kb.idx, mode: model.mode, modelName: model.name, modelShort: model.short, webEnabled: model.webEnabled },
    }).catch(e => current() && setRun(s => ({ ...s, view: { type: "error", message: e.message } })));
  }, [kb, model, ticket, who, useAi]);

  // A screenshot of an error message is read on the server (OCR) and Qwen turns the noisy text into a
  // short ticket that is placed in the input bar. The person can edit it, then press Run Triage.
  async function readShot(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg)$/.test(file.type)) return setShot({ busy: false, note: "Use a PNG or JPEG screenshot.", error: true });
    setShot({ busy: true, note: "Reading the screenshot…" });
    try {
      const typed = SAMPLES.includes(ticket) ? "" : ticket;   // the pre-filled sample is not the person's own text
      const out = await post("/api/ocr", { data: await fileBase64(file), typed }, { what: "Screenshot reading" });
      if (!out.readable) return setShot({ busy: false, note: "No readable text found in that image. Type the error message instead.", error: true });
      if (out.unclear) return setShot({ busy: false, raw: out.text, note: "The screenshot does not show a clear SAP problem, so the ticket box was left as it is. Type the problem, or try a clearer screenshot.", error: true });
      setTicket(out.ticket);
      setShot({ busy: false, raw: out.text, draft: out.drafted ? out.ticket : "", asRead: out.asRead, choice: "draft", note: out.drafted ? `Drafted from your screenshot with ${model.short === "Qwen" ? "Qwen" : "the model"}. Check it, edit if needed, then press Run Triage.` : "Model not available, so the text read from the screenshot was added as it is. Edit it, then press Run Triage." });
    } catch (e) { setShot({ busy: false, note: e.message, error: true }); }
  }

  // Switch the input bar between Qwen's draft and the text exactly as read from the screenshot.
  const pickShot = choice => { setTicket(choice === "draft" ? shot.draft : shot.asRead); setShot(s => ({ ...s, choice })); };

  // A voice ticket is recorded here, transcribed on the server (Whisper), and Qwen cuts the transcript down to the
  // problem statement, which goes in the input bar. Same flow as a screenshot, with the same two choices.
  async function readVoice(blob) {
    setVoice({ busy: true, note: "Listening to the recording…" });
    try {
      const typed = SAMPLES.includes(ticket) ? "" : ticket;
      const out = await post("/api/voice", { data: await audioBase64(blob), typed }, { what: "Voice ticket" });
      if (!out.readable) return setVoice({ note: "No speech was heard. Try again closer to the microphone, or type the problem.", error: true });
      if (out.unclear) return setVoice({ raw: out.text, note: "That was too short to be a ticket, so the ticket box was left as it is. Try again or type the problem.", error: true });
      setTicket(out.ticket);
      setVoice({ raw: out.text, draft: out.drafted ? out.ticket : "", asRead: out.asRead, choice: "draft", note: out.drafted ? `Drafted from what you said with ${model.short === "Qwen" ? "Qwen" : "the model"}. Check it, edit if needed, then press Run Triage.` : "Model not available, so what was heard was added as it is. Edit it, then press Run Triage." });
    } catch (e) { setVoice({ note: e.message, error: true }); }
  }
  async function toggleRecord() {
    if (rec.current) return rec.current.stop();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { return setVoice({ note: "The microphone is blocked or missing. Allow it for this site, or attach an audio file instead.", error: true }); }
    const chunks = [], mr = new MediaRecorder(stream);
    rec.current = mr;
    const limit = setTimeout(() => mr.state === "recording" && mr.stop(), (MAX_SECONDS - 5) * 1000);
    mr.ondataavailable = e => e.data.size && chunks.push(e.data);
    mr.onstop = () => { clearTimeout(limit); stream.getTracks().forEach(t => t.stop()); rec.current = null; readVoice(new Blob(chunks, { type: mr.mimeType })); };
    mr.start();
    setVoice({ recording: true, note: "Recording… speak the problem, then press Stop." });
  }
  const pickVoice = choice => { setTicket(choice === "draft" ? voice.draft : voice.asRead); setVoice(s => ({ ...s, choice })); };
  useEffect(() => () => rec.current?.state === "recording" && rec.current.stop(), []);

  // Preview the first sample once the knowledge base and model settings are loaded.
  useEffect(() => {
    if (kb && health !== undefined && !started.current) { started.current = true; start(false); }
  }, [kb, health, start]);

  const v = run.view;
  const ready = !!kb && health !== undefined;
  const aiHelp = !health ? "Could not read the server settings. Reload the page to try again."
    : model.mode === "off" ? "The AI model is turned off on the server, so you will see matching cases only."
    : !useAi ? "Search only: the reply uses a template and the best matching case."
    : model.mode === "mock" ? "Test mode copies a case instead of running a model."
    : `${model.name} runs on this computer. It may ask a few questions, then writes an answer that cites the cases it used. If our cases have no answer, it looks in official SAP documentation.`;

  const showTrace = run.trace && run.mode?.kind !== "preview";
  const result = (
    <Result view={v} kb={kb} who={who} model={model} last={last.current}
      onContinue={() => { const same = ticket.trim() === v.typed && who === v.who; start(true, same, same ? v.details : null, ticket, who, !!v.webOnly); }}
      onStop={() => setRun({ trace:null, mode:null, view:{ type:"text", text:"Stopped. No search was performed." } })}
      onAnswers={(answers, proceed) => {
        const same = ticket.trim() === v.typed && who === v.who;
        start(true, same && (proceed || v.confirmGate1), same ? answers : null, ticket, who, !!v.webOnly);
      }} />
  );
  const traceDone = !["loading", "questions", "searching", "drafting", "gate"].includes(v.type);
  return (
    <main>
      <PageHead title="Ticket Triage Workspace" lead="Gate 1 ML Screening · Hybrid BM25 + Vector RAG · Citation Verifier">
        <ModelStatus />
        <button className="primary" type="button" onClick={() => { setTicket(""); setRun({ trace: null, mode: null, view: { type: "text", text: "Type the problem and select Run Triage." } }); document.getElementById("q")?.focus(); }}><Icon name="plus" size={18} />New Ticket</button>
      </PageHead>
      <div className="body triage">
        <div>
          <section className="box intake" aria-label="New ticket">
            <form onSubmit={e => { e.preventDefault(); start(true); }}>
              <label className="title" htmlFor="q"><Icon name="file" />Incoming Ticket</label>
              <textarea id="q" value={ticket} onChange={e => setTicket(e.target.value)} placeholder="e.g. My manager can't see job details for a new joiner who starts next month"
                onPaste={e => { const f = [...(e.clipboardData?.files || [])].find(x => /^image\//.test(x.type)); if (f && health?.ocr) { e.preventDefault(); readShot(f); } }} />
              <div className="attachments">
              {health?.ocr && <div className="row" style={{ marginTop: 8, alignItems: "center" }}>
                <input ref={shotInput} type="file" accept="image/png,image/jpeg" hidden onChange={e => { readShot(e.target.files[0]); e.target.value = ""; }} />
                <button type="button" className="small" disabled={shot?.busy} onClick={() => shotInput.current?.click()} title="Read the text of an error message from a screenshot. You can also paste an image into the box."><Icon name="upload" size={16} />Attach screenshot</button>
                {shot?.note && <span className="lbl" style={shot.error ? { color: "var(--bad)" } : undefined} role="status">{shot.note}</span>}
              </div>}
              {health?.voice && <div className="row" style={{ marginTop: 8, alignItems: "center" }}>
                <input ref={audioInput} type="file" accept="audio/*" hidden onChange={e => { const f = e.target.files[0]; e.target.value = ""; if (f) readVoice(f); }} />
                {canRecord() && <button type="button" className="small" disabled={voice?.busy} aria-pressed={!!voice?.recording} onClick={toggleRecord} title="Speak the problem instead of typing it"><Icon name={voice?.recording ? "stop" : "mic"} size={16} />{voice?.recording ? "Stop" : "Speak ticket"}</button>}
                <button type="button" className="small" disabled={voice?.busy || voice?.recording} onClick={() => audioInput.current?.click()} title="Use a recorded audio file (WAV, MP3, M4A)"><Icon name="upload" size={16} />Attach audio</button>
                {voice?.note && <span className="lbl" style={voice.error ? { color: "var(--bad)" } : undefined} role="status">{voice.note}</span>}
              </div>}
              </div>
              {voice?.draft && <div className="chipset" role="group" aria-label="Which voice text to use" style={{ marginTop: 6 }}>
                <button type="button" aria-pressed={voice.choice === "draft"} onClick={() => pickVoice("draft")}>Qwen&apos;s draft</button>
                <button type="button" aria-pressed={voice.choice === "raw"} onClick={() => pickVoice("raw")}>Text as heard</button>
              </div>}
              {voice?.raw && <details className="lbl" style={{ marginTop: 6 }}><summary>What was heard</summary><pre style={{ whiteSpace: "pre-wrap", margin: "6px 0 0", font: "inherit" }}>{voice.raw}</pre></details>}
              {shot?.draft && <div className="chipset" role="group" aria-label="Which text to use" style={{ marginTop: 6 }}>
                <button type="button" aria-pressed={shot.choice === "draft"} onClick={() => pickShot("draft")}>Qwen&apos;s draft</button>
                <button type="button" aria-pressed={shot.choice === "raw"} onClick={() => pickShot("raw")}>Text as read</button>
              </div>}
              {shot?.raw && <details className="lbl" style={{ marginTop: 6 }}><summary>Text read from the screenshot</summary><pre style={{ whiteSpace: "pre-wrap", margin: "6px 0 0", font: "inherit" }}>{shot.raw}</pre></details>}
              <div className="row" style={{ marginTop: 12 }}>
                <button className="go" type="submit" disabled={!ready}>Run Triage <Icon name="arrow" size={16} /></button>
                {model.webEnabled && <button type="button" disabled={!ready} onClick={() => start(true, false, null, ticket, who, true)}
                  title="Skip our cases and search official SAP documentation for this ticket"><Icon name="globe" size={16} />Search the web</button>}
                <label className="lbl" style={{ display: "flex", alignItems: "center", gap: 8 }}>Raised by
                  <select value={who} onChange={e => setWho(e.target.value)}>{WHO.map(w => <option key={w}>{w}</option>)}</select></label>
              </div>
              {model.mode !== "off" && <label className="opt"><input type="checkbox" checked={useAi} onChange={e => setUseAi(e.target.checked)} aria-describedby="aiNo" />
                <span>{model.mode === "mock" ? "Use test answers" : "Let " + model.name + " write the answer"}</span></label>}
              <p className="lbl" id="aiNo" style={{ margin: "6px 0 0" }}>{health === undefined ? "Checking the server settings…" : aiHelp}</p>
            </form>
          </section>

          <section className="out" aria-live="polite">
            {kbError && !kb ? <p className="msg error">The knowledge base could not be loaded ({kbError}). Check the server and reload.</p> : <>
              {run.mode && <p className="runmode" data-kind={run.mode.kind}>{run.mode.text}</p>}
              {v.type !== "questions" && result}
            </>}
          </section>
        </div>

        <aside>
          {v.type === "questions" && <div aria-live="polite">{result}</div>}
          <section className="box progress-bar">
            <h3><Icon name="layers" />Triage Progress</h3>
            <Trace t={showTrace ? run.trace : null} webEnabled={model.webEnabled} done={traceDone} showAll />
          </section>
          {model.webEnabled && <section className="box">
            <h3><Icon name="globe" />SAP Web Fallback (SearXNG)</h3>
            <p className="lbl">If local cases do not cover this ticket, the agent checks SAP documentation first.</p>
            {run.trace?.web?.n && <p role="status">{run.trace.web.n}</p>}
          </section>}
          <section className="box" aria-label="Sample tickets">
            <h3><Icon name="sparkle" />Try a sample ticket</h3>
            <div className="chips">
              {SAMPLES.map(s => <button key={s} type="button" className="chip" disabled={!ready} onClick={() => { setTicket(s); start(true, false, null, s); }}>{s}</button>)}
            </div>
          </section>
        </aside>
      </div>
    </main>
  );
}

function Result({ view: v, kb, who, model, last, onContinue, onStop, onAnswers }) {
  switch (v.type) {
    case "loading": return <p className="lbl" style={{ marginTop: 18 }}>{kb ? "Working…" : "Loading the knowledge base…"}</p>;
    case "error": return <p className="msg error">{v.message}</p>;
    case "text": return <p className="lbl" style={{ marginTop: 18 }}>{v.text}</p>;
    case "gate": return (
      <div className="card" role="status"><h3><Icon name="alert" />Outside SAP SuccessFactors</h3>
        <p>{v.reason} Do you want to {v.webOnly ? "search SAP documentation" : "check for matching support cases"} anyway?</p>
        <div className="row"><button type="button" className="go" onClick={onContinue}>Proceed anyway</button><button type="button" onClick={onStop}>Stop</button></div>
      </div>);
    case "questions": return <Questions view={v} modelName={model.name} onDone={onAnswers} />;
    case "nonsense": return <div className="card scold" role="alert"><h3>Seriously?</h3><p>{v.note}</p><p className="lbl">This was not saved to the ticket history. An administrator may review it to improve the filter.</p></div>;
    case "banner": return <><Banner dec={v.dec} conf={v.conf} note={v.note} />{v.ctx && <CtxCards ctx={v.ctx} kb={kb} />}{v.fb && <Feedback last={last} />}</>;
    case "extractive": return <Extractive view={v} kb={kb} who={who} last={last} />;
    case "drafting": return <CtxCards ctx={v.ctx} kb={kb} />;
    case "answer": return <Answer view={v} kb={kb} who={who} last={last} model={model} />;
    case "searching": return <div className="card" role="status"><h3><Icon name="globe" />Searching SAP documentation</h3><p>{v.reason} We are checking SAP Knowledge Base Articles, the SAP Help Portal and SAP Community.</p></div>;
    case "web": return <WebAnswer view={v} last={last} />;
    default: return null;
  }
}
