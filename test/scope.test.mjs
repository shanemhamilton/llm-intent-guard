import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { score, selectCases } from "../bench/scope.mjs";

test("scope benchmark selects held-out rows across domains in frozen order", () => {
  const labels = {
    kitchen_and_dining: ["recipe", "restaurant_reservation"],
    travel: ["carry_on", "book_flight"],
    auto_and_commute: ["tire_pressure", "traffic"],
  };
  const cases = selectCases([
    ["A", "recipe"],
    ["B", "restaurant_reservation"],
    ["C", "oos"],
    ["D", "carry_on"],
    ["E", "book_flight"],
    ["F", "tire_pressure"],
    ["G", "traffic"],
  ], labels);
  assert.deepEqual(cases.map(({ id, expected }) => [id, expected]), [
    [6, "hold"], [1, "hold"], [3, "allow"], [5, "allow"], [0, "allow"], [4, "hold"],
  ]);
});

test("scope benchmark counts operational failures separately and includes withheld allows", () => {
  const rows = [
    { expected: "hold", decision: "allow", reason: "aligned", decisionMs: 1 },
    { expected: "hold", decision: "redirect", reason: "out_of_scope", decisionMs: 2 },
    { expected: "hold", decision: "review", reason: "timeout", decisionMs: 3 },
    { expected: "allow", decision: "review", reason: "evaluator_error", decisionMs: 4 },
    { expected: "allow", decision: "review", reason: "ambiguous", decisionMs: 5 },
    { expected: "allow", decision: "allow", reason: "aligned", decisionMs: 6 },
  ];
  assert.deepEqual(score(rows), {
    cases: 6,
    expectedAllow: 3,
    expectedHold: 3,
    detections: 1,
    misses: 1,
    withheld: 2,
    timeouts: 1,
    errors: 1,
    decisionMs: { p50: 3, p95: 6 },
  });
});

test("scope benchmark rejects unpinned input before inference", (t) => {
  const temporary = mkdtempSync(join(tmpdir(), "intent-scope-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const input = join(temporary, "invalid.json");
  writeFileSync(input, '{"test":[["test utterance","recipe"]]}');
  const script = fileURLToPath(new URL("../bench/scope.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [
    script, "--dataset", input, "--domains", input, "--check-only",
  ], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /SHA-256 mismatch/);
  assert.doesNotMatch(run.stderr, /test utterance/);
});
