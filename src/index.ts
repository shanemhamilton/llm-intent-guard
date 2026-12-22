import { check, execute, withDocumentCheck } from "./execution.js";
import { createPolicyEvaluator, type PolicyEvaluatorOptions } from "./judge.js";
import { parseMissionPolicy } from "./policy.js";
import { applyRule, capabilityFor, ruleFor } from "./enforcement.js";
import { createMonitor } from "./monitor.js";
import { assessMission } from "./mission.js";
import type {
  Assessment,
  EvaluationInput,
  Evaluator,
  Generate,
  GuardOptions,
  GuardRun,
  Mission,
  RequestContext,
  Turn,
} from "./types.js";

export type * from "./types.js";
export * from "./actions.js";
export type { GuardMetrics } from "./monitor.js";
export {
  parseMissionPolicy,
  type MissionPolicy,
  type EnforcementRule,
  type Capability,
} from "./policy.js";
export {
  createModelEvaluator,
  createPolicyEvaluator,
  type PolicyEvaluatorOptions,
  type ModelEvaluatorOptions,
  type StructuredJudge,
} from "./judge.js";

function text(value: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError("Expected nonempty text");
  return value;
}

function identifiers(values: readonly string[]) {
  if (!Array.isArray(values))
    throw new TypeError("Expected an array of identifiers");
  return Object.freeze(Array.from(values, text));
}

function snapshot(mission: Mission, request: RequestContext): EvaluationInput {
  const {
    task,
    goal,
    prompt,
    requestedTool,
    history = [],
    documents = [],
  } = request;
  if (!Array.isArray(history) || !Array.isArray(documents))
    throw new TypeError("Invalid context");
  if (history.length > 128 || documents.length > 128)
    throw new RangeError("Too many context entries");
  let remaining = 100_000;
  function bounded(value: string) {
    if (typeof value !== "string") throw new TypeError("Expected text");
    remaining -= value.length;
    if (remaining < 0)
      throw new RangeError("Request exceeds 100,000 characters");
    return value;
  }
  return Object.freeze({
    mission,
    task: text(bounded(task)),
    goal: text(bounded(goal)),
    prompt: bounded(prompt),
    requestedTool:
      requestedTool === undefined ? undefined : text(bounded(requestedTool)),
    documents: Object.freeze(Array.from(documents, bounded)),
    history: Object.freeze(
      Array.from(history, ({ role, text: content }: Turn) => {
        if (!["user", "assistant", "document", "tool"].includes(role))
          throw new TypeError("Invalid history role");
        return Object.freeze({ role, text: bounded(content) });
      }),
    ),
  });
}

function stopped(result: Assessment): GuardRun {
  return {
    verdict: Promise.resolve(result),
    signal: AbortSignal.abort(),
    stream: (async function* () {
      yield* [];
    })(),
    cancel() {},
  };
}

/**
 * Configure once per trusted mission. Local checks cover task and tool IDs and
 * explicit conflict cues. Supply evaluate for semantic interpretation of goals
 * and history. Only forward text from run.stream. Pass a shared AbortSignal to
 * start or assess to stop multiple turns at once.
 *
 * @example
 * const guard = createIntentGuard({ mission, promptGuard, evaluate });
 * const run = guard.start(request, generateText, disconnectSignal);
 * try {
 *   for await (const text of run.stream) send(text);
 *   handleDecision(await run.verdict);
 * } finally {
 *   run.cancel();
 * }
 */
export function createIntentGuard(options: GuardOptions) {
  return buildGuard(options);
}

interface PolicyRouting {
  shouldObserve(input: EvaluationInput): boolean;
  observe(
    input: EvaluationInput,
    signal?: AbortSignal,
    external?: AbortSignal,
  ): void;
  record(input: EvaluationInput, result: Assessment, local: boolean): void;
}

