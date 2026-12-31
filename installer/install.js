#!/usr/bin/env node
// Interactive installer for the SAP Ticket Triage Agent (Windows, macOS, Linux).
// Started by install.cmd / install.sh / install.command. Safe to run again: finished steps are remembered
// in .local/install-state.json and can be skipped.
//   node installer/install.js           interactive
//   node installer/install.js --yes     accept every default (unattended)
//   --no-start                          do not offer to start the app at the end
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn, spawnSync } = require("child_process");
const { selectAdminPassword } = require("./admin-password");

const root = path.join(__dirname, "..");
process.chdir(root);
const win = process.platform === "win32";
const mac = process.platform === "darwin";
const YES = process.argv.includes("--yes") || process.argv.includes("-y");
const MODEL = process.env.OLLAMA_MODEL || "qwen2.5:1.5b";
const DB_PORT = Number(process.env.PGLITE_PORT || 55439);   // override only for testing beside a running copy
const DB_URL = `postgres://postgres@127.0.0.1:${DB_PORT}/postgres`;
const NO_START = process.argv.includes("--no-start");
const ADMIN_USER = "admin";
const suppliedAdminPassword = process.env.INSTALL_ADMIN_PASSWORD;
delete process.env.INSTALL_ADMIN_PASSWORD; // Do not pass an installer secret to unrelated subprocesses.
const STATE = path.join(root, ".local", "install-state.json");

// ---------- terminal helpers ----------
const color = (code, s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = s => color("1", s), dim = s => color("2", s), red = s => color("31", s),
  green = s => color("32", s), yellow = s => color("33", s), cyan = s => color("36", s);
const say = (s = "") => console.log(s);
const ok = s => say(green("  ✔ ") + s);
const warn = s => say(yellow("  ! ") + s);
const info = s => say(dim("    " + s));

function box(lines, paint = cyan) {
  const width = Math.max(...lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, "").length)) + 4;
  say(paint("╔" + "═".repeat(width) + "╗"));
  for (const l of lines) say(paint("║") + "  " + l + " ".repeat(width - 2 - l.replace(/\x1b\[[0-9;]*m/g, "").length) + paint("║"));
  say(paint("╚" + "═".repeat(width) + "╝"));
}

function ask(question, fallback = "") {
  if (YES || !process.stdin.isTTY) { say(question + " " + dim(fallback ? `[${fallback}]` : "")); return Promise.resolve(fallback); }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question + " ", a => { rl.close(); resolve(a.trim() || fallback); }));
}
async function confirm(question, yes = true) {
  const a = (await ask(`${question} ${dim(yes ? "[Y/n]" : "[y/N]")}`, yes ? "y" : "n")).toLowerCase();
  return a.startsWith("y");
}
async function choose(question, options) {
  say(question);
  options.forEach((o, i) => say(`   ${bold(String(i + 1))}) ${o}`));
  for (;;) {
    const a = await ask(`  Choose 1-${options.length}:`, "1");
    const n = Number(a);
    if (n >= 1 && n <= options.length) return n - 1;
    warn("Please type one of the numbers shown.");
  }
}

// ---------- process helpers ----------
const npm = win ? "npm.cmd" : "npm";
function run(cmd, args, opts = {}) {
  say(dim("    $ " + [cmd, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(" ")));
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: root, shell: win && /\.cmd$/i.test(cmd), ...opts,
    env: { ...process.env, ...(opts.env || {}) } });
  if (r.error) throw new Error(`Could not run ${cmd}: ${r.error.message}`);
  if (r.status) throw new Error(`${path.basename(cmd)} ${args[0] || ""} failed (exit code ${r.status}).`);
}
const capture = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: false });
  return r.status === 0 ? (r.stdout + r.stderr).trim() : null;
};
function which(cmd) {
  const r = spawnSync(win ? "where" : "which", [cmd], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean) : "";
}
const isOpen = port => new Promise(resolve => {
  const s = net.connect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
});
async function waitFor(port, seconds, child) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await isOpen(port)) return true;
    if (child && child.exitCode !== null) return false;
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}
function openUrl(url) {
  try { spawn(win ? "cmd" : mac ? "open" : "xdg-open", win ? ["/c", "start", "", url] : [url], { stdio: "ignore", detached: true }).unref(); } catch {}
}

