/* Ticket triage + retrieval engine. Works in the browser (window.TriageEngine) and in Node (module.exports). */
(function (root) {
  const STOP = new Set(("a an the and or but if then else of to in on for from with without by at as is are was were be been being it its this that these those " +
    "i me my we our you your he she they them their his her can cant cannot could would should will do does did not no nor so too very just " +
    "have has had there here when where which who whom what why how all any some such only own same than also into out up down over under again " +
    "after before while about against between through during above below each few more most other both hi hello please thanks thank team issue problem " +
    "getting get got even though still able unable user users sap successfactors sf system").split(/\s+/));

  // SAP SuccessFactors vocabulary: everyday words in a ticket -> words the KB uses
  const SYN = {
    vacation: ["leave", "absence", "time", "off"], holiday: ["leave", "absence", "holiday"], pto: ["leave", "time", "off"],
    leave: ["absence", "time", "off"], absence: ["leave"], sick: ["absence", "leave"], loa: ["leave", "absence"],
    joiner: ["hire", "new", "future"], joinee: ["hire", "new", "future"], newcomer: ["hire", "new"], starter: ["hire", "new"],
    onboardee: ["onboarding", "hire", "candidate"], candidate: ["onboarding", "hire"], rehire: ["rehire", "hire"],
    rbp: ["permission", "role"], access: ["permission"], authorization: ["permission", "access"], authorisation: ["permission", "access"],
    denied: ["permission", "access", "error"], unauthorized: ["permission", "access"], forbidden: ["permission"],
    invisible: ["visible", "missing"], hidden: ["missing", "visible"], blank: ["empty", "missing"], empty: ["blank", "missing"],
    disappear: ["missing"], vanish: ["missing"], absent: ["missing"],
    req: ["requisition"], jobreq: ["requisition", "job"], posting: ["posting", "requisition"], vacancy: ["requisition", "position"],
    comp: ["compensation"], salary: ["compensation", "salary"], merit: ["compensation", "worksheet"], bonus: ["variable", "pay", "bonus"],
    appraisal: ["performance", "form"], review: ["review", "performance"], pm: ["performance"],
    course: ["item", "learning", "training", "assign"], courses: ["item", "learning", "training"], lms: ["learning"], elearning: ["learning", "item"],
    mandatory: ["required"], compulsory: ["required"], training: ["learning", "item"],
    approve: ["approval", "workflow"], approver: ["approval", "workflow"], approved: ["approval", "approved"], reject: ["decline", "approval"],
    stuck: ["pending", "stalled"], hang: ["pending", "loading"], frozen: ["pending", "loading"], spinning: ["loading"],
    manager: ["manager"], supervisor: ["manager"], boss: ["manager"], lm: ["manager"],
    org: ["organization"], orgchart: ["org", "chart"], dropdown: ["picklist"], lov: ["picklist"],
    balance: ["balance", "account"], entitlement: ["accrual", "balance"], accrual: ["accrual"], carryover: ["carry", "forward", "period", "end"],
    payout: ["payout"], timesheet: ["time", "sheet"], mapping: ["mapping", "mapped"], mapped: ["mapping"],
    blocked: ["error", "fails"], fail: ["fails", "error"], failed: ["fails", "error"], crash: ["error"], exception: ["error"],
  };

  const stem = w => {
    if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
    if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
    if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
    if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
    return w;
  };
  const words = t => (t || "").toLowerCase().replace(/[’']/g, "").split(/[^a-z0-9]+/).filter(w => w && !STOP.has(w) && w.length > 1);
  const tokens = t => words(t).map(stem);
  const expand = t => {
    const out = [];
    for (const w of words(t)) {
      out.push({ t: stem(w), w: 1 });
      for (const s of (Object.hasOwn(SYN,w) ? SYN[w] : Object.hasOwn(SYN,stem(w)) ? SYN[stem(w)] : [])) out.push({ t: stem(s), w: 0.45 });
    }
    return out;
  };

  // Keyword priors for the 10 issue categories (helps triage short or vague tickets)
  const CAT_HINTS = {
    "00": "",
    "01": "future dated hire start date job information before start effective date new hire pending hire",
    "02": "permission role rbp access profile section target population user search view",
    "03": "balance time account accrual card termination payout recurring account",
    "04": "insufficient balance request submit leave half day booking take rule error",
    "05": "approval workflow approver pending approved notification email delegation escalation",
    "06": "learning training course curriculum assignment profile required item learner plan",
    "07": "requisition recruiting operator route map posting job req hiring manager",
    "08": "onboarding mapping new hire data review recruit to hire field transfer personal data collection",
    "09": "performance form route step routing review signature goal",
    "10": "compensation worksheet planner executive review publish variable pay budget eligibility",
  };
  const QUEUE = {
    "00": "Service Desk",
    "01": "Employee Central – Core HR", "02": "Security & Role-Based Permissions", "03": "Time Management",
    "04": "Time Management", "05": "Workflow & Time Management", "06": "Learning (LMS)",
    "07": "Recruiting", "08": "Onboarding & Integration", "09": "Talent – Performance", "10": "Compensation & Variable Pay",
  };

  function build(kb) {
    const docs = kb.cases.map(c => {
      // field weighting: subject x3, symptoms x2, module/cause x1, fix x0.5 (via separate map)
      const tf = new Map();
      const add = (txt, w) => { for (const t of tokens(txt)) tf.set(t, (tf.get(t) || 0) + w); };
      add(c.subject, 3); add(c.symptoms, 2); add(c.module, 1); add(c.cause, 1); add(c.fix, 0.5);
      let len = 0; for (const v of tf.values()) len += v;
      return { c, tf, len };
    });
    const N = docs.length, df = new Map();
    let avg = 0;
    for (const d of docs) { avg += d.len; for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1); }
    avg /= N;
    const idf = t => { const n = df.get(t) || 0; return Math.log(1 + (N - n + 0.5) / (n + 0.5)); };
    const hints = {}; for (const k in CAT_HINTS) hints[k] = new Set(tokens(CAT_HINTS[k]));
    // Areas added by imports get hints from their name and the terms that recur in their case subjects.
    for (const [k, name] of Object.entries(kb.categories || {})) {
      if (hints[k] || k === "00") continue;
      const seen = new Map();
      for (const c of kb.cases) if (c.cat === k) for (const t of new Set(tokens(c.subject))) seen.set(t, (seen.get(t) || 0) + 1);
      const recurring = [...seen].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t]) => t);
      hints[k] = new Set([...tokens(name), ...recurring]);
    }
    return { kb, docs, idf, avg, hints };
  }

  function search(idx, text, k = 6) {
    const q = new Map();
    for (const { t, w } of expand(text)) q.set(t, Math.max(q.get(t) || 0, w));
    const k1 = 1.3, b = 0.7;
    const scored = idx.docs.map(d => {
      let s = 0; const hit = [];
      for (const [t, w] of q) {
        const f = d.tf.get(t); if (!f) continue;
        const part = idx.idf(t) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / idx.avg)) * w;
        s += part; if (w === 1) hit.push(t);
      }
      return { case: d.c, score: s, hits: hit };
    });
    // category prior from keyword hints
    const qt = [...q.keys()], catScore = {};
    for (const cat in idx.hints) catScore[cat] = qt.filter(t => idx.hints[cat].has(t)).length;
    const maxHint = Math.max(1, ...Object.values(catScore));
    for (const r of scored) r.score *= 1 + 0.12 * (catScore[r.case.cat] / maxHint);
    scored.sort((a, b) => b.score - a.score);
    return { top: scored.slice(0, k), all: scored, queryTerms: qt };
  }

  const createTriage = typeof module !== "undefined" && module.exports
    ? require("../../ai/gate-2") : root.createGate2Triage;
  const triage = createTriage({ search, tokens, QUEUE });

  // Split a resolution into numbered steps
  function steps(fix) {
    return fix.split(/(?<=[.;])\s+(?=[A-Z])|;\s+/).map(s => s.trim().replace(/[.;]$/, "")).filter(s => s.length > 3).map(s => s[0].toUpperCase() + s.slice(1));
  }

  // Reciprocal-rank fusion of several ranked result lists (original query, LLM-rewritten query, hypothetical KB entry)
  function fuse(lists, k = 6) {
    const acc = new Map();
    for (const list of lists) list.forEach((r, i) => {
      const e = acc.get(r.case.id) || { case: r.case, rrf: 0, score: 0, hits: [] };
      e.rrf += 1 / (60 + i + 1); e.score = Math.max(e.score, r.score);
      e.hits = [...new Set([...e.hits, ...r.hits])]; acc.set(r.case.id, e);
    });
    return [...acc.values()].sort((a, b) => b.rrf - a.rrf).slice(0, k);
  }

  // Grounding check: every citation must point at a retrieved case, and each step must share
  // enough content words with the resolution/root cause of the cases it cites.
  function verify(answer, context) {
    const ctx = new Map(context.map(c => [c.id, c]));
    const support = (text, cites, field) => {
      const st = new Set(tokens(text)); if (!st.size) return 0;
      let best = 0;
      for (const id of cites) {
        const c = ctx.get(id); if (!c) continue;
        const ct = new Set(tokens(c[field]));
        let n = 0; for (const t of st) if (ct.has(t)) n++;
        best = Math.max(best, n / st.size);
      }
      return best;
    };
    const stepsIn = Array.isArray(answer.steps) ? answer.steps : [];
    const outside = new Set();
    const checked = stepsIn.map(s => {
      const cites = (Array.isArray(s.cites) ? s.cites : []).map(String);
      cites.forEach(id => { if (!ctx.has(id)) outside.add(id); });
      const valid = cites.filter(id => ctx.has(id));
      const sup = support(String(s.text || ""), valid, "fix");
      return { text: String(s.text || ""), cites: valid, support: sup, grounded: valid.length > 0 && sup >= 0.8 };
    });
    const rcCites = (Array.isArray(answer.root_cause_cites) ? answer.root_cause_cites : []).map(String);
    rcCites.forEach(id => { if (!ctx.has(id)) outside.add(id); });
    const rcValid = rcCites.filter(id => ctx.has(id));
    const rcGrounded = rcValid.length > 0 && support(String(answer.root_cause || ""), rcValid, "cause") >= 0.3;
    const g = checked.filter(s => s.grounded).length;
    const score = checked.length ? (g + (rcGrounded ? 1 : 0)) / (checked.length + 1) : 0;
    const used = [...new Set([...rcValid, ...checked.flatMap(s => s.cites)])];
    return { steps: checked, rootCauseGrounded: rcGrounded, rootCauseCites: rcValid, outside: [...outside], score, used, groundedSteps: g };
  }

  const api = { build, search, triage, steps, tokens, fuse, verify, QUEUE };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.TriageEngine = api;
})(typeof window !== "undefined" ? window : globalThis);
