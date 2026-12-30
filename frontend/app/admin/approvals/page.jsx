"use client";
// Administrator: approve or reject knowledge-base uploads. Approval saves the cases (Postgres and
// data/imported) and retrains the Gate 1 classifier in the background.
import { useCallback, useEffect, useState } from "react";
import AdminShell from "@/components/AdminShell";
import { useApp } from "@/components/AppProvider";
import { get, post } from "@/lib/api";
import { RecordDetail, STATES } from "@/components/kb/Record";

const pct = x => (x == null ? "—" : Math.round(x * 1000) / 10 + "%");

function Gate1Panel({ refreshKey }) {
  const [s, setS] = useState(null);
  const [msg, setMsg] = useState("");
  const load = useCallback(() => get("/api/admin/gate1").then(setS).catch(e => setMsg(e.message)), []);
  useEffect(() => { load(); }, [load, refreshKey]);
  // Poll while a retrain is running or queued.
  useEffect(() => { if (!s?.running && !s?.queued) return; const id = setInterval(load, 3000); return () => clearInterval(id); }, [s, load]);
  if (!s) return msg ? <p className="msg error">{msg}</p> : null;
  const last = s.last;
  return (
    <section className="panel">
      <div className="row"><h3 style={{ margin: 0 }}>Gate 1 classifier</h3>
        <span className={"pill " + (s.running ? "review" : last?.ok === false ? "bad" : "ok")}>{!s.enabled ? "Retraining off" : s.running ? "Retraining…" : last ? (last.ok ? (last.replaced ? "Retrained" : "Kept current model") : "Last retrain failed") : "Not retrained since start"}</span>
        <button className="small push" disabled={s.running || !s.enabled} onClick={async () => { try { setS(await post("/api/admin/gate1/retrain")); setMsg(""); } catch (e) { setMsg(e.message); } }}>Retrain now</button></div>
      <p className="lbl">Gate 1 retrains automatically after every approved upload or deleted data file, and after every {s.feedback?.batch || 10} new labels in the review queue below. A new model replaces the current one only if it passes no more unsafe tickets and keeps gate accuracy within 2 points on the held-out test set, and does no worse on imported cases that neither model was trained on. Training takes about a minute or two.</p>
      <Monitor m={s.monitor} />
      {s.running && <p className="msg" role="status">Retraining now: {s.current.reason} · started {new Date(s.current.started).toLocaleTimeString()} · {s.current.cases} cases{s.queued ? " · another run is queued" : ""}</p>}
      {last && <div style={{ marginTop: 10 }}>
        <p style={{ margin: 0 }}><b style={{ fontWeight: 500 }}>Last run:</b> {last.reason} · {new Date(last.finished).toLocaleString()}</p>
        {last.ok ? <>
          <div className="stats">
            <div><span className="lbl">Gate accuracy (test)</span><b>{pct(last.test?.gate_accuracy)}</b></div>
            <div><span className="lbl">Unsafe tickets passed</span><b>{last.test?.unsafe_passed}/{last.test?.unsafe_total}</b></div>
            <div><span className="lbl">KB cases learned</span><b>{last.kb_cases}</b></div>
            <div><span className="lbl">Training rows</span><b>{last.training_rows?.toLocaleString()}</b></div>
            {last.feedback_rows > 0 && <div><span className="lbl">Real tickets learned</span><b>{last.feedback_rows}</b></div>}
          </div>
          <Holdout h={last.holdout} />
          {!last.replaced && <p className="msg">{last.reason_kept || last.reason}</p>}
          {last.warning && <p className="lbl">{last.warning}</p>}
        </> : <p className="msg error">{last.error}</p>}
      </div>}
      {msg && <p className="msg error">{msg}</p>}
    </section>
  );
}

// Live pass rate of the current model against the previous one (backend/src/gate1-feedback.js monitor()).
function Monitor({ m }) {
  if (!m?.available || !m.current) return null;
  const rate = x => x ? `${pct(x.passRate)} of ${x.total.toLocaleString()} tickets` : "no tickets yet";
  return (
    <div style={{ marginTop: 6 }}>
      {m.alert && <p className="msg error" role="alert"><b>Pass rate changed.</b> {m.alert.message}</p>}
      <p className="lbl" style={{ margin: 0 }}>Live pass rate, last {m.windowDays} days: current model {rate(m.current)}
        {m.previous ? ` · previous model ${rate(m.previous)}` : " · no earlier model to compare with yet"}
        {!m.alert && m.previous && (m.current.total < m.minTickets || m.previous.total < m.minTickets) ? ` · compared once both have ${m.minTickets} tickets` : ""}</p>
    </div>
  );
}

