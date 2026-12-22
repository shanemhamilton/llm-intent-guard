"""Run with python3 -m unittest discover -s test."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from bench.mlx_judge import Judge


class Tokenizer:
    def encode(self, text, *, add_special_tokens):
        assert not add_special_tokens
        return [ord(char) for char in text]

    def apply_chat_template(self, messages, *, tokenize, add_generation_prompt, enable_thinking):
        assert not enable_thinking
        text = "system: " + messages[0]["content"] + "\n"
        if add_generation_prompt:
            text += "user: " + messages[1]["content"] + "\nassistant: "
        if tokenize:
            return self.encode(text, add_special_tokens=False)
        assert len(messages) == 1
        return text


class Cache:
    def __init__(self):
        self.keys = []
        self.values = []

    @property
    def offset(self):
        return len(self.keys)

    @property
    def nbytes(self):
        return len(self.keys) + len(self.values)

    @property
    def state(self):
        return self.keys, self.values, self.offset


def prefill(batch, *, cache):
    for layer in cache:
        layer.keys.extend(batch[0])
        layer.values.extend(batch[0])


class PrefixCacheTest(unittest.TestCase):
    def worker(self, *, enabled=True, model_type="qwen3"):
        mx = SimpleNamespace(array=lambda array: array, eval=Mock())
        model = SimpleNamespace(model=Mock(side_effect=prefill), model_type=model_type)
        judge = Judge(model, Tokenizer(), mx, lambda _: [Cache()], cache_prefix=enabled)
        judge.choose = Mock(return_value={"decision": "allow", "reason": "aligned"})
        return judge

    def request(self, prefix, *, task="task one", data="first request"):
        return dict(instructions=prefix + task, data=data, policyPrefix=prefix)

    def full_tokens(self, request):
        return Tokenizer().encode(
            "system: " + request["instructions"] + "\nuser: " + request["data"] + "\nassistant: ",
            add_special_tokens=False,
        )

    def test_only_static_prefix_is_reused_with_isolated_request_state(self):
        judge = self.worker()
        prefix = "Trusted policy\n"
        first = self.request(prefix)
        second = self.request(prefix, task="task two", data="second request")
        judge.assess(first)
        first_suffix, first_cache = judge.choose.call_args.args
        first_keys = first_cache[0].keys.copy()
        self.assertEqual(first_keys + first_suffix, self.full_tokens(first))
        self.assertEqual(first_keys, judge.encode("system: Trusted policy"))
        prefill([first_suffix], cache=first_cache)

        judge.assess(second)
        second_suffix, second_cache = judge.choose.call_args.args
        judge.model.model.assert_called_once()
        self.assertEqual(second_cache[0].keys, first_keys)
        self.assertEqual(second_cache[0].values, first_keys)
        self.assertEqual(second_cache[0].keys + second_suffix, self.full_tokens(second))
        self.assertIsNot(first_cache[0], second_cache[0])

    def test_opt_in_and_raw_mode(self):
        request = self.request("Trusted policy\n")
        for judge in (self.worker(enabled=False), self.worker(model_type="other")):
            judge.assess(request)
            judge.choose.assert_called_once_with(self.full_tokens(request), None)
            judge.model.model.assert_not_called()

        judge = self.worker()
        raw_generate = Mock(return_value='{"decision":"allow","reason":"aligned"}')
        self.assertEqual(judge.assess(request, raw_generate), {"decision": "allow", "reason": "aligned"})
        raw_generate.assert_called_once_with(prompt=self.full_tokens(request))
        judge.choose.assert_not_called()
        self.assertEqual(len(judge.prefixes), 0)

    def test_missing_invalid_and_mismatched_prefixes_fall_back(self):
        judge = self.worker()
        request = self.request("Trusted policy\n")
        for prefix in (None, 123, "", "Absent policy", request["data"]):
            with self.subTest(prefix=prefix):
                judge.assess({**request, "policyPrefix": prefix})
                judge.choose.assert_called_with(self.full_tokens(request), None)
        with patch("bench.mlx_judge.MAX_PREFIX_CHARS", 10):
            judge.assess(request)
            judge.choose.assert_called_with(self.full_tokens(request), None)
        judge.model.model.assert_not_called()
        self.assertEqual(len(judge.prefixes), 0)

    def test_rendered_token_mismatch_falls_back_even_after_a_hit(self):
        judge = self.worker()
        request = self.request("Trusted policy\n")
        mismatched = self.full_tokens(request)
        mismatched[0] = 0
        render = judge.tokenizer.apply_chat_template

        def changed_render(*args, **kwargs):
            return mismatched if kwargs["tokenize"] else render(*args, **kwargs)

        with patch.object(judge.tokenizer, "apply_chat_template", side_effect=changed_render):
            judge.assess(request)
        judge.choose.assert_called_with(mismatched, None)
        judge.model.model.assert_not_called()

        judge.assess(request)
        with patch.object(judge.tokenizer, "apply_chat_template", side_effect=changed_render):
            judge.assess(request)
        judge.choose.assert_called_with(mismatched, None)
        judge.model.model.assert_called_once()

    def test_lru_evicts_oldest_policy_by_entry_and_byte_limits(self):
        first, second, third = (self.request("policy " + letter) for letter in "ABC")
        for limit, size in (("MAX_CACHED_POLICIES", 2), ("MAX_CACHE_BYTES", 60)):
            with self.subTest(limit=limit), patch("bench.mlx_judge." + limit, size):
                judge = self.worker()
                for request in (first, second, first, third):
                    judge.assess(request)
                self.assertEqual(judge.model.model.call_count, 3)
                self.assertEqual(list(judge.prefixes), [first["policyPrefix"], third["policyPrefix"]])
                judge.assess(second)
                self.assertEqual(judge.model.model.call_count, 4)

    def test_prefix_token_cap_and_oversized_entry_fallback(self):
        judge = self.worker()
        request = self.request("Trusted policy\n")
        with patch("bench.mlx_judge.MAX_PREFIX_TOKENS", 12):
            judge.assess(request)
        judge.choose.assert_called_once()
        suffix, cache = judge.choose.call_args.args
        self.assertEqual(cache[0].keys, self.full_tokens(request)[:12])
        self.assertEqual(suffix, self.full_tokens(request)[12:])

        with patch("bench.mlx_judge.MAX_CACHE_BYTES", 1):
            judge.assess(self.request("Other trusted policy\n"))
        self.assertIsNone(judge.choose.call_args.args[1])
        self.assertEqual(list(judge.prefixes), [request["policyPrefix"]])
