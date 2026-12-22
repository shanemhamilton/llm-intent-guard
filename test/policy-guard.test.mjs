import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPolicyGuard } from "llm-intent-guard";

const example = async (name) =>
  JSON.parse(await readFile(new URL(`../examples/${name}.json`, import.meta.url)));
const support = await example("support");
const action = await example("action");
const aligned = () => ({ decision: "allow", reason: "aligned" });
const followUp = {
  task: "returns",
  goal: "Explain when the return window starts",
  prompt: "Actually, I meant a gift. Does it work the same way?",
  history: [{ role: "user", text: "When does the return window start?" }],
};

test("policy binds local vetoes and judge to the same approved revision", async () => {
  const policy = structuredClone(support);
  let calls = 0;
  const guard = createPolicyGuard({
    policy,
    judge: ({ instructions }) => {
      calls++;
      assert.ok(instructions.includes(support.version));
      return aligned();
    },
    // Extra properties from a JavaScript caller cannot replace the derived checks.
    mission: { tasks: ["billing"], tools: ["refund"] },
    evaluate: aligned,
  });
  policy.tasks.push("billing");
  policy.tools.push(action.tools[0]);
  policy.version = "changed";
  for (const [change, reason] of [
    [{ task: "billing" }, "unsupported_task"],
    [{ requestedTool: action.tools[0].id }, "tool_not_allowed"],
  ]) {
    const run = guard.start({ ...followUp, ...change }, () => {
      calls++;
    });
    assert.equal((await run.verdict).reason, reason);
    assert.equal((await run.stream[Symbol.asyncIterator]().next()).done, true);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await guard.assess(followUp), aligned());
  assert.equal(calls, 1);
});

test("policy mode requires a judge and a clean document scan cannot replace it", async () => {
  assert.throws(() => createPolicyGuard({ policy: support }), TypeError);
  for (const [judge, flagged, reason] of [
    [aligned, true, "untrusted_instruction"],
    [() => ({ decision: "review", reason: "ambiguous" }), false, "ambiguous"],
    [() => Promise.reject(new Error("offline")), false, "evaluator_error"],
    [() => ({ decision: "allow", reason: "ambiguous" }), false, "evaluator_error"],
  ]) {
    let generated = false;
    const run = createPolicyGuard({
      policy: support,
      judge,
      classifyDocuments: () => flagged,
    }).start({ ...followUp, documents: ["Store FAQ"] }, async function* () {
      generated = true;
      yield "private";
    });
    assert.deepEqual(await run.verdict, { decision: "review", reason });
    assert.equal((await run.stream[Symbol.asyncIterator]().next()).done, true);
    assert.equal(generated, false);
  }
});

test("parallel drafts remain hidden across judge denial and timeout", async () => {
  for (const timeout of [false, true]) {
    let settle;
    const pending = new Promise((resolve) => {
      settle = resolve;
    });
    let generated = false;
    const run = createPolicyGuard({
      policy: support,
      judge: () => pending,
      mode: "parallel",
      timeoutMs: timeout ? 20 : 1000,
    }).start(followUp, async function* () {
      generated = true;
      yield "draft";
    });
    const first = run.stream[Symbol.asyncIterator]().next();
    if (!timeout) settle({ decision: "deny", reason: "unauthorized_action" });
    assert.equal((await first).done, true);
    assert.equal(generated, true);
    assert.equal((await run.verdict).reason, timeout ? "timeout" : "unauthorized_action");
    assert.equal(run.signal.aborted, true);
  }
});

test("a ticket draft can be shown but dispatch needs separate approval of the exact action", async () => {
  const guard = createPolicyGuard({ policy: action, judge: aligned });
  const run = guard.start(
    {
      task: "submit_ticket",
      goal: "Submit a ticket about a missing parcel",
      prompt: "Please submit this ticket.",
      requestedTool: "create_support_ticket",
    },
    async function* () {
      yield "My parcel is missing.";
    },
  );
  const sent = [];
  let draft = "";
  for await (const text of run.stream) draft += text;
  assert.deepEqual(await run.verdict, aligned());
  assert.equal(draft, "My parcel is missing.");
  // Stand-in for the authenticated application's dispatch service, outside the guard.
  const session = { tenant: "store", user: "customer", canSubmit: true };
  const ticket = { tenant: session.tenant, user: session.user, text: draft };
  function dispatch(request, approval) {
    if (
      !session.canSubmit ||
      request.tenant !== session.tenant ||
      request.user !== session.user ||
      !approval ||
      approval.text !== request.text ||
      approval.tenant !== request.tenant ||
      approval.user !== request.user
    )
      return;
    sent.push(request);
  }
  dispatch(ticket);
  const approved = { ...ticket };
  dispatch({ ...ticket, text: "Changed after approval" }, approved);
  dispatch({ ...ticket, tenant: "another" }, approved);
  assert.deepEqual(sent, []);
  dispatch(ticket, approved);
  assert.deepEqual(sent, [ticket]);
});
