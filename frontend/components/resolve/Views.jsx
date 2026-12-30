"use client";
// Result views of the Resolve page (one per pipeline view type).
import { Icon } from "../Icon";
import { useState } from "react";
import { DEC, TriageEngine, safeUrl } from "@/lib/engine";
import { defaultReply } from "@/lib/pipeline";
import { patch } from "@/lib/api";

const TIER = { official: "Official SAP", community: "SAP Community", web: "Web" };

function openSource(id) {
  const d = document.getElementById("ctx-" + id);
  if (!d) return;
  d.open = true;
  d.scrollIntoView({ behavior: "smooth", block: "center" });
  d.classList.add("flash");
  setTimeout(() => d.classList.remove("flash"), 1200);
}
export const Cite = ({ id }) => <a className="cite" href={"#ctx-" + id} onClick={e => { e.preventDefault(); openSource(id); }}>{id}</a>;

// Each step reads like the agent thinking: present tense while running, past tense when done.
const THINK = {
  q: { run: "Clarifying with you", ok: "Checked for missing details", skip: "Skipped clarifying questions" },
  rw: { run: "Understanding ticket", ok: "Understood ticket", skip: "Using ticket as written" },
  rt: { run: "Searching similar cases", ok: "Searched similar cases", skip: "Case search skipped" },
  gen: { run: "Drafting a fix", ok: "Drafted a fix", skip: "No draft" },
  ver: { run: "Checking citations", ok: "Checked citations", skip: "No citations to check" },
  web: { run: "Searching the internet", ok: "Searched the internet", skip: "Web search skipped" },
};
const thinkLabel = (k, s) => s === "run" ? THINK[k].run : s === "skip" ? THINK[k].skip : s === "fail" ? THINK[k].run + " failed" : THINK[k].ok;
// webEnabled: list the web search step even when it was not needed, so people can see it exists.
// showAll: a progress list that also shows the steps still to come (greyed). With no
// run yet (t null) it previews every step.
const STEP_KEYS = ["q", "rw", "rt", "gen", "ver", "web"];
const IDLE = Object.fromEntries(STEP_KEYS.map(k => [k, { s: "wait" }]));
export function Trace({ t, webEnabled, done, showAll = false }) {
  if (!t && !showAll) return null;
  const idle = !t;
  if (idle) { t = { ...IDLE }; if (!webEnabled) delete t.web; done = false; }
  if (!t.web && done) t = { ...t, web: webEnabled ? { s: "skip", n: "Not needed: our knowledge base had a match" } : { s: "skip", n: "Turned off on the server (WEB_SEARCH=0 or SearXNG not running)" } };
  const shown = STEP_KEYS.filter(k => t[k] && (showAll || t[k].s !== "wait"));
  return (
    <ol className="trace" aria-label="Pipeline progress">
      {shown.map(k => (
        <li key={k} className={"sg " + t[k].s} aria-current={t[k].s === "run" ? "step" : undefined}>
          <span className="ico"><Icon name={t[k].s === "ok" ? "check" : "layers"} size={15} /></span>
          <div className="tx"><span>{t[k].s === "wait" ? THINK[k].run : thinkLabel(k, t[k].s)}</span><em>{t[k].s === "wait" ? (idle ? "" : "Waiting") : t[k].n || ""}</em></div>
        </li>
      ))}
    </ol>
  );
}

export function Banner({ dec, conf, note }) {
  const d = DEC[dec];
  if (dec === "review") return <p className="review-note" role="status"><b>This needs a review.</b> Confidence {conf}. {note}</p>;
  return (
    <div className={"banner " + d[1] + "-b"}>
      <div><p className="lbl" style={{ margin: "0 0 4px" }}>What to do</p><h2 className={d[1]}>{d[0]}</h2></div>
      <div style={{ textAlign: "end" }}><p className="lbl" style={{ margin: 0 }}>Confidence</p><b style={{ fontSize: 30, fontWeight: 500 }}>{conf}</b></div>
      <div className="meter" role="img" aria-label={`Confidence ${conf} out of 100`}><i style={{ width: conf + "%" }} /></div>
      <p className="lbl" style={{ gridColumn: "1/-1", margin: 0 }}>{note}</p>
    </div>
  );
}

