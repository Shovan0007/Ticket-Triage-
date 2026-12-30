// Per-user rate limit for the expensive endpoints (local LLM, web search, drafting). A limited
// request gets HTTP 429 with code "rate_limited" and Retry-After; the website says so and carries
// on with its fallback (original ticket, keyword search, template reply). RATE_LIMIT_PER_MIN=0 turns it off.
const WINDOW = 60_000;
const hits = new Map();   // key -> request timestamps within the window

const limit = () => {
  const n = Number(process.env.RATE_LIMIT_PER_MIN ?? 60);
  return Number.isFinite(n) && n >= 0 ? n : 60;
};

// Returns null when allowed, otherwise the seconds until the next request is allowed.
function take(key, now = Date.now()) {
  const max = limit();
  if (!max) return null;
  const list = (hits.get(key) || []).filter(t => now - t < WINDOW);
  if (list.length >= max) {
    hits.set(key, list);
    return Math.max(1, Math.ceil((WINDOW - (now - list[0])) / 1000));
  }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] >= WINDOW) hits.delete(k);
  return null;
}

function error(retryAfter) {
  return Object.assign(new Error(`You have been rate limited: more than ${limit()} requests in a minute. Try again in ${retryAfter} s.`),
    { status: 429, code: "rate_limited", retryAfter });
}

const reset = () => hits.clear();

module.exports = { take, error, limit, reset };
