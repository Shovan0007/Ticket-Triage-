// Every browser request goes through here. A rate-limited response (HTTP 429) raises the site-wide
// notice ("You have been rate limited") and throws an ApiError with code "rate_limited", so the
// caller can carry on with its fallback instead of stopping.
export class ApiError extends Error {
  constructor(message, { status = 0, code = "", retryAfter = null } = {}) {
    super(message);
    Object.assign(this, { status, code, retryAfter });
  }
  get rateLimited() { return this.code === "rate_limited"; }
}

const EVENT = "ink:rate-limit";

// what: the step that was limited, e.g. "Query rewrite". next: what happens instead.
export function reportRateLimit(what, next = "", retryAfter = null) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { what, next, retryAfter, at: Date.now() } }));
}
export function onRateLimit(listener) {
  const handler = e => listener(e.detail);
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}

async function request(url, { method = "GET", body, headers = {}, what } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method, credentials: "same-origin",
      headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("Could not reach the server. Check that it is running.", { code: "network" });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retryAfter = Number(res.headers.get("Retry-After")) || data.retryAfter || null;
    const err = new ApiError(data.error || `Request failed (HTTP ${res.status})`,
      { status: res.status, code: data.code || (res.status === 429 ? "rate_limited" : ""), retryAfter });
    if (err.rateLimited) reportRateLimit(what || url, "", retryAfter);
    throw err;
  }
  return data;
}

export const get = (url, opts = {}) => request(url, opts);
export const post = (url, body = {}, opts = {}) => request(url, { ...opts, method: "POST", body });
export const patch = (url, body = {}, opts = {}) => request(url, { ...opts, method: "PATCH", body });
