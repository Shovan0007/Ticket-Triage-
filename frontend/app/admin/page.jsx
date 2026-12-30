"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import AdminShell from "@/components/AdminShell";
import { useApp } from "@/components/AppProvider";
import { Icon } from "@/components/Icon";
import { get, post } from "@/lib/api";

const FILTERS = [["", "All"], ["unverified", "Unverified"], ["requests", "Access requests"], ["admin", "Admins"], ["manager", "Managers"]];
const ROLE_NOTE = { admin: "Full access. Approves uploads and manages users.", manager: "Uploads cases, which an administrator must approve. No knowledge base view unless granted.", user: "Resolves tickets. No knowledge base view unless granted." };
const ACCESS = { granted: ["yes", "Granted"], requested: ["no", "Requested"], none: ["soft", "No access"] };

// The first problem the checks found, in plain words.
const flagOf = r => r.errors?.[0] || r.flags?.[0] || (r.state === "ready" ? "Passed every check" : "Needs a closer look");

export default function AdminConsole() {
  const { user: me, refreshPending } = useApp();
  const [all, setAll] = useState(null);
  const [queue, setQueue] = useState(null);
  const [q, setQ] = useState("");
  const [show, setShow] = useState("");
  const [msg, setMsg] = useState({ text: "", kind: "" });
  const [busy, setBusy] = useState(null);
  const [help, setHelp] = useState(false);
  const [form, setForm] = useState({ username: "", password: "", role: "user" });

  const loadQueue = useCallback(() => post("/api/kb/review", { action: "queue" }).then(d => setQueue(d.rows)).catch(() => setQueue([])), []);
  useEffect(() => {
    if (me?.role !== "admin") return;
    get("/api/admin/users").then(d => setAll(d.users)).catch(e => setMsg({ text: e.message, kind: "error" }));
    loadQueue();
  }, [me, loadQueue]);

  async function toggle(u) {
    setBusy(u.id);
    try {
      const out = await post(`/api/admin/users/${encodeURIComponent(u.id)}/verified`, { verified: !u.verified });
      setAll(list => list.map(x => x.id === u.id ? { ...x, ...out.user } : x));
      setMsg({ text: (out.user.verified ? "Verified " : "Unverified ") + u.username + ".", kind: "ok" });
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(null);
  }
  // Role and knowledge base access changes come back as the updated user.
  async function change(u, path, body, done) {
    setBusy(u.id);
    try {
      const out = await post(`/api/admin/users/${encodeURIComponent(u.id)}/${path}`, body);
      setAll(list => list.map(x => x.id === u.id ? { ...x, ...out.user } : x));
      setMsg({ text: done(out.user), kind: "ok" });
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(null);
  }
  const setRole = (u, role) => change(u, "role", { role }, x => `${x.username} is now ${x.role === "admin" ? "an administrator" : "a " + x.role}.`);
  const setAccess = (u, access, what) => change(u, "kb-access", { access }, x => `${what} ${x.username}.`);
  async function create(e) {
    e.preventDefault();
    setBusy("create");
    try {
      const out = await post("/api/admin/users/create", form);
      setAll(list => [...(list || []), out.user]);
      setForm({ username: "", password: "", role: "user" });
      setMsg({ text: `Created ${out.user.username} as ${out.user.role === "admin" ? "an administrator" : "a " + out.user.role}. The account is verified. Give them the password.`, kind: "ok" });
    } catch (err) { setMsg({ text: err.message, kind: "error" }); }
    setBusy(null);
  }
  async function remove(u) {
    if (!confirm(`Delete ${u.username}? Their account is removed permanently and they are signed out.`)) return;
    setBusy(u.id);
    try {
      await post(`/api/admin/users/${encodeURIComponent(u.id)}/delete`);
      setAll(list => list.filter(x => x.id !== u.id));
      setMsg({ text: "Deleted " + u.username + ".", kind: "ok" });
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(null);
  }
  async function approve(r) {
    if (!confirm(`Approve "${r.draft.subject}"? It is added to the knowledge base and Gate 1 retrains.`)) return;
    setBusy(r.id);
    try {
      const out = await post("/api/kb/review", { action: "approve", ids: [r.id] });
      setMsg({ text: `Approved. ${out.imported} case added to the knowledge base.${out.retrain?.running ? " Gate 1 is retraining in the background." : ""}`, kind: "ok" });
      await loadQueue(); refreshPending();
    } catch (e) { setMsg({ text: e.message, kind: "error" }); }
    setBusy(null);
  }

  const list = all || [];
  const unverified = list.filter(u => !u.verified).length, admins = list.filter(u => u.role === "admin").length;
  const managers = list.filter(u => u.role === "manager").length, requests = list.filter(u => u.kb_access === "requested").length;
  const term = q.trim().toLowerCase();
  const shown = list.filter(u => (!term || u.username.toLowerCase().includes(term) || u.role.includes(term))
    && (!show || (show === "unverified" ? !u.verified : show === "requests" ? u.kb_access === "requested" : u.role === show)));
  const count = { "": list.length, unverified, requests, admin: admins, manager: managers };

  return (
    <AdminShell title="Admin & User Management" lead="Verify new accounts, manage users and review knowledge base uploads."
      actions={<button className="primary" onClick={() => setHelp(h => !h)} aria-expanded={help}><Icon name="plus" size={18} />Create User</button>}>
      {help && (
        <form className="box" onSubmit={create} style={{ marginBottom: 14 }}>
          <div className="boxhead"><h3>Create an account</h3><p>It is verified straight away. People can also sign up themselves at <b>/signup</b> as a user or manager.</p></div>
          <div className="row" style={{ gap: 12, alignItems: "end" }}>
            <label style={{ flex: "1 1 180px" }}>Username<input value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value }))} required maxLength={32} autoComplete="off" autoCapitalize="off" spellCheck={false} style={{ width: "100%" }} /></label>
            <label style={{ flex: "1 1 180px" }}>Password<input type="password" value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} required minLength={8} maxLength={200} autoComplete="new-password" style={{ width: "100%" }} /></label>
            <label>Role<select value={form.role} onChange={e => setForm(f => ({ ...f, role: e.target.value }))}><option value="user">User</option><option value="manager">Manager</option><option value="admin">Admin</option></select></label>
            <button className="primary" type="submit" disabled={busy === "create"}>Create account</button>
          </div>
          <p className="lbl" style={{ margin: "8px 0 0" }}>{ROLE_NOTE[form.role]}</p>
        </form>)}
      {msg.text && <p className={"msg " + msg.kind} role="status">{msg.text}</p>}

      <div className="tiles">
        <div className="tile"><span>Total Users</span><b>{all ? list.length : "…"}</b><small>Registered accounts</small></div>
        <div className="tile warn"><span>Pending Verification</span><b>{all ? unverified : "…"}</b><small>Need an administrator to approve</small></div>
        <div className="tile"><span>Administrators · Managers</span><b>{all ? `${admins} · ${managers}` : "…"}</b><small>Full access · upload with approval</small></div>
        <div className="tile warn"><span>Knowledge base requests</span><b>{all ? requests : "…"}</b><small>Waiting for you to grant or deny</small></div>
        <div className="tile teal"><span>Uploads to review</span><b>{queue ? queue.length : "…"}</b><small>Knowledge base drafts</small></div>
      </div>

      <section className="box flush">
        <div className="boxhead"><h3>User Accounts</h3><p>Only verified users can use the Service Desk.</p></div>
        <div className="row" style={{ padding: "16px 24px" }}>
          <input type="search" placeholder="Search by username or role…" aria-label="Search users" style={{ flex: "1 1 260px", maxWidth: 520 }} value={q} onChange={e => setQ(e.target.value)} />
          <div className="chipset push" role="group" aria-label="Show">
            {FILTERS.map(([k, label]) => <button key={k} aria-pressed={show === k} onClick={() => setShow(k)}>{label} ({count[k]})</button>)}
          </div>
        </div>
        <table className="stack"><thead><tr><th>Username</th><th>Role</th><th>Signed up</th><th>Status</th><th>Knowledge base</th><th style={{ textAlign: "end" }}>Actions</th></tr></thead><tbody>
          {all === null ? <tr><td colSpan={6} className="lbl">Loading…</td></tr>
            : !shown.length ? <tr><td colSpan={6} className="lbl">{list.length ? "No users match." : "No users yet."}</td></tr>
            : shown.map(u => {
              const self = u.id === me.id;
              return (
                <tr key={u.id}>
                  <td data-l="Username"><b style={{ fontWeight: 500 }}>{u.username}</b>{self && <span className="lbl"> (you)</span>}</td>
                  <td data-l="Role">{self ? <span className="pill admin">{u.role}</span>
                    : <select aria-label={"Role of " + u.username} value={u.role} disabled={busy === u.id} onChange={e => setRole(u, e.target.value)} title={ROLE_NOTE[u.role]} style={{ minHeight: 34, padding: "0 8px" }}>
                      <option value="user">user</option><option value="manager">manager</option><option value="admin">admin</option></select>}</td>
                  <td data-l="Signed up">{new Date(u.created_at).toLocaleDateString()}</td>
                  <td data-l="Status"><span className={"pill " + (u.verified ? "yes" : "no")}>{u.verified ? "Verified" : "Pending"}</span></td>
                  <td data-l="Knowledge base">{u.role === "admin" ? <span className="pill yes">Always</span> : <span className={"pill " + ACCESS[u.kb_access][0]}>{ACCESS[u.kb_access][1]}</span>}</td>
                  <td style={{ textAlign: "end", whiteSpace: "nowrap" }}>
                    {self ? <span className="lbl">This is you</span> : <>
                      {u.role !== "admin" && (u.kb_access === "granted"
                        ? <><button className="small" disabled={busy === u.id} onClick={() => setAccess(u, "none", "Revoked knowledge base access for")}>Revoke access</button>{" "}</>
                        : <><button className={"small" + (u.kb_access === "requested" ? " primary" : "")} disabled={busy === u.id} onClick={() => setAccess(u, "granted", "Granted knowledge base access to")}>Grant access</button>{" "}
                          {u.kb_access === "requested" && <><button className="small" disabled={busy === u.id} onClick={() => setAccess(u, "none", "Denied knowledge base access for")}>Deny</button>{" "}</>}</>)}
                      <button className={"small" + (u.verified ? "" : " primary")} disabled={busy === u.id} onClick={() => toggle(u)}>{u.verified ? "Unverify" : "Verify"}</button>{" "}
                      <button className="small danger" disabled={busy === u.id} onClick={() => remove(u)}>Delete</button>
                    </>}
                  </td>
                </tr>);
            })}
        </tbody></table>
        <p className="boxfoot" style={{ margin: 0 }}>Passwords are stored hashed, never as plain text. Deleting or unverifying someone signs them out on their next click. Revoking knowledge base access takes effect on their next click. You cannot delete your own account or the last administrator.</p>
      </section>

      <section className="box flush" style={{ marginTop: 22 }}>
        <div className="boxhead"><h3><Icon name="alert" />KB Review Queue ({queue?.length ?? "…"})</h3>
          <Link className="push" href="/admin/approvals" style={{ fontWeight: 600 }}>Open all uploads →</Link>
          <p>New knowledge base cases join search only after you approve them.</p></div>
        {queue === null ? <p className="lbl" style={{ padding: "14px 24px", margin: 0 }}>Loading…</p>
          : !queue.length ? <p className="lbl" style={{ padding: "14px 24px", margin: 0 }}>Nothing to review right now.</p>
          : queue.slice(0, 5).map(r => (
            <div className="queue-row" key={r.id}>
              <span className="idtag">{r.draft.id || "New case"}</span>
              <div><b style={{ fontWeight: 600 }}>{r.draft.subject || r.source.subject || "Untitled"}</b><br /><span className="lbl">{r.draft.module || "No module"}{r.submittedBy ? " · sent by " + r.submittedBy : ""}</span></div>
              <span className={r.state === "ready" ? "lbl" : "warnline"}>{flagOf(r)}</span>
              <div className="row">
                <button className="small primary" disabled={busy === r.id || !!r.errors?.length} title={r.errors?.length ? "Blocked: open it to reject" : undefined} onClick={() => approve(r)}>Approve</button>
                <Link className="small" href="/admin/approvals">Review</Link>
              </div>
            </div>))}
      </section>
    </AdminShell>
  );
}
