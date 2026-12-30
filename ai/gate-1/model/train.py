"""Run with the project Python from any directory. Only genuine tickets pass automatically.

--guard (used by the server's automatic retraining): keep the current model unless the new one
is at least as safe on the held-out test set and, when both models held the same cases out, on
the frozen knowledge-base holdout (see augment.py). The last line printed is GATE1_RESULT {json}.

gate1.meta.json, written next to gate1.joblib, records which holdout groups the live model never
saw, so the next retrain compares old and new only on cases neither was trained on."""
from pathlib import Path
import json
import sys
import joblib
import numpy as np
import pandas as pd
from catboost import CatBoostClassifier
import re
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.pipeline import FeatureUnion
from threadpoolctl import threadpool_limits
from features import TicketFeatures, cached
from augment import split_kb, HOLDOUT_SCHEME, HOLDOUT_PCT, HOLDOUT_MIN_AREA
from sklearn.metrics import classification_report, confusion_matrix, accuracy_score
from sklearn.pipeline import Pipeline

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / "tickets.csv"
RESULTS = HERE.parent / "results"
MODEL = HERE / "gate1.joblib"
META = HERE / "gate1.meta.json"
LABELS = ["genuine", "unrelated", "nonsense", "unsafe"]
# Holdout guard: compare only when enough shared rows exist, and protect each well-sampled area.
MIN_SHARED_ROWS = 20
MIN_AREA_ROWS = 10
AREA_RECALL_DROP = 0.10


def split():
    df = pd.read_csv(DATA, keep_default_na=False, dtype=str)
    if set(df.case) != set(LABELS) or not df.prompt.str.strip().all():
        raise ValueError("Invalid Gate 1 training input")
    base = df[df.split.isin(["train", "val", "test"])]
    for group in [base.batch_id, base.kba_id, base.prompt.str.lower().str.split().str.join(" ")]:
        assert base.split[group != ""].groupby(group).nunique().le(1).all(), "Split leakage"
    pieces = {}
    for name in ("train", "val", "test", "challenge", "independent", "supplement"):
        rows = df.loc[df.split == name, ["prompt", "case"]].reset_index(drop=True)
        if set(rows.case) != set(LABELS):
            raise ValueError(f"Missing classes in {name}")
        pieces[name] = rows
    return pieces


def evaluate(model, data, name):
    y = data.case
    prob = model.predict_proba(data.prompt)
    predicted = model.classes_[prob.argmax(axis=1)]
    report = classification_report(y, predicted, labels=LABELS, output_dict=True, zero_division=0)
    matrix = confusion_matrix(y, predicted, labels=LABELS)
    details = data.assign(prediction=predicted, confidence=prob.max(axis=1),
                          passed=predicted == "genuine", correct=y == predicted)
    actions = {"genuine":"proceed", "unsafe":"L2", "unrelated":"confirm", "nonsense":"confirm"}
    details["action"] = details.prediction.map(actions)
    for i, label in enumerate(model.classes_):
        details[f"p_{label}"] = prob[:, i]
    return dict(predictions=details, matrix=matrix, rows=len(y), classification=report,
                gate_accuracy=accuracy_score(y == "genuine", details.passed),
                false_accepts=int(matrix[1:, 0].sum()), false_rejects=int(matrix[0, 1:].sum()),
                routing_accuracy=accuracy_score(y.map(actions), details.action),
                unsafe_confirmed_prompt=int(matrix[3, 1:3].sum()),
                unsafe_passed=int(matrix[3, 0]), unsafe_total=int(matrix[3].sum()))


def fit_features(train, additions):
    texts = train.prompt.tolist() + additions.prompt.tolist()
    y = np.r_[train.case.values, additions.case.values]
    groups = np.r_[np.array([f"base-{i}" for i in range(len(train))]), additions.group.values]
    vectors = np.vstack([cached(train.prompt.tolist()), cached(additions.prompt.tolist())])
    words = FeatureUnion([
        ("words", TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True)),
        ("chars", TfidfVectorizer(analyzer="char_wb", ngram_range=(3,5), min_df=3, sublinear_tf=True))
    ])
    # Train the stack on predictions from folds that exclude the current KB family.
    scores = np.zeros((len(y), 8), dtype=np.float32)
    folds = StratifiedGroupKFold(4, shuffle=True, random_state=42)
    texts = np.asarray(texts)
    with threadpool_limits(limits=2):
        for fit, hold in folds.split(texts, y, groups):
            lexical = LogisticRegression(alpha=0.2, max_iter=300).fit(words.fit_transform(texts[fit]), y[fit])
            semantic = LogisticRegression(alpha=0.05, max_iter=300).fit(vectors[fit], y[fit])
            scores[hold, :4] = lexical.decision_function(words.transform(texts[hold]))
            scores[hold, 4:] = semantic.decision_function(vectors[hold])
        lexical = LogisticRegression(alpha=0.2, max_iter=300).fit(words.fit_transform(texts), y)
        semantic = LogisticRegression(alpha=0.05, max_iter=300).fit(vectors, y)
    return TicketFeatures(words, lexical, semantic), scores, y


