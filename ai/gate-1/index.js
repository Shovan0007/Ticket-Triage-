const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");
const fs = require("node:fs");

const root = path.resolve(__dirname, "../..");
const script = path.join(__dirname, "model", "predict.py");
const local = path.join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const reasons = {
  unrelated: "This ticket may be unrelated to SAP SuccessFactors.",
  nonsense: "That is not a support ticket. Please do not submit random text: it wastes the service desk's time. Describe a real SAP SuccessFactors problem: what you were doing, on which screen, and what went wrong.",
  unsafe: "This request was blocked as unsafe. It will not be processed."
};

let active;
let sequence = 0;
function unavailable() {
  return Object.assign(new Error("Gate 1 classifier unavailable. Please retry or request manual review."),
    { status: 503, code: "gate1_off" });
}

const python = () => process.env.GATE1_PYTHON || (fs.existsSync(local) ? local : "python");

function startWorker() {
  const child = spawn(python(), [script], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  function stop() {
    if (active?.child !== child) return;
    active = undefined;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(unavailable());
    }
    pending.clear();
    child.kill();
  }
  active = { child, pending, stop };
  child.on("error", stop);
  child.on("exit", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  createInterface({ input: child.stdout }).on("line", line => {
    let result;
    try { result = JSON.parse(line); } catch { return stop(); }
    const request = pending.get(result?.id);
    if (!request || !(result.label === "genuine" || Object.hasOwn(reasons, result.label)) ||
        !Number.isFinite(result.probability) || result.probability < 0 || result.probability > 1) return stop();
    pending.delete(result.id);
    clearTimeout(request.timer);
    request.resolve({ label: result.label, probability: result.probability, needsDetails: result.needsDetails === true });
  });
  return active;
}

async function classify(ticket) {
  const worker = active || startWorker();
  if (worker.pending.size >= 128) throw unavailable();
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(worker.stop, 60000);
    worker.pending.set(id, { resolve, reject, timer });
    worker.child.stdin.write(JSON.stringify({ id, ticket }) + "\n");
  });
}

function blockFor({ label, needsDetails }, confirmed) {
  if (label !== "unsafe" && needsDetails) {
    if (confirmed === true) return null;
    return {kind:"unclear", canContinue:true, reason:"A few details would help identify the problem.", questions:[
      {question:"Which SuccessFactors area is affected?", options:["Employee Central","Time Off","Recruiting","Onboarding"]},
      {question:"What happens when you try?", options:["An error appears","Information is missing","A request is stuck","A value is wrong"]},
      {question:"Who is affected?", options:["Just me","Several people","Everyone"]}
    ]};
  }
  const canContinue = label === "unrelated";
  if (label === "genuine" || (canContinue && confirmed === true)) return null;
  return { kind: label, reason: reasons[label], canContinue };
}

module.exports = { classify, blockFor, python, close: () => active?.stop() };
