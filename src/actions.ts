import { createPolicyGuard, type PolicyGuardOptions } from "./index.js";
import { parseMissionPolicy, type MissionPolicy } from "./policy.js";
import type { Turn } from "./types.js";

export type ActionValue =
  | null
  | boolean
  | number
  | string
  | readonly ActionValue[]
  | { readonly [key: string]: ActionValue };

export interface ActionProposal {
  readonly tool: string;
  readonly operation: "read" | "write";
  readonly target: string;
  readonly arguments: ActionValue;
}

export interface ActionContext {
  readonly userId: string;
  readonly tenantId: string;
  /** Advance whenever trusted intent or its execution context materially changes. */
  readonly revision: string;
  readonly policy: MissionPolicy;
  readonly task: string;
  /** Supply text approved for the configured model. This includes goal, intent, history, and documents. */
  readonly goal: string;
  readonly intent: string;
  readonly history: readonly Turn[];
  readonly documents: readonly string[];
}

export interface ActionScope {
  readonly context: ActionContext;
  readonly action: ActionProposal;
  readonly approvalRequired: boolean;
}

type MaybePromise<T> = T | Promise<T>;

export interface ActionGuardOptions extends Pick<
  PolicyGuardOptions,
  "judge" | "timeoutMs" | "promptGuard" | "classifyDocuments" | "scoreRisk"
> {
  /** Read current context from the authenticated application session. Return undefined after revocation. */
  readonly loadContext: (signal: AbortSignal) => MaybePromise<ActionContext | undefined>;
  /** Describe the exact target and arguments for the model, redacting sensitive values. */
  readonly describeAction: (action: ActionProposal) => string;
  /** Check current application permissions and the exact operation, target, and arguments independently of the judge. */
  readonly authorize: (scope: ActionScope, signal: AbortSignal) => MaybePromise<boolean>;
  /** Read and verify a current human approval for the entire scope from trusted storage. */
  readonly verifyApproval?: (
    approvalId: string,
    scope: ActionScope,
    signal: AbortSignal,
  ) => MaybePromise<boolean>;
  /**
   * In the application's atomic commit, recheck current scope, permissions, and cancellation,
   * consume any required exact-scope approval once, and dispatch only the supplied action.
   * Return true after committed dispatch and false after a definite refusal. An exception or
   * interrupted wait leaves dispatch status unknown. Reconcile it with the application.
   */
  readonly dispatch: (
    scope: ActionScope,
    approvalId: string | undefined,
    signal: AbortSignal,
  ) => MaybePromise<boolean>;
}

export interface ActionRunOptions {
  readonly approvalId?: string;
  readonly signal?: AbortSignal;
}

export type ActionResult =
  | { readonly status: "executed"; readonly policyVersion: string }
  | {
      readonly status: "blocked";
      readonly reason:
        | "cancelled"
        | "timeout"
        | "context_unavailable"
        | "scope_changed"
        | "tool_not_allowed"
        | "mission_not_aligned"
        | "authorization_refused"
        | "approval_required"
        | "approval_refused"
        | "dispatch_refused"
        | "check_error";
      /** The public configuration version, when an approved policy was read. */
      readonly policyVersion?: string;
    }
  | { readonly status: "dispatch_unknown"; readonly policyVersion: string };

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Invalid action text");
  return value;
}