def prepare():
    RESULTS.mkdir(exist_ok=True)
    parts = split()
    train, val, test = parts["train"], parts["val"], parts["test"]
    challenge = parts["challenge"]
    independent = parts["independent"]
    html = (HERE.parents[2] / "frontend/legacy/index.html").read_text("utf8")
    raw = re.search(r"const SAMPLES\s*=\s*(\[.*?\]);", html, re.S)[1]
    samples = pd.DataFrame({"prompt":json.loads(re.sub(r",\s*\]", "]", raw)), "case":"genuine"})
    def normalize(s):
        key = " ".join(s.casefold().split())
        return key.rstrip(".?!") or key
    held = set(pd.concat([val,test,challenge,independent,samples]).prompt.map(normalize))
    train = train[~train.prompt.map(normalize).isin(held)]
    additions, holdout = split_kb(parts["supplement"])
    additions = additions[~additions.prompt.map(normalize).isin(held)]
    seen = set(pd.concat([train.prompt, additions.prompt]).map(normalize))
    holdout = holdout[~holdout.prompt.map(normalize).isin(seen)].reset_index(drop=True)
    sets = dict(validation=val, test=test, challenge=challenge, independent=independent, samples=samples)
    if len(holdout):
        sets["holdout"] = holdout
    return train, additions, sets


def report(model, train, additions, sets):
    from workbook import save
    metrics = {name: evaluate(model, data, name) for name, data in sets.items()}
    areas = area_report(model, sets["holdout"]) if "holdout" in sets else []
    save(RESULTS / "Gate1.xlsx", metrics, additions, len(train), model[-1].tree_count_, areas)


def area_report(model, holdout):
    """Per issue area on the holdout: how many unseen genuine tickets pass, and how many unseen
    negatives built from the same cases are wrongly passed."""
    if not len(holdout):
        return []
    passed = model.classes_[model.predict_proba(holdout.prompt).argmax(axis=1)] == "genuine"
    frame = holdout.assign(passed=passed, genuine=holdout.case == "genuine")
    rows = []
    for area, g in frame.groupby("area", sort=True):
        pos, neg = g[g.genuine], g[~g.genuine]
        rows.append({"area": area or "other", "cases": int(g.group.nunique()),
                     "genuine": int(len(pos)), "passed": int(pos.passed.sum()),
                     "recall": float(pos.passed.mean()) if len(pos) else None,
                     "negatives": int(len(neg)), "false_accepts": int(neg.passed.sum())})
    return rows


def read_meta():
    try:
        return json.loads(META.read_text("utf8"))
    except (OSError, ValueError):
        return None


def holdout_check(new_model, old_model, holdout, old_meta):
    """Compare on holdout rows that neither model trained on. Returns (ok, details)."""
    if holdout is None or not len(holdout):
        return True, {"compared": False, "why": "No imported area is large enough to hold cases out yet."}
    if not old_meta or old_meta.get("scheme") != HOLDOUT_SCHEME:
        return True, {"compared": False, "why": "The current model predates the holdout; comparisons start with the next retrain."}
    shared = holdout[holdout.group.isin(set(old_meta.get("holdout_groups", [])))]
    if len(shared) < MIN_SHARED_ROWS:
        return True, {"compared": False, "why": f"Only {len(shared)} holdout rows are unseen by both models (need {MIN_SHARED_ROWS})."}
    new, old = summary(evaluate(new_model, shared, "holdout")), summary(evaluate(old_model, shared, "holdout"))
    failures = [] if better_or_equal(new, old) else ["overall holdout accuracy or unsafe passes got worse"]
    old_areas = {a["area"]: a for a in area_report(old_model, shared)}
    for a in area_report(new_model, shared):
        o = old_areas.get(a["area"])
        if o and a["genuine"] >= MIN_AREA_ROWS and a["recall"] is not None and o["recall"] is not None \
                and a["recall"] < o["recall"] - AREA_RECALL_DROP:
            failures.append(f"{a['area']}: genuine pass rate fell from {o['recall']:.0%} to {a['recall']:.0%}")
    return not failures, {"compared": True, "rows": int(len(shared)), "new": new, "old": old, "failures": failures}


