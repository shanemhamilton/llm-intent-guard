import { check, execute, withDocumentCheck } from "./execution.js";
import { createPolicyEvaluator, type PolicyEvaluatorOptions } from "./judge.js";
import { parseMissionPolicy } from "./policy.js";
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
export { parseMissionPolicy, type MissionPolicy } from "./policy.js";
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

  return {
    async assess(
      request: RequestContext,
      signal?: AbortSignal,
    ): Promise<Assessment> {
      const input = snapshot(mission, request);
      const local = preflight(input, signal);
      if (!evaluator || local.decision !== "allow") return local;
      return check(input, evaluator, timeoutMs, signal);
    },
    start(
      request: RequestContext,
      generate: Generate,
      signal?: AbortSignal,
    ): GuardRun {
      const input = snapshot(mission, request);
      const local = preflight(input, signal);
      if (local.decision !== "allow") return stopped(local);
      return execute(
        input,
        evaluator ?? local,
        generate,
        timeoutMs,
        mode,
        signal,
      );
    },
  };
}

export type PolicyGuardOptions = PolicyEvaluatorOptions &
  Omit<GuardOptions, "mission" | "evaluate">;

/**
 * Bind local restrictions and the independent judge to one server-owned policy.
 * Generation waits for approval by default. An allow only releases text.
 */
export function createPolicyGuard(options: PolicyGuardOptions) {
  const policy = parseMissionPolicy(options.policy);
  const { judge, mode = "serial", timeoutMs, promptGuard, classifyDocuments } =
    options;
  return createIntentGuard({
    mission: {
      description: policy.purpose,
      tasks: policy.tasks,
      tools: policy.tools.map((tool) => tool.id),
    },
    evaluate: createPolicyEvaluator({ policy, judge }),
    mode,
    timeoutMs,
    promptGuard,
    classifyDocuments,
  });
}
