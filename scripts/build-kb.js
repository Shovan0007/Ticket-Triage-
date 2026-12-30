#!/usr/bin/env node
// Merge the issue CSVs in data/raw/ into data/kb.json, the knowledge base the agent retrieves from.
// Usage: npm run build:kb   (re-run whenever a CSV is added or edited)
const fs = require("fs");
const path = require("path");

const RAW = path.join(__dirname, "..", "data", "raw");
const OUT = path.join(__dirname, "..", "data", "kb.json");

const CATEGORIES = {
  "01": "Future-dated Job Information",
  "02": "Role-Based Permissions",
  "03": "Time Off & Leave Balance",
  "04": "Insufficient Leave Balance / Leave Requests",
  "05": "Leave Approval Workflow",
  "06": "Mandatory Training Assignment",
  "07": "Job Requisition Visibility",
  "08": "Onboarding Field Mapping",
  "09": "Performance Form Routing",
  "10": "Compensation Worksheet Routing",
};

// RFC 4180 CSV parser (quoted fields, escaped quotes, newlines inside quotes)
function parseCsv(text) {
  const rows = []; let row = [], field = "", q = false;
  text = text.replace(/^﻿/, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some(v => v !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field); if (row.some(v => v !== "")) rows.push(row);
  const [head, ...body] = rows;
  return body.map(r => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] || "").trim()])));
}

const files = fs.readdirSync(RAW).filter(f => /Issue_\d+.*\.csv$/i.test(f)).sort();
const cases = [];
for (const f of files) {
  const cat = f.match(/Issue_(\d+)/i)[1].padStart(2, "0");
  if (!CATEGORIES[cat]) console.warn(`! ${f}: issue number ${cat} has no category name in build-kb.js`);
  for (const r of parseCsv(fs.readFileSync(path.join(RAW, f), "utf8"))) {
    if (!r["Case ID"]) continue;
    cases.push({
      id: r["Case ID"], kba: r["SAP KBA ID"], cat, module: r["Module"], subject: r["Subject"],
      symptoms: r["Symptoms"], cause: r["Root Cause / Explanation"], fix: r["Resolution / Guidance"], url: r["Source URL"],
    });
  }
}
const dup = cases.map(c => c.id).filter((id, i, a) => a.indexOf(id) !== i);
if (dup.length) { console.error("Duplicate case ids:", [...new Set(dup)].join(", ")); process.exit(1); }
const missing = cases.filter(c => !c.fix || !c.symptoms);
if (missing.length) console.warn(`! ${missing.length} case(s) missing symptoms or resolution: ${missing.map(c => c.id).join(", ")}`);

fs.writeFileSync(OUT, JSON.stringify({ categories: CATEGORIES, cases }));
console.log(`${cases.length} cases from ${files.length} files -> data/kb.json`);
