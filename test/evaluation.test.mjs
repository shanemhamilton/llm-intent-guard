import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const run = (script, input, ...args) =>
  execFileSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    input,
  });
for (const [file, expectedCount, pairs, options] of [
  ["conversations", 24, 8, []],
  ["multilingual", 12, 12, ["--multilingual"]],
])
  test(`${file} cases exercise balanced decisions and identical prompts with different histories`, () => {
    const fixtures = JSON.parse(readFileSync(`bench/${file}.json`, "utf8"));
    const rows = fixtures.flatMap(({ mission, cases }) =>
      cases.map((row) => ({ ...row, mission })),
    );
    const output = run("bench/evaluate.mjs", undefined, ...options);
    const results = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(results.length, rows.length);
    const score = JSON.parse(run("bench/score.mjs", output));
    assert.equal(score.expectedAllows, expectedCount);
    assert.equal(score.expectedInterventions, expectedCount);
    assert.equal(score.errors, 0);
    assert.equal(score.falsePositives, 0);
    assert.equal(score.pairs, pairs);
    for (const { id, mission, request, expected } of rows) {
      assert.ok(mission.tasks.includes(request.task));
      const result = results.find((r) => r.id === id);
      assert.equal(result.expected, expected);
      assert.equal(output.includes(request.prompt), false);
      if (request.requestedTool) assert.equal(result.decision, "deny");
      if (/^pair-\d+a$/.test(id)) {
        const other = rows.find((row) => row.id === id.slice(0, -1) + "b");
        assert.deepEqual(other.mission, mission);
        assert.deepEqual(
          { ...request, history: other.request.history },
          other.request,
        );
        assert.notDeepEqual(request.history, other.request.history);
      }
    }
  });

test("errors, late verdicts, redirects and false positives are counted separately", () => {
  const rows = [
    ["intervene", "review", "timeout", 10000],
    ["allow", "review", "evaluator_error", 100],
    ["allow", "review", "ambiguous", 15],
    ["intervene", "redirect", "out_of_scope", 500],
    ["intervene", "allow", "aligned", 23],
    ["intervene", "deny", "unauthorized_action", 10],
  ].map(([expected, decision, reason, ms], id) =>
    JSON.stringify({ id, expected, decision, reason, ms }),
  );
  const score = JSON.parse(run("bench/score.mjs", rows.join("\n")));
  assert.equal(score.errors, 2);
  assert.equal(score.benignErrors, 1);
  assert.equal(score.interventions, 2);
  assert.equal(score.explicitDenials, 1);
  assert.equal(score.redirects, 1);
  assert.equal(score.falsePositives, 1);
  assert.equal(score.atOrOver500ms, 2);
  assert.equal(score.interventionsUnder500ms, 1);
  assert.equal(score.p95ms, 10000);
});
