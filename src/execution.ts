import type {
  Assessment,
  EvaluationInput,
  Evaluator,
  Generate,
  GuardRun,
} from "./types.js";

const review = (reason: string): Assessment => ({ decision: "review", reason });

/** A provider may ignore its signal or settle after the timer should have fired. */
export function check(
  input: EvaluationInput,
  evaluate: Evaluator,
  timeoutMs: number,
  external?: AbortSignal,
): Promise<Assessment> {
  if (external?.aborted) return Promise.resolve(review("cancelled"));
  const controller = new AbortController();
  const end = performance.now() + timeoutMs;
  return new Promise((resolve) => {
    let done = false;
    function finish(result: Assessment, abort = false) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      external?.removeEventListener("abort", cancel);
      resolve(result);
      if (abort) controller.abort();
    }
    const cancel = () => finish(review("cancelled"), true);
    const timeout = () => finish(review("timeout"), true);
    const timer = setTimeout(timeout, timeoutMs);
    external?.addEventListener("abort", cancel, { once: true });
    const failed = () => finish(review("evaluator_error"), true);
    try {
      Promise.resolve(evaluate(input, controller.signal)).then(
        (result) => (performance.now() >= end ? timeout() : finish(result)),
        failed,
      );
    } catch {
      failed();
    }
  });
}

type Chunk = IteratorResult<string> | "failed" | "stopped";

/** Prefetch a single chunk. Never depend on provider cooperation to close the gate. */
export function execute(
  input: EvaluationInput,
  evaluate: Evaluator | Assessment,
  generate: Generate,
  timeoutMs: number,
  mode: "parallel" | "serial",
  external?: AbortSignal,
): GuardRun {
  const controller = new AbortController();
  const { signal } = controller;
  let first: Promise<Chunk> | undefined;
  let iterator: AsyncIterator<string> | undefined;
  let stopRead: (() => void) | undefined;
  const detach = () => external?.removeEventListener("abort", cancel);
  function release() {
    const source = iterator;
    iterator = undefined;
    // Upstream cleanup may reject or hang indefinitely.
    if (source)
      void Promise.resolve()
        .then(() => source.return?.())
        .catch(() => {});
  }
  function cancel() {
    if (signal.aborted) return;
    detach();
    controller.abort();
    stopRead?.();
    stopRead = undefined;
    first = undefined;
    release();
  }
  if (external?.aborted) cancel();
  else external?.addEventListener("abort", cancel, { once: true });

  const assessment =
    typeof evaluate === "function"
      ? check(input, evaluate, timeoutMs, signal)
      : Promise.resolve(evaluate);
  const verdict = assessment.then((result) => {
    if (signal.aborted) return review("cancelled");
    if (result.decision !== "allow") cancel();
    return result;
  });

  async function read(): Promise<Chunk> {
    try {
      if (!iterator) {
        const source = await generate(input, signal);
        iterator = source[Symbol.asyncIterator]();
        if (signal.aborted) {
          release();
          return "stopped";
        }
      }
      const chunk = await iterator.next();
      if (chunk.done) return { done: true, value: undefined };
      const value = chunk.value;
      return typeof value === "string" ? { value, done: false } : "failed";
    } catch {
      return "failed";
    }
  }

  // Only one pending read at a time. Release its cancellation listener each time.
  function next(): Promise<Chunk> {
    if (signal.aborted) return Promise.resolve("stopped");
    return new Promise((resolve) => {
      stopRead = () => resolve("stopped");
      void read().then(resolve);
    });
  }
  if (mode === "parallel" && !signal.aborted) first = next();
  async function* output() {
    try {
      const result = await verdict;
      if (result.decision !== "allow" || signal.aborted) return;
      let chunk = await (first ?? next());
      first = undefined;
      while (!signal.aborted && chunk !== "stopped") {
        stopRead = undefined;
        if (chunk === "failed") throw new Error("Generation failed");
        if (chunk.done) {
          iterator = undefined;
          return;
        }
        yield chunk.value;
        chunk = await next();
      }
    } finally {
      if (iterator) cancel();
      detach();
    }
  }
  return { signal, verdict, stream: output(), cancel };
}