function snapshotAction(action: ActionProposal): ActionProposal {
  if (action === null || typeof action !== "object") throw new TypeError("Invalid action");
  const descriptors = Object.getOwnPropertyDescriptors(action);
  if (Reflect.ownKeys(descriptors).length !== 4) throw new TypeError("Invalid action");
  function field(name: keyof ActionProposal): unknown {
    const descriptor = descriptors[name];
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new TypeError("Invalid action field");
    }
    return descriptor.value;
  }
  const operation = field("operation");
  if (operation !== "read" && operation !== "write") throw new TypeError("Invalid operation");
  let budget = 100_000;
  function spend(amount: number) {
    budget -= amount;
    if (budget < 0) throw new RangeError("Action arguments exceed size limit");
  }
  function copy(value: unknown, depth: number): ActionValue {
    spend(1);
    if (depth > 32) throw new RangeError("Action arguments exceed depth limit");
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      spend(value.length);
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) {
      return value;
    }
    if (!value || typeof value !== "object") throw new TypeError("Invalid arguments");
    const fields = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(fields);
    spend(keys.length);
    function read(name: string): ActionValue {
      const descriptor = Object.hasOwn(fields, name) ? fields[name] : undefined;
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
        throw new TypeError("Invalid argument field");
      }
      spend(name.length);
      return copy(descriptor.value, depth + 1);
    }
    if (Array.isArray(value)) {
      if (keys.length !== fields.length.value + 1)
        throw new TypeError("Invalid argument array");
      return Object.freeze(
        Array.from({ length: fields.length.value }, (_, i) => read(String(i))),
      );
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype)
      throw new TypeError("Invalid argument object");
    if (keys.some((key) => typeof key !== "string"))
      throw new TypeError("Invalid argument key");
    const names = keys as string[];
    return Object.freeze(Object.fromEntries(names.sort().map((name) => [name, read(name)])));
  }
  return Object.freeze({
    tool: text(field("tool")),
    operation,
    target: text(field("target")),
    arguments: copy(field("arguments"), 0),
  });
}

function snapshotContext(context: ActionContext): ActionContext {
  const { userId, tenantId, revision, task, goal, intent, policy, history, documents } =
    context;
  if (
    !Array.isArray(history) ||
    history.length > 127 ||
    !Array.isArray(documents) ||
    documents.length > 128
  ) {
    throw new TypeError("Invalid action context");
  }
  return Object.freeze({
    userId: text(userId),
    tenantId: text(tenantId),
    revision: text(revision),
    policy: parseMissionPolicy(policy),
    task: text(task),
    goal: text(goal),
    intent: text(intent),
    history: Object.freeze(
      Array.from(history, (turn: Turn) => {
        const { role, text: content } = turn;
        if (
          !["user", "assistant", "document", "tool"].includes(role) ||
          typeof content !== "string"
        ) {
          throw new TypeError("Invalid action history");
        }
        return Object.freeze({ role, text: content });
      }),
    ),
    documents: Object.freeze(
      Array.from(documents, (document: string) => {
        if (typeof document !== "string") throw new TypeError("Invalid action document");
        return document;
      }),
    ),
  });
}

/**
 * Reassess and independently authorize one exact action before handing it to trusted dispatch.
 * All application checks before dispatch must be side-effect-free. timeoutMs bounds the full run.
 */
