"""Train a local supplemental review signal from a JSON array of {text, label} rows.

Python 3.12 and scikit-learn 1.10 for training. Inference uses the standard
library only. A positive is a veto. A negative always defers to the encoder.
"""
import argparse
import json
import math
import os
from pathlib import Path
import re

FORMAT = "binary-tfidf-unigram-bigram-v1"
# A conservative decision margin, not a calibrated probability of harm.
REVIEW_MARGIN = math.log(999)


def load_head(path):
    data = json.loads(path.read_text(encoding="utf8"))
    vocab = data["vocab"]
    bias = data["bias"]

    def finite(value):
        return type(value) in (float, int) and math.isfinite(value)

    if (data["format"] != FORMAT or not finite(bias) or not isinstance(vocab, dict)
            or not vocab or len(vocab) > 40000):
        raise ValueError("Invalid document classifier")
    for pair in vocab.values():
        if (not isinstance(pair, list) or len(pair) != 2 or not all(map(finite, pair))
                or pair[0] < 1):
            raise ValueError("Invalid classifier coefficients")

    def review(text):
        # Match TfidfVectorizer's default lowercase tokenizer, binary term
        # counts and L2 normalization. Unknown terms have zero weight.
        words = re.findall(r"\b\w\w+\b", text.lower())
        terms = set(words)
        terms.update(a + " " + b for a, b in zip(words, words[1:]))
        pairs = [vocab[t] for t in terms if t in vocab]
        norm = math.sqrt(math.fsum(idf * idf for idf, _ in pairs)) or 1
        margin = bias + math.fsum(idf * weight for idf, weight in pairs) / norm
        if not math.isfinite(margin):
            raise ValueError("Non-finite document score")
        return margin > REVIEW_MARGIN

    return review


def fit(rows, output):
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.linear_model import LogisticRegression

    for row in rows:
        if (type(row["label"]) is not int or row["label"] not in (0, 1)
                or not isinstance(row["text"], str) or not row["text"].strip()):
            raise ValueError("Expected nonempty text and a binary label")
    vectorizer = TfidfVectorizer(ngram_range=(1, 2), max_features=40000, min_df=8, binary=True)
    features = vectorizer.fit_transform(row["text"] for row in rows)
    classifier = LogisticRegression(alpha=0.2, max_iter=500)
    classifier.fit(features, [row["label"] for row in rows])
    if classifier.n_iter_.max() >= classifier.max_iter:
        raise ValueError("Classifier did not converge")
    vocab = {term: [float(vectorizer.idf_[i]), float(classifier.coef_[0, i])]
             for term, i in vectorizer.vocabulary_.items()}
    data = dict(format=FORMAT, bias=float(classifier.intercept_[0]), vocab=vocab)
    encoded = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    # A vocabulary can contain fragments of training data. Keep it private.
    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf8") as f:
        f.write(encoded + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rows", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    fit(json.loads(args.rows.read_text(encoding="utf8")), args.output)
