// Reading uploads in the browser (ported from frontend/legacy/knowledge-base.js): spreadsheets in a worker,
// JSON / pasted tickets, and documents (web pages, PDFs, prose) split into sections for Qwen.
import { CaseSheet } from "./engine.js";

export const ticketFields = /^\s*(subject|title|description|symptoms|resolution|solution|fix)\s*:/im;

// Spreadsheets are parsed in a disposable worker (frontend/legacy/sheet-worker.js, served by the server).
export function sheetWorker(payload) {
  return new Promise((resolve, reject) => {
    const w = new Worker("/sheet-worker.js");
    const done = data => { w.terminate(); clearTimeout(timer); data.error && !data.names ? reject(Error(data.error)) : resolve(data); };
    const timer = setTimeout(() => done({ error: "File read timed out. Try a smaller sheet." }), 20000);
    w.onmessage = e => done(e.data);
    w.onerror = () => done({ error: "Unable to read spreadsheet." });
    w.postMessage(payload);
  });
}

export function textRows(text) {
  return text.split(/^\s*---\s*$/m).map(s => s.trim()).filter(Boolean).map(block => {
    const result = {};
    let field = "description";
    for (const line of block.split(/\r?\n/)) {
      const m = line.match(/^(subject|title|description|symptoms|resolution|solution|fix|status|ticket id|root cause|module|notes|cause|issue area|source url|kba)\s*:\s*(.*)$/i);
      if (m) field = m[1].toLowerCase();
      result[field] = [result[field], m ? m[2] : line].filter(Boolean).join("\n");
    }
    return result;
  });
}

export function objects(rows) {
  if (!Array.isArray(rows)) rows = rows?.tickets ?? [rows];
  if (!Array.isArray(rows) || rows.some(r => !r || typeof r !== "object" || Array.isArray(r))) throw Error("Expected JSON ticket objects.");
  const headers = [...new Set(rows.flatMap(Object.keys))];
  return { headers, rows: rows.map((r, i) => ({ number: i + 1, cells: headers.map(k => { const v = r[k]; return v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); }) })) };
}

// Column mapping guessed from the headers, including help-desk export names.
export function suggestMapping(headers) {
  const mapping = CaseSheet.suggest(headers);
  const find = re => headers.findIndex(h => re.test(String(h).trim()));
  mapping.status = find(/^(ticket )?status$/i);
  mapping.notes = find(/^(notes|conversation(s)?|replies|agent response|last (public )?reply|private notes|thread|comments)$/i);
  if (mapping.fix < 0) mapping.fix = find(/^(resolution (description|summary|note)|resolved by agent notes|solution provided|cf_resolution)$/i);
  if (mapping.symptoms < 0) mapping.symptoms = find(/^(body|description_text|content|message|text|request)$/i);
  if (mapping.id < 0) mapping.id = find(/^(ticket #|ticket no\.?|ticket number)$/i);
  return mapping;
}

// Page text without running its scripts.
export function htmlText(html) {
  const d = new DOMParser().parseFromString(html, "text/html");
  d.querySelectorAll("script,style,noscript,template,svg,iframe,nav,footer,form,button,select").forEach(n => n.remove());
  const blocks = [...(d.body?.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,td,th,pre,blockquote,dt,dd") || [])]
    .filter(n => !n.querySelector("p,li,h1,h2,h3,h4,h5,h6,td,pre"));
  const parts = blocks.map(n => n.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
  return (parts.length ? parts.join("\n") : (d.body?.textContent || "").replace(/\s+/g, " ")).trim();
}

export function sections(text, size = 3000) {
  const out = []; let cur = "";
  for (const para of text.split(/\n\s*\n|\n/).map(s => s.replace(/[ \t]+/g, " ").trim()).filter(Boolean)) {
    for (let i = 0; i < para.length; i += size) {
      const piece = para.slice(i, i + size);
      if (cur && cur.length + piece.length + 1 > size) { out.push(cur); cur = ""; }
      cur += (cur ? "\n" : "") + piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function clean(text) {
  return text.replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, "\n").replace(/<\/?(?:p|div|span|b|i|ul|ol|li|html|body|a|strong|em)\b[^>]*>/gi, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/[ \t]+/g, " ").trim();
}

export async function pdfBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer()); let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
