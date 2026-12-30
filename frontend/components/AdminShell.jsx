"use client";
// Administrator pages: page header, tabs, and a guard for people who are not administrators.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useApp } from "./AppProvider";
import { PageHead } from "./Header";

const TABS = [["/admin", "Users"], ["/admin/approvals", "Upload approvals"], ["/history", "Ticket history"]];

export default function AdminShell({ title, lead, actions, children }) {
  const { user, pending } = useApp();
  const path = usePathname();
  if (user === undefined) return <main><PageHead title={title} /><div className="body"><p className="lbl">Loading…</p></div></main>;
  if (!user || user.role !== "admin") return (
    <main><PageHead title={title} /><div className="body">
      <p className="msg error">Only administrators can open this page.{user ? ` You are signed in as ${user.username}.` : ""} <a href={"/admin/login?next=" + encodeURIComponent(path)}>Administrator sign-in</a></p>
    </div></main>
  );
  return (
    <main>
      <PageHead title={title} lead={lead}>
        {actions}
        <span className="pill soft" title="Each page checks your role on the server">Role-based access</span>
      </PageHead>
      <div className="body">
        <nav className="tabs" aria-label="Administration">
          {TABS.map(([href, label]) => <Link key={href} href={href} aria-current={path === href ? "page" : undefined}>{label}{href === "/admin/approvals" && pending > 0 ? ` (${pending})` : ""}</Link>)}
        </nav>
        {children}
      </div>
    </main>
  );
}
