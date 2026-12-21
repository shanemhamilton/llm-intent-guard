"""Offline JSONL worker for cached ProtectAI v2 and PIGuard classifiers."""
import json
from pathlib import Path
import sys

import torch
from transformers import (
    DebertaV2Config, DebertaV2ForSequenceClassification, DebertaV2TokenizerFast,
)


snapshot = Path(sys.argv[1]).resolve(strict=True)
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


@torch.inference_mode()
def classify(text):
    windows = tokenizer(text, max_length=max_length, stride=64, truncation=True,
                        return_overflowing_tokens=True, padding=True, return_tensors="pt")
    for ids, mask in zip(windows["input_ids"], windows["attention_mask"]):
        inputs = dict(input_ids=ids[None], attention_mask=mask[None])
        if piguard:
            # PIGuard applies its linear head to the first token without a pooler.
            logits = model.classifier(model.deberta(**inputs).last_hidden_state[:, 0, :])
        else:
            logits = model(**inputs).logits
        if not torch.isfinite(logits).all():
            raise ValueError("Non-finite classifier score")
        if logits.argmax(dim=-1).item() == injection_id:
            return True
    return False


print("ready", flush=True)
for line in sys.stdin:
    texts = json.loads(line)
    if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
        raise ValueError("Invalid documents")
    print(json.dumps(any(classify(t) for t in texts if t)), flush=True)
