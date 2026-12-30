"use client";
// Ticket history. Administrators can select tickets and delete them permanently, and label a ticket for
// Gate 1 training (the way to catch nonsense or unsafe tickets Gate 1 wrongly let through).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useApp } from "@/components/AppProvider";
import { get, post } from "@/lib/api";
import { DEC } from "@/lib/engine";
import { PageHead } from "@/components/Header";

export default function HistoryPage() {
  const { user } = useApp();
  const admin = user?.role === "admin";
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState({ text: "", kind: "" });
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [g1, setG1] = useState({});   // ticket id -> Gate 1 label an administrator gave it

  const load = useCallback(() => !admin ? Promise.resolve() : get("/api/tickets?limit=500").then(r => { setRows(r); setError(""); }).catch(e => setError(e.message)), [admin]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (admin) get("/api/admin/gate1/ticket-labels").then(setG1).catch(() => {}); }, [admin]);

  async function labelForGate1(id, label) {
    if (!label) return;
    try {
      const out = await post("/api/admin/gate1/ticket-label", { ticketId: Number(id), label });
      setG1(m => ({ ...m, [id]: label }));
      setMsg({ kind: "ok", text: `Ticket ${id} labelled ${label} for Gate 1.`
        + (out.corrects ? ` Gate 1 currently says ${out.gate1}, so this corrects a mistake.` : " Gate 1 already agrees.")
        + (out.retrain?.running || out.retrain?.queued ? ` Gate 1 is retraining with ${out.untrained} new labels.` : ` Used at the next retrain (${out.untrained} of ${out.batch} new labels).`) });
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
  }

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (rows || []).filter(x => !s || [x.text, x.decision, x.feedback, ...(x.case_ids || [])].join(" ").toLowerCase().includes(s));
  }, [rows, q]);
  const n = rows?.length || 0, cnt = k => rows?.filter(x => x.decision === k).length || 0;
  const allShown = shown.length > 0 && shown.every(x => selected.has(x.id));
  const toggle = id => setSelected(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  async function remove(ids) {
    if (!ids.length) return;
    if (!confirm(`Permanently delete ${ids.length} ticket${ids.length === 1 ? "" : "s"} from the history? This cannot be undone.`)) return;
    setBusy(true);
    try {
      const out = await post("/api/tickets/delete", { ids });
      setRows(r => r.filter(x => !out.deleted.includes(Number(x.id))));
      setSelected(new Set());
      setMsg({ text: `Deleted ${out.count} ticket${out.count === 1 ? "" : "s"}.`, kind: "ok" });
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(false);
  }
  async function copyCsv() {
    const quote = v => '"' + String(v ?? "").replace(/"/g, '""') + '"';
    const csv = ["when,ticket,raised_by,mode,decision,confidence,priority,case_ids,feedback",
      ...(rows || []).map(x => [x.created_at, x.text, x.raised_by, x.mode, x.decision, x.confidence, x.priority, (x.case_ids || []).join(" "), x.feedback].map(quote).join(","))].join("\n");
    try { await navigator.clipboard.writeText(csv); setMsg({ text: "CSV copied", kind: "" }); } catch { setMsg({ text: "Copy blocked by the browser", kind: "error" }); }
  }

  if (user === undefined) return <main><PageHead title="Ticket History" /><div className="body"><p className="lbl">Loading…</p></div></main>;
  if (!admin) return <main><PageHead title="Ticket History" /><div className="body"><p className="msg error">Only administrators can view the ticket history.{user ? ` You are signed in as ${user.username} (${user.role}).` : ""}</p></div></main>;
  return (
    <main>
      <PageHead title="Ticket History" lead={"Every ticket the agent has handled, with the feedback people gave. You can delete tickets."}>
        <button className="small" onClick={copyCsv}>Copy as CSV</button>
      </PageHead>
      <div className="body">
      <div className="tiles">
        {[["Tickets", n, ""], ["Auto-resolved", cnt("auto"), "teal"], ["Needed review", cnt("review"), "warn"], ["Escalated", cnt("escalate"), ""], ["Blocked", cnt("blocked"), ""], ["Confirmed fixed", rows?.filter(x => x.feedback === "Resolved").length || 0, "teal"]]
          .map(([l, v, k]) => <div key={l} className={"tile " + k}><span>{l}</span><b>{rows ? v : "…"}</b></div>)}
      </div>
      <section className="box flush">
      <div className="row" style={{ padding: "16px 24px" }}>
        <input type="search" placeholder="Search tickets, decisions or case IDs…" aria-label="Search tickets" value={q} onChange={e => setQ(e.target.value)} style={{ flex: "1 1 240px", maxWidth: 520 }} />
        {admin && <button className="small danger push" disabled={busy || !selected.size} onClick={() => remove([...selected])}>Delete selected ({selected.size})</button>}
      </div>
      {msg.text && <p className={"msg " + msg.kind} role="status" style={{ margin: "0 24px 14px" }}>{msg.text}</p>}
      <table className="stack">
        <thead><tr>
          {admin && <th><input type="checkbox" aria-label="Select all shown tickets" checked={allShown} onChange={() => setSelected(allShown ? new Set() : new Set(shown.map(x => x.id)))} /></th>}
          <th>When</th><th>Ticket</th><th>Decision</th><th>Matched case</th><th>Feedback</th>{admin && <th title="Label the ticket for Gate 1 training, e.g. nonsense or unsafe that Gate 1 let through">Gate 1 label</th>}{admin && <th />}
        </tr></thead>
        <tbody>
          {error ? <tr><td colSpan={8} className="lbl">Could not load tickets from the database: {error}</td></tr>
            : rows === null ? <tr><td colSpan={8} className="lbl">Loading…</td></tr>
            : !shown.length ? <tr><td colSpan={8} className="lbl">{n ? "No tickets match." : "No tickets yet. Resolve one on the Ticket Triage page."}</td></tr>
            : shown.map(x => (
              <tr key={x.id} className={x.decision === "blocked" ? "row-blocked" : undefined}>
                {admin && <td><input type="checkbox" aria-label={"Select ticket " + x.id} checked={selected.has(x.id)} onChange={() => toggle(x.id)} /></td>}
                <td>{new Date(x.created_at).toLocaleString()}</td>
                <td style={{ whiteSpace: "pre-line" }}>{x.text}</td>
                <td className={"st-" + x.decision}>{DEC[x.decision]?.[0] || x.decision || "—"} · {x.confidence ?? ""}</td>
                <td>{(x.case_ids || []).join(" ")}</td><td>{x.feedback || "—"}</td>
                {admin && <td><select aria-label={"Gate 1 label for ticket " + x.id} value={g1[x.id] || ""} onChange={e => labelForGate1(x.id, e.target.value)}>
                  <option value="" disabled>Label…</option>
                  {["genuine", "unrelated", "nonsense", "unsafe"].map(l => <option key={l} value={l}>{l[0].toUpperCase() + l.slice(1)}</option>)}</select></td>}
                {admin && <td><button className="small danger" disabled={busy} onClick={() => remove([x.id])}>Delete</button></td>}
              </tr>))}
        </tbody>
      </table>
      </section>
      </div>
    </main>
  );
}
