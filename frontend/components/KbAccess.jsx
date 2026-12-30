"use client";
// Shown instead of the knowledge base to users and managers who have not been given access.
// They ask an administrator; the administrator grants or revokes it from the Admin Console.
import { useState } from "react";
import { useApp } from "./AppProvider";
import { PageHead } from "./Header";
import { Icon } from "./Icon";
import { post } from "@/lib/api";

export default function KbAccessGate({ title = "Knowledge Base" }) {
  const { user, refreshUser } = useApp();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  if (user === undefined) return <main><PageHead title={title} /><div className="body"><p className="lbl">Loading…</p></div></main>;
  const asked = user?.kb_access === "requested";
  async function ask() {
    setBusy(true); setMsg("");
    try { await post("/api/auth/kb-request"); await refreshUser(); }
    catch (e) { setMsg(e.message); }
    setBusy(false);
  }
  return (
    <main>
      <PageHead title={title} lead="The knowledge base is limited to people an administrator has given access." />
      <div className="body">
        <section className="box" style={{ maxWidth: 620 }}>
          <div className="row" style={{ alignItems: "center", gap: 12 }}><Icon name="lock" size={28} /><h3 style={{ margin: 0 }}>{asked ? "Access requested" : "You do not have access yet"}</h3></div>
          <p>{asked
            ? "An administrator has been asked. You will see the knowledge base here as soon as they grant access. They can take it away again at any time."
            : `Your account (${user?.role || "user"}) cannot view the knowledge base. Ask an administrator for access. They can grant it, and revoke it later, from the Admin Console.`}</p>
          {!asked && <button className="primary" disabled={busy} onClick={ask}>{busy ? "Sending…" : "Request access"}</button>}
          {asked && <button disabled={busy} onClick={async () => { setBusy(true); await refreshUser(); setBusy(false); }}>Check again</button>}
          {msg && <p className="msg error" role="alert">{msg}</p>}
        </section>
      </div>
    </main>
  );
}
