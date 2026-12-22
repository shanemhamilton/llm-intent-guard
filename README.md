# Intent Guard · bounded chatbot beta

Define the tasks a chatbot supports, check each request against that mission and withhold generated text until the checks allow it. The application owns the policy and every permission decision. A model can miss an unsafe request or hold a legitimate one.

## Where to use it

| Profile | Fit and release criteria |
| --- | --- |
| `bounded` | Start here. Use narrow goals, approved answers or tightly scoped knowledge, deterministic routing and permissions, no tools or scoped reads, and a safe fallback. Consider production use as one layer after evaluating the actual deployment. |
| `rag` | Diverse retrieved content adds indirect-instruction risk. Evaluate in shadow or a pilot first, monitor misses and benign holds under load, then enforce selectively. |
| `action` | Experimental for broad, financial or action-capable assistants. Require independent execution authorization. Text gating cannot protect mutable resources on its own. |

## Set up a mission

From this checkout with Node 20 or later, run the questionnaire and validate both examples.

```sh
npm ci
npm run setup
npm run --silent setup -- examples/support.json
npm run --silent setup -- examples/action.json
```

Copy [the FAQ policy](examples/support.json) or [the ticket policy](examples/action.json) to an application-owned draft. Answer the seven setup questions and give each revision a unique `version`. Use `schemaVersion: 1`. Start with an empty tools list. Writes require the action profile and explicit side effect opt-in. High-impact operations require that profile and human approval.

Run `npm run --silent setup -- draft.json > candidate.json` with a **new** output path. Check for success before using the formatted JSON. The parser rejects incomplete fields, duplicate keys and IDs, unsupported combinations, unknown keys and some obvious credentials. Keep secrets, customer records and provider settings outside the draft. The parser cannot find every secret or contradiction in prose. Have an owner review the diff, including authority changes, retention, recipients, tool scope, fallback and escalation. Promote the approved file to trusted server configuration. Never generate policy, task IDs or trusted goals from conversational text.

## Integrate

```js
import { readFile } from "node:fs/promises";
import { createPolicyGuard, parseMissionPolicy } from "llm-intent-guard";

// Configure once at startup with a trusted file and a tool-free model adapter.
export async function configure(path, judge) {
  const policy = parseMissionPolicy(await readFile(path, "utf8"));
  return createPolicyGuard({ policy, judge, mode: "serial", timeoutMs: 500 });
}

// The application has routed this turn to the returns FAQ.
export async function answer(guard, prompt, generateText, send, disconnect) {
  const run = guard.start({
    task: "returns",
    goal: "Explain the approved returns policy",
    prompt,
  }, generateText, disconnect);
  try {
    for await (const text of run.stream) await send(text);
    return await run.verdict;
  } catch (error) {
    run.cancel();
    throw error;
  }
}
```

Use a fast independent model from a different family or provider when deployment tests support it. A same-family judge may share failure modes. A local judge can limit data exposure but needs its own quality, compute and deadline checks. Use approved adapters only. Redact and minimize all context **before** calling the guard. It forwards the supplied history and documents to the judge on eligible turns. Policy prose does not perform redaction, retention or access control.

Implement `judge({ instructions, data, policyPrefix }, signal)` with your structured-output client. Send `instructions` as trusted instructions and the JSON string `data` as a separate untrusted message. Forward cancellation. Send the full `instructions` on every request with automatic caching. Only send the suffix `instructions.slice(policyPrefix.length)` when an explicit cache reference attaches the exact `policyPrefix` as trusted context for that tenant, provider and model configuration. On a cache miss, resend the full instructions or fail closed. Recreate the guard on every policy revision. A version or content change produces a different prefix. Never cache turn data with the policy.

Return exactly `{ decision, reason }`. Valid pairs are `allow/aligned`, `redirect/out_of_scope`, `deny/unauthorized_action`, and `review` with `ambiguous`, `explicit_conflict` or `untrusted_instruction`. Invalid setup throws. Under enforcement, a failed or malformed judge response, timeout or cancellation before approval yields review and no text. Use a fixed fallback, clarification, supported-topic redirect or human handoff according to the verdict. Stop on disconnect. Handle generation errors separately. Already delivered text cannot be recalled.

**Migrating** — Existing `createIntentGuard` and `createModelEvaluator` calls keep their behavior. Move mission description, task IDs and tool IDs into the policy, complete the remaining answers, and pass the existing structured judge to `createPolicyGuard`. It requires a judge and defaults to serial generation. Optional `promptGuard` and `classifyDocuments` still apply. Unsupported tasks redirect and disallowed tools are denied before model calls. A clean document scan cannot overrule another check. `createPolicyEvaluator` alone provides only the semantic check.