function Facts({ r, c, kb, fixType }) {
  return (
    <div className="facts">
      <div><span className="lbl">Issue area</span><b>{kb.categories[c.cat]}</b></div>
      <div><span className="lbl">Support queue</span><b>{TriageEngine.QUEUE[c.cat] || "Service desk"}</b></div>
      <div><span className="lbl">Priority</span><b>{r.priority}</b><span className="lbl">{r.priorityWhy}</span></div>
      <div><span className="lbl">Fix type</span><b>{fixType || r.resolutionType}</b></div>
    </div>
  );
}

const SourceLink = ({ c }) => {
  const u = safeUrl(c.url);
  return u ? <a href={u} target="_blank" rel="noopener">{c.kba ? "SAP KBA " + c.kba : "Source for " + c.id} ↗</a> : <span>{c.kba ? "SAP KBA " + c.kba : "Source for " + c.id}</span>;
};

export function CtxCards({ ctx, used = [], kb }) {
  return (
    <div className="card"><h3>Similar cases we found</h3>
      <p className="lbl" style={{ margin: "0 0 6px" }}>{ctx.length} case{ctx.length === 1 ? "" : "s"} match this ticket. Open one to read how it was fixed.</p>
      {ctx.map((m, i) => {
        const c = m.case, on = used.includes(c.id);
        return (
          <details key={c.id} className={"ctx" + (on ? " used" : "")} id={"ctx-" + c.id} open={on}>
            <summary><span className="rk">{i + 1}</span><span><b>{c.subject}</b><br /><span className="lbl">{c.id} · {kb.categories[c.cat]}{m.bm25Rank ? ` · keyword #${m.bm25Rank}` : ""}{m.similarity != null ? ` · semantic ${m.similarity}` : ""}{on ? " · cited" : ""}</span></span></summary>
            <p><b>Symptom.</b> {c.symptoms}</p><p><b>Root cause.</b> {c.cause}</p><p><b>Resolution.</b> {c.fix}</p>
            {safeUrl(c.url) && <p><SourceLink c={c} /></p>}
          </details>
        );
      })}
    </div>
  );
}

export function Reply({ text, label }) {
  const [copied, setCopied] = useState("");
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}><h3 style={{ margin: 0 }}>Reply to requester</h3>
        <button className="small" onClick={async () => { try { await navigator.clipboard.writeText(text); setCopied("Copied"); } catch { setCopied("Copy blocked: select the text"); } }}>{copied || "Copy reply"}</button></div>
      {label && <p className="lbl" style={{ margin: "4px 0 0" }}>{label}</p>}
      <div className="reply">{text}</div>
    </div>
  );
}

export function Feedback({ last }) {
  const [msg, setMsg] = useState("");
  const send = async fb => {
    if (!last?.id) return setMsg("Ticket not saved yet");
    try { await patch("/api/tickets/" + last.id, { feedback: fb }); setMsg("Feedback saved: " + fb); } catch { setMsg("Feedback not saved"); }
  };
  return (
    <div className="fb"><span className="lbl">Did this resolve it?</span>
      {["Resolved", "Wrong answer", "Escalated"].map((fb, i) => <button key={fb} className="small" onClick={() => send(fb)}>{["Yes, resolved", "Wrong answer", "Escalate anyway"][i]}</button>)}
      <span className="lbl" role="status">{msg}</span>
    </div>
  );
}

export function Extractive({ view, kb, who, last }) {
  const { r, ctx, note, preview } = view;
  const c = r.best.case, steps = TriageEngine.steps(c.fix);
  return (<>
    {preview ? <div className="preview"><strong>Sample ticket</strong><p>{note}</p></div> : <Banner dec={r.decision} conf={r.confidence} note={note} />}
    <Facts r={r} c={c} kb={kb} />
    {r.best.score < 4 ? <div className="card"><h3>No matching case</h3><p>The ticket doesn&apos;t mention anything the knowledge base covers. It goes to L2 with no suggested fix.</p></div> : <>
      <div className="card"><p className="lbl" style={{ margin: 0 }}>Best matching case <Cite id={c.id} /></p><h3>{c.subject}</h3>
        <p style={{ margin: "6px 0 0" }}><b style={{ fontWeight: 500 }}>Root cause.</b> {c.cause}</p>
        <ol className="steps">{steps.map((s, i) => <li key={i}>{s} <Cite id={c.id} /></li>)}</ol>
        {safeUrl(c.url) && <div className="src"><SourceLink c={c} /></div>}
      </div>
      {!preview && <Reply text={defaultReply(r, c, who)} label="Template reply" />}
    </>}
    <CtxCards ctx={ctx} used={[c.id]} kb={kb} />
    {!preview && <Feedback last={last} />}
  </>);
}

