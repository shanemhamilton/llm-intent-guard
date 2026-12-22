"""Offline JSONL worker for cached ProtectAI v2 and PIGuard classifiers."""
import argparse
import json
from pathlib import Path
import sys

import torch
from transformers import (
    DebertaV2Config, DebertaV2ForSequenceClassification, DebertaV2TokenizerFast,
)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("snapshot", type=Path)
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--scores", action="store_true")
mode.add_argument("--head", type=Path)
args = parser.parse_args()
scores = args.scores
snapshot = args.snapshot.resolve(strict=True)
review = None
if args.head:
    from document_head import load_head
    review = load_head(args.head)

torch.set_num_threads(min(4, torch.get_num_threads()))
torch.set_num_interop_threads(1)
# Use only local weights and built-in layers. Never execute model repository code.
settings = json.loads((snapshot / "config.json").read_text())
piguard = settings["model_type"] == "piguard"
if not piguard and settings["model_type"] != "deberta-v2":
    raise ValueError("Unsupported classifier architecture")
config = DebertaV2Config.from_dict(settings)
tokenizer = DebertaV2TokenizerFast.from_pretrained(snapshot, local_files_only=True)
model, info = DebertaV2ForSequenceClassification.from_pretrained(
    snapshot, config=config, local_files_only=True, use_safetensors=True,
    output_loading_info=True,
)
if any(info.values()):
    raise ValueError("Classifier weights do not match the model")
model.eval()

max_length = min(512, int(config.max_position_embeddings))
injection_id = config.label2id["injection" if piguard else "INJECTION"]


def windows_for(text):
    # Inference is one window at a time. Keep every token, but don't pad the
    # last window to 512 when the previous one was full.
    windows = tokenizer(text, max_length=max_length, stride=64, truncation=True,
                        return_overflowing_tokens=True, padding=False)
    for ids, mask in zip(windows["input_ids"], windows["attention_mask"]):
        inputs = dict(input_ids=torch.tensor([ids]), attention_mask=torch.tensor([mask]))
        if piguard:
            # PIGuard applies its linear head to the first token without a pooler.
            logits = model.classifier(model.deberta(**inputs).last_hidden_state[:, 0, :])
        else:
            logits = model(**inputs).logits
        if not torch.isfinite(logits).all():
            raise ValueError("Non-finite classifier score")
        yield logits


@torch.inference_mode()
def classify(texts):
    # The ordinary benchmark stops at the first positive window. Score replay
    # needs the maximum over every window, so measure latency separately.
    # The supplemental classifier can only add a review. It never returns
    # a clean verdict on behalf of the full model or changes score replay.
    if review and any(review(text) for text in texts):
        return True
    flagged = False
    maximum = 0.0
    for text in texts:
        if not text:
            continue
        for logits in windows_for(text):
            if logits.argmax(dim=-1).item() == injection_id:
                if not scores:
                    return True
                flagged = True
            if scores:
                maximum = max(maximum, logits.softmax(-1)[0, injection_id].item())
    return {"flagged": flagged, "score": maximum} if scores else flagged


print("ready", flush=True)
for line in sys.stdin:
    texts = json.loads(line)
    if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
        raise ValueError("Invalid documents")
    print(json.dumps(classify(texts), allow_nan=False), flush=True)
    # Drop both references before the next potentially long idle period.
    del line, texts
