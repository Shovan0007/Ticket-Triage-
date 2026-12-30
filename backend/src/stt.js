// Voice tickets: turns a spoken description into text, on this server, with Whisper (tiny, English) run by
// transformers.js, the same package that runs the knowledge base embeddings. Nothing is sent anywhere.
// Nothing is stored: the audio is decoded in memory, transcribed, and dropped. Only the text is returned.
//
// The browser decodes the recording (any format it can play) to 16 kHz mono 16-bit PCM and sends that as
// base64, so the server needs no audio tools such as ffmpeg. The model (~40 MB) downloads once, on first
// use, into .cache/models, next to the embedding model.
const path = require("node:path");

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const MODEL = process.env.STT_MODEL || "Xenova/whisper-tiny.en";
const RATE = 16000;
const MAX_SECONDS = 90;                         // one spoken ticket may last at most a minute and a half
const MAX_BYTES = RATE * 2 * MAX_SECONDS;       // 16-bit samples
const MIN_SECONDS = 0.6;
const IDLE_MS = 5 * 60e3;                       // the model is dropped after five idle minutes to free memory
const TIMEOUT_MS = 120e3;
const MAX_TEXT = 2000;

// Passwords, tokens, e-mail addresses and long ID numbers are removed from what is heard, as for screenshots.
const scrub = s => require("../../ai/gate-4").scrub(s);

const available = () => { try { require.resolve("@huggingface/transformers"); return true; } catch { return false; } };

// ---- the speech engine: one shared model, loaded on demand. Tests replace it with a stand-in.
let engine = null;      // async (Float32Array) => string
let model = null;       // Promise of the Whisper pipeline
let idle = null;
let line = Promise.resolve();   // jobs run one at a time, so memory use stays flat

async function whisper(samples) {
  if (!available()) throw fail(503, "Voice tickets are not available on the server (transformers.js is missing).", "stt_off");
  if (!model) {
    model = (async () => {
      const { pipeline, env } = await import("@huggingface/transformers");
      env.cacheDir = process.env.EMBED_CACHE_DIR || path.join(__dirname, "../..", ".cache", "models");
      return pipeline("automatic-speech-recognition", MODEL, { dtype: "q8" });
    })().catch(e => { model = null; throw fail(503, "The speech model could not start: " + e.message, "stt_off"); });
  }
  const m = await model;
  const out = await m(samples, { chunk_length_s: 30, stride_length_s: 5, return_timestamps: false });
  clearTimeout(idle);
  idle = setTimeout(() => { const old = model; model = null; old?.then(x => x.dispose?.()).catch(() => {}); }, IDLE_MS).unref();
  return String(out?.text || "");
}

// Whisper prints these when it hears silence or noise. They are not speech.
const NOISE = /^\s*[\[(*♪].*[\])*♪]\s*$/;

// base64 of 16-bit little-endian mono PCM at 16 kHz -> { text, seconds, readable }.
async function transcribe(data) {
  const bytes = Buffer.from(typeof data === "string" ? data : "", "base64");
  if (!bytes.length || bytes.length % 2) throw fail(400, "No audio was received.");
  if (bytes.length > MAX_BYTES) throw fail(400, `Keep a voice ticket under ${MAX_SECONDS} seconds.`);
  const seconds = bytes.length / 2 / RATE;
  if (seconds < MIN_SECONDS) return { text: "", seconds, readable: false };
  const samples = new Float32Array(bytes.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
  const job = line.then(() => Promise.race([
    (engine || whisper)(samples),
    new Promise((_, no) => setTimeout(() => no(fail(504, "Transcribing took too long. Try a shorter recording.")), TIMEOUT_MS).unref()),
  ]));
  line = job.catch(() => {});
  const raw = String(await job || "");
  const text = scrub(raw.replace(/\r/g, "").replace(/\s+/g, " ").trim()).slice(0, MAX_TEXT);
  if (NOISE.test(text) || text.replace(/\W/g, "").length < 4) return { text: "", seconds, readable: false };
  return { text, seconds: Math.round(seconds * 10) / 10, readable: true };
}

module.exports = { transcribe, available, setEngine: fn => { engine = fn; }, MAX_BYTES, MAX_SECONDS, RATE };