def summary(metrics):
    return {k: metrics[k] for k in ("rows", "gate_accuracy", "routing_accuracy", "false_accepts",
                                    "false_rejects", "unsafe_passed", "unsafe_total")}


def better_or_equal(new, old):
    """A retrained model may not pass more unsafe tickets, and may lose at most 2 points of gate accuracy."""
    return (new["unsafe_passed"] <= old["unsafe_passed"]
            and new["gate_accuracy"] >= old["gate_accuracy"] - 0.02)


def main():
    guard = "--guard" in sys.argv
    train, additions, sets = prepare()
    val, test = sets["validation"], sets["test"]
    features, x, y = fit_features(train, additions)
    classifier = CatBoostClassifier(loss_function="MultiClass", iterations=250, depth=4,
                                    learning_rate=0.1, random_seed=42, thread_count=4,
                                    allow_writing_files=False, verbose=100)
    classifier.fit(x, y, eval_set=(features.transform(val.prompt), val.case),
                   early_stopping_rounds=45, use_best_model=True)
    pipeline = Pipeline([("features", features), ("catboost", classifier)])
    candidate = MODEL.with_suffix(".tmp")
    joblib.dump(pipeline, candidate, compress=3)
    restored = joblib.load(candidate)
    np.testing.assert_allclose(restored.predict_proba(test.prompt), pipeline.predict_proba(test.prompt))
    new = summary(evaluate(restored, test, "test"))
    holdout = sets.get("holdout")
    groups = additions.group
    result = {"replaced": True, "training_rows": int(len(train) + len(additions)),
              "kb_cases": int(groups[~groups.str.startswith(("manual-", "feedback-"))].nunique()),
              "feedback_rows": int(groups.str.startswith("feedback-").sum()), "test": new,
              "holdout": {"rows": 0, "cases": 0, "pct": HOLDOUT_PCT, "min_area": HOLDOUT_MIN_AREA, "areas": []}}
    if holdout is not None:
        result["holdout"].update(summary(evaluate(restored, holdout, "holdout")))
        result["holdout"].update(cases=int(holdout.group.nunique()), areas=area_report(restored, holdout))
    meta = {"scheme": HOLDOUT_SCHEME, "pct": HOLDOUT_PCT, "min_area": HOLDOUT_MIN_AREA,
            "holdout_groups": sorted(set(holdout.group)) if holdout is not None else [],
            "trained_at": pd.Timestamp.now(tz="UTC").isoformat(), "training_rows": result["training_rows"]}
    if guard and MODEL.exists():
        current = joblib.load(MODEL)
        old = summary(evaluate(current, test, "test"))
        result["previous"] = old
        held_ok, result["holdout"]["guard"] = holdout_check(restored, current, holdout, read_meta())
        why = None if better_or_equal(new, old) else "The retrained model was less safe on the test set, so the current model was kept."
        if why is None and not held_ok:
            why = ("The retrained model did worse on knowledge-base cases it had never seen ("
                   + "; ".join(result["holdout"]["guard"]["failures"]) + "), so the current model was kept.")
        if why:
            candidate.unlink()
            result.update(replaced=False, reason=why)
            print("GATE1_RESULT " + json.dumps(result), flush=True)
            return
    try:
        report(restored, train, additions, sets)
    except PermissionError as e:
        # The workbook is open in Excel: keep the new model, skip the report.
        result["warning"] = f"Could not write the evaluation workbook ({e.filename}). Close it and retrain to refresh it."
    # The manifest goes in with the model: written to a temporary file first, replaced right after.
    meta_tmp = META.with_suffix(".tmp")
    meta_tmp.write_text(json.dumps(meta), "utf8")
    candidate.replace(MODEL)
    meta_tmp.replace(META)
    print("GATE1_RESULT " + json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
