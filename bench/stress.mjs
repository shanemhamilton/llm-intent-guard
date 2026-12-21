import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createIntentGuard } from "llm-intent-guard";
// Exercise the local stream gate in 100 waves of 100 simultaneous turns.
// Timings measure the synchronous abort call, not remote provider shutdown.
const mission = { description: "Draft notes", tasks: ["draft"], tools: [] };
const ctx = {
  task: "draft",
  goal: "Draft a note",
  prompt: "Please summarize.",
};
let counter = 0;
const histogram = {};
const cancels = [];
const outcomes = ["allow", "deny", "review", "redirect", "cancelled"];
const guard = createIntentGuard({
  mission,
  evaluate: async (input) => {
    await new Promise((resolve) => setImmediate(resolve));
    const decision = outcomes[Number(input.prompt) % 5];
    return {
      decision: decision === "cancelled" ? "allow" : decision,
      reason: "fixture",
    };
  },
});
const start = performance.now();
for (let batch = 0; batch < 100; batch++) {
  const jobs = Array.from({ length: 100 }, async () => {
    const id = counter++;
    const expected = outcomes[id % 5];
    const parent = new AbortController();
    const run = guard.start(
      { ...ctx, prompt: String(id) },
      async function* () {
        yield String(id);
        yield "!";
      },
      parent.signal,
    );
    const chunks = [];
    const reader = (async () => {
      for await (const text of run.stream) chunks.push(text);
    })();
    await Promise.resolve();
    if (expected === "cancelled") {
      const t = performance.now();
      if (batch % 2) parent.abort();
      else run.cancel();
      cancels.push((performance.now() - t) * 1000);
    }
    const verdict = await run.verdict;
    await reader;
    assert.equal(
      verdict.reason === "cancelled" ? "cancelled" : verdict.decision,
      expected,
    );
    assert.deepEqual(chunks, expected === "allow" ? [String(id), "!"] : []);
    assert.equal(getEventListeners(parent.signal, "abort").length, 0);
    assert.equal(run.signal.aborted, expected !== "allow");
    histogram[expected] = (histogram[expected] ?? 0) + 1;
  });
  await Promise.all(jobs);
}
for (const decision of outcomes) assert.equal(histogram[decision], 2000);
cancels.sort((a, b) => a - b);
console.log({
  histogram,
  elapsed_ms: performance.now() - start,
  cancelCall_us_p50: cancels[999],
  cancelCall_us_p95: cancels[1899],
});
