import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { applyRule, capabilityFor, ruleFor } from "../dist/enforcement.js";
import { parseMissionPolicy } from "../dist/policy.js";

const bounded = JSON.parse(readFileSync(new URL("../examples/support.json", import.meta.url)));
const action = JSON.parse(readFileSync(new URL("../examples/action.json", import.meta.url)));
const observe = {
  task: "delivery",
  capability: "informational",
  handling: "observe",
  threshold: 0.5,
};
const review = { ...observe, handling: "review" };
const deny = { ...observe, handling: "deny" };
const approvalWrite = action.tools[0];
const read = { ...approvalWrite, id: "read", operation: "read", approval: false };

test("preserves older policies and freezes detached exact-match enforcement rules", () => {
  const legacy = parseMissionPolicy(JSON.stringify(bounded));
  assert.deepEqual(legacy, bounded);
  assert.equal(Object.hasOwn(legacy, "enforcement"), false);
  assert.equal(ruleFor(legacy, "delivery", "informational"), undefined);

  const rule = { ...observe };
  const input = {
    ...bounded,
    tools: [read],
    enforcement: [rule, { ...deny, capability: "read" }],
  };
  const policy = parseMissionPolicy(input);
  assert.deepEqual(parseMissionPolicy(JSON.stringify(input)), policy);
  assert.ok(Object.isFrozen(policy.enforcement));
  assert.ok(Object.isFrozen(policy.enforcement[0]));
  rule.handling = "deny";
  input.enforcement.length = 0;
  assert.deepEqual(ruleFor(policy, "delivery", "informational"), observe);
  assert.equal(ruleFor(policy, "delivery", "read").handling, "deny");
  assert.equal(ruleFor(policy, "Delivery", "informational"), undefined);
  assert.equal(ruleFor(policy, "returns", "informational"), undefined);
  const rag = parseMissionPolicy({ ...bounded, profile: "rag", enforcement: [observe] });
  assert.deepEqual(rag.enforcement, [observe]);
});

test("checks rule fields, duplicates and feasible capabilities", () => {
  const restricted = { ...bounded, tools: [read] };
  for (const [entry, field] of [
    [{ ...review, task: "Delivery" }, /\.task:/],
    [{ ...review, task: "delivery " }, /\.task:/],
    [{ ...review, capability: "execute" }, /\.capability:/],
    [{ ...review, capability: "write" }, /\.capability:/],
    [{ ...review, capability: "high" }, /\.capability:/],
    [{ ...observe, capability: "read" }, /\.handling:/],
    [{ ...review, handling: "allow" }, /\.handling:/],
    [{ ...review, extra: true }, /unexpected or missing fields/],
  ]) {
    assert.throws(() => parseMissionPolicy({ ...restricted, enforcement: [entry] }), field);
  }
  const actionObserve = { ...observe, task: "prepare_ticket" };
  assert.throws(
    () => parseMissionPolicy({ ...action, enforcement: [actionObserve] }),
    /\.handling:/,
  );
  assert.throws(
    () => parseMissionPolicy({ ...bounded, enforcement: [review, deny] }),
    /unique/,
  );
  assert.throws(
    () => parseMissionPolicy({ ...bounded, enforcement: undefined }),
    /expected an array/,
  );
  assert.throws(
    () => parseMissionPolicy({ ...bounded, enforcement: Array(1) }),
    /dense array/,
  );
  const accessor = Object.defineProperty({ ...bounded }, "enforcement", {
    enumerable: true,
    get: () => assert.fail("must never read the accessor"),
  });
  assert.throws(() => parseMissionPolicy(accessor), /expected an own data property/);
  const json = JSON.stringify({ ...bounded, enforcement: [review] });
  const duplicateThreshold = json.replace(
    '"threshold":0.5',
    '"\\u0074hreshold":1,"threshold":0.5',
  );
  const duplicateEnforcement = json.replace(
    '"enforcement":',
    '"enforcement":[],"\\u0065nforcement":',
  );
  assert.throws(() => parseMissionPolicy(duplicateThreshold), /duplicate fields/);
  assert.throws(() => parseMissionPolicy(duplicateEnforcement), /duplicate fields/);
});

test("classifies configured tools by exact ID, impact and approval", () => {
  const policy = parseMissionPolicy({
    ...action,
    tools: [
      approvalWrite,
      read,
      { ...read, id: "approvalRead", approval: true },
      { ...read, id: "highImpactRead", impact: "high", approval: true },
      { ...approvalWrite, id: "ordinaryWrite", approval: false },
    ],
    enforcement: ["informational", "read", "write", "high"].map((capability) => ({
      ...review,
      task: "submit_ticket",
      capability,
    })),
  });
  assert.equal(capabilityFor(policy), "informational");
  assert.equal(capabilityFor(policy, "read"), "read");
  assert.equal(capabilityFor(policy, "ordinaryWrite"), "write");
  assert.equal(capabilityFor(policy, approvalWrite.id), "high");
  assert.equal(capabilityFor(policy, "approvalRead"), "high");
  assert.equal(capabilityFor(policy, "highImpactRead"), "high");
  for (const invalid of ["", "Read", " read", "constructor"]) {
    assert.throws(() => capabilityFor(policy, invalid), TypeError);
  }
});

test("applies inclusive thresholds and only strengthens semantic verdicts", () => {
  for (const threshold of [0, -0.5, 1.01, Infinity, NaN, "0.5", null]) {
    const input = { ...bounded, enforcement: [{ ...review, threshold }] };
    assert.throws(() => parseMissionPolicy(input), /\.threshold:/);
  }
  for (const threshold of [Number.MIN_VALUE, 1]) {
    const input = { ...bounded, enforcement: [{ ...review, threshold }] };
    assert.equal(parseMissionPolicy(input).enforcement[0].threshold, threshold);
  }
  for (const [decision, atReview, atDeny] of [
    ["allow", "review", "deny"],
    ["redirect", "review", "deny"],
    ["review", "review", "deny"],
    ["deny", "deny", "deny"],
  ]) {
    const verdict = { decision, reason: "existing_reason" };
    assert.equal(applyRule(undefined, verdict, 1), verdict);
    assert.equal(applyRule(observe, verdict, 1), verdict);
    for (const [rule, expected] of [
      [review, atReview],
      [deny, atDeny],
    ]) {
      assert.equal(applyRule(rule, verdict, 0.499), verdict);
      assert.deepEqual(applyRule(rule, verdict, 0.5), {
        decision: expected,
        reason: decision === expected ? verdict.reason : "risk_threshold",
      });
    }
  }
});