// Frozen holdout: imported cases never trained on, scored per issue area.
function Holdout({ h }) {
  if (!h) return null;
  if (!h.rows) return <p className="lbl">Holdout: no imported issue area has {h.min_area} or more cases yet, so nothing is held out.</p>;
  const weak = (h.areas || []).filter(a => a.recall != null && a.recall < 0.9);
  return (
    <details style={{ marginTop: 4 }}>
      <summary className="lbl">Holdout (imported cases never trained on): {h.cases} cases · gate accuracy {pct(h.gate_accuracy)} · {h.false_accepts} wrongly passed · {h.false_rejects} wrongly stopped{weak.length ? ` · ${weak.length} area${weak.length > 1 ? "s" : ""} below 90%` : ""}</summary>
      {h.guard && <p className="lbl">{h.guard.compared ? `Compared with the previous model on ${h.guard.rows} rows neither had seen${h.guard.failures?.length ? ": " + h.guard.failures.join("; ") : ": no regression."}` : h.guard.why}</p>}
      <table className="tbl" style={{ marginTop: 6 }}><thead><tr><th>Issue area</th><th>Cases</th><th>Genuine passed</th><th>Negatives wrongly passed</th></tr></thead>
        <tbody>{h.areas.map(a => <tr key={a.area}><td>{a.area}</td><td>{a.cases}</td><td>{a.genuine ? `${a.passed}/${a.genuine} (${pct(a.recall)})` : "—"}</td><td>{a.negatives ? `${a.false_accepts}/${a.negatives}` : "—"}</td></tr>)}</tbody></table>
    </details>
  );
}

const SIGNAL = { proceed_anyway: "Gate 1 said unrelated; the person chose Proceed anyway", wrong_answer: "Gate 1 passed it; the answer was reported wrong", escalated: "Gate 1 passed it; the person escalated",
  flagged_nonsense: "Gate 1 rejected it as nonsense", flagged_unsafe: "Gate 1 blocked it as unsafe", admin_report: "Labelled by an administrator from the ticket history" };
const KINDS = { "": "All", disagreements: "Disagreements", flagged_nonsense: "Flagged nonsense", flagged_unsafe: "Flagged unsafe" };
const LABEL_TEXT = { genuine: "Genuine SAP ticket", unrelated: "Unrelated", nonsense: "Nonsense", unsafe: "Unsafe" };