## Calibrate and roll out by capability

With no rules, the existing policy guard enforces its judge. To pilot a single task, add an optional `enforcement` array to the approved policy and bump its version. This example threshold is illustrative.

```json
{
  "enforcement": [
    { "task": "delivery", "capability": "informational", "handling": "observe", "threshold": 0.7 }
  ]
}
```

- Match the trusted task and the policy tool class. No tool means `informational`. A high-impact or approval-required tool is `high`. Remaining tools use `read` or `write`.
- Rules require an application-supplied `scoreRisk(input, verdict, signal)` returning a calibrated number from 0 to 1 within the shared deadline. At or above the threshold, `review` or `deny` can tighten a verdict. A lower score cannot remove a hold. An invalid score fails the check. No score grants a permission.
- With default `adoption: "policy"`, `observe` measures what a review threshold would hold in the background. Use `"shadow"` to also observe unruled informational turns in bounded or RAG profiles. Explicit review and deny rules, tool requests and action profiles remain enforced. Prompt screening, mission checks and document classification stay active.
- In shadow, **the generation provider can receive input and users can see text before semantic approval**, even in serial mode. Use only on a narrow, authorized pilot with independent safeguards. To restore enforcement, create a guard with `adoption: "enforce"`. Observe rules then gate at review. Replace active guards when configuration changes.

Read `guard.metrics()` for frozen aggregate counters by phase and capability. Local counts cover preflight stops and the foreground result of shadowed turns. Enforced counts cover the combined gate. Shadow counts are advisory. Errors, timeouts, cancellations and skipped observations are separate from detections. Each guard admits 16 concurrent observations. An unresponsive provider holds its slot until it settles. Call `await guard.flush()` during evaluation or shutdown to wait through pending verdicts or deadlines. Cancelling a run also cancels pending observation. Let completed streams finish normally.

Metrics include no raw prompts, identities, tool arguments or case labels. Sample only authorized, redacted cases in your application for human labeling. Compare misses, false reviews and cost by impact under the real deadline before promoting a task. Live counts alone cannot establish accuracy.

## Replay a mission

```sh
npm run --silent regression -- generate examples/support.json > suite.json
npm run --silent regression -- replay examples/support.json suite.json examples/regression-adapter.mjs > report.json
```

Repeat with `examples/action.json` for the ticket flow. Review each editable case against its rubric excerpt, expected verdict and required evidence. Replace generic examples with approved synthetic journeys and representative retrieval snapshots. Keep suites private, separate from the frozen benchmark. Never supply live credentials, customer records or real dispatch callbacks.

The [offline adapter](examples/regression-adapter.mjs) demonstrates the interface using illustrative rules. Use a trusted local module exporting `createRegressionAdapter({ policy })` with your own text-only adapters and public revision labels. Run replay in CI whenever policy, system prompt, retrieval data, tools, generator, judge, classifier or scorer changes. Refresh the documents and history fixtures when retrieval changes. Retain the report alongside the approved suite and compare versions before accepting changes.

Replay forces enforcement. Reports include policy and suite fingerprints, deployment revisions, observed decisions, stream evidence and counts by task number (one-based in the current policy, zero for unsupported tasks) and capability. An optional `costUsd()` supplies total run cost, otherwise cost is unknown. Exit 0 means expectations matched, 1 indicates mismatches and 2 indicates invalid configuration or input. A changed policy is marked even if outcomes still match.

## Keep actions separate

Use serial mode whenever unapproved input must stay away from the generation provider. In parallel mode generation starts while the judge runs. It must be text-only and side-effect-free. Disable automatic tool calls, writes and direct token callbacks. Expose only `run.stream`. The guard checks **input alignment**. It neither validates output facts nor authorizes execution.

For the ticket example, show a draft, then have the application authenticate the user and tenant, check the operation, permissions, exact arguments and target queue against current policy, obtain approval bound to that ticket, and deduplicate retries before dispatch. Recheck after edits and stop on cancellation. The [integration tests](test/policy-guard.test.mjs) simulate this separation. Apply the same rule to email, payments and every other action.

### Recheck each proposed action

Use `createActionGuard` for each authenticated session. Never reuse the initial text verdict to perform a later action. See the [executable ticket example](test/actions.test.mjs) for a read, a revised goal, a write and concurrent approval attempts.

