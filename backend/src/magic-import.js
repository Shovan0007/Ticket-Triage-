// Magic import: add anything (a PDF, a web address, a screenshot, an audio file, pasted text) and get knowledge base drafts.
//
//   read()   turns the input into text:  PDF -> pdf.js   web address -> fetch + HTML parsing   image -> OCR (Tesseract)
//            audio -> Whisper   text or HTML -> as it is.  Then it checks the text is about SAP SuccessFactors at all.
//   draft()  one section at a time: Qwen rewrites the issue into the case schema, code checks every field against the
//            source, then the case goes through Gate 1, Gate 4 (and Gate 2 and 3, see magic-gates.js) and joins the same
//            review queue as every other upload. Nothing reaches the knowledge base without administrator approval.
//
// Qwen proposes and code verifies, as everywhere else: a rewritten field must be made of words the source contains, and
// each fix needs an exact quote from the source. When a rewrite fails that check the quote is used instead, and the
// reviewer is told.
const { randomUUID } = require("node:crypto");
const rag = require("./pipeline");
const llm = require("./llm");
const gate1 = require("../../ai/gate-1");
const verification = require("../../ai/gate-4");
const review = require("./kb-review");
const ocr = require("./ocr");
const stt = require("./stt");
const fetcher = require("./fetch-page");
const { sapTerms, summary } = require("./magic-gates");
const { maxBytes } = require("./case-sheet");

const { scrub } = verification;
const fail = (status, message) => Object.assign(new Error(message), { status });
const KINDS = ["pdf", "image", "audio", "url", "text"];
const MAX_TEXT = 120000;       // characters kept from one input
const MAX_SECTIONS = 40;       // sections of about 3,000 characters, so one input is at most about 120,000 characters
const MIN_TEXT = 40;

const flat = s => String(s || "").replace(/\s+/g, " ").trim();
const fileName = f => typeof f === "string" ? f.replace(/[\0-\x1f]/g, "").trim().slice(0, 200) : "";

async function pdfText(bytes) {
  if (!bytes.length || bytes.length > maxBytes) throw fail(400, "Choose a PDF up to 5 MB.");
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw fail(400, "This file is not a PDF.");
  const { getDocumentProxy, extractText } = await import("unpdf");
  let result;
  try { result = await extractText(await getDocumentProxy(new Uint8Array(bytes)), { mergePages: false }); }
  catch { throw fail(400, "Could not read this PDF. Use an unprotected PDF with selectable text."); }
  const text = (Array.isArray(result.text) ? result.text : [result.text]).map(t => String(t || "").trim()).join("\n\n");
  if (!text.trim()) throw fail(422, "This PDF has no selectable text (it may be scanned). Add it as an image instead.");
  return text;
}

const looksHtml = t => /^\s*(?:<!doctype html|<html|<body|<div|<p[\s>]|<h[1-6][\s>]|<table|<ul|<article|<main)/i.test(t);

// ---- 1. any input -> text
async function toText(body) {
  const { kind } = body;
  if (!KINDS.includes(kind)) throw fail(400, "Choose a PDF, image, audio, web address or text.");
  const b64 = () => Buffer.from(typeof body.data === "string" ? body.data : "", "base64");
  if (kind === "pdf") return { text: await pdfText(b64()), name: fileName(body.file) || "PDF", via: "PDF reader (pdf.js)" };
  if (kind === "image") {
    const out = await ocr.read(body.data);
    if (!out.readable) throw fail(422, "No readable text was found in that image. Use a sharper screenshot or paste the text.");
    return { text: out.text, name: fileName(body.file) || "Image", via: "OCR (Tesseract)" };
  }
  if (kind === "audio") {
    const out = await stt.transcribe(body.data);
    if (!out.readable) throw fail(422, "No speech was heard in that audio file.");
    return { text: out.text, name: fileName(body.file) || "Audio file", via: "speech to text (Whisper)" };
  }
  if (kind === "url") {
    const page = await fetcher.fetchPage(body.url);
    const host = new URL(page.url).hostname;
    if (page.type === "pdf") return { text: await pdfText(page.body), name: host + " (PDF)", via: "PDF reader (pdf.js)", url: page.url };
    const raw = new TextDecoder(/^[\w-]+$/.test(page.charset || "") ? page.charset : "utf-8", { fatal: false }).decode(page.body);
    if (page.type === "html") { const p = fetcher.htmlToText(raw); return { text: p.text, name: p.title.slice(0, 120) || host, via: "web page parser", url: page.url }; }
    return { text: raw, name: host, via: "web page", url: page.url };
  }
  const text = typeof body.text === "string" ? body.text : "";
  if (!text.trim()) throw fail(400, "Paste some text first.");
  if (Buffer.byteLength(text) > maxBytes) throw fail(413, "Paste up to 5 MB.");
  return looksHtml(text) ? { text: fetcher.htmlToText(text).text, name: fileName(body.file) || "Pasted page", via: "HTML parser" }
    : { text, name: fileName(body.file) || "Pasted text", via: "text" };
}

