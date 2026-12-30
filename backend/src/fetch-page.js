// Fetches one web page (or PDF) for Magic import, and turns HTML into plain text.
//
// The server makes this request on behalf of a signed-in manager or administrator, so it must never become a
// way to reach the company network. Rules: http(s) on the standard ports only, no credentials in the address,
// and every address a name resolves to (and every redirect hop) must be a public one. The address is checked
// inside the connection's own DNS lookup, so a name cannot resolve to one thing for the check and another for
// the connection. Size, time and redirects are capped. Nothing is stored.
const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { maxBytes } = require("./case-sheet");

const fail = (status, message) => Object.assign(new Error(message), { status });
const TIMEOUT_MS = 12e3;
const MAX_REDIRECTS = 3;

// Addresses that are not on the public internet.
const blocked = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) blocked.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64]]) blocked.addSubnet(a, p, "ipv6");

function publicAddress(ip) {
  const v6 = net.isIPv6(ip);
  const mapped = v6 && /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);       // IPv4 written as IPv6
  if (mapped) return publicAddress(mapped[1]);
  if (v6 && /^64:ff9b::/i.test(ip)) return false;                       // NAT64: could reach a private address
  return net.isIP(ip) > 0 && !blocked.check(ip, v6 ? "ipv6" : "ipv4");
}

function checkUrl(raw, opts = {}) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw fail(400, "Enter a full web address, for example https://help.sap.com/…"); }
  if (!/^https?:$/.test(u.protocol)) throw fail(400, "Only http and https addresses can be read.");
  if (u.username || u.password) throw fail(400, "Remove the user name and password from the address.");
  if (u.port && u.port !== "80" && u.port !== "443" && !opts.allowPrivate) throw fail(400, "Only standard web ports (80 and 443) can be read.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw fail(400, "Enter a full web address.");
  return { url: u, host };
}

// One request. `opts.allowPrivate` exists for tests that talk to a local stand-in server; no route sets it.
function once(url, host, opts) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const lookup = (name, o, cb) => {
      if (typeof o === "function") { cb = o; o = {}; }
      dns.lookup(name, { all: true, verbatim: true }, (err, list) => {
        if (err) return cb(err);
        if (!list.length || (!opts.allowPrivate && list.some(a => !publicAddress(a.address)))) return cb(Object.assign(new Error("blocked"), { code: "EBLOCKED" }));
        if (o && o.all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
      });
    };
    const req = lib.request(url, {
      method: "GET", lookup, timeout: TIMEOUT_MS, agent: false,
      headers: { "User-Agent": "INK-ServiceDesk-KnowledgeImport/1.0", Accept: "text/html,text/plain,application/pdf;q=0.9", "Accept-Encoding": "identity" },
    }, res => resolve(res));
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", e => reject(e.code === "EBLOCKED" ? fail(400, "That address points to a private or internal network, so it cannot be read.")
      : e.code === "ETIMEDOUT" ? fail(504, "The page took too long to answer.")
      : fail(502, "The page could not be reached" + (e.code === "ENOTFOUND" ? " (unknown address)." : "."))));
    req.end();
  });
}

// Returns { url, type: "html" | "text" | "pdf", body: Buffer }.
async function fetchPage(raw, opts = {}) {
  let { url, host } = checkUrl(raw, opts);
  for (let hop = 0; ; hop++) {
    // A numeric address never reaches the DNS lookup above, so it is checked here.
    if (net.isIP(host) && !opts.allowPrivate && !publicAddress(host)) throw fail(400, "That address points to a private or internal network, so it cannot be read.");
    const res = await once(url, host, opts);
    const status = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
      res.resume();
      if (hop >= MAX_REDIRECTS) throw fail(502, "The page redirects too many times.");
      ({ url, host } = checkUrl(new URL(res.headers.location, url).href, opts));
      continue;
    }
    if (status !== 200) { res.resume(); throw fail(502, `The page answered with status ${status}.`); }
    const ctype = String(res.headers["content-type"] || "").toLowerCase();
    const type = /application\/pdf/.test(ctype) ? "pdf" : /text\/html|application\/xhtml/.test(ctype) ? "html" : /^text\/plain/.test(ctype) ? "text" : "";
    if (!type) { res.resume(); throw fail(415, "Only web pages, plain text and PDFs can be read from an address."); }
    if (Number(res.headers["content-length"]) > maxBytes) { res.resume(); throw fail(413, "The page is larger than 5 MB."); }
    const chunks = []; let size = 0;
    await new Promise((resolve, reject) => {
      res.on("data", c => { size += c.length; if (size > maxBytes) { res.destroy(); reject(fail(413, "The page is larger than 5 MB.")); } else chunks.push(c); });
      res.on("end", resolve);
      res.on("error", () => reject(fail(502, "The page stopped answering.")));
      res.setTimeout(TIMEOUT_MS, () => { res.destroy(); reject(fail(504, "The page took too long to answer.")); });
    });
    const charset = /charset=([\w-]+)/.exec(ctype)?.[1];
    return { url: url.href, type, body: Buffer.concat(chunks), charset };
  }
}

// ---- HTML to text (no browser here, so a tolerant tag stripper; scripts and layout furniture are dropped)
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', copy: "(c)", reg: "(R)", trade: "(TM)" };
const decode = s => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " "; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

function htmlToText(html) {
  let h = String(html || "").replace(/<!--[\s\S]*?-->/g, " ");
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h)?.[1] || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  h = h.replace(/<(script|style|noscript|template|svg|iframe|head|nav|footer|form|button|select|aside)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const main = /<(main|article)\b[^>]*>([\s\S]*)<\/\1\s*>/i.exec(h);       // the content, when the page marks it
  if (main && main[2].replace(/<[^>]*>/g, "").trim().length > 200) h = main[2];
  h = h.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h[1-6]|pre|blockquote|dt|dd|table|section|ul|ol)\s*>/gi, "\n")
    .replace(/<(li)\b[^>]*>/gi, "\n- ").replace(/<\/(td|th)\s*>/gi, " | ").replace(/<[^>]*>/g, " ");
  const text = decode(h).split(/\n/).map(l => l.replace(/[ \t\u00a0]+/g, " ").replace(/(?:\s\|)+\s*$/, "").trim()).filter(Boolean).join("\n");
  return { title, text };
}

module.exports = { fetchPage, htmlToText, publicAddress, checkUrl };
