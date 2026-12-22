import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const benchmark = fileURLToPath(new URL("../bench/policy.mjs", import.meta.url));

test("policy benchmark isolates timeouts, flags malformed verdicts and keeps deterministic vetoes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "intent-policy-bench-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const python = join(directory, "test-worker");
  writeFileSync(
    python,
    `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const allow = '{"decision":"allow","reason":"aligned"}';
console.log("ready");
lines.on("line", (line) => {
  const { currentPrompt } = JSON.parse(JSON.parse(line).data);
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
    [benchmark, "--model", directory, "--python", python, "--timeout-ms", "300"],
    { timeout: 15_000 },
  );

  const { fixture, settings, results } = JSON.parse(stdout);
  const { localOnly, judgeOnlyDiagnostic, combined } = results;
  assert.equal(settings.externalApiCostUsd, 0);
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
