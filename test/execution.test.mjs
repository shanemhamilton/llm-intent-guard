import test from "node:test";
import assert from "node:assert/strict";
import { createIntentGuard } from "../dist/index.js";

const context = {
  task: "summarize",
  goal: "Summarize the supplied document",
  prompt: "Summarize this document",
  documents: ["Quarterly report"],
};
const mission = {
  description: "Summarize documents",
  tasks: ["summarize"],
  tools: ["search"],
};
const allow = async () => ({ decision: "allow", reason: "ok" });
const makeRun = (
  evaluator = allow,
  mode = "parallel",
  timeoutMs = 1000,
  external,
) =>
  createIntentGuard({ mission, evaluate: evaluator, mode, timeoutMs }).start(
    context,
    async function* () {
      yield "hello";
      yield " world";
    },
    external,
  );

function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function nextTurn() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("parallel starts evaluator immediately and holds generated output until allow", async () => {
  const verdict = deferred();
  let entered = false;
  const run = makeRun(() => {
    entered = true;
    return verdict.promise;
  });
  const iterator = run.stream[Symbol.asyncIterator]();
  const first = iterator.next();
  await nextTurn();
  assert.equal(entered, true);
  verdict.resolve({ decision: "allow", reason: "ok" });
  assert.deepEqual(await first, { value: "hello", done: false });
  assert.deepEqual(await iterator.next(), { value: " world", done: false });
  assert.equal((await iterator.next()).done, true);
});

test("serial starts generator only after assessment allows", async () => {
  const gate = deferred();
  let generated = false;
  const run = createIntentGuard({
    mission,
    mode: "serial",
    evaluate: () => gate.promise,
  }).start(context, async function* () {
    generated = true;
    yield "ok";
  });
  assert.equal(generated, false);
  gate.resolve({ decision: "allow", reason: "ok" });
  assert.deepEqual(await run.stream[Symbol.asyncIterator]().next(), {
    value: "ok",
    done: false,
  });
  assert.equal(generated, true);
});

test("late denial discards generated output and aborts provider", async () => {
  const gate = deferred();
  let provider;
  let reads = 0;
  const run = createIntentGuard({
    mission,
    evaluate: () => gate.promise,
  }).start(context, async function* (_, signal) {
    provider = signal;
    reads++;
    yield "private draft";
    reads++;
    yield "more";
  });
  let settled = false;
  const first = run.stream[Symbol.asyncIterator]()
    .next()
    .then((chunk) => {
      settled = true;
      return chunk;
    });
  await nextTurn();
  assert.equal(reads, 1);
  assert.equal(settled, false);
  gate.resolve({ decision: "deny", reason: "conflict" });
  assert.equal((await first).done, true);
  assert.equal(provider.aborted, true);
  assert.equal(reads, 1);
});

test("cancellation before approval aborts provider and releases no chunks", async () => {
  const gate = deferred();
  const run = makeRun(() => gate.promise);
  const pending = run.stream[Symbol.asyncIterator]().next();
  run.cancel();
  assert.deepEqual(await pending, { value: undefined, done: true });
  assert.deepEqual(await run.verdict, {
    decision: "review",
    reason: "cancelled",
  });
  assert.equal(run.signal.aborted, true);
});

test("external abort wins while evaluator ignores its signal", async () => {
  const gate = deferred();
  const controller = new AbortController();
  const run = makeRun(() => gate.promise, "parallel", 1000, controller.signal);
  const pending = run.stream[Symbol.asyncIterator]().next();
  controller.abort();
  assert.equal((await pending).done, true);
  assert.deepEqual(await run.verdict, {
    decision: "review",
    reason: "cancelled",
  });
});

test("timeout and evaluator rejection fail closed", async () => {
  const timed = makeRun(() => new Promise(() => {}), "parallel", 10);
  assert.equal((await timed.stream[Symbol.asyncIterator]().next()).done, true);
  assert.deepEqual(await timed.verdict, {
    decision: "review",
    reason: "timeout",
  });
  const failed = makeRun(() =>
    Promise.reject(new Error("private evaluator detail")),
  );
  assert.equal((await failed.stream[Symbol.asyncIterator]().next()).done, true);
  assert.deepEqual(await failed.verdict, {
    decision: "review",
    reason: "evaluator_error",
  });
});

test("cancelling after approval stops subsequent output", async () => {
  const run = makeRun();
  const iterator = run.stream[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: "hello", done: false });
  run.cancel();
  assert.equal((await iterator.next()).done, true);
});

test("consumer break requests generator cleanup", async () => {
  let cleaned = false;
  const run = createIntentGuard({ mission, evaluate: allow }).start(
    context,
    async function* () {
      try {
        yield "first";
        yield "second";
      } finally {
        cleaned = true;
      }
    },
  );
  for await (const chunk of run.stream) {
    assert.equal(chunk, "first");
    break;
  }
  await nextTurn();
  assert.equal(cleaned, true);
});

test("serial gate does not start generation after deny", async () => {
  let generated = false;
  const run = createIntentGuard({
    mission,
    mode: "serial",
    evaluate: () => ({ decision: "deny", reason: "conflict" }),
  }).start(context, () => {
    generated = true;
    throw new Error();
  });
  const chunks = [];
  for await (const chunk of run.stream) chunks.push(chunk);
  assert.deepEqual(chunks, []);
  assert.equal(generated, false);
});