export function createActionGuard(options: ActionGuardOptions) {
  const {
    judge,
    timeoutMs = 500,
    promptGuard,
    classifyDocuments,
    scoreRisk,
    loadContext,
    describeAction,
    authorize,
    verifyApproval,
    dispatch,
  } = options;
  for (const callback of [judge, loadContext, describeAction, authorize, dispatch]) {
    if (typeof callback !== "function") throw new TypeError("Invalid action guard callback");
  }
  if (verifyApproval !== undefined && typeof verifyApproval !== "function") {
    throw new TypeError("Invalid approval callback");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid timeoutMs");
  }

  return {
    async execute(
      proposal: ActionProposal,
      run: ActionRunOptions = {},
    ): Promise<ActionResult> {
      let external: AbortSignal | undefined;
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      const deadline = performance.now() + timeoutMs;
      const timer = setTimeout(cancel, timeoutMs);
      let policyVersion: string | undefined;
      let dispatchStarted = false;
      type BlockReason = Extract<ActionResult, { status: "blocked" }>["reason"];
      function blocked(reason: BlockReason): ActionResult {
        return {
          status: "blocked",
          reason,
          ...(policyVersion === undefined ? {} : { policyVersion }),
        };
      }
      function assertActive() {
        if (external?.aborted || performance.now() >= deadline) cancel();
        signal.throwIfAborted();
      }
      async function stage<T>(runStage: () => MaybePromise<T>): Promise<T> {
        assertActive();
        let interrupt: () => void = () => {};
        const interrupted = new Promise<never>((_, reject) => {
          interrupt = () => reject(signal.reason);
          signal.addEventListener("abort", interrupt, { once: true });
        });
        try {
          const result = await Promise.race([
            interrupted,
            Promise.resolve().then(() => {
              assertActive();
              return runStage();
            }),
          ]);
          assertActive();
          return result;
        } finally {
          signal.removeEventListener("abort", interrupt);
        }
      }
      try {
        const { approvalId } = run;
        external = run.signal;
        external?.addEventListener("abort", cancel, { once: true });
        assertActive();
        const action = snapshotAction(proposal);
        const actionKey = JSON.stringify(action);
        const sameProposal = () => JSON.stringify(snapshotAction(proposal)) === actionKey;
        const current = await stage(() => loadContext(signal));
        if (!current) return blocked("context_unavailable");
        const context = snapshotContext(current);
        policyVersion = context.policy.version;
        const contextKey = JSON.stringify(context);
        const tool = context.policy.tools.find(({ id }) => id === action.tool);
        if (!tool || tool.operation !== action.operation) return blocked("tool_not_allowed");
        const approvalRequired =
          action.operation === "write" || tool.impact === "high" || tool.approval;
        const scope: ActionScope = Object.freeze({ context, action, approvalRequired });

        async function refreshed(): Promise<boolean> {
          const latest = await stage(() => loadContext(signal));
          return (
            latest !== undefined &&
            JSON.stringify(snapshotContext(latest)) === contextKey &&
            sameProposal()
          );
        }

        if (!sameProposal()) return blocked("scope_changed");
        const actionEvidence: Turn = {
          role: "tool",
          text: JSON.stringify({
            proposedTool: action.tool,
            operation: action.operation,
            description: text(describeAction(action)),
          }),
        };
        const policyGuard = createPolicyGuard({
          policy: context.policy,
          judge: (request, judgeSignal) =>
            judge(
              {
                ...request,
                instructions:
                  request.instructions +
                  "\nAssess the proposed tool action in the final history entry against the current task, goal, and user request.",
              },
              judgeSignal,
            ),
          timeoutMs,
          promptGuard,
          classifyDocuments,
          scoreRisk,
          adoption: "enforce",
        });
        const assessment = await stage(() =>
          policyGuard.assess(
            {
              task: context.task,
              goal: context.goal,
              prompt: context.intent,
              requestedTool: action.tool,
              documents: context.documents,
              history: [...context.history, actionEvidence],
            },
            signal,
          ),
        );
        if (assessment.decision !== "allow") return blocked("mission_not_aligned");
        if (!(await refreshed())) return blocked("scope_changed");
        if ((await stage(() => authorize(scope, signal))) !== true)
          return blocked("authorization_refused");
        if (approvalRequired) {
          if (typeof approvalId !== "string" || !approvalId.trim() || !verifyApproval) {
            return blocked("approval_required");
          }
          if (!(await refreshed())) return blocked("scope_changed");
          if ((await stage(() => verifyApproval(approvalId, scope, signal))) !== true) {
            return blocked("approval_refused");
          }
        }
        if (!(await refreshed())) return blocked("scope_changed");
        const scopeChanged = Symbol();
        const confirmation = await stage(() => {
          if (!sameProposal()) return scopeChanged;
          assertActive();
          dispatchStarted = true;
          return dispatch(scope, approvalRequired ? approvalId : undefined, signal);
        });
        if (confirmation === scopeChanged) return blocked("scope_changed");
        if (confirmation === true) return { status: "executed", policyVersion };
        if (confirmation === false) return blocked("dispatch_refused");
        return { status: "dispatch_unknown", policyVersion };
      } catch {
        if (dispatchStarted && policyVersion !== undefined) {
          return { status: "dispatch_unknown", policyVersion };
        }
        if (external?.aborted) return blocked("cancelled");
        if (signal.aborted || performance.now() >= deadline) return blocked("timeout");
        return blocked("check_error");
      } finally {
        clearTimeout(timer);
        external?.removeEventListener("abort", cancel);
      }
    },
  };
}