// Sections of about 3,000 characters, split on lines, for Qwen to read one at a time.
function sections(text, size = 3000) {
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

// ---- 2. is it about SAP SuccessFactors?
// Qwen's yes counts only with an exact excerpt of the text that shows the topic, and only if the text really uses
// SuccessFactors vocabulary. With no model, the vocabulary alone decides, with a higher bar. A text that is full of
// SuccessFactors terms is accepted even if the model hesitates, because a cover page can mislead it.
async function sapCheck(text) {
  const terms = sapTerms(text);
  let q = null;
  try { q = await llm.sapRelated(text); } catch { q = null; }
  const shown = terms.slice(0, 8);
  if (!q) return { related: terms.length >= 3, by: "vocabulary", terms: shown, reason: terms.length >= 3 ? "" : "The text uses too few SuccessFactors terms to be sure, and the local model is not available to decide." };
  const quoted = q.evidence.trim().length >= 8 && flat(text).toLowerCase().includes(flat(q.evidence).toLowerCase());
  const related = (q.related && quoted && terms.length >= 1) || terms.length >= 4;
  return { related, by: "Qwen and vocabulary", terms: shown, reason: related ? "" : (q.reason || "It does not describe a SAP SuccessFactors problem or fix.") };
}

async function read(body) {
  const got = await toText(body);
  const text = scrub(String(got.text).replace(/\0/g, "")).replace(/\r/g, "").trim().slice(0, MAX_TEXT);
  if (text.length < MIN_TEXT) throw fail(422, "There is not enough text to make a case from.");
  const sap = await sapCheck(text);
  const all = sections(text);
  return { name: got.name, via: got.via, url: got.url || "", chars: text.length, sap,
    sections: sap.related ? all.slice(0, MAX_SECTIONS) : [], total: all.length, truncated: all.length > MAX_SECTIONS };
}

// ---- 3. one section -> verified drafts in the review queue
async function draft(body) {
  const kind = KINDS.includes(body?.kind) ? body.kind : "text";
  if (typeof body?.text !== "string" || !body.text.trim()) throw fail(400, "Expected text to rewrite.");
  const doc = scrub(body.text.replace(/\0/g, "")).trim().slice(0, 8000);
  const low = flat(doc).toLowerCase();
  const inDoc = s => { s = flat(s); return s.length >= 8 && low.includes(s.toLowerCase()) ? s : ""; };
  const words = s => String(s).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
  const share = s => { const w = words(s); return w.length ? w.filter(x => low.includes(x)).length / w.length : 0; };
  // Numbers, IDs and acronyms are where a model invents things: each one it writes has to be in the source.
  const invented = s => (String(s).match(/(?<![\w-])(?=[\w.-]*\d)[\w.-]{3,}|\b\w+_\w+\b|\b[A-Z]{3,}[A-Za-z0-9]*\b/g) || [])
    .map(t => t.replace(/[.-]+$/, "")).filter(t => t.length >= 3 && !low.includes(t.toLowerCase()));
  const steps = s => String(s || "").replace(/\r/g, "").split("\n").map(flat).filter(Boolean).join("\n");
  const url = typeof body.url === "string" && /^https:\/\//i.test(body.url) && body.url.length <= 1000 ? body.url : "";
  const file = fileName(body.file);

  const found = await llm.rewriteCases(doc, rag.kb().categories);
  const records = [], skipped = [];
  for (const q of found) {
    const subjectWas = flat(q.subject).slice(0, 100) || "an untitled issue";
    const quote = inDoc(q.fixQuote);
    if (!quote) { skipped.push(`"${subjectWas}": the fix is not quoted from the source.`); continue; }
    const symptoms = flat(q.symptoms).slice(0, 2000);
    if (symptoms.length < 20 || share(symptoms) < 0.6 || invented(symptoms).length) { skipped.push(`"${subjectWas}": the symptoms contain details that are not in the source.`); continue; }
    const notes = [];
    let fix = steps(q.fix).slice(0, 3000);
    if (fix.length < 15 || share(fix) < 0.7 || invented(fix).length) {
      fix = quote.slice(0, 3000); notes.push("Qwen's rewritten resolution contained words or details that are not in the source, so the quoted original is used.");
    }
    let cause = flat(q.cause).slice(0, 2000);
    if (cause && (share(cause) < 0.7 || invented(cause).length)) { cause = inDoc(q.causeQuote); notes.push("The cause was replaced by its quote from the source."); }
    const subject = flat(q.subject).length >= 5 && flat(q.subject).length <= 200 && share(q.subject) >= 0.5 && !invented(q.subject).length
      ? flat(q.subject) : symptoms.replace(/\s+\S*$/, "").slice(0, 100);
    const module = inDoc(q.module);
    const proposed = { id: "", module, cat: q.cat || "00", subject, symptoms, cause, fix, url, kba: "" };
    const source = { id: "", subject: "", symptoms: "", fix: quote, cause: inDoc(q.causeQuote), module, cat: "", kba: "", url, status: "", notes: doc };
    const { label } = await gate1.classify([subject, symptoms, fix].join("\n"));
    const { draft: d, gate } = await verification.inspect(proposed, { source, label, areaHint: q.newArea });
    records.push(review.stage({ id: randomUUID(), created: Date.now(), source, draft: d, label, gate, kind: "magic", file,
      model: llm.MAIN_MODEL, magic: { via: kind, notes, gates: summary(d), terms: sapTerms(doc).slice(0, 8) } }));
  }
  return { records, found: found.length, skipped };
}

module.exports = { read, draft, sapCheck, sections, toText, KINDS, MAX_SECTIONS };
