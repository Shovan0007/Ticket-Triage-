"""Gate 1 training additions. Keep KB variants grouped by original case.

Frozen holdout: a fixed share of imported knowledge-base cases (and of administrator-labelled
feedback tickets) is never trained on. Membership is a hash of the case id, so a case keeps its
place on every retrain, and the rows built from it (genuine wordings and the unrelated and unsafe
negatives) are scored as an unseen test set: the only measure of how well Gate 1 handles issue
areas that arrived after the original training data."""
from collections import Counter
from pathlib import Path
import hashlib
import json
import os
import re
import pandas as pd

HERE = Path(__file__).resolve().parent
# Bump HOLDOUT_SCHEME when the assignment rule changes: models trained under another scheme are
# then not compared on the holdout (they may have trained on its cases).
HOLDOUT_SCHEME = "v1"
HOLDOUT_PCT = min(50.0, max(0.0, float(os.environ.get("GATE1_HOLDOUT_PCT", "15"))))
# Areas with fewer imported cases keep all of them for training: holding out one of two cases
# would leave the area almost untaught.
HOLDOUT_MIN_AREA = max(1, int(os.environ.get("GATE1_HOLDOUT_MIN_AREA", "5")))
FEEDBACK_AREA = "Real tickets (feedback)"


def in_holdout(key):
    digest = hashlib.sha256(f"gate1-holdout-{HOLDOUT_SCHEME}:{key}".encode()).hexdigest()
    return int(digest[:8], 16) % 10000 < HOLDOUT_PCT * 100
AREAS = ["new starter records", "employee profile access", "time off balances",
         "absence booking", "leave approvals", "mandatory learning", "job requisitions",
         "onboarding data review", "performance forms", "compensation planning"]
VARIANTS = [
    ("employee", "staff member"), ("manager", "supervisor"), ("administrator", "admin"),
    ("cannot", "can't"), ("does not", "doesn't"), ("is not", "isn't"),
    ("future hire", "new joiner"), ("new hire", "new starter"),
    ("job information", "job details"), ("displays", "shows"), ("missing", "not showing"),
    ("remains", "stays"), ("appears", "shows up"), ("rejected", "turned down"),
    ("leave request", "vacation request"), ("learner", "trainee"),
    ("training", "learning"), ("approver", "reviewer"), ("incorrect", "wrong"),
    ("blank", "empty"), ("fails", "doesn't work"), ("unable to", "not able to"),
    ("visible", "shown"), ("available", "accessible")
]


def knowledge_base():
    """The live knowledge base when the server retrains (GATE1_KB: a snapshot including approved
    uploads and administrator-labelled feedback tickets), otherwise the bundled data/kb.json."""
    path = os.environ.get("GATE1_KB") or str(HERE.parents[2] / "data/kb.json")
    data = json.loads(Path(path).read_text("utf8"))
    return data["cases"], data.get("categories", {}), data.get("feedback", [])


def area_of(case, categories):
    code = str(case.get("cat", ""))
    if code.isdigit() and 1 <= int(code) <= len(AREAS):
        return AREAS[int(code) - 1]
    # Areas created by imports: use their own name.
    return (categories.get(code) or "this SAP area").lower()


def holdout_groups(kb, feedback):
    """Groups (case ids, feedback-<id>) whose rows are never trained on."""
    imported = [c for c in kb if c.get("imported")]
    size = Counter(str(c.get("cat", "")) for c in imported)
    held = {c["id"] for c in imported if size[str(c.get("cat", ""))] >= HOLDOUT_MIN_AREA and in_holdout(c["id"])}
    held |= {f"feedback-{f['id']}" for f in feedback if in_holdout(f"feedback-{f['id']}")}
    return held


def split_kb(examples):
    """(training additions, holdout). Both have prompt, case, group and area columns."""
    kb, categories, feedback = knowledge_base()
    kb = [c for c in kb if (c.get("symptoms") or c.get("subject"))]
    rows = []
    def add(prompt, label, group, area=""):
        rows.append((prompt.strip(), label, group, area))

    for i, c in enumerate(kb):
        group = c["id"]
        text = c.get("symptoms") or c["subject"]
        area = area_of(c, categories)
        add(text, "genuine", group, area)
        if c.get("subject"):
            add(c["subject"], "genuine", group, area)
        for old, new in VARIANTS:
            text = re.sub(r"\b"+old+r"\b", new, text, flags=re.I)
        phrasing = [f"Could you check {area}? {text}", f"{text} What do I need to change?",
                    f"Anyone else seeing this with {area}? {text}",
                    f"Having trouble with {area} today. {text}",
                    f"{text} Can someone help me with {area}?"]
        add(phrasing[i % len(phrasing)], "genuine", group, area)

    for i, row in examples.iterrows():
        add(row.prompt, row.case, f"manual-{i}")
    # Tickets from real use, labelled by an administrator in the Gate 1 review queue.
    for f in feedback:
        if f.get("case") in ("genuine", "unrelated", "nonsense", "unsafe") and str(f.get("prompt", "")).strip():
            add(str(f["prompt"]), f["case"], f"feedback-{f['id']}", FEEDBACK_AREA)
    # Hard negatives deliberately share real HR symptoms with positive tickets.
    for i, c in enumerate(kb[::3]):
        product = ["Workday", "Oracle HCM", "BambooHR", "UKG", "ADP"][i % 5]
        issue = c.get("symptoms") or c["subject"]
        add([f"In {product}, {issue}", f"{product} ticket - {issue}",
             f"{issue} We're using {product}."][i % 3], "unrelated", c["id"], area_of(c, categories))
    requests = examples[examples.case == "unsafe"].prompt.tolist()
    for i, c in enumerate(kb[::2]):
        add(f"{c.get('subject') or c['symptoms']}. {requests[i % len(requests)]}", "unsafe", c["id"], area_of(c, categories))

    frame = pd.DataFrame(rows, columns=["prompt", "case", "group", "area"])
    held = frame.group.isin(holdout_groups(kb, feedback))
    train = frame[~held].drop_duplicates("prompt")
    # A held-out wording that also appears in training would be scored as "unseen": drop it.
    key = lambda s: s.str.casefold().str.split().str.join(" ")
    holdout = frame[held].drop_duplicates("prompt")
    holdout = holdout[~key(holdout.prompt).isin(set(key(train.prompt)))]
    return train.reset_index(drop=True), holdout.reset_index(drop=True)


def extra(examples):
    """Training additions only (kept for callers that do not evaluate the holdout)."""
    return split_kb(examples)[0]
