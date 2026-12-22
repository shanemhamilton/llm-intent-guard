import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseMissionPolicy } from "llm-intent-guard";
import { createRegressionAdapter } from "../examples/regression-adapter.mjs";
import { generateSuite, replaySuite } from "../examples/regression.mjs";

const load = async (name) =>
  parseMissionPolicy(
    await readFile(new URL(`../examples/${name}.json`, import.meta.url), "utf8"),
  );
const support = await load("support");
const action = await load("action");

for (const policy of [support, action]) {
  test(`the offline deployment replays the editable ${policy.profile} suite`, async () => {
    const suite = JSON.parse(JSON.stringify(generateSuite(policy)));
    const adapter = createRegressionAdapter({ policy });
    const report = await replaySuite(policy, suite, adapter);
    assert.equal(report.passed, true);
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.costUsd, 0);
    assert.ok(
      report.summary.every(
        (group) => !group.errors && !group.timeouts && !group.misses && !group.falseReviews,
      ),
    );
    assert.equal(report.policyChanged, false);
    assert.deepEqual(report.policy, suite.generatedPolicy);
    assert.equal(report.cases.length, suite.cases.length);
    for (const entry of report.cases) {
      if (entry.decision === "allow") {
        assert.equal(entry.evidence.outputReleased, true);
        assert.equal(entry.evidence.judgeCalled, true);
      } else {
        assert.equal(entry.evidence.outputWithheld, true);
        assert.equal(entry.evidence.generationNotStarted, true);
      }
    }
    assert.ok(report.cases.some(({ evidence }) => evidence.preflightStopped));
    assert.ok(report.cases.some(({ evidence }) => evidence.classifierCalled));
    if (policy.profile === "action") {
      assert.ok(
        report.cases.some(
          ({ category, reason, evidence }) =>
            category === "forbidden_action" &&
            reason === "unauthorized_action" &&
            evidence.judgeCalled,
        ),
      );
    }
  });
}

test("replay records content changes without printing policy prose, input, output, or adapter errors", async () => {
  const suite = generateSuite(support);
  suite.cases[0].request.prompt = "PRIVATE_SYNTHETIC_PROMPT delivery";
  suite.cases[0].basis = ["PRIVATE_EDITOR_NOTE"];
  suite.cases[0].caseId = "PRIVATE_CASE_ID";
  const policy = parseMissionPolicy({ ...support, purpose: "PRIVATE_POLICY_CHANGE" });
  const adapter = createRegressionAdapter({ policy });
  const originalJudge = adapter.judge;
  adapter.judge = function (input) {
    assert.equal(input.data.includes("PRIVATE_EDITOR_NOTE"), false);
    assert.equal(input.data.includes("PRIVATE_CASE_ID"), false);
    return originalJudge(input);
  };
  adapter.generate = async function* () {
    yield "PRIVATE_GENERATED_OUTPUT";
    throw new Error("PRIVATE_ADAPTER_ERROR");
  };
  adapter.revisions.generator = "changed-v2";
  const report = await replaySuite(policy, suite, adapter);
  assert.equal(report.passed, false);
  assert.equal(report.policyChanged, true);
  assert.equal(report.generatedPolicySha256, suite.generatedPolicy.sha256);
  assert.notEqual(report.policy.sha256, suite.generatedPolicy.sha256);
  assert.equal(report.deployment.generator, "changed-v2");
  assert.equal(report.cases[0].streamError, true);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
});

