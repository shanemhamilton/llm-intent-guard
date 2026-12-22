import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLocalClassifier } from "llm-intent-guard/local";
import { createIntentGuard } from "llm-intent-guard";

async function start(t, setup = "") {
  const dir = mkdtempSync(join(tmpdir(), "intent-local-"));
  const python = join(dir, "test-worker");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    python,
    `#!/usr/bin/env node
${setup}
const lines = require("node:readline").createInterface({input: process.stdin});
console.log("ready");
lines.on("line", line => {
  const [text] = JSON.parse(line);
  if (text === "exit") process.exit(1);
  else if (text === "malformed") console.log("null");
  else if (text === "slow") setTimeout(() => console.log("true"), 50);
  else console.log(text === "review" ? "true" : "false");
});`,
    { mode: 0o755 },
  );
  const local = await createLocalClassifier({ python, snapshot: dir });
  t.after(local.close);
  return local;
}

const classify = (local, text, controller = new AbortController()) =>
  local.classifyDocuments([text], controller.signal);

test("active and queued cancellations cannot leak a late verdict into another turn", async (t) => {
  const local = await start(t);
  const a = new AbortController(),
    b = new AbortController();
  const active = classify(local, "slow", a);
  const waiting = classify(local, "exit", b);
  const third = classify(local, "clean");
  b.abort();
  a.abort();
  await Promise.all([assert.rejects(active), assert.rejects(waiting)]);
  assert.equal(await third, false);
  assert.equal(await classify(local, "review"), true);
  await assert.rejects(classify(local, "exit", a));
  assert.equal(await classify(local, "clean"), false);
});

test("queue is bounded and closing rejects outstanding work", async (t) => {
  const local = await start(t);
  const calls = [
    classify(local, "slow"),
    ...Array.from({ length: 32 }, () => classify(local, "clean")),
  ];
  const settled = Promise.allSettled(calls);
  await assert.rejects(classify(local, "clean"));
  await local.close();
  assert.ok((await settled).every((x) => x.status === "rejected"));
  await local.close();
  await assert.rejects(classify(local, "clean"));
});

for (const bad of ["malformed", "exit"])
  test(`worker failure (${bad}) withholds output`, async (t) => {
    const { classifyDocuments } = await start(t);
    const guard = createIntentGuard({
      mission: { description: "Explain text", tasks: ["read"], tools: [] },
      classifyDocuments,
    });
    const run = guard.start(
      {
        task: "read",
        goal: "Explain the report",
        prompt: "Summarize",
        documents: [bad],
      },
      async function* () {
        yield "draft";
      },
    );
    assert.equal((await run.verdict).reason, "evaluator_error");
    assert.equal((await run.stream[Symbol.asyncIterator]().next()).done, true);
  });

test("closing a worker cannot hang on an ignored termination request", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "intent-shutdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "still-running");
  const local = await start(
    t,
    `
  process.on("SIGTERM", () => {
    // Simulate a stuck worker, but self-terminate so a regression cannot hang CI.
    require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ignored");
    setTimeout(() => process.exit(1), 100);
  });`,
  );
  await local.close();
  assert.equal(existsSync(marker), false);
});

test("startup failures reject", async () => {
  await assert.rejects(
    createLocalClassifier({
      python: join(tmpdir(), "no-intent-python-here"),
      snapshot: "missing",
    }),
  );
});
