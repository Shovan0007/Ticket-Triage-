// npm run dev: start the whole local stack in this terminal and stop it with Ctrl+C.
//   Ollama (Qwen)  127.0.0.1:11434   log: .local/ollama.*.log
//   pgvector DB    127.0.0.1:55439   log: .local/pgvector.*.log
//   SearXNG        127.0.0.1:8888    log: .local/searxng.*.log   (optional; WEB_SEARCH=0 skips it)
//   App            http://localhost:3000   (output shown here)
// A service that is already running is reused and left running on exit; everything this
// script starts is stopped on Ctrl+C. Extra arguments go to backend/server.js, e.g. npm run dev -- --lan (trusted LAN only)
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");
const tools = require("./local-tools");

const root = path.join(__dirname, "..");
process.chdir(root);
const LOG = path.join(root, ".local");
const appArgs = process.argv.slice(2);
const env = { ...process.env, OLLAMA_NO_CLOUD: "1",
  DATABASE_URL: process.env.DATABASE_URL || "postgres://postgres@127.0.0.1:55439/postgres" };

const started = [];   // { name, child, graceful }
let stopping = false;
const CTRL_C_EXIT = 3221225786;

const say = (...a) => console.log("[dev]", ...a);
const isOpen = port => new Promise(resolve => {
  const s = net.connect(port, "127.0.0.1");
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
});
async function waitFor(port, name, child, seconds = 60) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await isOpen(port)) return;
    if (child && child.exitCode !== null) throw new Error(`${name} exited (code ${child.exitCode}). See .local/${name}.err.log`);
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`${name} did not start on port ${port}. See .local/${name}.err.log`);
}
function logFiles(name) {
  return ["out", "err"].map(k => fs.openSync(path.join(LOG, `${name}.${k}.log`), "a"));
}
function launch(name, cmd, args, opts = {}) {
  const [out, err] = logFiles(name);
  // detached: its own process group, so Ctrl+C reaches only this script, which then stops it in order.
  const child = spawn(cmd, args, { cwd: root, env, windowsHide: true, detached: true,
    stdio: ["ignore", out, err, ...(opts.ipc ? ["ipc"] : [])], ...opts.spawn });
  started.push({ name, child, graceful: !!opts.ipc });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    // 0xC000013A: the process was ended by Ctrl+C (it can reach children before this script reacts).
    if (code === CTRL_C_EXIT || signal === "SIGINT") return shutdown(0);
    say(`${name} stopped unexpectedly (code ${code}).`); shutdown(1);
  });
  return child;
}
async function service(name, port, start) {
  if (await isOpen(port)) { say(`${name}: already running on port ${port}, reusing it (left running on exit)`); return; }
  say(`${name}: starting...`);
  const child = start();
  await waitFor(port, name, child);
  say(`${name}: ready on port ${port}`);
}

// The Next.js frontend is rebuilt when there is no build or the pages changed since the last one.
function newestMtime(dir) {
  if (!fs.existsSync(dir)) return 0;
  const stat = fs.statSync(dir);
  if (stat.isFile()) return stat.mtimeMs;
  let t = stat.mtimeMs;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}
function buildIfStale() {
  const id = path.join(root, "frontend", ".next", "BUILD_ID");
  const built = fs.existsSync(id) ? fs.statSync(id).mtimeMs : 0;
  const changed = ["frontend/app", "frontend/components", "frontend/lib", "frontend/styles", "frontend/next.config.mjs", "backend/src", "ai/gate-2", "ai/gate-3"].some(d => newestMtime(path.join(root, d)) > built);
  if (!changed) return;
  say("Building the Next.js frontend (about a minute)...");
  const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], { cwd: root, env, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status) say("Next.js build failed: the app compiles pages on demand instead.");
}

function kill(child) {
  if (child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  say("Shutting down...");
  // Stop in reverse order: the app first, the database last (it closes its files cleanly).
  for (const s of [...started].reverse()) {
    if (s.child.exitCode !== null) continue;
    const exited = new Promise(r => s.child.once("exit", r));
    if (s.graceful && s.child.connected) s.child.send("stop"); else kill(s.child);
    await Promise.race([exited, new Promise(r => setTimeout(r, 8000))]);
    kill(s.child);
    say(`${s.name}: stopped`);
  }
  process.exit(code);
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGHUP", () => shutdown(0));   // terminal window closed

async function main() {
  fs.mkdirSync(LOG, { recursive: true });
  if (!fs.existsSync(path.join(root, "node_modules", "@electric-sql", "pglite")) || !fs.existsSync(path.join(root, "data", "kb.json")))
    throw new Error("The project is not set up yet. Run the installer first (install.cmd on Windows, ./install.sh on macOS or Linux).");

  const ollama = tools.ollamaBin();
  await service("ollama", 11434, () => {
    if (!ollama) throw new Error("Ollama is not installed. Run the installer again, or install it from https://ollama.com/download");
    return launch("ollama", ollama, ["serve"]);
  });
  await service("pgvector", 55439, () => launch("pgvector", process.execPath, ["scripts/db-server.mjs"], { ipc: true }));

  if (process.env.WEB_SEARCH === "0") say("SearXNG: skipped (WEB_SEARCH=0)");
  else {
    const sx = tools.searxng();
    if (!(await isOpen(8888)) && !sx.installed)
      say("SearXNG: not installed, web search off (install it with npm run searxng:setup)");
    else {
      env.SEARXNG_SETTINGS_PATH = sx.settings;
      try { await service("searxng", 8888, () => launch("searxng", sx.python, ["-m", "searx.webapp"], { spawn: { cwd: sx.src } })); }
      catch (e) { say(`SearXNG: ${e.message} Continuing without web search.`); }
    }
  }

  if (await isOpen(3000)) throw new Error("Port 3000 is already in use. Stop the other app first (it may have been started with npm run local).");
  buildIfStale();
  say("app: starting...");
  const app = spawn(process.execPath, ["backend/server.js", ...appArgs], { cwd: root, env, stdio: "inherit" });
  started.push({ name: "app", child: app });
  // The app shares this terminal, so Ctrl+C reaches it too: give our own handler a moment first.
  app.on("exit", code => setTimeout(() => { if (!stopping) { say(`app stopped (code ${code}).`); shutdown(code || 0); } }, 300));
  await waitFor(3000, "app", app, 180);
  say("Everything is running: http://localhost:3000   (Ctrl+C stops it all)");
}

main().catch(e => { say(e.message); shutdown(1); });
