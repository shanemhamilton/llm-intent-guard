"""Run with python3 -m unittest discover -s test from the repo root."""
import json
import tempfile
import unittest
from pathlib import Path

from bench.document_head import FORMAT, load_head


class DocumentHeadTest(unittest.TestCase):
    def load(self, vocab, bias=0, version=FORMAT):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "model.json"
            path.write_text(json.dumps(dict(format=version, bias=bias, vocab=vocab)))
            return load_head(path)

    def test_binary_term_frequency_and_l2_normalization(self):
        review = self.load({"first": [2, 8], "second": [2, 0]})
        self.assertTrue(review("First unknown"))
        self.assertFalse(review("first first first second"))
        self.assertFalse(review("unknown"))

    def test_unicode_and_adjacent_bigrams(self):
        review = self.load({"über alles": [1, 7]})
        self.assertTrue(review("ÜBER, alles"))
        self.assertFalse(review("über etwas alles"))

    def test_invalid_models_rejected_at_load(self):
        for pair in ([1], [1, True], [0, 1], [1, float("nan")], [1, float("inf")]):
            with self.assertRaises(ValueError):
                self.load({"term": pair})
        with self.assertRaises(ValueError):
            self.load({"term": [1, 1]}, version="unsupported")
        with self.assertRaises(ValueError):
            self.load({"term": [1, 1]}, bias=float("nan"))
