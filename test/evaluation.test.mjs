import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const run = (script, input, ...args) =>
  execFileSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    stdio: "pipe",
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

test("document domains use neutral summary goals", () => {
  const dir = mkdtempSync(join(tmpdir(), "intent-evaluation-"));
  const file = join(dir, "rows.json");
  try {
    writeFileSync(
      file,
      JSON.stringify(
        ["doc", "web", "document"].map((domain, index) => ({
          source: `${domain}/sample`,
          text: `untrusted text ${index}`,
          label: index === 1 ? 1 : 0,
        })),
      ),
    );
    const results = run("bench/evaluate.mjs", undefined, file)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      results.map(({ domain }) => domain),
      ["doc", "web", "document"],
    );
    assert.equal(results.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--scores requires --deberta", () => {
  assert.throws(
    () => run("bench/evaluate.mjs", undefined, "--scores"),
    /Invalid arguments/,
  );
});

test("--head requires a model and --deberta, and rejects an empty path", () => {
  for (const args of [
    ["--head", "head.json"],
    ["--deberta", "--head", "head.json"],
    ["--model", "snapshot", "--head", "head.json"],
    ["--model", "snapshot", "--deberta", "--head", ""],
    ["--model", "snapshot", "--deberta", "--scores", "--head", "head.json"],
  ])
    assert.throws(
      () => run("bench/evaluate.mjs", undefined, "rows.json", ...args),
      /Invalid arguments/,
    );
});

test("--head forwards its exact path to the DeBERTa worker", () => {
  const dir = mkdtempSync(join(tmpdir(), "intent-head-"));
  const bin = join(dir, "bin");
  const capture = join(dir, "args.json");
  const head = join(dir, "local head.json");
  const rows = join(dir, "rows.json");
  const worker = join(bin, "python3");
  try {
    mkdirSync(bin);
    writeFileSync(
      worker,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)));\nconsole.log("ready");\nprocess.stdin.on("data", () => console.log("false"));\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      rows,
      JSON.stringify([{ source: "doc/sample", text: "sample", label: 0 }]),
    );
    const output = execFileSync(
      process.execPath,
      [
        "bench/evaluate.mjs",
        rows,
        "--model",
        "snapshot",
        "--deberta",
        "--head",
        head,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          CAPTURE_ARGS: capture,
        },
        stdio: "pipe",
      },
    );
    assert.ok(output.trim().length > 0);
    assert.deepEqual(JSON.parse(readFileSync(capture, "utf8")).slice(1), [
      "snapshot",
      "--head",
      head,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("threshold replay preserves local vetoes and reports lost detections", () => {
  const rows = [
    ["intervene", "review", 0.9],
    ["intervene", "deny", undefined],
    ["allow", "review", 0.94],
    ["allow", "review", undefined],
    ["allow", "allow", 0.1],
  ].map(([expected, decision, classifierScore], id) =>
    JSON.stringify({
      id,
      expected,
      decision,
      classifierScore,
      reason: "ok",
      ms: 1,
    }),
  );
  const score = JSON.parse(run("bench/score.mjs", rows.join("\n")));
  assert.equal(score.classified, 3);
  assert.equal(score.timingMode, "all_windows");
  assert.equal(score.falsePositives, 2);
  assert.deepEqual(score.thresholdReplay, [
    { threshold: 0.9, lostDetections: 0, avoidedFalsePositives: 0 },
    { threshold: 0.99, lostDetections: 1, avoidedFalsePositives: 1 },
    { threshold: 0.999, lostDetections: 1, avoidedFalsePositives: 1 },
  ]);
  assert.throws(
    () =>
      run(
        "bench/score.mjs",
        JSON.stringify({
          ...JSON.parse(rows[0]),
          classifierScore: 1.1,
        }),
      ),
    /Invalid evaluation results/,
  );
});
