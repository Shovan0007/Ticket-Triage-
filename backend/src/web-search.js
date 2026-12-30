// Web fallback through a self-hosted SearXNG (free, open source, no API key). Used only when the
// knowledge base has no answer. Every query is scoped to SAP SuccessFactors, official SAP sources
// are searched first and ranked highest, and results that are not about SAP are dropped.
const BASE = (process.env.SEARXNG_URL || "http://127.0.0.1:8888").replace(/\/+$/, "");
const enabled = () => process.env.WEB_SEARCH !== "0";

// Official SAP documentation and support (tier 1), SAP's own community (tier 2), anything else (tier 3).
const OFFICIAL = ["help.sap.com", "userapps.support.sap.com", "launchpad.support.sap.com", "me.sap.com",
  "support.sap.com", "learning.sap.com", "api.sap.com", "developers.sap.com", "www.sap.com", "sap.com"];
const COMMUNITY = ["community.sap.com", "blogs.sap.com", "answers.sap.com", "github.com/sap"];
// Never used as evidence: generic Q&A farms, video and social sites, paywalled or download sites.
const BLOCKED = /(^|\.)(pinterest|facebook|instagram|tiktok|twitter|x|youtube|reddit|quora|scribd|coursehero|slideshare|chegg)\.com$/i;

function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } }
const within = (host, domain) => host === domain || host.endsWith("." + domain);
function tierOf(url) {
  const host = hostOf(url), path = (() => { try { return new URL(url).pathname; } catch { return ""; } })();
  // Community first: its hosts are also under sap.com.
  if (COMMUNITY.some(d => d.includes("/") ? (host === "github.com" && /^\/sap(\/|$)/i.test(path)) : within(host, d))) return "community";
  if (OFFICIAL.some(d => within(host, d))) return "official";
  return "web";
}
// SAP grounding: non-SAP sites only count when the result itself is about SAP SuccessFactors.
const SAP_TERMS = /\b(successfactors|sap\s*sf|sap hcm|employee central|sap\b)/i;
const SF_TERMS = /\b(successfactors|employee central|sap sf\b)/i;
function sapGrounded(r, tier) {
  if (tier === "official" || tier === "community") return SAP_TERMS.test(`${r.title} ${r.content} ${r.url}`);
  return SF_TERMS.test(`${r.title} ${r.content}`);
}

