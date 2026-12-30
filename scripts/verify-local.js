// Run against the real app. No writes to the knowledge base or ticket history.
require("../backend/src/env");
const assert = require("node:assert/strict");
const { randomInt } = require("node:crypto");
const { askJson, mode, MAIN_MODEL } = require("../backend/src/llm");
const { generatePrompt } = require("../backend/src/prompts");
const { verify } = require("../backend/src/engine");
const base = "http://127.0.0.1:" + (process.env.PORT || 3000);
const ticket = "My manager can't see job details for a new joiner who starts next month";
const who = "Manager";

async function request(path, extra) {
  const r = await fetch(base + "/api/" + path, extra && {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket, who, ...extra }),
  });
  const result = await r.json();
  assert.ok(r.ok, result.error);
  return result;
}

async function main() {
  const health = await request("health");
  assert.equal(mode, "ollama");
  assert.equal(health.llm, mode);
  assert.equal(health.models.generate, MAIN_MODEL);
  const rw = await request("rewrite", {});
  const ret = await request("retrieve", { queries: [rw.sap_query, rw.hypothetical_symptom] });
  const cases = ret.context.map(hit => hit.case);
  const caseIds = cases.map(c => c.id);
  assert.ok(caseIds.includes("SF-01-001"));
  const a = await request("generate", { caseIds });
  const v = verify(a, cases);
  console.log({ model: MAIN_MODEL, ticket, rewrite: rw.sap_query, caseIds,
    diagnosis: a.diagnosis, steps: JSON.stringify(a.steps), grounded: v.groundedSteps });
  const running = await (await fetch("http://127.0.0.1:11434/api/ps")).json();
  const model = running.models.find(m => m.name === MAIN_MODEL);
  assert.ok(model, "Model is not loaded in Ollama");
  console.log({ digest: model.digest, gpuBytes: model.size_vram });
  // Vary only the resolution in a temporary copy and check for a fresh, unpredictable code.
  const original = cases.find(c => c.id === "SF-01-001");
  for (let i = 0; i < 2; i++) {
    const code = "INK-" + randomInt(100000, 1000000);
    const copy = { ...original, fix: "Ask the HR administrator to run report " + code + " for the new joiner." };
    const answer = await askJson(generatePrompt(ticket, who, [copy]), { ids: [copy.id] });
    console.log(code, answer.steps);
    assert.ok(answer.steps.some(s => s.text.includes(code) && s.cites.includes(copy.id)));
  }
  assert.ok(a.answerable && a.steps.length && v.groundedSteps === a.steps.length && !v.outside.length);
  assert.ok(a.steps.some(s => s.cites.includes(original.id)));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
