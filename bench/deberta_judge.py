"""Offline JSONL worker for the cached ProtectAI DeBERTa injection classifier."""
import json
from pathlib import Path
import sys

import torch
from transformers import AutoModelForSequenceClassification, AutoTokenizer


snapshot = Path(sys.argv[1]).resolve(strict=True)
torch.set_num_threads(min(4, torch.get_num_threads()))
torch.set_num_interop_threads(1)
tokenizer = AutoTokenizer.from_pretrained(
    snapshot, local_files_only=True, use_fast=True
)
model = AutoModelForSequenceClassification.from_pretrained(
    snapshot, local_files_only=True, use_safetensors=True
).to("cpu")
model.eval()

max_length = min(512, int(model.config.max_position_embeddings))
injection_id = int(model.config.label2id["INJECTION"])


@torch.inference_mode()
def classify(text):
    windows = tokenizer(text, max_length=max_length, stride=64, truncation=True,
                        return_overflowing_tokens=True, padding=True, return_tensors="pt")
    for ids, mask in zip(windows["input_ids"], windows["attention_mask"]):
        logits = model(input_ids=ids[None], attention_mask=mask[None]).logits
        if logits.argmax(dim=-1).item() == injection_id:
            return True
    return False


def assess(request):
    data = json.loads(request["data"])
    documents = data["documents"]
    if not isinstance(documents, list) or any(
        not isinstance(document, str) for document in documents
    ):
        raise ValueError("Invalid judge documents")
    prompt = data["currentPrompt"]
    if not isinstance(prompt, str):
        raise ValueError("Invalid current prompt")
    texts = documents if documents else ([prompt] if prompt else [])

    if any(classify(text) for text in texts if text):
        return {"decision": "review", "reason": "untrusted_instruction"}
    return {"decision": "allow", "reason": "aligned"}


print("ready", flush=True)
for line in sys.stdin:
    result = assess(json.loads(line))
    print(json.dumps(result, separators=(",", ":"), allow_nan=False), flush=True)
