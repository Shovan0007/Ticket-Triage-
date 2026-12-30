"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useApp } from "@/components/AppProvider";
import { get, post } from "@/lib/api";
import { TriageEngine, safeUrl } from "@/lib/engine";
import { PageHead } from "@/components/Header";
import { Icon } from "@/components/Icon";
import KbAccessGate from "@/components/KbAccess";

const PAGE = 25;

function DataFiles({ onChanged }) {
  const [d, setD] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get("/api/kb/files").then(setD).catch(() => setD(null)), []);
  useEffect(() => { load(); }, [load]);
  if (!d) return null;
  const rows = [...d.source.map(f => ({ ...f, type: "Source CSV" })), ...d.imported.map(f => ({ ...f, type: "Approved upload" }))];
  async function remove(f) {
    if (!confirm(`Delete ${f.label}? Its ${f.cases} case${f.cases === 1 ? "" : "s"} will be removed from the knowledge base and Gate 1 will be retrained. The file is moved to data/trash.`)) return;
    setBusy(true); setMsg("Deleting " + f.label + "…");
    try {
      const out = await post("/api/kb/files/delete", { kind: f.kind, key: f.key });
      setMsg(`Deleted ${f.label}: ${out.removed} case${out.removed === 1 ? "" : "s"} removed. Recover it from ${out.trash}.${out.retrain?.running ? " Gate 1 is retraining in the background." : ""}`);
      await onChanged();
    } catch (e) { setMsg(e.message); }
    setBusy(false); load();
  }
  return (
    <section className="box">
      <div className="boxhead"><h3>Data Files</h3><p>The files the cases come from: the bundled CSVs and approved uploads.</p></div>
      <ul className="files">
        {rows.length ? rows.map(f => (
          <li key={f.kind + f.key}><Icon name="file" />
            <div><b>{f.label}</b><span className="lbl">{f.cases} case{f.cases === 1 ? "" : "s"} · {f.area}</span> {f.kind !== "source" && <span className="imp">Imported</span>}</div>
            {d.canDelete && <button className="small danger" disabled={busy} onClick={() => remove(f)}><Icon name="trash" size={16} /> Delete</button>}
          </li>)) : <li className="lbl">No data files.</li>}
      </ul>
      <p className="lbl" style={{ margin: "12px 0 0" }}>{d.canDelete ? "Deleted files move to data/trash, so you can get them back. Deleting also retrains Gate 1." : "Only administrators can delete data files."}</p>
      {msg && <p className="msg" role="status">{msg}</p>}
    </section>
  );
}