function sapQuery(text) {
  const q = String(text || "").replace(/\s+/g, " ").replace(/["<>]/g, " ").trim().slice(0, 220);
  return /successfactors/i.test(q) ? q : `SAP SuccessFactors ${q}`;
}

// Conversational phrasing can leave all four site searches empty.
function searchTerms(text) {
  return [...new Set(words(text).filter(w => !/^(sap|successfactors|please|help|could|would|need|want|trying|additional|details|requester|affected|happens|which|area|ticket|issue|problem)$/.test(w)))]
    .slice(0, 12);
}

async function searx(q, timeout = 9000) {
  const url = `${BASE}/search?format=json&language=en&safesearch=1&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout), headers: { "X-Real-IP": "127.0.0.1" } });
  if (res.status === 403) throw Object.assign(new Error("SearXNG refused JSON: enable the json format in config/searxng/settings.yml"), { code: "web_off" });
  if (res.status === 429) throw Object.assign(new Error("SearXNG rate limited the request"), { code: "rate_limited" });
  if (!res.ok) throw new Error("SearXNG HTTP " + res.status);
  const body = await res.json();
  // Engines that throttled or blocked SearXNG; the search carries on with the others.
  const limited = (Array.isArray(body.unresponsive_engines) ? body.unresponsive_engines : [])
    .filter(e => Array.isArray(e) && RATE_LIMITED.test(String(e[1]))).map(e => String(e[0]));
  return { results: Array.isArray(body.results) ? body.results : [], limited };
}
const RATE_LIMITED = /too many requests|rate.?limit|captcha|suspended|access denied|429/i;

// Plain text from HTML without a parser dependency.
function htmlText(html) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(html)
    .replace(/<(script|style|noscript|svg|nav|footer|header|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m)
    .replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

const STOP = new Set("the a an and or of to in on for is are was were be not no can cannot can't with when this that it its from by as at after before my our their his her they he she i we you how what why do does".split(" "));
const words = s => String(s || "").toLowerCase().match(/[a-z0-9]{3,}/g)?.filter(w => !STOP.has(w)) || [];

// SAP KBAs have fixed headings. Returns {symptom, cause, resolution}, or null for other pages.
// "Reproducing the Issue" and "Environment" are dropped so their steps are never taken for a fix.
const KBA_HEADS = ["Symptom", "Environment", "Reproducing the Issue", "Cause", "Resolution", "See Also", "Keywords", "Products", "Product", "Attachments"];
function kbaSections(text) {
  // The trailing newline is only looked at, not consumed, so an empty section (e.g. "Cause") still ends at the next heading.
  const re = new RegExp(`(?:^|\\n)[ \\t]*(${KBA_HEADS.join("|")})[ \\t]*(?=\\n|$)`, "g");
  const marks = [...text.matchAll(re)].map(m => ({ head: m[1], start: m.index, body: m.index + m[0].length }));
  const get = h => { const i = marks.findIndex(m => m.head === h); return i < 0 ? "" : text.slice(marks[i].body, marks[i + 1]?.start ?? text.length).trim(); };
  const out = { symptom: get("Symptom"), cause: get("Cause"), resolution: get("Resolution") };
  return out.symptom && out.resolution ? out : null;
}

// The part of a page most relevant to the query, at most `max` characters.
function bestWindow(text, query, max = 2600) {
  const kba = kbaSections(text);
  if (kba) return `Symptom: ${kba.symptom.slice(0, 700)}\nCause: ${kba.cause.slice(0, 500)}\nResolution: ${kba.resolution}`.slice(0, max);
  if (text.length <= max) return text;
  const q = new Set(words(query));
  const paras = text.split(/\n+/).filter(p => p.length > 40);
  let best = 0, bestScore = -1;
  for (let i = 0; i < paras.length; i++) {
    let chunk = "", score = 0;
    for (let j = i; j < paras.length && chunk.length < max; j++) chunk += paras[j] + "\n";
    for (const w of words(chunk)) if (q.has(w)) score++;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  let out = "";
  for (let j = best; j < paras.length && out.length < max; j++) out += paras[j] + "\n";
  return out.slice(0, max).trim();
}

// Only public https pages named by the search results; never IP literals or local hosts.
function fetchable(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const h = u.hostname;
    if (/^[\d.]+$/.test(h) || h.includes(":") || h === "localhost" || !h.includes(".") || /\.(local|internal|lan|home)$/i.test(h)) return false;
    // help.sap.com is a JavaScript app: its HTML has no article text, so the search snippet is used.
    return !within(h, "help.sap.com");
  } catch { return false; }
}

// Page text for the answer, plus the KBA's Resolution section when it has one (steps are checked against it).
async function pageText(url, query) {
  const none = { text: "", resolution: "", cause: "", kba: false };
  if (!fetchable(url)) return none;
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "User-Agent": "Mozilla/5.0 (ticket-triage-agent)", Accept: "text/html" } });
    if (!res.ok || !fetchable(res.url || url) || !/text\/html|text\/plain/i.test(res.headers.get("content-type") || "")) return none;
    const plain = htmlText((await res.text()).slice(0, 600_000));
    const kba = kbaSections(plain);
    // A preview with no Resolution can contain reproduction instructions.
    const preview = !kba && /(?:^|\n)Symptom\s*\n/i.test(plain) && /(?:^|\n)(Reproducing the Issue|Environment|Keywords)\s*\n/i.test(plain);
    return { text: preview ? "" : bestWindow(plain, query), resolution: kba?.resolution.slice(0, 2000) || "", cause: kba?.cause.slice(0, 1000) || "", kba: !!kba };
  } catch { return none; }
}

// Search official SAP sources first, then the wider web, all scoped to SAP SuccessFactors.
async function search(text, { max = 6, fetchPages = 3 } = {}) {
  if (!enabled()) throw Object.assign(new Error("Web search is turned off (WEB_SEARCH=0)."), { code: "web_off" });
  const q = sapQuery(text);
  const queries = [`${q} site:userapps.support.sap.com`, `${q} site:help.sap.com`, `${q} site:community.sap.com`, q];
  const settled = await Promise.allSettled(queries.map(x => searx(x)));
  const rateLimited = [...new Set(settled.flatMap(s => s.status === "fulfilled" ? s.value.limited : s.reason?.code === "rate_limited" ? ["SearXNG"] : []))];
  if (settled.every(s => s.status === "rejected")) {
    const e = settled[0].reason;
    if (rateLimited.length) return { query: q, queries, sources: [], rateLimited };
    throw Object.assign(new Error(e?.code === "web_off" ? e.message : `SearXNG is not reachable at ${BASE}. Start it with scripts/searxng.ps1.`), { code: "web_off" });
  }
  const seen = new Map();
  settled.forEach((s, qi) => {
    if (s.status !== "fulfilled") return;
    s.value.results.forEach((r, pos) => {
      const url = String(r.url || "");
      if (!/^https?:\/\//.test(url) || BLOCKED.test(hostOf(url))) return;
      const key = url.replace(/#.*$/, "").replace(/\/$/, "").replace(/^http:/, "https:");
      const tier = tierOf(url);
      const item = { title: String(r.title || "").trim(), url, content: String(r.content || "").trim() };
      if (!item.title || !sapGrounded(item, tier)) return;
      // Official first, then community, then web; within a tier, earlier results from earlier queries win.
      const score = { official: 300, community: 200, web: 100 }[tier] - pos * 2 - qi + 4 * Math.min(5, overlap(searchTerms(text).join(" "), item.title + " " + item.content));
      const prev = seen.get(key);
      if (!prev || prev.score < score) seen.set(key, { ...item, url: key, tier, domain: hostOf(url), score });
    });
  });
  const ranked = [...seen.values()].sort((a, b) => b.score - a.score).slice(0, max);
  let fetched = 0;
  await Promise.all(ranked.map(async (r, i) => {
    if (i < fetchPages + 2 && fetched < fetchPages && fetchable(r.url)) {
      fetched++;
      Object.assign(r, await pageText(r.url, q));
    }
  }));
  return {
    query: q, queries, rateLimited,
    sources: ranked.map((r, i) => ({ id: "W" + (i + 1), title: r.title.slice(0, 200), url: r.url, domain: r.domain, tier: r.tier,
      snippet: r.content.slice(0, 500), text: (r.text || "").slice(0, 2600), resolution: r.resolution || "", cause: r.cause || "", kba: !!r.kba })),
  };
}
function overlap(a, b) { const s = new Set(words(b)); return words(a).filter(w => s.has(w)).length; }

// Server-side grounding check: how much of a sentence is found in its source, averaging the share of
// its content words and the share of its word pairs (so reordered or recombined claims score low).
const tokens = s => String(s || "").toLowerCase().match(/[a-z0-9]+/g) || [];
function support(sentence, sources) {
  const w = [...new Set(words(sentence))];
  if (!w.length) return 0;
  const text = sources.map(s => `${s.title} ${s.snippet} ${s.text}`).join(" ");
  const pool = new Set(words(text));
  const pairs = t => { const out = new Set(); for (let i = 1; i < t.length; i++) out.add(t[i - 1] + " " + t[i]); return out; };
  const own = [...pairs(tokens(sentence))], all = pairs(tokens(text));
  const wordShare = w.filter(x => pool.has(x)).length / w.length;
  const pairShare = own.length ? own.filter(p => all.has(p)).length / own.length : wordShare;
  return (wordShare + pairShare) / 2;
}

async function health() {
  if (!enabled()) return { enabled: false, reachable: false };
  try { const r = await fetch(BASE + "/healthz", { signal: AbortSignal.timeout(1500) }); return { enabled: true, reachable: r.ok, url: BASE }; }
  catch { return { enabled: true, reachable: false, url: BASE }; }
}

module.exports = { search, searchTerms, support, health, tierOf, sapGrounded, sapQuery, htmlText, bestWindow, kbaSections, fetchable, BASE };