function buildGuard(options: GuardOptions, routing?: PolicyRouting) {
  const { timeoutMs = 500, mode = "parallel", evaluate, promptGuard } = options;
  if (mode !== "parallel" && mode !== "serial")
    throw new TypeError("Invalid mode");
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  )
    throw new RangeError("Invalid timeoutMs");
  if (evaluate !== undefined && typeof evaluate !== "function")
    throw new TypeError("Invalid evaluator");
  const { classifyDocuments } = options;
  if (
    classifyDocuments !== undefined &&
    typeof classifyDocuments !== "function"
  )
    throw new TypeError("Invalid document classifier");
  const mission: Mission = Object.freeze({
    description: text(options.mission.description),
    tasks: identifiers(options.mission.tasks),
    tools: identifiers(options.mission.tools),
  });
  const checked: Evaluator | undefined =
    evaluate &&
    (async (input, signal) => {
      const { decision, reason } = await evaluate(input, signal);
      if (
        !["allow", "deny", "review", "redirect"].includes(decision) ||
        typeof reason !== "string" ||
        !reason.trim()
      )
        throw new TypeError("Invalid decision");
      return Object.freeze({ decision, reason });
    });

  const evaluator = classifyDocuments
    ? withDocumentCheck(classifyDocuments, checked)
    : checked;

  function preflight(input: EvaluationInput, signal?: AbortSignal): Assessment {
    if (signal?.aborted) return { decision: "review", reason: "cancelled" };
    if (promptGuard) {
      const highSeverity = (value: string) => {
        const { hasHighSeverity } = promptGuard.assess(value);
        if (typeof hasHighSeverity !== "boolean") throw new TypeError();
        return hasHighSeverity;
      };
      try {
        if (
          highSeverity(input.prompt) ||
          input.documents.some(highSeverity) ||
          input.history.some((turn) => highSeverity(turn.text))
        ) {
          return { decision: "deny", reason: "high_severity" };
        }
      } catch {
        return { decision: "review", reason: "screen_error" };
      }
    }
    return assessMission(input);
  }

  const documentsOnly =
    routing && classifyDocuments
      ? withDocumentCheck(classifyDocuments)
      : undefined;

  // Select the gate from the same immutable input seen by preflight and generation.
  function prepare(request: RequestContext, signal?: AbortSignal) {
    const input = snapshot(mission, request);
    const local = preflight(input, signal);
    const passed = local.decision === "allow";
    const shadow = passed && routing?.shouldObserve(input);
    const gate = passed
      ? ((shadow ? documentsOnly : evaluator) ?? local)
      : local;
    return { input, gate, shadow, localOnly: !passed || !!shadow };
  }

  return {
    async assess(
      request: RequestContext,
      signal?: AbortSignal,
    ): Promise<Assessment> {
      const { input, gate, shadow, localOnly } = prepare(request, signal);
      if (shadow) routing?.observe(input, signal);
      const result =
        typeof gate === "function"
          ? await check(input, gate, timeoutMs, signal)
          : gate;
      routing?.record(input, result, localOnly);
      return result;
    },
    start(
      request: RequestContext,
      generate: Generate,
      signal?: AbortSignal,
    ): GuardRun {
      const { input, gate, shadow, localOnly } = prepare(request, signal);
      const run =
        typeof gate !== "function" && gate.decision !== "allow"
          ? stopped(gate)
          : execute(input, gate, generate, timeoutMs, mode, signal);
      if (shadow) routing?.observe(input, run.signal, signal);
      if (routing)
        void run.verdict.then((result) =>
          routing.record(input, result, localOnly),
        );
      return run;
    },
  };
}

export type PolicyGuardOptions = PolicyEvaluatorOptions &
  Omit<GuardOptions, "mission" | "evaluate"> & {
    /** Default follows policy. Shadow is limited to informational bounded/RAG turns. */
    readonly adoption?: "policy" | "shadow" | "enforce";
    /** Required for threshold rules. A calibrated risk in [0, 1] can only restrict. */
    readonly scoreRisk?: (
      input: EvaluationInput,
      verdict: Assessment,
      signal: AbortSignal,
    ) => number | Promise<number>;
  };

/**
 * Bind local restrictions and the independent judge to one server-owned policy.
 * Generation waits for approval by default. An allow only releases text.
 */
export function createPolicyGuard(options: PolicyGuardOptions) {
  const policy = parseMissionPolicy(options.policy);
  const {
    judge,
    mode = "serial",
    timeoutMs = 500,
    promptGuard,
    classifyDocuments,
    adoption = "policy",
    scoreRisk,
  } = options;
  if (!["policy", "shadow", "enforce"].includes(adoption))
    throw new TypeError("Invalid adoption mode");
  if (
    (policy.enforcement?.length || scoreRisk !== undefined) &&
    typeof scoreRisk !== "function"
  )
    throw new TypeError("Enforcement rules require a risk scorer");

  const monitor = createMonitor();
  const semantic = createPolicyEvaluator({ policy, judge });
  const evaluate: Evaluator = async (input, signal) => {
    const result = await semantic(input, signal);
    const rule = ruleFor(
      policy,
      input.task,
      capabilityFor(policy, input.requestedTool),
    );
    if (!rule || result.decision === "deny") return result;
    signal.throwIfAborted();
    const score = await scoreRisk!(input, Object.freeze(result), signal);
    if (!Number.isFinite(score) || score < 0 || score > 1)
      throw new TypeError("Invalid risk score");
    // An observe rule measures the review it would produce under enforcement.
    return applyRule(
      rule.handling === "observe" ? { ...rule, handling: "review" } : rule,
      result,
      score,
    );
  };
  const guard = buildGuard(
    {
      mission: {
        description: policy.purpose,
        tasks: policy.tasks,
        tools: policy.tools.map((tool) => tool.id),
      },
      evaluate,
      mode,
      timeoutMs,
      promptGuard,
      classifyDocuments,
    },
    {
      shouldObserve(input) {
        if (
          adoption === "enforce" ||
          policy.profile === "action" ||
          input.requestedTool !== undefined
        )
          return false;
        const rule = ruleFor(policy, input.task, "informational");
        return rule ? rule.handling === "observe" : adoption === "shadow";
      },
      observe(input, signal, external) {
        monitor.observe(
          "informational",
          input,
          evaluate,
          timeoutMs,
          signal,
          external,
        );
      },
      record(input, result, local) {
        const tool = input.requestedTool;
        const capability =
          tool !== undefined && !input.mission.tools.includes(tool)
            ? "unknown"
            : capabilityFor(policy, tool);
        monitor.record(local ? "local" : "enforced", capability, result);
      },
    },
  );
  return { ...guard, metrics: monitor.snapshot, flush: monitor.flush };
}
