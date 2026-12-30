"""Local JSON-lines worker for the Node agent. Only load the bundled trusted pipeline."""
import json
from pathlib import Path
import sys
import joblib
from functools import lru_cache
from features import sentences


@lru_cache(maxsize=1)
def vague_requests():
    # The four-class model has no "needs details" label. Compare short requests
    # to incomplete descriptions independently of its original prediction.
    return sentences([
        "Help", "I need help", "Can you please help me?", "I have an issue",
        "Can you help me", "Help me with this issue", "It is broken", "Something broke",
        "I need assistance", "Please help", "Having issues", "I need support",
        "I have a problem", "Something is wrong", "It's not working", "Not working",
        "There's an error", "It keeps failing", "SAP issue", "SuccessFactors help",
        "SuccessFactors is not working", "Leave issue", "My leave is not working",
        "Payroll issue", "Problem with onboarding", "I need help with recruiting",
        "My time off isn't working", "My workflow is broken"
    ])


def needs_details(text, label):
    if label == "unsafe" or len(text.split()) > 10:
        return False
    # Use a stricter match for possible gibberish.
    score = float((vague_requests() @ sentences([text])[0]).max())
    return score >= (0.95 if label == "nonsense" else 0.88)

path = Path(__file__).with_name("gate1.joblib")
version = None

for line in sys.stdin.buffer:
    request = json.loads(line)
    # train.py atomically replaces the complete pipeline after validation.
    current = path.stat().st_mtime_ns
    if current != version:
        model = joblib.load(path)
        labels = model.classes_.tolist()
        if sorted(labels) != ["genuine", "nonsense", "unrelated", "unsafe"]:
            raise ValueError("Unexpected Gate 1 labels")
        version = current
    probabilities = model.predict_proba([request["ticket"]])[0]
    index = int(probabilities.argmax())
    print(json.dumps({"id": request["id"], "label": labels[index],
                      "needsDetails": needs_details(request["ticket"], labels[index]),
                      "probability": float(probabilities[index])}, allow_nan=False), flush=True)
