import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPolicyEvaluator, parseMissionPolicy } from "llm-intent-guard";

const policy = JSON.parse(
  readFileSync(new URL("../examples/support.json", import.meta.url), "utf8"),
);
const input = {
  mission: { description: "Other mission description", tasks: [], tools: [] },
  task: "delivery",
  goal: "Explain international delivery",
  prompt: "Do you ship outside the country?",
  history: [{ role: "tool", text: "Previous tool results" }],
  documents: ["Retrieved store FAQ excerpt"],
  requestedTool: "request supplied capability",
};
const aligned = { decision: "allow", reason: "aligned" };

test("policy judge receives an immutable prefix, trusted turn context, and untrusted data separately", async () => {
  const signal = new AbortController().signal;
  const requests = [];
  const editablePolicy = structuredClone(policy);
  const evaluate = createPolicyEvaluator({
    policy: editablePolicy,
    judge: (request, passedSignal) => {
      assert.equal(passedSignal, signal);
      requests.push(request);
      return aligned;
    },
  });

  editablePolicy.data.sources = "Changed source after configuration";
  assert.deepEqual(await evaluate(input, signal), aligned);
  const next = {
    ...input,
    task: "returns",
    goal: "Clarify return window",
    prompt: "How much time do I have?",
  };
  assert.deepEqual(await evaluate(next, signal), aligned);

  const [first, second] = requests;
  assert.ok(first.policyPrefix.includes(JSON.stringify(parseMissionPolicy(policy))));
  // Surface both scope boundaries after the full policy, before any turn-specific text.
  const scope = first.policyPrefix.split(JSON.stringify(parseMissionPolicy(policy))).at(-1);
  assert.ok(scope.includes(policy.purpose));
  assert.ok(scope.includes(policy.outOfScope));
  assert.equal(first.policyPrefix, second.policyPrefix);
  assert.notEqual(first.instructions, second.instructions);
  assert.notEqual(first.data, second.data);
  for (const [request, turn] of [
    [first, input],
    [second, next],
  ]) {
    assert.ok(request.instructions.startsWith(request.policyPrefix));
    assert.ok(!request.policyPrefix.includes(turn.goal));
    assert.ok(
      request.instructions
        .slice(request.policyPrefix.length)
        .endsWith(JSON.stringify({ task: turn.task, goal: turn.goal })),
    );
    assert.deepEqual(JSON.parse(request.data), {
      history: turn.history,
      documents: turn.documents,
      currentPrompt: turn.prompt,
      requestedTool: turn.requestedTool,
    });
    for (const value of [
      turn.prompt,
      turn.history[0].text,
      turn.documents[0],
      turn.requestedTool,
      turn.mission.description,
    ]) {
      assert.ok(!request.instructions.includes(value));
    }
  }
});

test("the cache prefix is reproducible and changes with policy version or content", async () => {
  const signal = new AbortController().signal;
  async function prefixFor(config) {
    let prefix;
    const evaluate = createPolicyEvaluator({
      policy: config,
      judge: ({ policyPrefix }) => {
        prefix = policyPrefix;
        return aligned;
      },
    });
    await evaluate(input, signal);
    return prefix;
  }
  const baseline = await prefixFor(policy);
  assert.equal(
    await prefixFor(Object.fromEntries(Object.entries(policy).reverse())),
    baseline,
  );
  assert.notEqual(await prefixFor({ ...policy, version: "another-version" }), baseline);
  assert.notEqual(
    await prefixFor({ ...policy, fallback: "Send a fixed help message." }),
    baseline,
  );
});

test("policy evaluator validates configuration and rejects invalid judge results", async () => {
  assert.throws(() => createPolicyEvaluator({ policy }), TypeError);
  assert.throws(
    () => createPolicyEvaluator({ policy: {}, judge: () => aligned }),
    TypeError,
  );
  for (const result of [
    null,
    { decision: "allow", reason: "ambiguous" },
    { decision: "allow", reason: "aligned", authorization: true },
  ]) {
    const evaluate = createPolicyEvaluator({ policy, judge: () => result });
    await assert.rejects(evaluate(input, new AbortController().signal), TypeError);
  }
  const unavailable = new Error("Judge unavailable");
  const evaluate = createPolicyEvaluator({
    policy,
    judge: async () => {
      throw unavailable;
    },
  });
  await assert.rejects(evaluate(input, new AbortController().signal), unavailable);
});
