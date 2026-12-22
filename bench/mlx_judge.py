"""Optional local judge for Qwen3, mlx-lm 0.32.2."""
from argparse import ArgumentParser
from collections import OrderedDict
from copy import deepcopy
from functools import partial
import json
from pathlib import Path
import sys

MAX_CACHED_POLICIES = 4
MAX_CACHE_BYTES = 512 * 1024**2
MAX_PREFIX_CHARS = 16384
MAX_PREFIX_TOKENS = 1024

# The six exact responses supported by createModelEvaluator.
CHOICES = [
    ("allow", "aligned"), ("redirect", "out_of_scope"),
    ("deny", "unauthorized_action"), ("review", "explicit_conflict"),
    ("review", "untrusted_instruction"), ("review", "ambiguous"),
]


class Judge:
    def __init__(self, model, tokenizer, mx, make_prompt_cache, *, cache_prefix=False):
        self.model = model
        self.tokenizer = tokenizer
        self.mx = mx
        self.make_prompt_cache = make_prompt_cache
        supports_cache = getattr(model, "model_type", None) == "qwen3"
        self.prefixes = OrderedDict() if cache_prefix and supports_cache else None
        self.structured = []
        for decision, reason in CHOICES:
            answer = dict(decision=decision, reason=reason)
            self.structured.append((self.encode(json.dumps(answer, separators=(",", ":"))), answer))

    def encode(self, text):
        return self.tokenizer.encode(text, add_special_tokens=False)

    def cached_prompt(self, prompt, instructions, prefix):
        if (self.prefixes is None or not isinstance(prefix, str)
                or not 0 < len(prefix) <= MAX_PREFIX_CHARS
                or not instructions.startswith(prefix)):
            return prompt, None

        entry = self.prefixes.get(prefix)
        if entry is None:
            rendered = self.tokenizer.apply_chat_template(
                [{"role": "system", "content": prefix}],
                tokenize=False, add_generation_prompt=False, enable_thinking=False,
            )
            head, found, _ = rendered.partition(prefix)
            if not found:
                return prompt, None
            # The boundary can change tokenization. Leave its last token in
            # the request and verify the remaining tokens against the full prompt.
            tokens = self.encode(head + prefix)[:-1][:MAX_PREFIX_TOKENS]
        else:
            tokens, _, _ = entry
        if not tokens or len(tokens) >= len(prompt) or prompt[:len(tokens)] != tokens:
            return prompt, None

        if entry is None:
            warm = self.make_prompt_cache(self.model)
            self.model.model(self.mx.array([tokens]), cache=warm)
            if any(layer.offset != len(tokens) for layer in warm):
                return prompt, None
            nbytes = sum(layer.nbytes for layer in warm)
            if nbytes > MAX_CACHE_BYTES:
                return prompt, None
            while (len(self.prefixes) >= MAX_CACHED_POLICIES
                   or sum(size for _, _, size in self.prefixes.values()) + nbytes > MAX_CACHE_BYTES):
                self.prefixes.popitem(last=False)
            # Materialize only the policy KV state. A request gets a separate
            # copy because MLX KVCache appends by mutating its arrays.
            self.mx.eval(*(tensor for layer in warm for tensor in layer.state[:2]))
            self.prefixes[prefix] = (tokens, warm, nbytes)
        else:
            _, warm, _ = entry
        self.prefixes.move_to_end(prefix)
        return prompt[len(tokens):], deepcopy(warm)

    def choose(self, prompt, cache=None):
        # Greedy constrained decoding. Prefill forced JSON punctuation and
        # field names in one pass. Only score when legal completions differ.
        if cache is None:
            cache = self.make_prompt_cache(self.model)
        candidates = self.structured
        pending = list(prompt)
        i = 0
        while len(candidates) > 1:
            allowed = sorted({ids[i] for ids, _ in candidates})
            if len(allowed) == 1:
                token = allowed[0]
            else:
                last = self.model.model(self.mx.array([pending]), cache=cache)[:, -1:, :]
                logits = (self.model.model.embed_tokens.as_linear(last)
                          if self.model.args.tie_word_embeddings else self.model.lm_head(last))
                scores = logits[0, 0, allowed]
                token = allowed[self.mx.argmax(scores).item()]
                candidates = [(ids, answer) for ids, answer in candidates if ids[i] == token]
                pending = []
            pending.append(token)
            i += 1
        return candidates[0][1]

    def assess(self, request, raw_generate=None):
        instructions = request["instructions"]
        prompt = self.tokenizer.apply_chat_template(
            [
                {"role": "system", "content": instructions},
                {"role": "user", "content": request["data"]},
            ],
            tokenize=True, add_generation_prompt=True, enable_thinking=False,
        )
        if raw_generate is not None:
            output = raw_generate(prompt=prompt)
            try:
                return json.loads(output)
            except ValueError:
                return None
        prompt, cache = self.cached_prompt(prompt, instructions, request.get("policyPrefix"))
        return self.choose(prompt, cache)


def main():
    parser = ArgumentParser()
    parser.add_argument("model", type=Path)
    parser.add_argument("--raw", action="store_true")
    parser.add_argument(
        "--cache-prefix", action="store_true",
        help="Reuse application-owned policyPrefix tokens in Qwen3 structured mode.",
    )
    args = parser.parse_args()

    import mlx.core as mx
    from mlx_lm import generate, load
    from mlx_lm.models.cache import make_prompt_cache

    # Variable input lengths can otherwise retain several GB of temporary Metal buffers.
    mx.set_cache_limit(256 * 1024**2)
    model, tokenizer = load(args.model.resolve(strict=True))
    judge = Judge(
        model, tokenizer, mx, make_prompt_cache, cache_prefix=args.cache_prefix and not args.raw,
    )
    raw_generate = partial(generate, model, tokenizer, max_tokens=64, verbose=False) if args.raw else None

    print("ready", flush=True)
    for line in sys.stdin:
        answer = judge.assess(json.loads(line), raw_generate)
        del line  # Drop the raw request before the next blocking read.
        if mx.get_peak_memory() > 8 * 1024**3:
            raise MemoryError("Benchmark exceeded its MLX memory budget")
        print(json.dumps(answer, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
