"use client";
// The app shell: a sidebar with the main pages and the signed-in user, and a header for each page.
// Sign-in pages draw their own full-screen layout, so they get no sidebar.
import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useApp } from "./AppProvider";
import { post } from "@/lib/api";
import { Icon } from "./Icon";

const AUTH = ["/login", "/signup", "/pending", "/admin/login"];

export async function signOut(to = "/login") {
  try { await post("/api/auth/logout"); } catch { /* signed out anyway */ }
  location.href = to;
}

// [path, label, icon, is-current, who-sees-it]. Everyone sees the Knowledge Base link, but users and
// managers only get its contents after an administrator grants access; uploading is for managers and admins.
const NAV = [
  ["/", "Ticket Triage", "ticket", p => p === "/", () => true],
  ["/knowledge-base", "Knowledge Base", "book", p => p === "/knowledge-base", () => true],
  ["/knowledge-base/import", "Import & Review", "upload", p => p.startsWith("/knowledge-base/import"), u => u?.role === "admin" || u?.role === "manager"],
  ["/history", "Ticket History", "clock", p => p.startsWith("/history"), u => u?.role === "admin"],
];

function Sidebar() {
  const path = usePathname();
  const { user, pending } = useApp();
  const [open, setOpen] = useState(false);
  const admin = user?.role === "admin";
  return (
    <aside className="side">
      <Link href="/" className="brandbox">
        SERVICE DESK
      </Link>
      <button className="menu" aria-expanded={open} aria-controls="navigation" onClick={() => setOpen(!open)}><Icon name="menu" />Menu</button>
      <nav id="navigation" aria-label="Main" data-open={open} onClick={() => setOpen(false)}>
        {NAV.filter(n => n[4](user)).map(([href, label, icon, on]) => (
          <Link key={href} href={href} aria-current={on(path) ? "page" : undefined}><Icon name={icon} />{label}
            {href === "/knowledge-base" && user && !user.kbAccess && <Icon name="lock" size={14} />}</Link>
        ))}
        <a href="/architecture" target="_blank" rel="noopener"><Icon name="info" />Architecture</a>
        {admin && <>
          <hr />
          <Link href="/admin" aria-current={path.startsWith("/admin") ? "page" : undefined}>
            <Icon name="shield" />Admin Console{pending > 0 && <span className="badge" aria-label={`${pending} uploads waiting`}>{pending}</span>}
          </Link>
        </>}
      </nav>
      <a className="classic" href="/fallback/" title="The original HTML version of this app">Open the classic view</a>
      {user && (
        <div className="me">
          <span className="avatar" aria-hidden="true">{initials(user.username)}</span>
          <div><b>{user.username}</b><span className={"pill " + (admin ? "teal" : "soft")}>{user.role}</span></div>
          <button className="iconbtn" title="Sign out" aria-label="Sign out" onClick={() => signOut()}><Icon name="logout" /></button>
        </div>
      )}
      {user === null && <div className="me"><Link href="/login">Sign in</Link></div>}
    </aside>
  );
}

const initials = name => {
  const parts = String(name).split(/[._\-\s]+/).filter(Boolean);
  return ((parts[0]?.[0] || "") + (parts[1]?.[0] || parts[0]?.[1] || "")).slice(0, 2);
};

// The page title row: title, one line of explanation, and buttons on the right.
export function PageHead({ title, lead, children }) {
  return (
    <header className="head">
      <div><h1>{title}</h1>{lead && <p>{lead}</p>}</div>
      {children && <div className="actions">{children}</div>}
    </header>
  );
}

// "Ollama: qwen2.5:1.5b" with a green dot when the local model is on.
export function ModelStatus() {
  const { model, health } = useApp();
  if (health === undefined) return <span className="status off"><i />Checking the model…</span>;
  const on = model.mode === "ollama";
  return <span className={"status" + (on ? "" : " off")} title={on ? model.name + " runs on this computer" : undefined}>
    <i />{on ? "Ollama: " + model.tag : model.mode === "mock" ? "Test mode" : "Search only (no model)"}</span>;
}

export default function Shell({ children }) {
  const path = usePathname();
  if (AUTH.includes(path)) return children;
  return (
    <div className="app">
      <Sidebar key={path} />
      <div className="content">
        {children}
      </div>
    </div>
  );
}
