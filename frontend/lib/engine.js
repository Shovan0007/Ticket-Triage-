// The server's own triage engine and Gate 3 relevance check, bundled for the browser so the
// keyword preview, benchmarks, citation check and rate-limit fallback match the server exactly.
import TriageEngine from "../../backend/src/engine.js";
import gate3 from "../../ai/gate-3/index.js";
import CaseSheet from "../../backend/src/case-sheet.js";

export { TriageEngine, CaseSheet };
export const { selectCases, applyEvidence } = gate3;

export const safeUrl = u => (/^https:\/\//.test(u || "") ? u : "");
export const DEC = {
  auto: ["Auto-resolve", "st-auto", "Matched resolution ready for the requester."],
  review: ["Review", "st-review", "Draft ready; an L1 agent should confirm the case before sending."],
  escalate: ["Escalate to L2", "st-escalate", "No confident match in the knowledge base."],
  blocked: ["BLOCKED", "st-blocked", "Unsafe request: not processed."],
};
export const modelTitle = tag => (tag === "qwen2.5:1.5b" ? "Qwen 2.5 1.5B" : tag);
