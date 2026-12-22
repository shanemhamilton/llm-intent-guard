import { check } from "./execution.js";
import type { Capability } from "./policy.js";
import type { Assessment, EvaluationInput, Evaluator } from "./types.js";

type Phase = "local" | "enforced" | "shadow";
type MetricCapability = Capability | "unknown";

function emptyCounts() {
  return {
    allow: 0,
    deny: 0,
    review: 0,
    redirect: 0,
    errors: 0,
    timeouts: 0,
    cancelled: 0,
    skipped: 0,
    pending: 0,
  };
}

type Counts = ReturnType<typeof emptyCounts>;
export type GuardMetrics = Readonly<
  Record<Phase, Readonly<Record<MetricCapability, Readonly<Counts>>>>
>;

function byPhase<T>(create: (phase: Phase) => T): Record<Phase, T> {
  return {
    local: create("local"),
    enforced: create("enforced"),
    shadow: create("shadow"),
  };
}

function byCapability<T>(
  create: (capability: MetricCapability) => T,
): Record<MetricCapability, T> {
  return {
    informational: create("informational"),
    read: create("read"),
    write: create("write"),
    high: create("high"),
    unknown: create("unknown"),
  };
}

function outcome({
  decision,
  reason,
}: Assessment): Exclude<keyof Counts, "pending" | "skipped"> {
  switch (reason) {
    case "cancelled":
      return "cancelled";
    case "timeout":
      return "timeouts";
    case "evaluator_error":
    case "screen_error":
      return "errors";
  }
  switch (decision) {
    case "allow":
    case "deny":
    case "review":
    case "redirect":
      return decision;
    default:
      return "errors";
  }
}

const MAX_SHADOW_CHECKS = 16;

export function createMonitor() {
  const totals = byPhase(() => byCapability(emptyCounts));
  const pending = new Set<Promise<void>>();
  let slots = 0;

  function record(phase: Phase, capability: MetricCapability, result: Assessment) {
    totals[phase][capability][outcome(result)]++;
  }

  function observe(
    capability: Capability,
    input: EvaluationInput,
    evaluate: Evaluator,
    timeoutMs: number,
    signal?: AbortSignal,
    external?: AbortSignal,
  ) {
    const counts = totals.shadow[capability];
    if (signal?.aborted || external?.aborted) {
      counts.cancelled++;
      return;
    }
    if (slots >= MAX_SHADOW_CHECKS) {
      counts.skipped++;
      return;
    }

    // The stream detaches from its caller when drained. A shadow check can outlive it.
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    external?.addEventListener("abort", cancel, { once: true });
    slots++;
    counts.pending++;
    let evaluating = false;
    // Hold capacity while an evaluator still runs, even after its deadline.
    const evaluateTracked: Evaluator = async (context, abort) => {
      evaluating = true;
      try {
        return await evaluate(context, abort);
      } finally {
        evaluating = false;
        if (!pending.has(job)) slots--;
      }
    };

    const job = new Promise<void>((resolve) => setTimeout(resolve, 0))
      .then(async () => {
        try {
          const result = await check(input, evaluateTracked, timeoutMs, controller.signal);
          record("shadow", capability, result);
        } catch {
          counts.errors++;
        }
      })
      .finally(() => {
        signal?.removeEventListener("abort", cancel);
        external?.removeEventListener("abort", cancel);
        pending.delete(job);
        counts.pending--;
        if (!evaluating) slots--;
      });
    pending.add(job);
  }

  return {
    record,
    observe,
    snapshot(): GuardMetrics {
      return Object.freeze(
        byPhase((phase) => {
          const counters = totals[phase];
          return Object.freeze(
            byCapability((capability) => Object.freeze({ ...counters[capability] })),
          );
        }),
      );
    },
    /** Wait for the checks accepted before this call, up to each check's deadline. */
    async flush(): Promise<void> {
      await Promise.all(pending);
    },
  };
}