export function Answer({ view, kb, who, last, model }) {
  const { dec, conf, note, r, lead, ans, v, supplied, ctx, answerable } = view;
  const nSteps = v.steps.length;
  const used = v.used.map(id => kb.cases.find(c => c.id === id)).filter(Boolean);
  return (<>
    <Banner dec={dec} conf={conf} note={note} />
    <Facts r={r} c={lead} kb={kb} fixType={ans?.fix_type} />
    {answerable ? (
      <div className="card"><p className="lbl" style={{ margin: 0 }}>Agent Resolution · Based on matching cases</p><h3>{ans.diagnosis || lead.subject}</h3>
        <p style={{ margin: "6px 0 0" }}><b style={{ fontWeight: 500 }}>Root cause.</b> {ans.root_cause || ""} {v.rootCauseCites.map(id => <Cite key={id} id={id} />)}{!v.rootCauseGrounded && <> <span className="flag">not supported</span></>}</p>
        <p style={{ margin: "14px 0 0", fontWeight: 500 }}>Resolution{ans.performed_by && <span className="lbl"> · performed by {ans.performed_by}</span>}</p>
        <ol className="steps">{v.steps.map((s, i) => <li key={i}>{s.text} {s.cites.map(id => <Cite key={id} id={id} />)}{!s.grounded && <> <span className="flag">not in the cited case</span></>}</li>)}</ol>
        <div className="src">{used.map(c => <SourceLink key={c.id} c={c} />)}</div>
        {ans.missing_info?.includes("?") && <p className="lbl" style={{ marginTop: 10 }}>Ask the requester: {ans.missing_info}</p>}
      </div>
    ) : <div className="card"><h3>Not covered by the knowledge base</h3><p>The response contains no usable fix for this symptom.{ans?.missing_info ? " To refine it, ask: " + ans.missing_info : ""}</p></div>}
    <div className="card"><h3>Source check</h3><div className="gc">
      <div><b>{v.groundedSteps}/{nSteps}</b><span className="lbl">steps match the case they cite</span></div>
      <div><b>{v.outside.length}</b><span className="lbl">citations to cases we did not find</span></div>
      <div><b>{v.used.length}</b><span className="lbl">of {supplied.length} supplied {supplied.length === 1 ? "case" : "cases"} cited</span></div>
      <div><b>{Math.round(v.score * 100)}%</b><span className="lbl">match with the sources</span></div></div>
      {v.outside.length > 0 && <p className="lbl">Rejected citations: {v.outside.join(", ")}</p>}
    </div>
    {answerable && <Reply text={String(ans.reply || defaultReply(r, lead, who))} label={(ans.reply ? (model.mode === "mock" ? "Mock reply" : "Written by " + model.name) : "Template reply") + (dec === "auto" ? "" : " · review before sending")} />}
    <CtxCards ctx={ctx} used={v.used} kb={kb} />
    <Feedback last={last} />
  </>);
}

function WebSources({ list, used }) {
  return (
    <div className="card"><h3>SAP sources found</h3>
      <p className="lbl" style={{ margin: "0 0 6px" }}>Found with our own search (SearXNG). Official SAP pages come first: Knowledge Base Articles and the Help Portal, then SAP Community. Open a source to check the answer.</p>
      {list.map(s => {
        const on = s.id === used, u = safeUrl(s.url);
        return (
          <details key={s.id} className={"ctx" + (on ? " used" : "")} id={"ctx-" + s.id} open={on}>
            <summary><span className="rk">{s.id}</span><span><b>{s.title}</b><span className={"tier " + s.tier}>{TIER[s.tier] || "Web"}</span><br /><span className="lbl">{s.domain}{on ? " · used for the answer" : ""}</span></span></summary>
            {s.excerpt ? <p style={{ whiteSpace: "pre-wrap" }}>{s.excerpt}</p> : s.snippet ? <><p>{s.snippet}</p><p className="lbl">Search snippet only: the page text could not be read.</p></> : null}
            {u && <p><a href={u} target="_blank" rel="noopener">Open source ↗</a></p>}
          </details>
        );
      })}
    </div>
  );
}

