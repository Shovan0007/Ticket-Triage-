"use client";
// Shared state for every page: the signed-in user, the server's health/model information and the
// knowledge base (loaded once, on demand, with its search index).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { get, post } from "@/lib/api";
import { TriageEngine, modelTitle } from "@/lib/engine";

const App = createContext(null);
export const useApp = () => useContext(App);

export default function AppProvider({ children }) {
  const [user, setUser] = useState(undefined);      // undefined while loading, null when signed out
  const [health, setHealth] = useState(undefined);
  const [kb, setKb] = useState(null);
  const [kbError, setKbError] = useState("");
  const [pending, setPending] = useState(0);         // admin: upload requests waiting for approval
  const kbLoading = useRef(null);

  const refreshUser = useCallback(() => get("/api/auth/me").then(d => { setUser(d.user || null); return d.user || null; })
    .catch(() => { setUser(null); return null; }), []);
  useEffect(() => {
    refreshUser();
    get("/api/health").then(setHealth).catch(() => setHealth(null));
  }, [refreshUser]);

  const refreshPending = useCallback(() => post("/api/kb/review", { action: "queue" })
    .then(d => setPending(d.rows.length)).catch(() => {}), []);
  useEffect(() => { if (user?.role === "admin") refreshPending(); }, [user, refreshPending]);

  // ids: cases to list first (just imported).
  const loadKb = useCallback(async (ids = null) => {
    if (kbLoading.current && !ids) return kbLoading.current;
    kbLoading.current = get("/kb.json").then(data => {
      if (ids?.length) { const added = new Set(ids); data.cases.sort((a, b) => Number(added.has(b.id)) - Number(added.has(a.id))); }
      const value = { ...data, idx: TriageEngine.build(data) };
      setKb(value); setKbError("");
      return value;
    }).catch(e => { setKbError(e.message); kbLoading.current = null; throw e; });
    return kbLoading.current;
  }, []);

  const model = useMemo(() => {
    const mode = health?.llm === "ollama" && health.models?.generate ? "ollama" : health?.llm === "mock" ? "mock" : "off";
    const name = mode === "ollama" ? modelTitle(health.models.generate) : mode === "mock" ? "Mock answers" : "Retrieval only";
    return { mode, name, short: name === "Qwen 2.5 1.5B" ? "Qwen" : mode === "mock" ? "Mock" : "Model",
      tag: health?.models?.generate || "", webEnabled: !!health?.web?.enabled };
  }, [health]);

  const value = { user, refreshUser, health, model, kb, kbError, loadKb, pending, refreshPending };
  return <App.Provider value={value}>{children}</App.Provider>;
}