// Services this installer starts for itself (stopped again at the end).
const helpers = [];
function background(name, cmd, args, opts = {}) {
  fs.mkdirSync(path.join(root, ".local"), { recursive: true });
  const out = fs.openSync(path.join(root, ".local", `${name}.out.log`), "a");
  const err = fs.openSync(path.join(root, ".local", `${name}.err.log`), "a");
  const child = spawn(cmd, args, { cwd: root, windowsHide: true, stdio: ["ignore", out, err, ...(opts.ipc ? ["ipc"] : [])],
    env: { ...process.env, OLLAMA_NO_CLOUD: "1", ...(opts.env || {}) } });
  helpers.push({ name, child, ipc: !!opts.ipc });
  return child;
}
async function stopHelpers() {
  for (const h of helpers.reverse()) {
    if (h.child.exitCode !== null) continue;
    const done = new Promise(r => h.child.once("exit", r));
    if (h.ipc && h.child.connected) h.child.send("stop");
    else if (win) spawnSync("taskkill", ["/pid", String(h.child.pid), "/T", "/F"], { stdio: "ignore" });
    else h.child.kill("SIGTERM");
    await Promise.race([done, new Promise(r => setTimeout(r, 8000))]);
    if (h.child.exitCode === null) { if (win) spawnSync("taskkill", ["/pid", String(h.child.pid), "/T", "/F"], { stdio: "ignore" }); else h.child.kill("SIGKILL"); }
  }
  helpers.length = 0;
}
process.on("SIGINT", async () => { say("\n" + yellow("Installation interrupted. Run the installer again to continue where you left off.")); await stopHelpers(); process.exit(130); });