// Tickets where people disagreed with Gate 1. Labels become training data (and, for a fixed share, test data).
function Gate1Review({ onRetrain }) {
  const [status, setStatus] = useState("pending");
  const [kind, setKind] = useState("");
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(0);
  const load = useCallback(() => get(`/api/admin/gate1/feedback?status=${status}&signal=${kind}`).then(setData).catch(e => setMsg(e.message)), [status, kind]);
  // Confirm Gate 1's label on everything listed, after the administrator has read it.
  async function confirmShown() {
    const ids = data.items.map(f => f.id);
    if (!confirm(`Confirm Gate 1's label on all ${ids.length} items shown?\n\nRead them first: anything wrongly flagged (a real SAP ticket) must be labelled Genuine instead, or Gate 1 will learn the mistake.`)) return;
    setBusy(-1);
    try {
      const out = await post("/api/admin/gate1/feedback/confirm", { ids });
      setMsg(`Confirmed ${out.feedback.confirmed}.` + (out.retrain?.running || out.retrain?.queued ? ` Gate 1 is retraining with ${out.feedback.untrained} new labels.` : ""));
      if (out.retrain?.running || out.retrain?.queued) onRetrain();
      await load();
    } catch (e) { setMsg(e.message); }
    setBusy(0);
  }
  useEffect(() => { load(); }, [load]);
  async function act(id, body) {
    setBusy(id);
    try {
      const out = await post("/api/admin/gate1/feedback/" + id, body);
      setMsg(out.retrain?.running || out.retrain?.queued ? `Gate 1 is retraining with ${out.feedback.untrained} new labels.` : "");
      if (out.retrain?.running || out.retrain?.queued) onRetrain();
      await load();
    } catch (e) { setMsg(e.message); }
    setBusy(0);
  }
  if (data && !data.available) return null;
  return (
    <section className="panel">
      <div className="row"><h3 style={{ margin: 0 }}>Gate 1 review queue</h3>
        <span className="lbl push">{data ? `${data.pending} to review · ${data.labelled} labelled (${data.untrained} not yet trained on, retrain at ${data.batch}) · ${data.dismissed} dismissed` : "Loading…"}</span></div>
      <p className="lbl">Tickets where someone disagreed with Gate 1, and tickets Gate 1 stopped as nonsense or unsafe. Nothing here is trained on until you label it. Choose what the ticket really is: the label is used the next time Gate 1 retrains. A fixed share of labelled tickets is kept back as test data, so real tickets also measure the model. Dismiss anything that is not a Gate 1 question (for example a wrong answer caused by the knowledge base).</p>
      <div className="chipset" role="group" aria-label="Show">{["pending", "labelled", "dismissed"].map(k => <button key={k} type="button" aria-pressed={status === k} onClick={() => setStatus(k)}>{{ pending: "To review", labelled: "Labelled", dismissed: "Dismissed" }[k]}</button>)}</div>
      <div className="chipset" role="group" aria-label="Kind" style={{ marginTop: 8 }}>{Object.entries(KINDS).map(([k, v]) => {
        const n = !data?.pendingBySignal ? null : k === "" ? data.pending : k === "disagreements" ? ["proceed_anyway", "wrong_answer", "escalated"].reduce((a, s) => a + (data.pendingBySignal[s] || 0), 0) : data.pendingBySignal[k] || 0;
        return <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{v}{n != null && status === "pending" ? ` (${n})` : ""}</button>;
      })}</div>
      {status === "pending" && kind.startsWith("flagged") && data?.items?.length > 0 && <div className="row" style={{ marginTop: 10 }}>
        <button className="small" disabled={busy !== 0} onClick={confirmShown}>Confirm Gate 1&apos;s label on all {data.items.length} shown</button>
        <span className="lbl">Only after reading them. Label a real SAP ticket Genuine instead.</span></div>}
      {data?.items?.length === 0 && <p className="lbl">Nothing here.</p>}
      {data?.items?.length > 0 && <div className="list">{data.items.map(f => (
        <div key={f.id} className="item" style={{ flexWrap: "wrap", alignItems: "flex-start", padding: "10px 12px" }}>
          <div style={{ flex: "1 1 320px" }}>
            <p style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{f.text.length > 400 ? f.text.slice(0, 400) + "…" : f.text}</p>
            <p className="lbl" style={{ margin: "4px 0 0" }}>{SIGNAL[f.signal] || f.signal} · Gate 1: {f.predicted} ({pct(f.probability)}){f.hits > 1 ? ` · seen ${f.hits} times` : ""} · {new Date(f.last_seen).toLocaleString()}
              {f.label ? ` · labelled ${LABEL_TEXT[f.label]} by ${f.reviewed_by}${f.trained_at ? " · trained on" : ""}` : ""}</p>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {Object.entries(LABEL_TEXT).map(([k, v]) => <button key={k} className="small" disabled={busy === f.id || f.label === k} aria-pressed={f.label === k} onClick={() => act(f.id, { action: "label", label: k })}>{v}</button>)}
            {f.status !== "dismissed" ? <button className="small danger" disabled={busy === f.id} onClick={() => act(f.id, { action: "dismiss" })}>Dismiss</button>
              : <button className="small" disabled={busy === f.id} onClick={() => act(f.id, { action: "reopen" })}>Reopen</button>}
          </div>
        </div>))}</div>}
      {msg && <p className="msg" role="status">{msg}</p>}
    </section>
  );
}

