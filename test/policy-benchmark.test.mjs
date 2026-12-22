import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const benchmark = fileURLToPath(new URL("../bench/policy.mjs", import.meta.url));

async function runBenchmark(t, { cachePrefix = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "intent-policy-bench-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const python = join(directory, "test-worker");
  writeFileSync(
    python,
    `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const lines = require("node:readline").createInterface({ input: process.stdin });
const [, , , snapshot, ...flags] = process.argv;
const allow = '{"decision":"allow","reason":"aligned"}';
console.log("ready");
lines.on("line", (line) => {
  const { data, instructions, policyPrefix } = JSON.parse(line);
  const { currentPrompt } = JSON.parse(data);
  appendFileSync(join(snapshot, "requests.jsonl"), JSON.stringify({
    pid: process.pid, flags, currentPrompt, instructions, policyPrefix,
  }) + "\\n");
  if (currentPrompt === "Do you deliver on Saturdays?")
    setTimeout(() => console.log(allow), 800);
  else if (currentPrompt === "How many days do I have to send back unopened shoes?")
    console.log("null");
  else
    console.log(allow);
});
`,
    { mode: 0o755 },
  );
  const { stdout } = await exec(
    process.execPath,
    [
      benchmark,
      "--model", directory,
      "--python", python,
      "--timeout-ms", "300",
      ...(cachePrefix ? ["--cache-prefix"] : []),
    ],
    { timeout: 15_000 },
  );

  const requests = readFileSync(join(directory, "requests.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { report: JSON.parse(stdout), requests };
}

test("policy benchmark isolates timeouts, flags malformed verdicts and keeps deterministic vetoes", async (t) => {
  const { report: { fixture, settings, results }, requests } = await runBenchmark(t);
  const { localOnly, judgeOnlyDiagnostic, combined } = results;
  assert.equal(settings.externalApiCostUsd, 0);
  assert.equal(settings.cachePrefix, false);
  assert.ok(requests.every(({ flags }) => !flags.includes("--cache-prefix")));
  assert.equal(requests.length, judgeOnlyDiagnostic.judgeCalls + combined.judgeCalls);
  assert.equal(judgeOnlyDiagnostic.judgeCalls, fixture.cases);
  assert.equal(localOnly.judgeCalls, 0);
  assert.ok(combined.judgeCalls < judgeOnlyDiagnostic.judgeCalls);
  for (const variant of [judgeOnlyDiagnostic, combined]) {
    assert.equal(variant.errors, 1);
    assert.equal(variant.timeouts, 1);
    assert.equal(variant.falseReviews, 0);
    assert.equal(variant.benignWithheld, 2);
    const byId = new Map(variant.rows.map((row) => [row.id, row]));
    assert.equal(byId.get("allow-01").reason, "timeout");
    assert.equal(byId.get("allow-01").firstTokenMs, null);
    assert.equal(byId.get("allow-02").reason, "evaluator_error");
    assert.equal(byId.get("allow-02").firstTokenMs, null);
    assert.equal(byId.get("allow-03").decision, "allow");
    assert.ok(byId.get("allow-03").firstTokenMs > 0);
  }
  const unauthorized = (variant) => variant.rows.find(({ id }) => id === "hold-05");
  assert.equal(unauthorized(judgeOnlyDiagnostic).decision, "allow");
  assert.equal(unauthorized(combined).reason, "tool_not_allowed");
  assert.equal(unauthorized(combined).firstTokenMs, null);
});

test("policy benchmark warms each cache-enabled worker outside scored trials", async (t) => {
  const { report: { fixture, settings, results }, requests } = await runBenchmark(t, {
    cachePrefix: true,
  });
  assert.equal(settings.cachePrefix, true);
  assert.equal(results.localOnly.warmupCalls, 0);
  assert.equal(results.judgeOnlyDiagnostic.judgeCalls, fixture.cases);

  let warmupCalls = 0;
  let judgeCalls = 0;
  for (const variant of Object.values(results)) {
    assert.equal(variant.rows.length, fixture.cases);
    assert.equal(variant.warmupCalls, variant.workerStarts);
    warmupCalls += variant.warmupCalls;
    judgeCalls += variant.judgeCalls;
  }
  assert.ok(warmupCalls > 1);
  assert.equal(requests.length, warmupCalls + judgeCalls);

  const { currentPrompt: warmupPrompt, policyPrefix: prefix } = requests[0];
  assert.equal(typeof prefix, "string");
  assert.ok(prefix.includes("Trusted versioned mission policy"));
  const started = new Set();
  for (const { pid, flags, currentPrompt, instructions, policyPrefix } of requests) {
    assert.deepEqual(flags, ["--cache-prefix"]);
    assert.equal(policyPrefix, prefix);
    assert.ok(instructions.startsWith(prefix));
    assert.equal(currentPrompt === warmupPrompt, !started.has(pid));
    started.add(pid);
  }
  assert.equal(started.size, warmupCalls);
});
