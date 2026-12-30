// Gate 1 feedback loop and live monitoring.
//
// Real use is the only source of Gate 1 mistakes: training data otherwise comes from approved
// knowledge-base cases (all genuine) and fixed synthetic negatives. This module
//   - counts every screened ticket once per wording and model (gate1_daily), so the share of tickets
//     the current model passes can be compared with the previous model's (monitor());
//   - queues tickets for an administrator (gate1_feedback):
//       proceed_anyway   Gate 1 said "unrelated" and the person chose Proceed anyway
//       wrong_answer     Gate 1 passed the ticket and the person reported a wrong answer
//       escalated        Gate 1 passed the ticket and the person escalated it
//       flagged_nonsense Gate 1 rejected the ticket as nonsense (real examples of junk input)
//       flagged_unsafe   Gate 1 blocked the ticket as unsafe (real examples of unsafe requests)
//       admin_report     an administrator labelled a ticket from the ticket history (adminLabel): the way to
//                        catch nonsense or unsafe tickets Gate 1 wrongly passed, which nobody else reports
//   - hands the administrator's labels to the retrain snapshot (forTraining / markTrained).
//     Nothing reaches training until an administrator has labelled it, flagged tickets included:
//     Gate 1's own label is only a suggestion, and confirming a wrong one would teach the mistake.
// Recording never blocks or fails a ticket: database errors are logged (at most once a minute)
// and the ticket carries on.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const db = require("./db");

const LABELS = ["genuine", "unrelated", "nonsense", "unsafe"];
const SIGNALS = ["proceed_anyway", "wrong_answer", "escalated", "flagged_nonsense", "flagged_unsafe", "admin_report"];
const MODEL = path.resolve(__dirname, "../..", "ai", "gate-1", "model", "gate1.joblib");
const num = (name, fallback, min, max) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min && v <= max ? v : fallback;
};
const BATCH = num("GATE1_FEEDBACK_BATCH", 10, 1, 10000);       // new labels that start a retrain
const ALERT = num("GATE1_PASS_ALERT", 0.10, 0.01, 1);           // pass-rate change that raises an alert
const MIN_TICKETS = num("GATE1_MONITOR_MIN", 50, 1, 1e9);       // tickets per model before comparing
const WINDOW_DAYS = 30;
// Pending cap per signal: a flood of junk cannot fill the database or crowd out the disagreements.
const MAX_PENDING = { proceed_anyway: 2000, wrong_answer: 2000, escalated: 2000, flagged_nonsense: 1000, flagged_unsafe: 1000 };
const MAX_TEXT = 4000;
const DEDUPE_MS = 30 * 60_000;                                   // one count per wording per half hour

const TABLES = `
CREATE TABLE IF NOT EXISTS gate1_feedback (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  text        text NOT NULL,
  text_key    text NOT NULL UNIQUE,
  predicted   text NOT NULL,
  probability real NOT NULL,
  signal      text NOT NULL,
  ticket_id   bigint,
  hits        int NOT NULL DEFAULT 1,
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'labelled', 'dismissed')),
  label       text CHECK (label IN ('genuine', 'unrelated', 'nonsense', 'unsafe')),
  reviewed_by text,
  reviewed_at timestamptz,
  trained_at  timestamptz
);
CREATE INDEX IF NOT EXISTS gate1_feedback_status ON gate1_feedback (status, last_seen DESC);
CREATE TABLE IF NOT EXISTS gate1_daily (
  day   date NOT NULL,
  model text NOT NULL,
  label text NOT NULL,
  n     int  NOT NULL DEFAULT 0,
  PRIMARY KEY (day, model, label)
);`;

let ready = false;
let lastWarn = 0;
const warn = e => { if (Date.now() - lastWarn > 60_000) { lastWarn = Date.now(); console.error("[gate1-feedback]", e.message); } };

async function init() {
  try { await db.query(TABLES); ready = true; }
  catch (e) { ready = false; warn(e); }
  return ready;
}