export default function KnowledgeBasePage() {
  const { kb, kbError, loadKb, user, refreshUser } = useApp();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => { refreshUser(); }, [refreshUser]);   // picks up a grant or revocation made since sign-in
  useEffect(() => { if (user?.kbAccess) loadKb().catch(() => {}); }, [loadKb, user?.kbAccess]);

  const areas = useMemo(() => {
    if (!kb) return [];
    const count = {};
    for (const c of kb.cases) count[c.cat] = (count[c.cat] || 0) + 1;
    return Object.entries(kb.categories).sort().filter(([code]) => count[code]).map(([code, name]) => [code, `${name} (${count[code]})`]);
  }, [kb]);
  const imported = kb?.cases.filter(c => c.imported).length || 0;
  const rows = useMemo(() => {
    if (!kb) return [];
    const query = q.trim();
    let list = query ? TriageEngine.search(kb.idx, query, kb.cases.length).all
      .filter(x => x.score > 0 || x.case.id.toLowerCase().includes(query.toLowerCase())).map(x => x.case) : kb.cases;
    if (cat === "imported") list = list.filter(c => c.imported);
    else if (cat) list = list.filter(c => c.cat === cat);
    return list;
  }, [kb, q, cat]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const p = Math.min(page, pages - 1);

  const counts = {};
  for (const c of kb?.cases || []) counts[c.cat] = (counts[c.cat] || 0) + 1;
  const pick = code => { setCat(c => c === code ? "" : code); setPage(0); };
  if (!user?.kbAccess) return <KbAccessGate />;
  const canUpload = user.role === "admin" || user.role === "manager";
  return (
    <main>
      <PageHead title="Knowledge Base & Case Library" lead={kb ? `${kb.cases.length} known cases in ${areas.length} issue areas. Search by keyword or case ID.` : "Loading the cases…"}>
        <input type="search" placeholder="Search cases, KBAs or symptoms…" aria-label="Search cases" style={{ width: "min(340px,100%)" }} value={q} onChange={e => { setQ(e.target.value); setPage(0); }} />
        <div className="chipset" role="group" aria-label="Show">
          <button aria-pressed={cat !== "imported"} onClick={() => { setCat(""); setPage(0); }}>All cases ({kb?.cases.length ?? 0})</button>
          <button aria-pressed={cat === "imported"} onClick={() => { setCat("imported"); setPage(0); }}>Imported cases ({imported})</button>
        </div>
      </PageHead>
      <div className="body kb-grid">
        <div style={{ display: "grid", gap: 22 }}>
          {kbError && !kb && <p className="msg error">Could not load the knowledge base: {kbError}</p>}
          <section className="box">
            <div className="boxhead"><h3>Issue Areas ({areas.length})</h3>{cat && cat !== "imported" && <button className="small push" onClick={() => pick(cat)}>Show all areas</button>}<p>Select an area to see only its cases.</p></div>
            <div className="areas">
              {Object.entries(kb?.categories || {}).sort().filter(([code]) => counts[code]).map(([code, name]) => (
                <button key={code} className="area" aria-pressed={cat === code} onClick={() => pick(code)}>
                  <b>{name}</b><span>SF-{code}</span><span className="pill soft">{counts[code]} case{counts[code] === 1 ? "" : "s"}</span>
                </button>))}
            </div>
          </section>
          <section className="box flush">
            <div className="boxhead"><h3>{q.trim() ? "Best matches" : cat === "imported" ? "Imported cases" : cat ? kb?.categories[cat] : "Search & Case Preview"}</h3>
              <span className="lbl push">{kb ? `${rows.length} case${rows.length === 1 ? "" : "s"}` : "Loading…"}</span><p>Open a subject to read the symptom, cause and fix.</p></div>
            <table className="stack"><thead><tr><th>Case ID</th><th>Subject</th><th>Issue area</th><th>SAP KBA</th><th>Source</th></tr></thead><tbody>
              {rows.slice(p * PAGE, p * PAGE + PAGE).map(c => {
                const u = safeUrl(c.url);
                return <tr key={c.id}>
                  <td data-l="Case ID" style={{ whiteSpace: "nowrap" }}>{c.id}</td>
                  <td data-l="Subject"><details className="case"><summary>{c.subject}</summary>
                    <p><b>Symptom.</b> {c.symptoms}</p>{c.cause && <p><b>Cause.</b> {c.cause}</p>}<p><b>Fix.</b> {c.fix}</p></details></td>
                  <td data-l="Issue area">{kb.categories[c.cat] || c.cat}</td>
                  <td data-l="SAP KBA" style={{ whiteSpace: "nowrap" }}>{c.kba ? (u ? <a href={u} target="_blank" rel="noopener">KBA {c.kba}</a> : "KBA " + c.kba) : u ? <a href={u} target="_blank" rel="noopener">Source</a> : "—"}</td>
                  <td data-l="Source"><span className={"pill " + (c.imported ? "teal" : "soft")}>{c.imported ? "Imported" : "Bundled CSV"}</span></td>
                </tr>;
              })}
            </tbody></table>
            <div className="pager"><button className="small" disabled={p === 0} onClick={() => setPage(p - 1)}>Previous</button><span className="lbl">Page {p + 1} of {pages}</span><button className="small" disabled={p >= pages - 1} onClick={() => setPage(p + 1)}>Next</button></div>
          </section>
        </div>
        <aside><DataFiles onChanged={() => loadKb([])} />
          {canUpload && <Link className="go" style={{ marginTop: 16 }} href="/knowledge-base/import"><Icon name="upload" size={18} />Import tickets</Link>}
        </aside>
      </div>
    </main>
  );
}
