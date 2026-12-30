// Shared by the spreadsheet preview and the import endpoint.
(function (root) {
  const fields = {
    symptoms: ["Symptoms", "Description", "Issue description", "Ticket description", "Problem", "Issue", "Question", "Incident description", "Symptom", "Details"],
    fix: ["Resolution", "Resolution / Guidance", "Fix", "Solution", "Answer", "Resolution notes", "Close notes", "Workaround", "Guidance", "Resolution steps"],
    subject: ["Subject", "Title", "Summary", "Short description", "Ticket subject", "Issue title"],
    id: ["Case ID", "Ticket ID", "ID", "Number", "Incident ID", "Ticket number", "Case number", "Incident number"],
    cat: ["Issue area", "Category", "Category code", "Area", "Cat"],
    cause: ["Root cause", "Root Cause / Explanation", "Cause", "Explanation", "RCA"],
    module: ["Module", "SAP module", "Component"],
    kba: ["SAP KBA ID", "KBA", "KBA ID", "SAP KBA", "Article ID"],
    url: ["Source URL", "URL", "Link", "Source link", "KBA URL"],
  };
  const maxRows = 1000;
  const maxBytes = 5 * 1024 * 1024;
  const limits = { subject: 500, symptoms: 2000, fix: 3000, cause: 2000, id: 80, cat: 160, module: 160, kba: 80, url: 1000 };
  const key = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

  function suggest(headers) {
    const names = headers.map(key);
    const mapping = {};
    for (const [field, aliases] of Object.entries(fields)) {
      mapping[field] = aliases.map(alias => names.indexOf(key(alias))).find(i => i >= 0) ?? -1;
    }
    return mapping;
  }

  function normalize(row, categories) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Expected one case per row.");
    const c = {};
    for (const [field, max] of Object.entries(limits)) {
      const value = row[field] ?? "";
      const label = fields[field][0];
      if (typeof value !== "string" || value.includes("\0")) throw new Error(label + " must be text.");
      c[field] = value.trim();
      if (c[field].length > max) throw new Error(label + " exceeds " + max + " characters.");
    }
    if (!c.subject && !c.symptoms) throw new Error("Provide a subject or symptoms.");
    if (!c.fix) throw new Error("Resolution is required.");
    if (c.id && !/^[\p{L}\p{N}][\p{L}\p{N} ._/#-]*$/u.test(c.id)) throw new Error("Use letters, digits, spaces or . _ / # - in the case ID.");
    if (c.url) {
      let url;
      try { url = new URL(c.url); } catch { /* checked below */ }
      if (!url || !/^https:\/\//i.test(c.url) || url.username || url.password) throw new Error("Source URL must be an HTTPS link.");
      c.url = url.href;
    }
    c.symptoms ||= c.subject;
    c.subject ||= c.symptoms.slice(0, 120);
    const area = c.cat || c.id.match(/^SF-(\d\d)-/i)?.[1] || "00";
    const code = area.padStart(2, "0");
    c.cat = code === "00" || Object.hasOwn(categories, code) ? code :
      Object.keys(categories).find(k => key(categories[k]) === key(area));
    if (!c.cat) throw new Error("Unknown issue area. Select an area for this sheet or unmap that column.");
    return c;
  }

  // New issue areas. A case starts a new area when its issue area is a name that matches no
  // existing area, or when it has no area and its ID carries an unknown SF-NN prefix. The SF-NN
  // prefix becomes the code when free, otherwise the next free code is used. A name comes from
  // the area value, else the last part of the module ("Employee Central / Position Management"
  // -> "Position Management"). Returns the extended categories and only the added areas.
  const validName = s => s.length >= 2 && s.length <= 60 && /^[\p{L}\p{N}][\p{L}\p{N} &/,()'.-]*$/u.test(s);
  const moduleName = m => String(m || "").split("/").map(s => s.trim()).filter(Boolean).pop() || "";
  function resolveAreas(rows, categories) {
    const all = { ...categories }, added = {};
    const byName = name => Object.keys(all).find(k => key(all[k]) === key(name));
    const free = () => String(Math.max(10, ...Object.keys(all).map(Number).filter(Number.isFinite)) + 1).padStart(2, "0");
    for (const row of rows || []) {
      if (!row || typeof row !== "object") continue;
      const cat = typeof row.cat === "string" ? row.cat.trim().replace(/\s+/g, " ") : "";
      const prefix = String(row.id || "").match(/^SF-(\d\d)-/i)?.[1];
      let name = "";
      if (cat && !/^\d+$/.test(cat)) name = cat;
      else if (!cat && prefix && !Object.hasOwn(all, prefix)) name = moduleName(row.module) || "Issue area " + prefix;
      if (!name || !validName(name) || byName(name)) continue;
      const code = prefix && !Object.hasOwn(all, prefix) ? prefix : free();
      all[code] = added[code] = name;
    }
    return { categories: all, added };
  }

  const api = { fields, normalize, suggest, resolveAreas, moduleName, maxRows, maxBytes };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CaseSheet = api;
})(globalThis);