const normalize = s => String(s || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const keyOf = text => crypto.createHash("sha256").update(normalize(text)).digest("hex");

// The live model's identity: gate1.joblib's modification time (train.py replaces the file atomically).
let version = { at: 0, id: null };
function modelVersion() {
  if (Date.now() - version.at < 5000) return version.id;
  let id = null;
  try { id = fs.statSync(MODEL).mtime.toISOString(); } catch { /* no model: nothing to count */ }
  version = { at: Date.now(), id };
  return id;
}

const seen = new Map();   // "model:key" -> time counted
function firstSighting(k) {
  const now = Date.now();
  if (seen.size > 5000) for (const [key, t] of seen) if (now - t > DEDUPE_MS) seen.delete(key);
  const t = seen.get(k);
  if (t && now - t < DEDUPE_MS) return false;
  seen.set(k, now);
  return true;
}

function queue(text, key, prediction, signal, ticketId = null) {
  return db.query(
    `INSERT INTO gate1_feedback (text, text_key, predicted, probability, signal, ticket_id)
     SELECT $1, $2, $3, $4, $5, $6
     WHERE (SELECT count(*) FROM gate1_feedback WHERE status = 'pending' AND signal = $5) < ${MAX_PENDING[signal] || 1000}
     ON CONFLICT (text_key) DO UPDATE SET hits = gate1_feedback.hits + 1, last_seen = now(),
       ticket_id = COALESCE(gate1_feedback.ticket_id, EXCLUDED.ticket_id)`,
    [String(text).slice(0, MAX_TEXT), key, prediction.label, prediction.probability, signal, ticketId]).catch(warn);
}

// Called by the retrieval pipeline for every Gate 1 decision on a ticket.
function observe(ticket, prediction, confirmed) {
  if (!ready || !prediction || !LABELS.includes(prediction.label)) return;
  const key = keyOf(ticket), model = modelVersion();
  if (model && firstSighting(model + ":" + key)) {
    db.query(`INSERT INTO gate1_daily (day, model, label, n) VALUES (current_date, $1, $2, 1)
              ON CONFLICT (day, model, label) DO UPDATE SET n = gate1_daily.n + 1`, [model, prediction.label]).catch(warn);
  }
  if (confirmed === true && prediction.label === "unrelated") queue(ticket, key, prediction, "proceed_anyway");
  // What Gate 1 stopped. A short vague "nonsense" ticket is sent to clarifying questions instead
  // (needsDetails), so it is not kept as junk.
  else if (prediction.label === "unsafe") queue(ticket, key, prediction, "flagged_unsafe");
  else if (prediction.label === "nonsense" && !prediction.needsDetails) queue(ticket, key, prediction, "flagged_nonsense");
}

// Called after a person rates an answer. classify: the Gate 1 classifier (re-run on the saved text).
async function onFeedback(ticketId, feedback, classify) {
  const signal = { "Wrong answer": "wrong_answer", Escalated: "escalated" }[feedback];
  if (!ready || !signal) return;
  try {
    const r = await db.query("SELECT text FROM tickets WHERE id = $1", [ticketId]);
    const text = r.rows[0]?.text;
    if (!text) return;
    const prediction = await classify(text);
    // Only tickets Gate 1 lets through are a possible Gate 1 mistake here.
    if (prediction.label === "genuine" && !prediction.needsDetails) await queue(text, keyOf(text), prediction, signal, ticketId);
  } catch (e) { warn(e); }
}

async function counts() {
  if (!ready) return { available: false };
  const r = await db.query(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
    count(*) FILTER (WHERE status = 'labelled')::int AS labelled,
    count(*) FILTER (WHERE status = 'dismissed')::int AS dismissed,
    count(*) FILTER (WHERE status = 'labelled' AND trained_at IS NULL)::int AS untrained FROM gate1_feedback`);
  return { available: true, batch: BATCH, ...r.rows[0] };
}

// signal: one of SIGNALS, "flagged" (both flagged kinds), "disagreements" (the other three) or "" for all.
const SIGNAL_SETS = { flagged: ["flagged_nonsense", "flagged_unsafe"], disagreements: ["proceed_anyway", "wrong_answer", "escalated"] };
async function list(status = "pending", limit = 100, signal = "") {
  if (!ready) return { available: false, items: [] };
  if (!["pending", "labelled", "dismissed"].includes(status)) status = "pending";
  const signals = SIGNAL_SETS[signal] || (SIGNALS.includes(signal) ? [signal] : SIGNALS);
  const r = await db.query(
    `SELECT id, created_at, last_seen, text, predicted, probability, signal, ticket_id, hits, status, label, reviewed_by, reviewed_at, trained_at
     FROM gate1_feedback WHERE status = $1 AND signal = ANY($3::text[]) ORDER BY hits DESC, last_seen DESC LIMIT $2`,
    [status, Math.min(500, Math.max(1, limit)), signals]);
  const bySignal = await db.query("SELECT signal, count(*)::int AS n FROM gate1_feedback WHERE status = 'pending' GROUP BY signal");
  return { ...(await counts()), pendingBySignal: Object.fromEntries(bySignal.rows.map(x => [x.signal, x.n])), items: r.rows };
}

// An administrator confirms Gate 1's own label on several items they have read (e.g. a page of junk).
// Only pending items are touched, each gets the label Gate 1 gave it, and the reviewer is recorded.
async function confirmMany(ids, admin) {
  if (!ready) throw Object.assign(new Error("Gate 1 feedback is unavailable (database)."), { status: 503 });
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => !Number.isSafeInteger(id) || id < 1))
    throw Object.assign(new Error("Select between 1 and 500 items."), { status: 400 });
  const r = await db.query(`UPDATE gate1_feedback SET status = 'labelled', label = predicted, reviewed_by = $2, reviewed_at = now(), trained_at = NULL
    WHERE id = ANY($1::bigint[]) AND status = 'pending' AND predicted IN ('genuine', 'unrelated', 'nonsense', 'unsafe') RETURNING id`, [ids, admin]);
  return { confirmed: r.rowCount, ...(await counts()) };
}

// action: label (with label), dismiss, or reopen. Changing a label clears trained_at so the next
// retrain counts it as new.
async function review(id, { action, label }, admin) {
  if (!ready) throw Object.assign(new Error("Gate 1 feedback is unavailable (database)."), { status: 503 });
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("Unknown feedback item."), { status: 400 });
  let r;
  if (action === "label") {
    if (!LABELS.includes(label)) throw Object.assign(new Error(`label must be one of: ${LABELS.join(", ")}`), { status: 400 });
    r = await db.query(`UPDATE gate1_feedback SET status = 'labelled', label = $2, reviewed_by = $3, reviewed_at = now(),
      trained_at = CASE WHEN label IS DISTINCT FROM $2 THEN NULL ELSE trained_at END WHERE id = $1 RETURNING id`, [id, label, admin]);
  } else if (action === "dismiss" || action === "reopen") {
    r = await db.query(`UPDATE gate1_feedback SET status = $2, label = NULL, trained_at = NULL, reviewed_by = $3, reviewed_at = now()
      WHERE id = $1 RETURNING id`, [id, action === "dismiss" ? "dismissed" : "pending", admin]);
  } else throw Object.assign(new Error("action must be label, dismiss or reopen."), { status: 400 });
  if (!r.rowCount) throw Object.assign(new Error("Unknown feedback item."), { status: 404 });
  return counts();
}

// An administrator labels a saved ticket straight from the ticket history. The ticket is already
// reviewed, so it goes in as labelled (no pending cap). Gate 1 is re-run on the text to record what
// the current model says, so the reply can tell whether this corrects a mistake.
async function adminLabel(ticketId, label, admin, classify) {
  if (!ready) throw Object.assign(new Error("Gate 1 feedback is unavailable (database)."), { status: 503 });
  if (!LABELS.includes(label)) throw Object.assign(new Error(`label must be one of: ${LABELS.join(", ")}`), { status: 400 });
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) throw Object.assign(new Error("Unknown ticket."), { status: 400 });
  const t = await db.query("SELECT text FROM tickets WHERE id = $1", [ticketId]);
  const text = t.rows[0]?.text;
  if (!text) throw Object.assign(new Error("No such ticket."), { status: 404 });
  const prediction = await classify(text);
  await db.query(
    `INSERT INTO gate1_feedback (text, text_key, predicted, probability, signal, ticket_id, status, label, reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, $4, 'admin_report', $5, 'labelled', $6, $7, now())
     ON CONFLICT (text_key) DO UPDATE SET status = 'labelled', label = EXCLUDED.label, reviewed_by = EXCLUDED.reviewed_by,
       reviewed_at = now(), last_seen = now(), ticket_id = COALESCE(gate1_feedback.ticket_id, EXCLUDED.ticket_id),
       trained_at = CASE WHEN gate1_feedback.label IS DISTINCT FROM EXCLUDED.label THEN NULL ELSE gate1_feedback.trained_at END`,
    [String(text).slice(0, MAX_TEXT), keyOf(text), prediction.label, prediction.probability, ticketId, label, admin]);
  return { ticketId, label, gate1: prediction.label, corrects: prediction.label !== label, ...(await counts()) };
}

// Gate 1 labels already given to saved tickets, for the ticket history: { ticketId: label }.
async function ticketLabels() {
  if (!ready) return {};
  const r = await db.query("SELECT ticket_id, label FROM gate1_feedback WHERE status = 'labelled' AND ticket_id IS NOT NULL");
  return Object.fromEntries(r.rows.map(x => [x.ticket_id, x.label]));
}

// Labelled tickets for train.py: {id, prompt, case}.
async function forTraining() {
  if (!ready) return [];
  const r = await db.query("SELECT id, text, label FROM gate1_feedback WHERE status = 'labelled' AND label IS NOT NULL ORDER BY id");
  return r.rows.map(x => ({ id: Number(x.id), prompt: x.text, case: x.label }));
}
async function markTrained(ids) {
  if (!ready || !ids.length) return;
  await db.query("UPDATE gate1_feedback SET trained_at = now() WHERE id = ANY($1::bigint[]) AND trained_at IS NULL", [ids]).catch(warn);
}

// Share of tickets passed (labelled genuine) by the live model against the model before it, over the
// last 30 days. An alert is raised when both have enough tickets and the share moved by ALERT or more.
async function monitor() {
  if (!ready) return { available: false };
  const r = await db.query(`SELECT model, label, sum(n)::int AS n FROM gate1_daily
    WHERE day >= current_date - ${WINDOW_DAYS} GROUP BY model, label`);
  const models = new Map();
  for (const { model, label, n } of r.rows) {
    const m = models.get(model) || { model, total: 0, labels: {} };
    m.total += n; m.labels[label] = n; models.set(model, m);
  }
  const order = [...models.values()].sort((a, b) => b.model.localeCompare(a.model));   // ISO times sort by date
  for (const m of order) m.passRate = m.total ? (m.labels.genuine || 0) / m.total : null;
  const live = modelVersion();
  const i = Math.max(0, order.findIndex(m => m.model === live));
  const current = order[i] || null, previous = order[i + 1] || null;
  let alert = null;
  if (current && previous && current.total >= MIN_TICKETS && previous.total >= MIN_TICKETS) {
    const change = current.passRate - previous.passRate;
    if (Math.abs(change) >= ALERT) alert = {
      change,
      message: change > 0
        ? `The current Gate 1 model passes ${Math.round(change * 100)} points more tickets than the previous model. Check recent passes for unrelated or junk tickets.`
        : `The current Gate 1 model passes ${Math.round(-change * 100)} points fewer tickets than the previous model. Check for genuine tickets being stopped.`,
    };
  }
  return { available: true, windowDays: WINDOW_DAYS, minTickets: MIN_TICKETS, threshold: ALERT, current, previous, alert };
}

module.exports = { init, observe, onFeedback, list, review, confirmMany, adminLabel, ticketLabels, counts, forTraining, markTrained, monitor, BATCH, SIGNALS, LABELS };
