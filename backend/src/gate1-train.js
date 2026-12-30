// Automatic Gate 1 retraining. After an administrator approves an upload (or deletes a data file),
// the classifier is retrained in the background on the live knowledge base, so new kinds of
// tickets are recognised as genuine. train.py --guard keeps the current model unless the new one is
// at least as safe on the held-out test set; the Python worker picks up a replaced model on its
// next request. One run at a time: changes made during a run trigger one more run afterwards.
// The snapshot also carries the tickets an administrator labelled in the Gate 1 review queue
// (src/gate1-feedback.js); they are marked as used once a run has finished.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const gate1 = require("../../ai/gate-1");
const feedback = require("./gate1-feedback");

const ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(ROOT, "ai", "gate-1", "model", "train.py");
const SNAPSHOT = path.join(ROOT, ".local", "gate1", "kb-snapshot.json");
const LOG = path.join(ROOT, ".local", "gate1", "retrain.log");
const enabled = () => process.env.GATE1_RETRAIN !== "0";

const state = { running: false, queued: null, current: null, last: null, history: [] };
let getKb = () => null;

function status() {
  return { enabled: enabled(), running: state.running, queued: !!state.queued, current: state.current, last: state.last, history: state.history.slice(0, 10) };
}

// reason: what changed, e.g. "Approved 3 uploaded cases (by admin)".
function trigger(reason) {
  if (!enabled()) return status();
  if (state.running) { state.queued = state.queued ? state.queued + "; " + reason : reason; return status(); }
  run(reason).catch(e => console.error("[gate1-train]", e.message));
  return status();
}

function run(reason) {
  const kb = getKb();
  state.running = true;
  state.current = { reason, started: new Date().toISOString(), cases: kb?.cases?.length ?? null };
  return feedback.forTraining().catch(() => []).then(labelled => new Promise(resolve => {
    let out = "", err = "";
    const finish = result => {
      // train.py's own "reason" (why it kept the model) must not replace what triggered the run.
      const { reason: kept, ...rest } = result;
      const entry = { ...state.current, finished: new Date().toISOString(), ...rest, ...(kept ? { reason_kept: kept } : {}) };
      state.last = entry;
      state.history.unshift(entry);
      state.history.length = Math.min(state.history.length, 20);
      state.running = false;
      state.current = null;
      try { fs.appendFileSync(LOG, JSON.stringify(entry) + "\n"); } catch { /* log is best effort */ }
      // The labels were part of this run either way: a kept model must not re-trigger a retrain for them.
      if (result.ok && labelled.length) feedback.markTrained(labelled.map(f => f.id));
      if (result.ok && result.replaced) console.log(`[gate1-train] model retrained (${reason})`);
      else console.error(`[gate1-train] ${result.ok ? "kept current model" : "failed"}: ${result.error || kept || ""}`);
      const next = state.queued;
      state.queued = null;
      if (next) run(next);
      resolve(entry);
    };
    try {
      fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
      if (!kb?.cases?.length) throw new Error("The knowledge base is not loaded.");
      fs.writeFileSync(SNAPSHOT, JSON.stringify({ cases: kb.cases, categories: kb.categories, feedback: labelled }));
      state.current.feedback = labelled.length;
    } catch (e) { return finish({ ok: false, error: "Could not snapshot the knowledge base: " + e.message }); }
    const child = spawn(gate1.python(), [SCRIPT, "--guard"], {
      cwd: ROOT, windowsHide: true, env: { ...process.env, GATE1_KB: SNAPSHOT, PYTHONIOENCODING: "utf-8" },
    });
    const timer = setTimeout(() => child.kill(), 30 * 60_000);
    child.stdout.on("data", d => { out = (out + d).slice(-20000); });
    child.stderr.on("data", d => { err = (err + d).slice(-20000); });
    child.on("error", e => { clearTimeout(timer); finish({ ok: false, error: "Could not start Python: " + e.message }); });
    child.on("close", code => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).reverse().find(l => l.startsWith("GATE1_RESULT "));
      let result = null;
      try { result = line && JSON.parse(line.slice(13)); } catch { /* reported below */ }
      if (code === 0 && result) return finish({ ok: true, ...result });
      const tail = (err || out).trim().split(/\r?\n/).slice(-3).join(" ").slice(0, 400);
      finish({ ok: false, error: code === null ? "Training was stopped after 30 minutes." : `Training exited with code ${code}. ${tail}` });
    });
  }));
}

function init(kbGetter) { getKb = kbGetter; }

module.exports = { init, trigger, status, run };
