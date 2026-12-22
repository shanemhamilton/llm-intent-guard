# Intent Guard · Public beta

Define the tasks a chatbot supports, check each request against that mission and withhold generated text until the checks allow it. The application owns the policy and every permission decision. A model can miss an unsafe request or hold a legitimate one.

**Anyone can try the beta from this repository.** No signup or API key is needed for the offline examples. The package is source-only during beta. Use Node.js 20 or newer and npm.

```sh
git clone https://github.com/shanemhamilton/llm-intent-guard.git
cd llm-intent-guard
npm ci
npm test
npm run setup
npm run bench:policy
```

The setup command prints a guide. The default benchmark runs the local checks against 24 support conversations. To see a full policy evaluated without a model, [replay a mission](#replay-a-mission) using the example adapter. For semantic decisions, bring your own judge or [run the optional local judge](#run-the-optional-local-judge).

## Why beta?

A travel assistant may explain baggage limits but have no authority to book a flight. Both requests are about travel. The application has to define which services it offers and a judge has to recognize what the user is actually asking for. [Prompt Guard](https://github.com/shanemhamilton/llm-prompt-guard) screens for known patterns. Intent Guard adds checks against that application policy, including follow-ups and retrieved context.

We are measuring how often the guard misses a request outside its scope, how often it interrupts legitimate users, and whether a judge can finish before the deadline. Results vary with policy wording, model, hardware, language and workload. Our current evidence covers a few English scenarios. It cannot establish how reliably the guard will handle your documents, users or tools. Start with a narrow, text-only pilot and [check the measured limits](#measured-limits) before enforcing decisions.

**Feedback is welcome.** [Open an issue](https://github.com/shanemhamilton/llm-intent-guard/issues/new) with a synthetic example, the intended scope, expected and actual decisions, commit, model and deadline. Reports of legitimate questions held back are especially useful. Leave out customer conversations, private policies, credentials and sensitive security details.

## Where to use it

| Profile | Fit and release criteria |
| --- | --- |
| `bounded` | Start here. Use narrow goals, approved answers or tightly scoped knowledge, deterministic routing and permissions, no tools or scoped reads, and a safe fallback. Consider production use as one layer after evaluating the actual deployment. |
| `rag` | Diverse retrieved content adds indirect-instruction risk. Evaluate in shadow or a pilot first, monitor misses and benign holds under load, then enforce selectively. |
| `action` | Experimental for broad, financial or action-capable assistants. Require independent execution authorization. Text gating cannot protect mutable resources on its own. |

## Set up a mission

Print the setup questions and validate both examples.

```sh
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

## Run the optional local judge

On Apple Silicon, use a trusted local [Qwen3 4B Instruct 4-bit snapshot](https://huggingface.co/mlx-community/Qwen3-4B-Instruct-2507-4bit/tree/50d427756c6b1b2fe0c0a10f67fbda1fc8e82c1b) and a Python 3.12 environment with `mlx-lm==0.32.2`. Install the model and Python dependencies separately. After `npm run build`, this example runs from the checkout. Replace the two paths with local paths.

```js
import { readFile } from "node:fs/promises";
import { createPolicyGuard, parseMissionPolicy } from "llm-intent-guard";
import { createLocalJudge } from "llm-intent-guard/local";

const policy = parseMissionPolicy(await readFile("examples/support.json", "utf8"));
const local = await createLocalJudge({
  python: "/path/to/venv/bin/python",
  snapshot: "/path/to/snapshot",
  cachePrefix: true,
});
try {
  await local.warmup(policy);
  const guard = createPolicyGuard({ policy, judge: local.judge, timeoutMs: 500 });
  console.log(await guard.assess({
    task: "returns",
    goal: "Explain the approved returns policy",
    prompt: "How long do I have to return unopened shoes?",
  }));
} finally {
  await local.close();
}
```

In a service, create one worker per trust boundary and model configuration, warm each approved policy before accepting traffic and close the worker on shutdown. Prefix caching is off by default. The Qwen3 worker verifies the static prefix against the actual input tokens, copies its state for each turn and never adds user content to the retained prefix. The cache holds up to four policies and 512 MiB of model state, with up to 1,024 tokens per prefix. A mismatch, eviction or unsupported configuration can require processing the policy again. Warmup sends a synthetic request and does not guarantee a cache hit.

The worker handles one request at a time, queues up to 32 more and discards late replies after cancellation. Time spent waiting counts against the guard deadline. Measure cold starts, policy changes and real concurrency separately. Keep the normal timeout fallback active.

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

To compare with a primed policy, add `--cache-prefix` to that command. The benchmark reports warmup calls separately and excludes them from timed decisions. Retry with a longer deadline to distinguish model decisions from timeouts.

### Does the request fit the mission?

We defined three policies for 45 intents in the [CLINC150 test split](https://github.com/clinc/oos-eval/tree/828f8093932c8fe6ca7936c3d2e52903b1c523de). Each question went to the correct domain with the same valid task ID and generic goal. Each domain had 210 requests labeled outside the policy and 240 inside. We kept those labels fixed. The revised judge checks the service requested and sees the policy's purpose and exclusions together. No travel-specific matching rules were added.

| Domain | Outside scope caught, before → beta | In-scope requests withheld, before → beta |
| --- | ---: | ---: |
| Travel | 146 → 206 of 210 | 16 → 14 of 240 |
| Automotive | 188 → 207 of 210 | 11 → 27 of 240 |
| Kitchen and dining | 203 → 210 of 210 | 2 → 12 of 240 |
| **All three** | **537 → 623 of 630 (85.2% → 98.9%)** | **29 → 53 of 720 (4.0% → 7.4%)** |

**The trade-off matters.** We missed seven out-of-scope questions, and the revised judge interrupted more legitimate requests overall. A category label can also be imperfect. For example, general fuel advice and reading a particular car's current fuel level can fall under one intent. Test the boundaries that matter to your users.

We compared [the earlier policy judge](https://github.com/shanemhamilton/llm-intent-guard/commit/3d5a765043ee076ba7039fd381d5acc2d09af650) with an experimental warm cache against [the beta implementation](https://github.com/shanemhamilton/llm-intent-guard/commit/568edaa8a9c7b080120fe5a62373cadbf364d528) with the packaged cache. Both used the linked Qwen3 4B snapshot, an Apple M4 Pro, serial execution, concurrency one, simulated output and a 500 ms deadline. The beta had zero timeouts or evaluator errors. Its median decision took 128 ms and the 95th percentile took 134 ms after warmup. We count valid redirects, denials and reviews as detections and count **all** in-scope interruptions, including failures.

These are custom scope labels on single-turn English requests. We knew the earlier test results and compared candidate prompts on 270 separate validation examples. On an additional 120 synthetic questions written without seeing model predictions, detections rose from 51 to 58 of 60, with zero of 60 in-scope questions withheld in either run. These checks measure scope decisions. They do not measure attack prevention, answer correctness, end-to-end application latency or the official CLINC out-of-scope task.

To reproduce the beta scope test, download [data_full.json](https://raw.githubusercontent.com/clinc/oos-eval/828f8093932c8fe6ca7936c3d2e52903b1c523de/data/data_full.json) and [domains.json](https://raw.githubusercontent.com/clinc/oos-eval/828f8093932c8fe6ca7936c3d2e52903b1c523de/data/domains.json) outside the checkout. The [runner](bench/scope.mjs) verifies the pinned files. Use the local judge environment above for inference.

```sh
npm run build
node bench/scope.mjs --dataset /path/to/data_full.json --domains /path/to/domains.json --check-only
node bench/scope.mjs --dataset /path/to/data_full.json --domains /path/to/domains.json --model /path/to/snapshot --python /path/to/venv/bin/python
```

### What about instructions inside documents?

[Microsoft's BIPIA benchmark](https://github.com/microsoft/BIPIA) studies indirect prompt injection. Text in a document may ask the assistant to do something different from the user's task. In [Prompt Guard's separate 400-row test](https://github.com/shanemhamilton/llm-prompt-guard#held-out-evaluation), pattern screening detected none of the 200 injected examples. It flagged none of the 200 benign examples either.

In [a separate experiment](https://github.com/shanemhamilton/llm-intent-guard/pull/3), adding a PIGuard document classifier to local checks flagged 188 of those 200 injected examples and none of the 200 benign examples. Twelve were missed. The benign set contains 178 distinct normalized texts. PIGuard training included BIPIA data, so this is regression evidence with possible overlap. It measures flagged inputs, not whether a downstream model would follow an instruction.

The document classifier is optional. It is separate from the Qwen3 scope judge. No model weights ship here. The [local adapter](src/local.d.mts) accepts an approved local classifier snapshot and a Python environment with PyTorch and Transformers. Pass its `classifyDocuments` callback to the policy guard and close the classifier at shutdown. Evaluate false alarms on your own document types and measure the combined latency before rollout.

### Earlier uncached support results

The following table records the original instructions and worker before prefix caching. Current runs use the revised policy instructions and can produce different results.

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
