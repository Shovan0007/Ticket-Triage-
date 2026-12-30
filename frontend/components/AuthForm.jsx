"use client";
// Sign in, sign up, administrator sign-in and the "waiting for approval" page, in a split-screen layout.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { get, post } from "@/lib/api";
import { signOut } from "./Header";
import { useApp } from "./AppProvider";
import { Icon } from "./Icon";

// Only same-site paths are accepted as the page to return to.
const safeNext = n => (/^\/(?!\/)/.test(n || "") && !n.includes("\\") ? n : "/");
const allowed = u => u && (u.verified || u.role === "admin");

const HERO = {
  login: ["Role-based access control (RBAC)", "Secure Ticket Routing &", "Operations Portal", "Sign in to access the employee service desk, admin dashboard, and ticket workflows.", ["Admin Dashboard", "Service Desk", "Ticket Triage"]],
  signup: ["New account", "Request", "Portal Access", "Create an account to triage SAP SuccessFactors tickets once an administrator approves you.", ["User or Manager", "Account Verification", "Admin Review"]],
  admin: ["Elevated access control", "Administrator", "Governance Portal", "Restricted sign-in for system administrators managing user verification, role assignments, and knowledge base approvals.", ["User Verification", "RBAC Roles", "Gate 4 Queue"]],
  pending: ["Account verification", "Waiting for", "Administrator Approval", "New accounts require administrator verification before accessing tickets. Knowledge base access needs separate approval.", ["Account Review", "Access Restricted", "Admin Approval"]],
};

function Hero({ kind, corner }) {
  const [eyebrow, title, accent, text, points] = HERO[kind];
  return (
    <>
      <header className="auth-head"><span>SERVICE DESK</span>{corner}</header>
      <section className="auth-hero">
        <span className="eyebrow">{eyebrow}</span>
        <h1>{title} <em>{accent}</em></h1>
        <p>{text}</p>
        <ul>{points.map(p => <li key={p}>{p}</li>)}</ul>
      </section>
    </>
  );
}

function Password({ value, onChange, autoComplete, label }) {
  const [show, setShow] = useState(false);
  return (
    <div className="field"><Icon name="lock" />
      <input type={show ? "text" : "password"} value={value} onChange={onChange} autoComplete={autoComplete} required maxLength={200} aria-label={label} />
      <button type="button" className="eye" onClick={() => setShow(s => !s)} aria-label={show ? "Hide password" : "Show password"}><Icon name={show ? "eyeOff" : "eye"} /></button>
    </div>
  );
}

