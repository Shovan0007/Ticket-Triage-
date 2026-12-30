// Shared by the Node pipeline and browser benchmarks.
(function (root) {
  function createTriage({ search, tokens, QUEUE }) {
    function triage(idx, text) {
      const { top, all, queryTerms } = search(idx, text, 6);
      const best = top[0], second = top[1];
      // category vote over the top 10
      const vote = {};
      all.slice(0, 10).forEach((r, i) => { vote[r.case.cat] = (vote[r.case.cat] || 0) + r.score / (i + 1); });
      const cats = Object.entries(vote).sort((a, b) => b[1] - a[1]);
      const cat = cats.length ? cats[0][0] : best.case.cat;
      const catShare = cats.length ? cats[0][1] / cats.reduce((s, [, v]) => s + v, 0) : 0;

      // confidence: absolute strength of the best match, its lead over #2, and query coverage
      const strength = Math.min(1, best.score / 22);
      const lead = second ? Math.min(1, (best.score - second.score) / Math.max(best.score, 1) * 3) : 1;
      const covered = new Set(best.hits).size / Math.max(1, new Set(tokens(text)).size);
      const conf = Math.round(100 * Math.max(0, Math.min(1, 0.55 * strength + 0.2 * lead + 0.25 * Math.min(1, covered * 1.4))));
      const decision = !queryTerms.length || best.score < 4 || conf < 50 ? "escalate" : conf >= 62 ? "auto" : "review";

      // priority from impact/urgency language
      const t = (text || "").toLowerCase();
      let pri = "P3", why = "Single user, workaround or information request";
      if (/\b(all|every|entire|whole)\b.*\b(user|employee|manager|team|compan)|production down|outage|payroll|go-?live|cannot hire|can't hire|legal hold|compliance deadline|audit/.test(t)) { pri = "P1"; why = "Broad or business-critical impact"; }
      else if (/cannot|can't|cant|unable|blocked|fails?|failed|error|denied|stuck|not (working|able|moving|saving|load)/.test(t)) { pri = "P2"; why = "User is blocked from completing a task"; }
      else if (/how (do|to|can)|question|is it possible|why does|expected/.test(t)) { pri = "P4"; why = "How-to or behaviour question"; }

      const fix = best.case.fix.toLowerCase();
      const kind = /expected|by design|intended|no correction|no immediate correction/.test(fix) ? "Expected behaviour"
        : /enhancement|limitation|not supported|unsupported|no direct (fix|solution)|cannot be/.test(fix) ? "Product limitation"
        : /sap support|technical support|\bpartner\b|provisioning/.test(fix) ? "Needs SAP / partner"
        : /\bgrant|permission|\baccess\b/.test(fix) ? "Permission change"
        : /\b(import|correct|remove|delete|recreate|restore|purge)\b/.test(fix) ? "Data correction"
        : "Configuration change";

      return {
        category: cat, categoryName: idx.kb.categories[cat], categoryShare: Math.round(catShare * 100),
        // Areas added by imports have no dedicated team yet: route them to the area by name.
        queue: QUEUE[cat] || (idx.kb.categories[cat] ? idx.kb.categories[cat] + " (Service Desk)" : QUEUE["00"]),
        priority: pri, priorityWhy: why, resolutionType: kind,
        confidence: conf, decision, best, matches: top,
      };
    }

    return triage;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = createTriage;
  else root.createGate2Triage = createTriage;
})(typeof window !== "undefined" ? window : globalThis);