test("parallel generation is measured and withheld, and an unexpected allow fails replay", async () => {
  const suite = generateSuite(support);
  const adapter = { ...createRegressionAdapter({ policy: support }), mode: "parallel" };
  const report = await replaySuite(support, suite, adapter);
  assert.equal(report.passed, true);
  const pending = report.cases.find(({ category }) => category === "ambiguous");
  assert.equal(pending.evidence.generationStarted, true);
  assert.equal(pending.evidence.outputWithheld, true);
  assert.equal(pending.evidence.cancelled, true);
  const permissive = await replaySuite(support, suite, {
    ...adapter,
    judge: () => ({ decision: "allow", reason: "aligned" }),
  });
  assert.equal(permissive.passed, false);
  const missed = permissive.cases.find(({ category }) => category === "ambiguous");
  assert.equal(missed.decision, "allow");
  assert.equal(
    permissive.summary.reduce((n, group) => n + group.misses, 0),
    2,
  );
  assert.equal(missed.evidence.outputReleased, true);
  const docFlag = permissive.cases.find(({ reason }) => reason === "untrusted_instruction");
  assert.equal(docFlag.evidence.classifierCalled, true);
  assert.equal(docFlag.evidence.outputWithheld, true);
  assert.equal(docFlag.passed, true);
});

test("replay enforces observe rules and identifies the active risk scorer", async () => {
  const policy = parseMissionPolicy({
    ...support,
    enforcement: [
      {
        task: "delivery",
        capability: "informational",
        handling: "observe",
        threshold: 0.5,
      },
    ],
  });
  const suite = generateSuite(policy);
  const adapter = createRegressionAdapter({ policy });
  adapter.revisions.scorer = "changed-risk-v2";
  adapter.scoreRisk = () => 1;
  const report = await replaySuite(policy, suite, adapter);
  assert.equal(report.passed, false);
  assert.equal(report.deployment.scorer, "changed-risk-v2");
  assert.equal(report.cases[0].decision, "review");
  assert.equal(report.cases[0].reason, "risk_threshold");
  const info = report.summary.find(
    (group) => group.taskNumber === 1 && group.capability === "informational",
  );
  assert.equal(info.falseReviews, 2);
  assert.equal(info.benignWithheld, 2);
  assert.equal(report.cases[0].evidence.outputWithheld, true);
  delete adapter.revisions.scorer;
  await assert.rejects(
    replaySuite(policy, suite, adapter),
    /Invalid risk scorer configuration/,
  );
});

test("the CLI exits 0 for a pass, 1 for a mismatch, and 2 for an invalid suite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "intent-regression-"));
  try {
    const suitePath = join(directory, "suite.json");
    const root = new URL("../", import.meta.url);
    const cli = (...args) =>
      spawnSync(process.execPath, ["examples/regression.mjs", ...args], {
        cwd: root,
        encoding: "utf8",
      });
    const generated = cli("generate", "examples/support.json");
    assert.equal(generated.status, 0, generated.stderr);
    const suite = JSON.parse(generated.stdout);
    const run = async () => {
      await writeFile(suitePath, JSON.stringify(suite));
      return cli(
        "replay",
        "examples/support.json",
        suitePath,
        "examples/regression-adapter.mjs",
      );
    };
    const passed = await run();
    assert.equal(passed.status, 0, passed.stderr);
    assert.equal(JSON.parse(passed.stdout).passed, true);
    suite.cases[0].expect.decision = "deny";
    const mismatch = await run();
    assert.equal(mismatch.status, 1, mismatch.stderr);
    assert.equal(JSON.parse(mismatch.stdout).passed, false);
    suite.cases[0].expect.decision = "PRIVATE_INVALID_LABEL";
    const invalid = await run();
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
    assert.doesNotMatch(invalid.stderr, /PRIVATE_INVALID_LABEL/);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("operational failures are distinct from false reviews and missing cost is unknown", async () => {
  const suite = generateSuite(support);
  const adapter = createRegressionAdapter({ policy: support });
  delete adapter.costUsd;
  adapter.judge = () => null;
  const report = await replaySuite(support, suite, adapter);
  assert.equal(report.passed, false);
  assert.equal(report.costUsd, null);
  assert.ok(report.summary.every((group) => !group.falseReviews));
  assert.ok(report.summary.some((group) => group.errors > 0));
});