export function WebAnswer({ view, last }) {
  const { w, src, ok, note } = view, a = w.answer, g = w.grounding;
  return (<>
    <Banner dec={w.decision} conf={w.confidence} note={note} />
    {a?.answerable ? (
      <div className="card"><p className="lbl" style={{ margin: 0 }}>Draft based on {src?.tier === "official" ? "official SAP documentation" : "SAP-related web sources"} <Cite id={src.id} /></p><h3>{a.diagnosis || src.title}</h3>
        {a.root_cause && <p style={{ margin: "6px 0 0" }}><b style={{ fontWeight: 500 }}>Root cause.</b> {a.root_cause} <Cite id={src.id} />{!g.rootCauseGrounded && <> <span className="flag">not found in the source</span></>}</p>}
        <p style={{ margin: "14px 0 0", fontWeight: 500 }}>Resolution{a.performed_by && <span className="lbl"> · performed by {a.performed_by}</span>}</p>
        <ol className="steps">{a.steps.map((s, i) => <li key={i}>{s.text} <Cite id={src.id} />{!s.grounded && <> <span className="flag">not found in the source</span></>}</li>)}</ol>
        {safeUrl(src.url) && <div className="src"><a href={src.url} target="_blank" rel="noopener">{src.title} ↗</a></div>}
      </div>
    ) : a ? <div className="card"><h3>No verified resolution</h3><p>The available sources did not establish a complete fix.{a.missing_info ? " To refine it, ask: " + a.missing_info : ""}</p></div> : null}
    {ok && a?.reply && <Reply text={a.reply} label={w.decision === "auto" ? "Verified against the cited SAP source" : "Check the cited steps before sending"} />}
    <WebSources list={w.sources} used={src?.id} />
    <Feedback last={last} />
  </>);
}

// Clarifying questions: pick an option, choose Other and type, or skip.
export function Questions({ view, modelName, onDone }) {
  const { questions, source } = view;
  const [picked, setPicked] = useState(() => questions.map(() => null));   // index of the option, or "other"
  const [other, setOther] = useState(() => questions.map(() => ""));
  const choose = (qi, oi) => setPicked(p => p.map((x, i) => i === qi ? (x === oi ? null : oi) : x));
  const answers = questions.map((q, i) => {
    const a = picked[i] === "other" ? other[i].trim() : picked[i] == null ? "" : q.options[picked[i]];
    return a ? `- ${q.question} ${a}` : "";
  }).filter(Boolean).join("\n");
  return (
    <div className="card" role="group" aria-labelledby="cqh"><h3 id="cqh">Clarifying Questions</h3>
      <p className="lbl" style={{ margin: 0 }}>{source === "qwen" ? modelName + " needs" : "We need"} a little more detail to pick the right fix. Choose the closest answer, or pick Other and type your own.</p>
      {questions.map((q, qi) => (
        <fieldset className="cq" key={qi}><legend>{qi + 1}. {q.question}</legend>
          <div className="opts">
            {q.options.map((o, oi) => <button type="button" key={oi} className="opt-b" aria-pressed={picked[qi] === oi} onClick={() => choose(qi, oi)}>{o}</button>)}
            <button type="button" className="opt-b" aria-pressed={picked[qi] === "other"} onClick={() => choose(qi, "other")}>Other…</button>
          </div>
          {picked[qi] === "other" && <input type="text" autoFocus maxLength={200} placeholder="Describe it in your own words" aria-label={`Your answer to question ${qi + 1}`}
            value={other[qi]} onChange={e => setOther(o => o.map((x, i) => i === qi ? e.target.value : x))} />}
        </fieldset>
      ))}
      <p className="lbl">Proceed anyway uses any answers you provided and skips the remaining questions.</p>
      <div className="row" style={{ marginTop: 22 }}>
        <button type="button" className="go" disabled={!answers} onClick={() => onDone(answers, false)}>Continue</button>
        <button type="button" onClick={() => onDone(answers, true)}>Proceed anyway</button>
      </div>
    </div>
  );
}
