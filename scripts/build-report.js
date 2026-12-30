// npm run report: prints docs/technical-report.html to docs/SAP-Ticket-Triage-Agent-Technical-Report.pdf
// with an installed Chromium browser (Edge or Chrome) in headless mode. Nothing is downloaded.
// Set REPORT_BROWSER to a browser executable to choose one explicitly.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.join(__dirname, "..");
const source = path.join(root, "docs", "technical-report.html");
const target = path.join(root, "docs", "SAP-Ticket-Triage-Agent-Technical-Report.pdf");

function browser() {
  const candidates = [process.env.REPORT_BROWSER,
    ...(process.platform === "win32" ? [
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft/Edge/Application/msedge.exe"),
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Google/Chrome/Application/chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
    ] : process.platform === "darwin" ? [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ] : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"])];
  return candidates.find(p => p && fs.existsSync(p));
}

const exe = browser();
if (!exe) { console.error("No Edge or Chrome found. Set REPORT_BROWSER to a Chromium-based browser executable."); process.exit(1); }
if (!fs.existsSync(source)) { console.error("Missing " + source); process.exit(1); }

// Print to a temporary file first, so a failed run never leaves a broken PDF behind.
const tmp = path.join(os.tmpdir(), `technical-report-${process.pid}.pdf`);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "report-browser-"));
const run = spawnSync(exe, ["--headless", "--disable-gpu", "--no-first-run", "--no-pdf-header-footer",
  `--user-data-dir=${profile}`, `--print-to-pdf=${tmp}`, pathToFileURL(source).href], { stdio: "inherit", timeout: 120000 });
fs.rmSync(profile, { recursive: true, force: true });
if (run.status !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 10000) {
  console.error("Printing failed" + (run.error ? ": " + run.error.message : ` (exit code ${run.status})`));
  process.exit(1);
}
try { fs.copyFileSync(tmp, target); }
catch (e) { console.error(`Could not replace ${path.basename(target)} (${e.code}). Close it if it is open, then run again.`); process.exit(1); }
finally { fs.rmSync(tmp, { force: true }); }
console.log(`Wrote ${path.relative(root, target)} (${Math.round(fs.statSync(target).size / 1024)} KB) from ${path.relative(root, source)}`);
