"use client";
// A drafted knowledge-base record: the checks, the verification gate summary, the source ticket and
// the draft (editable on the import page, read-only for the administrator's approval).
import { CaseSheet } from "@/lib/engine";

export const LABELS = { ...Object.fromEntries(Object.entries(CaseSheet.fields).map(([k, v]) => [k, v[0]])), status: "Status", notes: "Conversation / notes" };
export const STATES = { ready: "Ready", review: "Needs attention", blocked: "Blocked" };
export const DRAFT_FIELDS = ["subject", "symptoms", "cause", "fix", "cat", "module", "id", "kba", "url"];

function GatePanel({ g, categories }) {
  if (!g) return null;
  const verdicts = { pass: "passed", revise: "revised", reject: "rejected" };
  const changes = Object.entries(g.changes || {});
  return (
    <div className="gate">
      <h4>Verification gate · {g.status === "verified" ? "Qwen " + verdicts[g.verdict] : g.status === "unverified" ? "Qwen could not verify" : "not run for this draft"}</h4>
      {changes.length > 0 && <><b>Changes made by Qwen</b><ul>{changes.map(([k, { from, to }]) => (
        <li key={k}>{LABELS[k]}: <del>{k === "cat" ? categories[from] || from : from}</del> → <ins>{k === "cat" ? categories[to] || to : to}</ins></li>))}</ul></>}
      {g.notes?.length > 0 && <><b>Notes</b><ul>{g.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></>}
      {g.similar?.length > 0 && <><b>Closest existing cases</b><ul>{g.similar.map(s => <li key={s.id}>{s.id} · {s.subject}{s.similarity != null ? " · similarity " + s.similarity : " · keyword match"}</li>)}</ul></>}
    </div>
  );
}

// What Magic import checked besides Gate 1 and Gate 4: how the input was read, the SuccessFactors terms found,
// Gate 2's routing and Gate 3's verdict, and any field that fell back to the quoted original.
function MagicPanel({ m }) {
  if (!m) return null;
  const g2 = m.gates?.gate2;
  return (
    <div className="gate">
      <h4>Magic import · read as {m.via}</h4>
      <ul>
        {m.terms?.length > 0 && <li>SuccessFactors check passed: {m.terms.join(", ")}</li>}
        {g2 && <li>Gate 2: would route tickets like this to {g2.queue} as {g2.area || "a new area"} ({g2.share}% area match), priority {g2.priority}</li>}
        {m.gates?.gate3 && <li>Gate 3: a ticket worded like these symptoms {m.gates.gate3}</li>}
        {(m.notes || []).map((n, i) => <li key={i}>{n}</li>)}
      </ul>
    </div>
  );
}

export function RecordDetail({ r, categories, draft, onEdit, readOnly, extra }) {
  const magic = r.kind === "magic";
  const isDoc = r.kind === "document" || magic;
  const sourceLabel = k => (isDoc ? (magic ? { notes: "Source text", fix: "Quote the resolution was written from", cause: "Quote the cause was written from" } : { notes: "Document section", fix: "Resolution quoted from the document", cause: "Root cause quoted from the document" })[k] : null) || LABELS[k];
  const order = isDoc ? ["fix", "cause", "module", "notes"] : Object.keys(r.source);
  const source = (r.file ? "From " + r.file + "\n\n" : "") + order.filter(k => r.source[k]).map(k => sourceLabel(k) + "\n" + r.source[k]).join("\n\n");
  const values = draft || r.draft;
  const locked = readOnly || r.label === "unsafe";
  return (
    <section>
      <div className={"checks " + r.state}>{[STATES[r.state] + " · Gate 1 classified this ticket as " + r.label, ...r.errors, ...r.flags].join("\n")}</div>
      <GatePanel g={r.gate} categories={categories} />
      <MagicPanel m={r.magic} />
      <div className="compare">
        <div><h3>{magic ? "Source" : isDoc ? "Source document" : "Source ticket"}</h3><div className="source">{source}</div></div>
        <div className="draft"><h3>Knowledge base draft</h3>
          <p className="lbl">{!r.model ? "Skipped local drafting for safety." : magic ? `Rewritten by Qwen from the source and verified with ${r.model} · Check the wording against the quote before approving.` : isDoc ? `Extracted from the document and verified with ${r.model} · The resolution is quoted from the source.` : `Drafted and verified with ${r.model} · Verify the fix before approving.`}</p>
          {DRAFT_FIELDS.map(k => {
            const props = { id: "edit-" + k, value: values[k] ?? "", disabled: locked, onChange: e => onEdit?.(k, e.target.value) };
            return (
              <label key={k}>{LABELS[k]}
                {k === "cat" ? (
                  <select {...props}>
                    {Object.entries(categories).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                    {values.cat && !Object.hasOwn(categories, values.cat) && <option value={values.cat}>{values.cat}{/^\d+$/.test(values.cat) ? " (check category)" : " (new issue area)"}</option>}
                  </select>
                ) : ["fix", "symptoms", "cause"].includes(k) ? <textarea {...props} /> : <input {...props} />}
              </label>
            );
          })}
          {extra}
        </div>
      </div>
    </section>
  );
}
