import { getEventListeners } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { createIntentGuard } from "../dist/index.js";

const mission = {
  description: "Answer questions",
  tasks: ["answer"],
  tools: ["lookup"],
};
const context = {
  task: "answer",
  goal: "Answer the question",
  prompt: "status?",
};
const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));

test("concurrent runs preserve each public verdict and stream outcome", async () => {
  const gates = Array.from({ length: 4 }, deferred);
  let call = 0;
  const guard = createIntentGuard({
    mission,
    evaluate: (_, signal) => {
      assert.equal(signal.aborted, false);
      return gates[call++].promise;
    },
  });
  const decisions = ["allow", "deny", "review", "redirect"];
  const runs = decisions.map((decision) =>
    guard.start(context, async function* () {
      yield decision;
    }),
  );
  await turn();
  const pending = runs.map(async (run) => {
    const chunks = [];
    for await (const chunk of run.stream) chunks.push(chunk);
    return { verdict: await run.verdict, chunks };
  });
  // Resolve in a different order to expose accidental shared state.
  const order = [2, 0, 3, 1];
  order.forEach((index) =>
    gates[index].resolve({ decision: decisions[index], reason: "case" }),
  );
  const results = await Promise.all(pending);
  results.forEach(({ verdict, chunks }, i) => {
    assert.deepEqual(verdict, { decision: decisions[i], reason: "case" });
    assert.deepEqual(chunks, i === 0 ? ["allow"] : []);
  });
});

test("cancelling one evaluation does not abort unrelated requests", async () => {
  const gates = [deferred(), deferred()];
  const signals = [];
  const guard = createIntentGuard({
    mission,
    evaluate: (_, signal) => {
      signals.push(signal);
      return gates[signals.length - 1].promise;
    },
  });
  const a = guard.start(context, async function* () {
    yield "a";
  });
  const b = guard.start(context, async function* () {
    yield "b";
  });
  await turn();
  const aNext = a.stream[Symbol.asyncIterator]().next();
  a.cancel();
  assert.deepEqual(await aNext, { value: undefined, done: true });
  assert.equal((await a.verdict).reason, "cancelled");
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  gates[1].resolve({ decision: "allow", reason: "ok" });
  assert.deepEqual(await b.stream[Symbol.asyncIterator]().next(), {
    value: "b",
    done: false,
  });
  assert.equal((await b.verdict).decision, "allow");
  b.cancel();
});

test(
  "a shared kill switch releases pending readers and removes listeners",
  { timeout: 2000 },
  async () => {
    const guard = createIntentGuard({
      mission,
      evaluate: () => new Promise(() => {}),
    });
    const controller = new AbortController();
    const { signal } = controller;
    const runs = Array.from({ length: 8 }, () =>
      guard.start(
        context,
        async function* () {
          yield "draft";
        },
        signal,
      ),
    );
    const reads = runs.map((run) => run.stream[Symbol.asyncIterator]().next());
    await turn();
    assert.equal(getEventListeners(signal, "abort").length, runs.length);
    controller.abort();
    for (const [i, result] of (await Promise.all(reads)).entries()) {
      assert.equal(result.done, true);
      assert.equal((await runs[i].verdict).reason, "cancelled");
      assert.ok(runs[i].signal.aborted);
    }
    assert.equal(getEventListeners(signal, "abort").length, 0);
  },
);

test(
  "late approvals cannot reopen timed out streams or retain caller listeners",
  { timeout: 2000 },
  async () => {
    const { signal } = new AbortController();
    const late = deferred();
    const guard = createIntentGuard({
      mission,
      timeoutMs: 10,
      evaluate: () => late.promise,
    });
    const runs = Array.from({ length: 8 }, () =>
      guard.start(
        context,
        async function* () {
          yield "pending";
        },
        signal,
      ),
    );
    const reads = runs.map((run) => run.stream[Symbol.asyncIterator]().next());
    for (const run of runs) {
      assert.deepEqual(await run.verdict, {
        decision: "review",
        reason: "timeout",
      });
      assert.equal(run.signal.aborted, true);
    }
    late.resolve({ decision: "allow", reason: "late" });
    await turn();
    for (const result of await Promise.all(reads))
      assert.equal(result.done, true);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  },
);

test("completed runs detach from a long-lived parent signal", async () => {
  const { signal } = new AbortController();
  const guard = createIntentGuard({ mission });
  for (let i = 0; i < 100; i++) {
    const run = guard.start(
      context,
      async function* () {
        yield "ok";
      },
      signal,
    );
    const chunks = [];
    for await (const text of run.stream) chunks.push(text);
    assert.deepEqual(chunks, ["ok"]);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});
