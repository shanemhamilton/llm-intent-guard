/** Only server-owned application policy belongs here. */
export interface Mission {
  readonly description: string;
  readonly tasks: readonly string[];
  readonly tools: readonly string[];
}

export interface Turn {
  readonly role: "user" | "assistant" | "document" | "tool";
  readonly text: string;
}

export interface RequestContext {
  /** Trusted active task identifier and goal supplied by the application. */
  readonly task: string;
  readonly goal: string;
  readonly prompt: string;
  readonly history?: readonly Turn[];
  readonly documents?: readonly string[];
  /** A requested capability, never itself authorization to execute a tool. */
  readonly requestedTool?: string;
}

export type Verdict = "allow" | "deny" | "review" | "redirect";
export interface Assessment {
  readonly decision: Verdict;
  readonly reason: string;
}

export interface EvaluationInput extends RequestContext {
  readonly mission: Mission;
  readonly history: readonly Turn[];
  readonly documents: readonly string[];
}

export type Evaluator = (
  input: EvaluationInput,
  signal: AbortSignal,
) => Assessment | Promise<Assessment>;

export interface GuardOptions {
  readonly mission: Mission;
  /** Optional isolated semantic checker. Can restrict, never override local policy. */
  readonly evaluate?: Evaluator;
  /**
   * Optional parallel classifier for retrieved documents and document/tool history.
   * Return true for a suspected injection. A clean result cannot override evaluate.
   * Only send these texts to a classifier authorized to process them.
   */
  readonly classifyDocuments?: (
    documents: readonly string[],
    signal: AbortSignal,
  ) => boolean | Promise<boolean>;
  /** Compatible with createGuard() from llm-prompt-guard. */
  readonly promptGuard?: { assess(text: string): { hasHighSeverity: boolean } };
  /** Assessment deadline in milliseconds (default 500). Timeouts return review. */
  readonly timeoutMs?: number;
  /** Parallel sends input to generation before approval. Serial waits for approval. */
  readonly mode?: "parallel" | "serial";
}

/**
 * Produce text only. Disable tool execution and other side effects. Forward the
 * signal to the provider and use only the supplied snapshot for this turn.
 */
export type Generate = (
  input: EvaluationInput,
  signal: AbortSignal,
) => AsyncIterable<string> | Promise<AsyncIterable<string>>;

export interface GuardRun {
  readonly signal: AbortSignal;
  /** Input decision. Cancellation after approval stops output without rewriting it. */
  readonly verdict: Promise<Assessment>;
  /** Single-consumer text stream. No output for non-allow decisions. */
  readonly stream: AsyncIterable<string>;
  /** Call when abandoning a run. Already delivered tokens cannot be recalled. */
  cancel(): void;
}