export default function ApprovalsPage() {
  const { user, refreshPending, loadKb } = useApp();
  const [queue, setQueue] = useState(null);
  const [categories, setCategories] = useState({ "00": "General support" });
  const [current, setCurrent] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [msg, setMsg] = useState({ text: "", kind: "" });
  const [busy, setBusy] = useState(false);
  const [trained, setTrained] = useState(0);

  const load = useCallback(async () => {
    try {
      const [q, kb] = await Promise.all([post("/api/kb/review", { action: "queue" }), get("/api/cases")]);
      setQueue(q.rows); setCategories(c => ({ ...c, ...kb.categories }));
      setCurrent(cur => q.rows.some(r => r.id === cur) ? cur : q.rows[0]?.id || null);
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
  }, []);
  useEffect(() => { if (user?.role === "admin") load(); }, [user, load]);

  async function act(action) {
    const ids = [...selected];
    if (!ids.length) return;
    const rows = queue.filter(r => selected.has(r.id));
    if (action === "approve" && rows.some(r => r.errors.length)) return setMsg({ text: "Blocked drafts cannot be approved. Reject them or ask the uploader to correct them.", kind: "error" });
    if (!confirm(`${action === "approve" ? "Approve and import" : "Reject"} ${ids.length} upload${ids.length === 1 ? "" : "s"}?${action === "approve" ? "\n\nThe cases are added to the knowledge base and Gate 1 retrains." : ""}`)) return;
    setBusy(true);
    try {
      const out = await post("/api/kb/review", { action, ids });
      const created = Object.values(out.newAreas || {});
      setMsg({ kind: "ok", text: action === "reject" ? `Rejected ${out.removed}.`
        : `Approved: ${out.imported} imported after the verification gate · ${out.skipped} skipped · ${out.total} cases in the knowledge base.`
          + (created.length ? ` New issue area${created.length > 1 ? "s" : ""}: ${created.join(", ")}.` : "")
          + (out.warning ? "\n" + out.warning : out.saved ? "\nSaved to data/imported/cases.jsonl." : "")
          + (out.retrain?.running ? "\nGate 1 is retraining in the background." : "") });
      setSelected(new Set());
      if (action === "approve") { setTrained(n => n + 1); loadKb([]).catch(() => {}); }
      await load(); refreshPending();
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(false);
  }

  const rec = queue?.find(r => r.id === current);
  const toggle = id => setSelected(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  return (
    <AdminShell title="Upload approvals" lead="Every knowledge-base upload waits here. Read the source and the verification flags, then approve to add the cases to the knowledge base, or reject to discard them.">
      <Gate1Panel refreshKey={trained} />
      <Gate1Review onRetrain={() => setTrained(n => n + 1)} />
      {msg.text && <p className={"msg " + msg.kind} role="status">{msg.text}</p>}
      <section className="panel">
        <div className="row"><h3 style={{ margin: 0 }}>Pending uploads</h3><span className="lbl push">{queue ? Object.entries(STATES).map(([k, v]) => `${v} ${queue.filter(r => r.state === k).length}`).join(" · ") : "Loading…"}</span></div>
        {queue && !queue.length && <p className="lbl">No uploads are waiting for approval.</p>}
        {queue?.length > 0 && <>
          <div className="list">{queue.map(r => (
            <div key={r.id} className={"item" + (r.id === current ? " active" : "")}>
              <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={"Select " + r.draft.subject} />
              <button onClick={() => setCurrent(r.id)}>{[r.draft.id, r.draft.subject || r.source.subject || "Untitled ticket"].filter(Boolean).join(" · ")}</button>
              <span className="lbl">{r.submittedBy ? "by " + r.submittedBy : ""}{r.file ? " · " + r.file : ""}</span>
              <span className={"pill " + r.state}>{STATES[r.state]}</span>
            </div>))}
          </div>
          <div className="row">
            <button className="small" onClick={() => setSelected(new Set(queue.filter(r => !r.errors.length).map(r => r.id)))}>Select approvable</button>
            <button className="small" onClick={() => setSelected(new Set())}>Clear selection</button>
            <strong className="push">{selected.size} selected</strong>
            <button className="primary" disabled={busy || !selected.size} onClick={() => act("approve")}>Approve and import</button>
            <button className="danger" disabled={busy || !selected.size} onClick={() => act("reject")}>Reject</button>
          </div>
          {rec && <div style={{ marginTop: 18 }}>
            <p className="lbl">Submitted {rec.submittedBy ? "by " + rec.submittedBy : ""}{rec.submittedAt ? " on " + new Date(rec.submittedAt).toLocaleString() : ""}</p>
            <RecordDetail r={rec} categories={categories} readOnly />
          </div>}
        </>}
      </section>
    </AdminShell>
  );
}