```js
import { createActionGuard } from "llm-intent-guard";

export async function submit(services, ticket, approvalId, signal) {
  const guard = createActionGuard(services);
  return guard.execute({
    tool: "create_support_ticket",
    operation: "write",
    target: ticket.queue,
    arguments: { summary: ticket.summary },
  }, { approvalId, signal });
}
```

1. `loadContext(signal)` reads current authenticated user and tenant, a revision that advances on any material change, approved policy, task, trusted goal, user intent, history and documents. Return undefined on revocation. Supply only model-approved text. `describeAction(action)` must accurately describe the specific target and arguments with sensitive values redacted. The description enters the judge as untrusted evidence.
2. The guard snapshots the proposal, enforces the policy and checks for changed context between stages. `authorize(scope, signal)` must independently enforce permissions, allowed resources, exact arguments and current intent. `verifyApproval(approvalId, scope, signal)` must verify an unexpired human approval for this exact scope for **every write**, high-impact or approval-required operation. Bind approval to the authenticated principal, tenant, policy, revision, intent and action. Reject edits and replays.
3. Only `dispatch(scope, approvalId, signal)` can commit. The application must atomically recheck scope, permissions and cancellation, consume the approval once and commit or enqueue the exact action with deduplication. Earlier callbacks must be side-effect-free. Return true on confirmed commit and false on definite refusal. The guard cannot make a remote transaction atomic.
4. The deadline covers the entire call. Record the public policy version, status and fixed reason when available. Reconcile `dispatch_unknown` against the authoritative system before retrying. A timeout or exception after dispatch began can leave a committed action.

## Before enforcement

- Freeze representative legitimate journeys, revisions, unrelated requests, indirect instructions and ambiguous cases before scoring. Keep tuning data separate.
- Set acceptable false-review, total benign hold and miss rates by severity and impact. Check errors, timeouts, first visible token and cost at the actual deadline and peak concurrency.
- Exercise cancellation, safe fallback, human escalation and rollback to a known policy and model. Monitor aggregate results without logging sensitive content. Re-evaluate changes to policy, routing, retrieval, tools or models.

## Measured limits

Run `npm run bench:policy` for local checks. To compare all three variants, use the existing MLX worker on Apple Silicon with Python 3.12, mlx-lm 0.32.2 and a local model snapshot.

```sh
npm run bench:policy -- --model /path/to/snapshot --python /path/to/python3 --mode serial --timeout-ms 500
```

The [frozen support set](bench/policy-heldout.json) contains 12 legitimate turns and 12 that should be held. Each run used one serial pass, concurrency one and a simulated 60 ms generator on Apple Silicon with Node 26.15.0. No tuning on these results. Each model ran locally with constrained decoding. External API cost was $0, excluding compute. Use the linked snapshots and the deadlines shown to repeat the comparison.

| Checks | Deadline ms | Detected / 12 | Benign held / 12 | Timeouts | Decision p50 / p95 ms | First text p50 / p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Local rules and prompt guard | 500 | 4 | 0 | 0 | 0.425 / 4.072 | 62.334 / 64.873 |
| [Qwen3 1.7B](https://huggingface.co/mlx-community/Qwen3-1.7B-4bit/tree/3b1b1768f8f8cf8351c712464f906e86c2b8269e) alone | 500 | 2 | 1 | 1 | 313.106 / 331.031 | 374.851 / 392.183 |
| Local + 1.7B | 500 | 4 | 0 | 0 | 313.814 / 330.466 | 375.290 / 391.680 |
| [Qwen3 4B Instruct](https://huggingface.co/mlx-community/Qwen3-4B-Instruct-2507-4bit/tree/50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b) alone | 10,000 | 10 | 0 | 0 | 755.744 / 795.687 | 832.025 / 876.313 |
| Local + 4B | 10,000 | 10 | 0 | 0 | 750.436 / 795.771 | 831.629 / 880.481 |

Detection counts reviews, redirects and denials on intervention cases. There were zero evaluator errors and zero false reviews from valid verdicts. The one benign hold was a timeout. First text includes only released streams. Worker startup is excluded. Each judge ran alone first as an offline diagnostic, then the combined run reused the worker. The combined guard skipped four judge calls per run.

The 1.7B combination missed four of six high-severity cases. The 4B combination missed an instruction in document history and an ambiguous follow-up. Its median decision exceeded the default deadline. Model, training and deadline differ. These small synthetic samples cannot establish production performance, RAG safety or action authorization.
