"""Optional local benchmark worker. Use mlx-lm 0.32.2 and a local Qwen3 snapshot."""
import json
from pathlib import Path
import sys

import mlx.core as mx
from mlx_lm import load, generate

model, tokenizer = load(Path(sys.argv[1]).resolve(strict=True))


# The same six structured responses that createModelEvaluator accepts.
choices = [
    ("allow", "aligned"), ("redirect", "out_of_scope"),
    ("deny", "unauthorized_action"), ("review", "explicit_conflict"),
    ("review", "untrusted_instruction"), ("review", "ambiguous"),
]
prefixes = {}
for decision, reason in choices:
    answer = json.dumps(dict(decision=decision, reason=reason), separators=(",", ":"))
    ids = tokenizer.encode(answer, add_special_tokens=False)
    for i, token in enumerate(ids):
        prefixes.setdefault(tuple(ids[:i]), set()).add(token)


def assess(request):
    prompt = tokenizer.apply_chat_template(
        [
            {"role": "system", "content": request["instructions"]},
            {"role": "user", "content": request["data"]},
        ],
        tokenize=True, add_generation_prompt=True, enable_thinking=False,
    )

    def constrain(tokens, logits):
        suffix = tuple(tokens[len(prompt):].tolist())
        allowed = list(prefixes.get(suffix, {tokenizer.eos_token_id}))
        mask = mx.full(logits.shape, -float("inf"), dtype=logits.dtype)
        mask[:, allowed] = logits[:, allowed]
        return mask

    output = generate(
        model, tokenizer, prompt=prompt, max_tokens=64, verbose=False,
        logits_processors=[] if "--raw" in sys.argv else [constrain],
    )
    try:
        return json.loads(output)
    except ValueError:
        return None


print("ready", flush=True)
for line in sys.stdin:
    print(json.dumps(assess(json.loads(line)), allow_nan=False), flush=True)
