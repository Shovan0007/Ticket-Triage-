// Screenshot reading: turns an image of an error message into text, on this server, with Tesseract OCR
// (the tesseract.js package). The text then joins the ticket and goes through the normal pipeline.
// Nothing is stored: the image is decoded in memory, read, and dropped. Only the text is returned.
//
// tesseract.js is loaded on first use, so the app still starts if it is not installed (the endpoint
// then answers "not installed"). Install it with: npm install tesseract.js
const fs = require("node:fs");
const path = require("node:path");
const { maxBytes } = require("./case-sheet");

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const LANG_DIR = path.resolve(__dirname, "../../.local/ocr");   // eng.traineddata is kept here after the first use
const IDLE_MS = 5 * 60e3;       // the OCR worker is shut down after five idle minutes to free memory
const TIMEOUT_MS = 60e3;        // one screenshot may take at most a minute
const MAX_TEXT = 2000;          // characters of text returned
const MIN_CONFIDENCE = 30;      // Tesseract's own 0-100 score; below this the text is mostly noise

// Passwords, tokens, e-mail addresses and long ID numbers are removed from what the OCR reads.
// Same redaction the knowledge base upload uses (Gate 4), so both paths treat private data alike.
const scrub = s => require("../../ai/gate-4").scrub(s);

const available = () => { try { require.resolve("tesseract.js"); return true; } catch { return false; } };

// The first bytes of a file say what it really is, whatever its name claims.
function imageKind(b) {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  return "";
}

// ---- the OCR engine: one shared worker, started on demand. Tests replace it with a stand-in.
let engine = null;       // async (buffer) => ({ text, confidence })
let worker = null;       // Promise of the Tesseract worker
let idle = null;
let line = Promise.resolve();   // jobs run one at a time, so memory use stays flat

async function tesseract(buffer) {
  if (!available()) throw fail(503, "Screenshot reading is not installed on the server. Run npm install tesseract.js and restart.", "ocr_off");
  if (!worker) {
    const { createWorker } = require("tesseract.js");
    fs.mkdirSync(LANG_DIR, { recursive: true });
    // With eng.traineddata already in .local/ocr the worker never touches the network.
    const local = fs.existsSync(path.join(LANG_DIR, "eng.traineddata"));
    worker = createWorker("eng", 1, local ? { langPath: LANG_DIR, gzip: false, cachePath: LANG_DIR } : { cachePath: LANG_DIR })
      .catch(e => { worker = null; throw fail(503, "The OCR engine could not start: " + e.message, "ocr_off"); });
  }
  const w = await worker;
  const { data } = await w.recognize(buffer);
  clearTimeout(idle);
  idle = setTimeout(() => { const old = worker; worker = null; old?.then(x => x.terminate()).catch(() => {}); }, IDLE_MS).unref();
  return { text: data.text, confidence: data.confidence };
}

// base64 -> { text, confidence }. Throws 400 for anything that is not a PNG or JPEG within the size limit.
async function read(data) {
  const bytes = Buffer.from(typeof data === "string" ? data : "", "base64");
  if (!bytes.length || bytes.length > maxBytes) throw fail(400, "Choose a PNG or JPEG screenshot up to 5 MB.");
  if (!imageKind(bytes)) throw fail(400, "This file is not a PNG or JPEG image.");
  const job = line.then(() => Promise.race([
    (engine || tesseract)(bytes),
    new Promise((_, no) => setTimeout(() => no(fail(504, "Reading the screenshot took too long. Try a smaller or clearer image.")), TIMEOUT_MS).unref()),
  ]));
  line = job.catch(() => {});
  const out = await job;
  const confidence = Math.max(0, Math.min(100, Math.round(Number(out.confidence) || 0)));
  const text = scrub(String(out.text || "").replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()).slice(0, MAX_TEXT);
  // Mostly-noise results are not useful: say so, and let the person type the error instead.
  if (confidence < MIN_CONFIDENCE || text.replace(/\W/g, "").length < 4) return { text: "", confidence, readable: false };
  return { text, confidence, readable: true };
}

module.exports = { read, available, imageKind, setEngine: fn => { engine = fn; }, MIN_CONFIDENCE };
