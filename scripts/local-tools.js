// Where the local tools live on Windows, macOS and Linux. Shared by scripts/dev.js and the installer.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.join(__dirname, "..");
const win = process.platform === "win32";
const exe = name => (win ? name + ".exe" : name);

// First match of a command on PATH, or "".
function which(cmd) {
  const r = spawnSync(win ? "where" : "which", [cmd], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split(/\r?\n/).find(Boolean) || "" : "";
}

// Ollama: OLLAMA_BIN, the portable copy the installer puts in .local, the macOS app, or PATH.
function ollamaBin() {
  const candidates = [
    process.env.OLLAMA_BIN,
    path.join(root, ".local", exe("ollama")),
    path.join(root, ".local", "ollama", "bin", "ollama"),
    process.platform === "darwin" && "/Applications/Ollama.app/Contents/Resources/ollama",
    process.platform === "darwin" && path.join(os.homedir(), "Applications/Ollama.app/Contents/Resources/ollama"),
    win && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"),
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) || which("ollama");
}

// The project's Python virtual environment (Gate 1 classifier).
const venvPython = (dir = path.join(root, ".venv")) => path.join(dir, win ? "Scripts/python.exe" : "bin/python");

// SearXNG is installed outside the project: Windows paths are limited to 260 characters.
function searxngHome() {
  if (process.env.SEARXNG_HOME) return process.env.SEARXNG_HOME;
  if (win) return path.join(process.env.LOCALAPPDATA || os.homedir(), "searxng");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "searxng");
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "searxng");
}
function searxng() {
  const home = searxngHome();
  const src = path.join(home, "src");
  const python = venvPython(path.join(home, "venv"));
  return { home, src, python, installed: fs.existsSync(python) && fs.existsSync(path.join(src, "searx")),
    settings: path.join(root, "config", "searxng", "settings.yml") };
}

module.exports = { root, win, which, ollamaBin, venvPython, searxng, searxngHome };
