#!/usr/bin/env node
// Build the distributable installer: dist/SAP-Ticket-Triage-Agent-Installer.zip  (npm run package)
// Contains the application code and RAW DATA ONLY: the 10 issue CSVs in data/raw and Gate 1's labelled
// training tickets. Nothing generated is included: no database, embeddings, trained model, website build,
// node_modules, .venv, logs, .env, ticket history or user accounts. The installer rebuilds all of that.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const root = path.join(__dirname, "..");
const TOP = "sap-ticket-triage-agent";
const OUT = path.join(root, "dist", "SAP-Ticket-Triage-Agent-Installer.zip");

// What goes in: files, and folders filtered by the rules below.
const FILES = ["package.json", "package-lock.json", ".env.example", ".gitignore", "README.md", "docker-compose.yml",
  "install.cmd", "install.sh", "install.command", "start.cmd", "start.sh", "start.command"];
const DIRS = ["backend", "frontend", "ai", "config", "scripts", "installer", "data/raw", "docs", "tests"];
// Never included, anywhere.
const SKIP_DIR = new Set(["node_modules", ".next", "__pycache__", ".venv", ".cache", ".local", "reports", "results", "imported", ".git", "dist"]);
const SKIP_FILE = [/\.pyc$/, /\.log$/, /\.joblib$/, /\.tmp$/, /^\.env$/, /\.bak$/, /\.xlsx$/, /\.docx$/, /\.mp4$/,
  /^gold_tickets\.csv$/, /^kb\.json$/, /^session\.key$/,
  /^gate1\.meta\.json$/];   // belongs to the trained model, which is not shipped either
const EXECUTABLE = /\.(sh|command)$/;

function walk(rel, out) {
  const abs = path.join(root, rel);
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const r = path.posix.join(rel.split(path.sep).join("/"), e.name);
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(r, out); }
    else if (e.isFile() && !SKIP_FILE.some(x => x.test(e.name))) out.push(r);
  }
}

// Minimal ZIP writer (deflate, UTF-8 names, Unix permissions so the .sh launchers stay executable).
function dosTime(d) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
function zip(entries, outFile) {
  const chunks = [], central = [];
  let offset = 0;
  for (const { name, data, mode, mtime } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);
    const { time, date } = dosTime(mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, packed);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(8, 10); c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt16LE(0, 30); c.writeUInt16LE(0, 32); c.writeUInt16LE(0, 34); c.writeUInt16LE(0, 36);
    c.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, Buffer.concat([...chunks, cd, end]));
}

const list = [];
for (const f of FILES) if (fs.existsSync(path.join(root, f))) list.push(f); else console.warn("missing (skipped): " + f);
for (const d of DIRS) if (fs.existsSync(path.join(root, d))) walk(d, list);

// Guard: raw data only.
const data = list.filter(f => /\.(csv|jsonl?|xlsx)$/i.test(f) && !/^(frontend|backend|tests|scripts|installer)\//.test(f) && !/package(-lock)?\.json$/.test(f));
const allowed = f => f.startsWith("data/raw/") || f === "ai/gate-1/tickets.csv";
const extra = data.filter(f => !allowed(f));
if (extra.length) { console.error("Refusing to package non-raw data files:\n  " + extra.join("\n  ")); process.exit(1); }

const entries = list.sort().map(f => {
  const abs = path.join(root, f);
  return { name: `${TOP}/${f}`, data: fs.readFileSync(abs), mode: EXECUTABLE.test(f) ? 0o755 : 0o644, mtime: fs.statSync(abs).mtime };
});
zip(entries, OUT);
const mb = (fs.statSync(OUT).size / 1e6).toFixed(1);
console.log(`Packaged ${entries.length} files (${mb} MB) into ${path.relative(root, OUT)}`);
console.log("Raw data included:\n  " + data.join("\n  "));