// ---------- state ----------
let state = {};
try { state = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch {}
function markDone(id, extra = {}) {
  state[id] = { done: true, at: new Date().toISOString(), ...extra };
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
}

// ---------- tools ----------
function ollamaBin() {
  try { delete require.cache[require.resolve("../scripts/local-tools")]; } catch {}
  return require("../scripts/local-tools").ollamaBin();
}
function pythonVersion(cmd, pre = []) {
  const out = capture(cmd, [...pre, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"]);
  if (!out) return null;
  const m = out.match(/(\d+)\.(\d+)\s*$/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
function findPython() {
  const c = [];
  if (process.env.INSTALL_PYTHON) c.push([process.env.INSTALL_PYTHON, []]);
  if (win) {
    for (const v of ["3.13", "3.12", "3.11"]) c.push(["py", ["-" + v]]);
    const base = path.join(process.env.LOCALAPPDATA || "", "Programs", "Python");
    for (const v of ["313", "312", "311"]) c.push([path.join(base, "Python" + v, "python.exe"), []]);
    c.push(["python", []], ["python3", []]);
  } else {
    for (const v of ["3.13", "3.12", "3.11"]) c.push(["python" + v, []]);
    c.push(["python3", []], ["python", []]);
    if (mac) c.push(["/opt/homebrew/bin/python3", []], ["/usr/local/bin/python3", []]);
  }
  for (const [cmd, pre] of c) {
    const v = pythonVersion(cmd, pre);
    if (v && (v[0] > 3 || (v[0] === 3 && v[1] >= 11))) {
      // Resolve to the real interpreter path so later steps do not depend on the launcher.
      const exe = capture(cmd, [...pre, "-c", "import sys; print(sys.executable)"]);
      return { cmd: exe ? exe.split(/\r?\n/).pop() : cmd, version: v.join(".") };
    }
  }
  return null;
}

// ---------- the steps ----------
const steps = [];
const step = (id, title, why, fn, { optional = false } = {}) => steps.push({ id, title, why, fn, optional });
const ctx = {};

step("node", "Check Node.js", "Runs the app, the website and this installer.", async () => {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) throw new Error(`Node.js 22 or newer is required (this is ${process.version}). Install the LTS version from https://nodejs.org and run the installer again.`);
  ok(`Node.js ${process.version}`);
});

step("python", "Find Python 3.11+", "Runs Gate 1, the classifier that screens every ticket before the AI sees it.", async () => {
  for (;;) {
    const py = findPython();
    if (py) { ctx.python = py.cmd; ok(`Python ${py.version}  ${dim(py.cmd)}`); return; }
    warn("Python 3.11 or newer was not found.");
    if (win && which("winget") && await confirm("Install Python 3.12 now with winget (Microsoft's package manager)?")) {
      try { run("winget", ["install", "-e", "--id", "Python.Python.3.12", "--accept-source-agreements", "--accept-package-agreements"]); } catch (e) { warn(e.message); }
      continue;
    }
    if (mac && which("brew") && await confirm("Install Python 3.12 now with Homebrew?")) {
      try { run("brew", ["install", "python@3.12"]); } catch (e) { warn(e.message); }
      continue;
    }
    say("  Install Python 3.11 or newer, then come back here:");
    if (win) info("https://www.python.org/downloads/  (tick \"Add python.exe to PATH\" in the installer)");
    else if (mac) info("https://www.python.org/downloads/  or:  brew install python@3.12");
    else info("Debian/Ubuntu: sudo apt install python3 python3-venv python3-pip    Fedora: sudo dnf install python3");
    if (YES) throw new Error("Python 3.11+ is required.");
    const a = await ask("  Press Enter to check again, or type q to quit:");
    if (a.toLowerCase() === "q") throw new Error("Python 3.11+ is required.");
  }
});

step("npm", "Install the app's packages", "Downloads the Node.js libraries (Next.js, the database driver, the embedding runtime). About 300 MB.", async () => {
  run(npm, [fs.existsSync(path.join(root, "package-lock.json")) ? "ci" : "install", "--no-audit", "--no-fund"]);
  ok("Packages installed");
});

step("venv", "Set up the Python environment", "Creates .venv in the project and installs Gate 1's libraries (CatBoost, scikit-learn, ONNX Runtime). About 500 MB.", async () => {
  const venvPy = path.join(root, ".venv", win ? "Scripts/python.exe" : "bin/python");
  if (!fs.existsSync(venvPy)) {
    try { run(ctx.python, ["-m", "venv", path.join(root, ".venv")]); }
    catch (e) {
      if (!win && !mac) throw new Error(e.message + " On Debian/Ubuntu install the venv module first: sudo apt install python3-venv");
      throw e;
    }
  }
  run(venvPy, ["-m", "pip", "install", "-q", "--upgrade", "pip"]);
  run(venvPy, ["-m", "pip", "install", "--disable-pip-version-check", "-r", path.join(root, "ai", "gate-1", "model", "requirements.txt")]);
  ok("Python environment ready  " + dim(".venv"));
});

step("ollama", "Install Ollama", "Ollama runs the Qwen language model on this computer. Nothing is sent to the cloud.", async () => {
  let bin = ollamaBin();
  if (bin) { ok("Ollama found  " + dim(bin)); return; }
  if (await isOpen(11434)) { ok("Ollama is already running on port 11434"); return; }
  warn("Ollama is not installed.");
  const options = [];
  if (win && which("winget")) options.push(["Install the official Ollama app with winget (recommended)", () => run("winget", ["install", "-e", "--id", "Ollama.Ollama", "--accept-source-agreements", "--accept-package-agreements"])]);
  if (win) options.push(["Download a portable copy into this project (1.8 GB, no admin rights needed)", portableOllamaWindows]);
  if (mac && which("brew")) options.push(["Install with Homebrew (brew install ollama)", () => run("brew", ["install", "ollama"])]);
  if (!win && !mac) options.push(["Run Ollama's official install script (asks for your sudo password)", () => run("sh", ["-c", "curl -fsSL https://ollama.com/install.sh | sh"])]);
  options.push(["I will install it myself from ollama.com (opens the download page)", async () => {
    openUrl("https://ollama.com/download");
    say("  Install Ollama from the page that just opened, then come back here.");
    await ask("  Press Enter when Ollama is installed:");
  }]);
  for (;;) {
    const i = await choose("  How do you want to install Ollama?", options.map(o => o[0]));
    try { await options[i][1](); } catch (e) { warn(e.message); }
    bin = ollamaBin();
    if (bin || await isOpen(11434)) { ok("Ollama installed  " + dim(bin || "running on port 11434")); return; }
    warn("Ollama still cannot be found. If you just installed it, it may need a new terminal: close this window and run the installer again.");
    if (YES || !(await confirm("  Try again?"))) throw new Error("Ollama is required to run the AI model.");
  }
});

async function portableOllamaWindows() {
  const zip = path.join(root, ".local", "ollama-windows-amd64.zip");
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  const url = "https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip";
  say("  Downloading " + url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get("content-length")) || 0;
  const file = fs.createWriteStream(zip);
  let got = 0, shown = -1;
  for await (const chunk of res.body) {
    file.write(chunk); got += chunk.length;
    const pct = total ? Math.floor(got / total * 100) : 0;
    if (pct !== shown) { shown = pct; process.stdout.write(`\r    ${pct}%  ${(got / 1e6).toFixed(0)} MB`); }
  }
  await new Promise(r => file.end(r));
  say("");
  run("tar", ["-xf", zip, "-C", path.join(root, ".local")]);
  fs.rmSync(zip, { force: true });
}

step("model", `Download the Qwen model (${MODEL})`, "The language model that drafts and checks answers. About 1 GB, downloaded once.", async () => {
  const bin = ollamaBin();
  if (!(await isOpen(11434))) {
    if (!bin) throw new Error("Ollama is not installed.");
    info("Starting Ollama for the download...");
    const child = background("ollama", bin, ["serve"]);
    if (!(await waitFor(11434, 45, child))) throw new Error("Ollama did not start. See .local/ollama.err.log");
  }
  if (bin) run(bin, ["pull", MODEL]);
  else {
    // Ollama runs as a service we cannot find on disk: pull through its API instead.
    const res = await fetch("http://127.0.0.1:11434/api/pull", { method: "POST", body: JSON.stringify({ model: MODEL, stream: false }) });
    if (!res.ok) throw new Error(`Model download failed (HTTP ${res.status}).`);
  }
  ok(`${MODEL} ready`);
});

step("env", "Write the configuration", "Creates .env with the local database address and model name.", async () => {
  const file = path.join(root, ".env");
  if (fs.existsSync(file) && !(await confirm("  A .env file already exists. Replace it with the defaults?", false))) { ok("Kept the existing .env"); return; }
  let text = fs.readFileSync(path.join(root, ".env.example"), "utf8");
  text = text.replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${DB_URL}`)
    .replace(/^# PostgreSQL with pgvector.*$/m, "# PostgreSQL with pgvector: the built-in local database (scripts/db-server.mjs, started by npm run dev)")
    .replace(/^OLLAMA_MODEL=.*$/m, `OLLAMA_MODEL=${MODEL}`);
  fs.writeFileSync(file, text);
  ok(".env written");
});

async function startDb() {
  if (await isOpen(DB_PORT)) return;
  const child = background("pgvector", process.execPath, ["scripts/db-server.mjs"], { ipc: true, env: { PGLITE_PORT: String(DB_PORT) } });
  if (!(await waitFor(DB_PORT, 60, child))) throw new Error("The database did not start. See .local/pgvector.err.log");
}

step("kb", "Build the knowledge base", "Reads the 10 raw issue CSVs (500 solved cases), stores them in the local pgvector database and embeds them for semantic search. The embedding model (about 35 MB) downloads once; on a slow connection this can take a few minutes.", async () => {
  await startDb();
  run(process.execPath, ["scripts/build-kb.js"]);
  run(process.execPath, ["scripts/load-db.js"], { env: { DATABASE_URL: DB_URL } });
  ok("Knowledge base loaded");
});

step("admin", "Create the administrator account", "The account you sign in with. It approves new users and knowledge-base uploads.", async () => {
  const password = await selectAdminPassword({ supplied: suppliedAdminPassword, interactive: !YES && process.stdin.isTTY && process.stdout.isTTY, warn });
  await startDb();
  run(process.execPath, ["installer/create-admin.js"], { input: password, stdio: ["pipe", "inherit", "inherit"], env: { DATABASE_URL: DB_URL } });
  ok(`Administrator ${ADMIN_USER} configured. Keep your chosen password private.`);
});

step("gate1", "Train Gate 1", "Trains the ticket classifier (genuine / unclear / unrelated / nonsense / unsafe) from the bundled training tickets. Takes 1 to 3 minutes.", async () => {
  const venvPy = path.join(root, ".venv", win ? "Scripts/python.exe" : "bin/python");
  run(venvPy, [path.join("ai", "gate-1", "model", "train.py")], { env: { PYTHONIOENCODING: "utf-8" } });
  if (!fs.existsSync(path.join(root, "ai", "gate-1", "model", "gate1.joblib"))) throw new Error("Training finished without a model file.");
  ok("Gate 1 trained");
});

step("searxng", "Set up web search (optional)", "SearXNG lets the agent search official SAP documentation when the knowledge base has no answer. Needs git; about 200 MB. Without it the agent uses the knowledge base only.", async () => {
  if (!(await confirm("  Install web search?"))) { warn("Skipped. Install it later with: npm run searxng:setup"); return "skipped"; }
  if (!which("git")) {
    warn("git is not installed. Get it from https://git-scm.com/downloads" + (mac ? " (or run: xcode-select --install)" : ""));
    if (YES || !(await confirm("  Install git, then press Y to retry (or N to skip web search)", false))) { warn("Web search skipped. Install it later with: npm run searxng:setup"); return "skipped"; }
  }
  require("../scripts/searxng-setup").setup(ctx.python || findPython()?.cmd);
  ok("Web search installed");
}, { optional: true });

step("web", "Build the website", "Compiles the Next.js frontend so pages load fast. About a minute.", async () => {
  run(npm, ["run", "build"]);
  ok("Website built");
});

// ---------- main ----------
async function main() {
  say();
  box([
    bold("SAP Ticket Triage Agent · Installer"),
    "",
    "Resolves SAP SuccessFactors support tickets with a local AI",
    "(Qwen through Ollama), a pgvector knowledge base and web search.",
    "Everything runs on this computer.",
  ]);
  say();
  say("This installer will:");
  steps.forEach((s, i) => say(`  ${dim(String(i + 1).padStart(2))}. ${s.title}`));
  say();
  info(`Needs an internet connection, about 4 GB of disk space and 10 to 25 minutes.`);
  info(`Installing into: ${root}`);
  say();
  if (!(await confirm("Ready to start?"))) { say("Nothing was changed. Run the installer again whenever you are ready."); return; }

  const finished = steps.filter(s => state[s.id]?.done).map(s => s.id);
  let skipDone = false;
  if (finished.length) skipDone = await confirm(`\n${finished.length} step(s) finished in an earlier run. Skip them?`);

  for (const [i, s] of steps.entries()) {
    say();
    say(cyan(bold(`[${i + 1}/${steps.length}] ${s.title}`)));
    info(s.why);
    if (skipDone && state[s.id]?.done && s.id !== "python" && (s.id !== "admin" || state.admin.securePassword === true)) { ok("Already done"); continue; }
    for (;;) {
      try {
        const result = await s.fn();
        if (result !== "skipped") markDone(s.id, s.id === "admin" ? { securePassword: true } : {});
        break;
      } catch (e) {
        say(red("  ✖ " + e.message));
        if (YES || !process.stdin.isTTY) { if (s.optional) { warn("Skipping this optional step."); break; } throw e; }
        if (s.id === "admin") {
          if (await choose("  Administrator setup is required. What would you like to do?", ["Try again", "Quit and resume later"]) === 0) continue;
          throw Object.assign(new Error("Installation stopped."), { quiet: true });
        }
        const options = ["Try again", s.optional ? "Skip this step" : "Skip this step (the app may not work)", "Quit (run the installer again later to resume)"];
        const c = await choose("  What would you like to do?", options);
        if (c === 0) continue;
        if (c === 1) { warn("Skipped."); break; }
        throw Object.assign(new Error("Installation stopped."), { quiet: true });
      }
    }
  }
  await stopHelpers();
  finish();
  const start = win ? "start.cmd" : "./start.sh";
  if (!NO_START && await confirm(`\nStart the app now? (you can also start it later with ${start})`)) {
    say(dim("\nStarting... press Ctrl+C to stop everything.\n"));
    setTimeout(() => openUrl("http://localhost:3000"), 25000).unref();
    const child = spawn(npm, ["run", "dev"], { cwd: root, stdio: "inherit", shell: win });
    process.removeAllListeners("SIGINT");
    process.on("SIGINT", () => {});   // the app handles Ctrl+C and shuts its services down
    child.on("exit", code => process.exit(code || 0));
  }
}

function finish() {
  say();
  box([
    green(bold("Installation complete")),
    "",
    bold("Start the app:   ") + (win ? "double-click start.cmd" : mac ? "double-click start.command, or run ./start.sh" : "./start.sh") + "   (or: npm run dev)",
    bold("Open:            ") + "http://localhost:3000",
    bold("Stop:            ") + "press Ctrl+C in the app's window",
    "",
    yellow(bold("ADMINISTRATOR SIGN-IN")),
    yellow(bold(`   Username:  ${ADMIN_USER}`)),
    "   Password: the one you chose during installation",
    "",
    "Sign in, then open Administration to approve colleagues who sign up.",
    "Change the admin password for shared use:",
    dim("   node installer/create-admin.js"),
    "",
    "Full guide: docs/INSTALL.md",
  ], green);
}

main().catch(async e => {
  await stopHelpers();
  if (!e.quiet) say("\n" + red("Installation failed: " + e.message));
  say(yellow("Run the installer again to continue where you left off. Finished steps are remembered."));
  process.exitCode = 1;
});