export default function AuthForm({ kind }) {
  const params = useSearchParams();
  const { health } = useApp();
  const signup = kind === "signup", adminLogin = kind === "admin";
  const next = adminLogin ? (safeNext(params.get("next")) === "/" ? "/admin" : safeNext(params.get("next"))) : safeNext(params.get("next"));
  const keep = next === "/" ? "" : "?next=" + encodeURIComponent(next);
  const [form, setForm] = useState({ username: "", password: "", confirm: "", role: "user" });
  const [msg, setMsg] = useState({ text: "", kind: "error" });
  const [busy, setBusy] = useState(false);
  const [me, setMe] = useState(undefined);

  useEffect(() => {
    get("/api/auth/me").then(d => {
      const u = d.user || null;
      setMe(u);
      if (kind === "pending") { if (!u) location.replace("/login"); else if (allowed(u)) location.replace("/"); }
      else if (adminLogin && u?.role === "admin") location.replace(next);
      else if (u) setMsg({ text: `You are signed in as ${u.username}. Signing in here switches to another account.`, kind: "" });
    }).catch(() => setMe(null));
  }, [kind, adminLogin, next]);

  async function submit(e) {
    e.preventDefault();
    const username = form.username.trim(), password = form.password;
    if (!username || !password) return setMsg({ text: "Enter a username and password.", kind: "error" });
    if (signup && password !== form.confirm) return setMsg({ text: "The passwords do not match.", kind: "error" });
    setBusy(true); setMsg({ text: "", kind: "error" });
    try {
      await post("/api/auth/" + (signup ? "signup" : "login"), adminLogin ? { username, password, admin: true } : signup ? { username, password, role: form.role } : { username, password }, { what: "Sign-in" });
      location.href = next;
    } catch (err) { setMsg({ text: err.message, kind: "error" }); setBusy(false); }
  }

  const corner = kind === "pending" ? (me ? <span className="status off"><Icon name="user" size={16} />Signed in: {me.username}</span> : null)
    : adminLogin ? <span className="status off"><Icon name="lock" size={16} />Restricted Portal · /admin/login</span>
    : <span className={"status" + (health ? "" : " off")}><i />{health === undefined ? "Checking the server…" : health ? "System online" : "Server not reachable"}</span>;

  if (kind === "pending") return (
    <main className="auth-split"><Hero kind={kind} corner={corner} />
      <section className="auth-side">
        <div className="auth-card">
          <div className="icon wait"><Icon name="hourglass" size={40} /></div>
          <h2>Account pending verification</h2>
          <p className="sub">An administrator must verify your account before you can continue.</p>
          {me && <dl className="facts-list">
            <div><dt>Username</dt><dd>{me.username}</dd></div>
            <div><dt>Role</dt><dd>{me.role}</dd></div>
            <div><dt>Status</dt><dd>Unverified</dd></div>
          </dl>}
          <button className="primary wide" onClick={async () => {
            const u = (await get("/api/auth/me").catch(() => ({}))).user;
            if (allowed(u)) return location.replace("/");
            if (!u) return location.replace("/login");
            setMsg({ text: "Not verified yet. Please try again later.", kind: "" });
          }}>Check again</button>
          <button className="wide" onClick={() => signOut()} style={{ marginTop: 10 }}>Sign out</button>
          {msg.text && <p className="msg" role="status">{msg.text}</p>}
        </div>
      </section>
    </main>
  );

  const set = k => e => setForm(f => ({ ...f, [k]: e.target.value }));
  return (
    <main className="auth-split"><Hero kind={kind} corner={corner} />
      <section className="auth-side">
        <div className={"auth-card" + (adminLogin ? " top" : "")}>
          {adminLogin && <div className="icon"><Icon name="shield" size={24} /></div>}
          <h2>{signup ? "Create account" : adminLogin ? "Administrator sign-in" : "Sign in to your account"}</h2>
          <p className="sub">{signup ? "New accounts wait until an administrator verifies them." : adminLogin ? "Only administrator accounts can sign in here." : "Welcome back. Enter your username and password to continue."}</p>
          <form onSubmit={submit} noValidate>
            <label htmlFor="u">{adminLogin ? "Admin username" : "Username"}</label>
            <div className="field"><Icon name="user" />
              <input id="u" value={form.username} onChange={set("username")} autoComplete="username" required maxLength={32} autoCapitalize="off" spellCheck={false} /></div>
            {signup && <small className="lbl">3 to 32 letters, numbers, dots, dashes or underscores.</small>}
            <label>Password</label>
            <Password value={form.password} onChange={set("password")} autoComplete={signup ? "new-password" : "current-password"} label="Password" />
            {signup && <small className="lbl">At least 8 characters.</small>}
            {signup && <><label>Confirm password</label><Password value={form.confirm} onChange={set("confirm")} autoComplete="new-password" label="Confirm password" /></>}
            {signup && <>
              <label htmlFor="role">Role</label>
              <select id="role" value={form.role} onChange={set("role")} style={{ width: "100%" }}>
                <option value="user">User: resolve tickets</option>
                <option value="manager">Manager: also upload cases for admin approval</option>
              </select>
              <small className="lbl">An administrator can change your role. Administrator accounts are created by an administrator.</small>
            </>}
            {signup && <p className="note"><Icon name="clockSmall" />You need to be verified before you can open tickets. The knowledge base needs separate access, which you can request from an administrator once you are in.</p>}
            <button className="primary" type="submit" disabled={busy}>{busy ? "Please wait…" : signup ? "Create account" : adminLogin ? "Sign In to Admin Console" : "Sign In"}{!busy && <Icon name="arrow" size={17} />}</button>
            {msg.text && <p className={"msg " + msg.kind} role="alert">{msg.text}</p>}
          </form>
          <div className="links">
            {adminLogin ? <Link href="/login">← Back to standard user sign-in</Link> : <>
              <span>{signup ? "Already have an account? " : "New here? "}<Link href={(signup ? "/login" : "/signup") + keep}>{signup ? "Sign in" : "Create an account"}</Link></span>
              {!signup && <Link href="/admin/login"><Icon name="shield" size={17} /> Administrator sign-in</Link>}
            </>}
          </div>
          {adminLogin && <p className="fine">After 10 failed attempts, sign-in is paused for 15 minutes. Add administrators with <code>npm run users</code>.</p>}
        </div>
      </section>
    </main>
  );
}
