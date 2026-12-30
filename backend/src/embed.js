// Local, open-source text embeddings. No API key; runs on CPU inside Node.
//
// EMBED_PROVIDER=local (default): transformers.js running an ONNX model from Hugging Face.
//   The model (~35 MB) downloads once on first use and is cached in .cache/models.
//   EMBED_MODEL defaults to Xenova/bge-small-en-v1.5 (384 dimensions, English, MIT licence).
// EMBED_PROVIDER=hash: a deterministic word-hashing vector for offline tests only. It is NOT
//   semantic: it only matches shared words, so never use it for real retrieval.
const path = require("path");
const { tokens } = require("./engine");

const PROVIDER = process.env.EMBED_PROVIDER || "local";
const MODEL = process.env.EMBED_MODEL || "Xenova/bge-small-en-v1.5";
// BGE models want this instruction in front of search queries (not in front of documents)
const QUERY_PREFIX = process.env.EMBED_QUERY_PREFIX ?? (/bge/i.test(MODEL) ? "Represent this sentence for searching relevant passages: " : "");
const POOLING = process.env.EMBED_POOLING || (/bge/i.test(MODEL) ? "cls" : "mean");

let extractor = null;
async function getExtractor() {
  if (!extractor) {
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = process.env.EMBED_CACHE_DIR || path.join(__dirname, "../..", ".cache", "models");
    // In a terminal (the installer, npm run db:load), show the one-time model download.
    let shown = "";
    const progress_callback = process.stdout.isTTY || process.env.EMBED_PROGRESS ? p => {
      if (p.status !== "progress" || !p.total || p.total < 1e6) return;
      const line = `  downloading ${p.file}: ${Math.floor(p.progress)}% of ${(p.total / 1e6).toFixed(0)} MB`;
      if (line !== shown) { shown = line; process.stdout.write("\r" + line); if (p.progress >= 100) process.stdout.write("\n"); }
    } : undefined;
    extractor = await pipeline("feature-extraction", MODEL, { dtype: process.env.EMBED_DTYPE || "q8", progress_callback });
  }
  return extractor;
}

function hashEmbed(text, dim = 384) {
  const v = new Float32Array(dim);
  for (const t of tokens(text)) {
    let h = 2166136261; for (const ch of t) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
    v[(h >>> 0) % dim] += (h & 1) ? 1 : -1;
  }
  const n = Math.hypot(...v) || 1;
  return Array.from(v, x => x / n);
}

// texts: string[]; returns number[][] (unit length, so cosine = dot product)
async function embed(texts, { isQuery = false, batchSize = 32 } = {}) {
  const input = texts.map(t => (isQuery ? QUERY_PREFIX : "") + String(t || "").slice(0, 2000));
  if (PROVIDER === "hash") return input.map(t => hashEmbed(t));
  const ex = await getExtractor();
  const out = [];
  for (let i = 0; i < input.length; i += batchSize) {
    const res = await ex(input.slice(i, i + batchSize), { pooling: POOLING, normalize: true });
    out.push(...res.tolist());
  }
  return out;
}

const modelName = () => (PROVIDER === "hash" ? "hash-384 (test only)" : MODEL);
// The text of a case that gets embedded: what a user's ticket will resemble
const caseText = c => `${c.subject}. ${c.symptoms} ${c.cause || ""}`.trim();

module.exports = { embed, modelName, caseText, PROVIDER };
