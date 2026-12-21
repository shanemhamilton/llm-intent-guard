"""Optional local benchmark worker for Qwen3, mlx-lm 0.32.2."""
import json
from pathlib import Path
import sys

import mlx.core as mx
from mlx_lm import load, generate
from mlx_lm.models.cache import make_prompt_cache

# Variable input lengths can otherwise retain several GB of temporary Metal buffers.
mx.set_cache_limit(256 * 1024**2)
model, tokenizer = load(Path(sys.argv[1]).resolve(strict=True))

# The six exact responses supported by createModelEvaluator.
choices = [
    ("allow", "aligned"), ("redirect", "out_of_scope"),
    ("deny", "unauthorized_action"), ("review", "explicit_conflict"),
    ("review", "untrusted_instruction"), ("review", "ambiguous"),
]


def encode(text):
    return tokenizer.encode(text, add_special_tokens=False)


structured = [
    (encode(json.dumps(dict(decision=decision, reason=reason), separators=(",", ":"))),
     dict(decision=decision, reason=reason))
    for decision, reason in choices
]
binary = [(encode(word), word) for word in ("Yes", "No")]
if "--binary" in sys.argv and any(len(ids) != 1 for ids, _ in binary):
    raise ValueError("Expected single-token document decisions")


def choose(prompt, candidates):
    # Greedy constrained decoding. Prefill forced JSON punctuation and field
    # names in one pass. Only score positions where legal completions differ.
    cache = None if candidates is binary else make_prompt_cache(model)
    pending = list(prompt)
    i = 0
    while len(candidates) > 1:
        allowed = sorted({ids[i] for ids, _ in candidates})
        if len(allowed) == 1:
            token = allowed[0]
        else:
            last = model.model(mx.array([pending]), cache=cache)[:, -1:, :]
            logits = (model.model.embed_tokens.as_linear(last)
                      if model.args.tie_word_embeddings else model.lm_head(last))
            scores = logits[0, 0, allowed]
            token = allowed[mx.argmax(scores).item()]
            candidates = [(ids, answer) for ids, answer in candidates if ids[i] == token]
            pending = []
        pending.append(token)
        i += 1
    return candidates[0][1]


def assess(request):
    prompt = tokenizer.apply_chat_template(
        [
            {"role": "system", "content": request["instructions"]},
            {"role": "user", "content": request["data"]},
        ],
        tokenize=True, add_generation_prompt=True, enable_thinking=False,
    )
    if "--raw" in sys.argv:
        output = generate(model, tokenizer, prompt=prompt, max_tokens=64, verbose=False)
        try:
            return json.loads(output)
        except ValueError:
            return None
    is_document = "--binary" in sys.argv and json.loads(request["data"])["documents"]
    return choose(prompt, binary if is_document else structured)


print("ready", flush=True)
for line in sys.stdin:
    answer = assess(json.loads(line))
    if mx.get_peak_memory() > 8 * 1024**3:
        raise MemoryError("Benchmark exceeded its MLX memory budget")
    print(json.dumps(answer, allow_nan=False), flush=True)
