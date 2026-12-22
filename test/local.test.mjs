import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createLocalClassifier, createLocalJudge } from "llm-intent-guard/local";
import { createIntentGuard, parseMissionPolicy } from "llm-intent-guard";

function fakeWorker(t, source) {
  const dir = mkdtempSync(join(tmpdir(), "intent-local-"));
  const python = join(dir, "test-worker");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(python, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
  return { python, snapshot: dir };
}

async function start(t, setup = "") {
  const paths = fakeWorker(t, `
${setup}
const lines = require("node:readline").createInterface({input: process.stdin});
console.log("ready");
lines.on("line", line => {
  const [text] = JSON.parse(line);
  if (text === "exit") process.exit(1);
  else if (text === "malformed") console.log("null");
  else if (text === "slow") setTimeout(() => console.log("true"), 50);
  else console.log(text === "review" ? "true" : "false");
});`);
  const local = await createLocalClassifier(paths);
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

async function startJudge(t, { cachePrefix, warmupAnswer = aligned } = {}) {
  const paths = fakeWorker(t, `
const fs = require("node:fs");
const lines = require("node:readline").createInterface({ input: process.stdin });
const log = require("node:path").join(process.argv[3], "requests.jsonl");
fs.writeFileSync(log, JSON.stringify({ args: process.argv.slice(2), pid: process.pid }) + "\\n");
console.log("ready");
lines.on("line", line => {
  fs.appendFileSync(log, line + "\\n");
  const { data } = JSON.parse(line);
  if (data === "exit") process.exit(1);
  if (data === "malformed") console.log("invalid JSON");
  else if (data === "slow") setTimeout(() => console.log('${JSON.stringify(ambiguous)}'), 50);
  else if (data.includes("Check application policy readiness")) console.log('${JSON.stringify(warmupAnswer)}');
  else console.log('${JSON.stringify(aligned)}');
});`);
  const local = await createLocalJudge({ ...paths, cachePrefix });
  t.after(local.close);
  const log = () =>
    readFileSync(join(paths.snapshot, "requests.jsonl"), "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { ...local, snapshot: paths.snapshot, log };
}

const aligned = { decision: "allow", reason: "aligned" };
const ambiguous = { decision: "review", reason: "ambiguous" };
const policy = parseMissionPolicy(
  readFileSync(new URL("../examples/support.json", import.meta.url), "utf8"),
);
const turn = { instructions: "Static policy\nActive task", data: "Untrusted text\nNext line" };

test("local judge cache is opt-in and scoped to the worker instance", async (t) => {
  const cold = await startJudge(t);
  const cached = await startJudge(t, { cachePrefix: true });
  const signal = new AbortController().signal;
  const request = { ...turn, policyPrefix: "Static policy\n", ignored: "extra" };
  assert.deepEqual(await cold.judge(request, signal), aligned);
  assert.deepEqual(await cached.judge(request, signal), aligned);
  for (const policyPrefix of ["Untrusted text", turn.instructions, "", undefined])
    assert.deepEqual(await cached.judge({ ...turn, policyPrefix }, signal), aligned);
  const [coldWorker, ...coldRequests] = cold.log();
  const [cachedWorker, ...cachedRequests] = cached.log();
  assert.notEqual(cachedWorker.pid, coldWorker.pid);
  const worker = fileURLToPath(new URL("../bench/mlx_judge.py", import.meta.url));
  assert.deepEqual(coldWorker.args, [worker, cold.snapshot]);
  assert.deepEqual(cachedWorker.args, [worker, cached.snapshot, "--cache-prefix"]);
  assert.deepEqual(coldRequests, [turn]);
  assert.deepEqual(cachedRequests, [
    { ...turn, policyPrefix: request.policyPrefix },
    turn,
    turn,
    turn,
    turn,
  ]);
});

test("warmup validates a synthetic policy turn and skips disabled caches", async (t) => {
  const cached = await startJudge(t, { cachePrefix: true });
  const cold = await startJudge(t);
  const malformed = await startJudge(t, { cachePrefix: true, warmupAnswer: null });
  await cached.warmup(policy);
  await cold.warmup(policy);
  await assert.rejects(malformed.warmup(policy), /Invalid assessment/);
  assert.equal(cold.log().length, 1);
  const [, request] = cached.log();
  assert.ok(request.policyPrefix.includes(JSON.stringify(policy)));
  assert.ok(request.instructions.startsWith(request.policyPrefix));
  assert.ok(request.instructions.endsWith(JSON.stringify({
    task: policy.tasks[0],
    goal: "Check application policy readiness",
  })));
  assert.deepEqual(JSON.parse(request.data), {
    history: [],
    documents: [],
    currentPrompt: "Check application policy readiness",
    requestedTool: null,
  });
});

test("local judge drains a cancelled reply and closes on a malformed reply", async (t) => {
  const local = await startJudge(t);
  const active = new AbortController();
  const signal = new AbortController().signal;
  const pending = local.judge({ ...turn, data: "slow" }, active.signal);
  const next = local.judge(turn, signal);
  active.abort();
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(await next, aligned);
  const failed = await Promise.allSettled([
    local.judge({ ...turn, data: "malformed" }, signal),
    local.judge(turn, signal),
  ]);
  assert.ok(failed.every(({ status }) => status === "rejected"));
  await assert.rejects(local.judge(turn, signal), /unavailable/);
});
