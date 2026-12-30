"""Shared sentence features for training and live Gate 1 inference."""
from functools import lru_cache
from pathlib import Path
import hashlib
import numpy as np
from sklearn.base import BaseEstimator, TransformerMixin
from sklearn.preprocessing import normalize

ROOT = Path(__file__).resolve().parents[3]
BGE = ROOT / ".cache/models/Xenova/bge-small-en-v1.5"
CACHE = ROOT / ".cache/gate1"


@lru_cache(maxsize=1)
def encoder():
    import onnxruntime as ort
    from tokenizers import Tokenizer
    tok = Tokenizer.from_file(str(BGE / "tokenizer.json"))
    tok.enable_truncation(max_length=512)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 4
    session = ort.InferenceSession(str(BGE / "onnx/model_quantized.onnx"),
                                   opts, providers=["CPUExecutionProvider"])
    return tok, session


def sentences(texts):
    """Encode one at a time so quantization is independent of other tickets."""
    tok, session = encoder()
    vectors = []
    for text in texts:
        ids = np.array([tok.encode(text).ids], dtype=np.int64)
        inputs = dict(input_ids=ids, attention_mask=np.ones_like(ids),
                      token_type_ids=np.zeros_like(ids))
        vectors.append(session.run(None, inputs)[0][0, 0].copy())
    return normalize(np.array(vectors))


def cached(texts):
    """Cache offline datasets only. Never cache live tickets."""
    CACHE.mkdir(exist_ok=True, parents=True)
    digest = hashlib.sha256(b"bge-small-en-v1.5-cls-q8-v1")
    for p in [BGE / "tokenizer.json", BGE / "onnx/model_quantized.onnx"]:
        digest.update(p.read_bytes())
    outputs = []
    for i in range(0, len(texts), 500):
        chunk = texts[i:i+500]
        key = digest.copy()
        key.update(repr(chunk).encode())
        path = CACHE / (key.hexdigest() + ".npy")
        if not path.exists():
            np.save(path, sentences(chunk))
        outputs.append(np.load(path))
    return np.vstack(outputs)


class TicketFeatures(TransformerMixin, BaseEstimator):
    """Apply fitted lexical and semantic classifiers to build CatBoost inputs."""
    def __init__(self, vectorizer, lexical, semantic):
        self.vectorizer = vectorizer
        self.lexical = lexical
        self.semantic = semantic

    def transform(self, X):
        texts = list(X)
        vectors = cached(texts) if len(texts) >= 100 else sentences(texts)
        return np.column_stack([self.lexical.decision_function(self.vectorizer.transform(texts)),
                                self.semantic.decision_function(vectors)]).astype(np.float32)
