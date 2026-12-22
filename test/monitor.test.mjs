import test from "node:test";
import assert from "node:assert/strict";
import { createMonitor } from "../dist/monitor.js";

const input = {
  mission: { description: "Private mission", tasks: ["secret-task"], tools: [] },
  task: "secret-task",
  goal: "Secret customer goal",
  prompt: "Private prompt",
  documents: ["Confidential document"],
  history: [{ role: "user", text: "Sensitive history" }],
};
const allow = { decision: "allow", reason: "ok" };

function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

test("measurements contain only fixed, immutable aggregates", async () => {
  const monitor = createMonitor();
  const original = monitor.snapshot();
  monitor.record("local", "unknown", { decision: "deny", reason: "private tool ID" });
  monitor.record("enforced", "read", { decision: "review", reason: "evaluator_error" });
  monitor.observe("write", input, () => ({ decision: "review", reason: "raw detail" }), 1000);
  monitor.observe("high", input, () => ({ decision: "deny", reason: "raw detail" }), 1000);
  monitor.observe(
    "informational",
    input,
    () => ({ decision: "redirect", reason: "raw detail" }),
    1000,
  );
  await monitor.flush();

  const snapshot = monitor.snapshot();
  assert.equal(original.local.unknown.deny, 0);
  assert.equal(snapshot.local.unknown.deny, 1);
  assert.equal(snapshot.enforced.read.errors, 1);
  assert.equal(snapshot.enforced.read.review, 0);
  assert.equal(snapshot.shadow.write.review, 1);
  assert.equal(snapshot.shadow.high.deny, 1);
  assert.equal(snapshot.shadow.informational.redirect, 1);
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(
    serialized,
    /private|secret|confidential|sensitive|raw detail|evaluator_error/i,
  );
  for (const phase of Object.values(snapshot)) {
    assert.equal(Object.keys(phase).length, 5);
    assert.ok(Object.isFrozen(phase));
    for (const counts of Object.values(phase)) {
      assert.equal(Object.keys(counts).length, 9);
      assert.ok(Object.isFrozen(counts));
    }
  }
  assert.ok(Object.isFrozen(snapshot));
});

test("background admission stays bounded across concurrent calls", async () => {
  const monitor = createMonitor();
  const gate = deferred();
  let called = 0;
  for (let job = 0; job < 1000; job++) {
    monitor.observe(
      "read",
      input,
      () => {
        called++;
        return gate.promise;
      },
      1000,
    );
  }

  assert.equal(called, 0);
  assert.equal(monitor.snapshot().shadow.read.pending, 16);
  assert.equal(monitor.snapshot().shadow.read.skipped, 984);
  gate.resolve(allow);
  await monitor.flush();
  assert.equal(called, 16);
  assert.equal(monitor.snapshot().shadow.read.allow, 16);
  assert.equal(monitor.snapshot().shadow.read.pending, 0);
});

test("deadline drains metrics even when the evaluator still occupies capacity", async () => {
  const monitor = createMonitor();
  const late = deferred();
  const signals = [];
  for (let job = 0; job < 16; job++) {
    monitor.observe(
      "read",
      input,
      (_input, signal) => {
        signals.push(signal);
        return late.promise;
      },
      10,
    );
  }
  await monitor.flush();
  assert.equal(signals.length, 16);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(monitor.snapshot().shadow.read.timeouts, 16);
  assert.equal(monitor.snapshot().shadow.read.review, 0);
  assert.equal(monitor.snapshot().shadow.read.pending, 0);

  monitor.observe("high", input, assert.fail, 1000);
  assert.equal(monitor.snapshot().shadow.high.skipped, 1);
  late.resolve({ decision: "deny", reason: "late result" });
  await late.promise;
  monitor.observe("high", input, () => allow, 1000);
  await monitor.flush();
  assert.equal(monitor.snapshot().shadow.high.allow, 1);
  assert.equal(monitor.snapshot().shadow.read.deny, 0);
});

test("failures and external cancellation are separate from shadow flags", async () => {
  const monitor = createMonitor();
  const controller = new AbortController();
  const entered = deferred();
  const late = deferred();
  monitor.observe(
    "read",
    input,
    (_input, signal) => {
      entered.resolve(signal);
      return late.promise;
    },
    1000,
    controller.signal,
  );
  monitor.observe(
    "read",
    input,
    () => {
      throw Error("private exception");
    },
    1000,
  );
  monitor.observe(
    "read",
    input,
    async () => {
      throw Error("private rejection");
    },
    1000,
  );

  const signal = await entered.promise;
  controller.abort();
  monitor.observe("read", input, assert.fail, 1000, controller.signal);
  await monitor.flush();
  assert.equal(signal.aborted, true);
  late.resolve(allow);
  assert.deepEqual(monitor.snapshot().shadow.read, {
    allow: 0,
    deny: 0,
    review: 0,
    redirect: 0,
    errors: 2,
    timeouts: 0,
    cancelled: 2,
    pending: 0,
    skipped: 0,
  });
});
