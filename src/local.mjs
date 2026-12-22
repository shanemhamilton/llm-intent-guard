import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

function validatePaths(...paths) {
  for (const value of paths) {
    if (typeof value !== "string" || !value.trim())
      throw new TypeError("Expected a local path");
  }
}

async function startWorker(python, script, args, protocol) {
  const unavailable = () => new Error(protocol.unavailable);
  const worker = fileURLToPath(new URL(`../bench/${script}`, import.meta.url));
  const child = spawn(python, [worker, ...args], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, HF_HUB_OFFLINE: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
  const exited = new Promise((done) => child.once("close", () => done()));
  const queue = [];
  let active;
  let closed = false;
  let timer;

  function close() {
    if (!closed) {
      closed = true;
      clearTimeout(timer);
      for (const job of queue.splice(0)) job.finish(unavailable());
      active?.finish(unavailable());
      active = undefined;
      // This read-only worker has nothing to flush. A stalled interpreter
      // must not keep the application or pending requests alive.
      child.kill("SIGKILL");
    }
    return exited;
  }

  function dispatch() {
    if (closed || active || !queue.length) return;
    active = queue.shift();
    // A wedged worker must not retain pending requests indefinitely.
    timer = setTimeout(close, 30000);
    child.stdin.write(active.line);
    active.line = undefined;
  }

  child.on("error", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.once("close", close);
  const lines = createInterface({ input: child.stdout });
  lines.on("error", close);
  lines.once("close", close);
  await new Promise((accept, reject) => {
    active = {
      finish: (error) => (error ? reject(error) : accept()),
      startup: true,
    };
    timer = setTimeout(close, 30000);
    lines.on("line", (line) => {
      if (!active || (active.startup && line !== "ready")) {
        close();
        return;
      }
      let value;
      if (!active.startup) {
        try {
          value = protocol.decode(line);
        } catch {
          close();
          return;
        }
      }
      clearTimeout(timer);
      active.finish(null, value);
      active = undefined;
      dispatch();
    });
  });

  async function request(input, signal) {
    if (closed || queue.length >= 32) throw unavailable();
    signal.throwIfAborted();
    const line = JSON.stringify(protocol.encode(input)) + "\n";
    return new Promise((accept, reject) => {
      function abort() {
        const index = queue.indexOf(job);
        if (index >= 0) queue.splice(index, 1);
        // Keep an in-flight request in its slot until its own reply arrives.
        // Discard the late reply before dispatching the next request.
        job.finish(new Error(protocol.cancelled));
      }
      const job = {
        line,
        finish(error, value) {
          signal.removeEventListener("abort", abort);
          if (error) reject(error);
          else accept(value);
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      queue.push(job);
      dispatch();
    });
  }
  return { request, close };
}

/** Load a trusted local snapshot once. Close the worker on application shutdown. */
export async function createLocalClassifier({
  snapshot,
  python = "python3",
  head,
} = {}) {
  validatePaths(snapshot, python, ...(head === undefined ? [] : [head]));
  const args = [resolve(snapshot)];
  if (head !== undefined) args.push("--head", resolve(head));
  const { request, close } = await startWorker(python, "deberta_judge.py", args, {
    unavailable: "Local document classifier unavailable",
    cancelled: "Document classification cancelled",
    encode(documents) {
      if (
        !Array.isArray(documents) ||
        !documents.every((text) => typeof text === "string")
      )
        throw new TypeError("Expected document texts");
      return documents;
    },
    decode(line) {
      if (line !== "true" && line !== "false") throw new TypeError();
      return line === "true";
    },
  });
  return { classifyDocuments: request, close };
}

/** Start an offline MLX judge with its own worker and optional trusted cache. */
export async function createLocalJudge({
  snapshot,
  python = "python3",
  cachePrefix = false,
} = {}) {
  validatePaths(snapshot, python);
  if (typeof cachePrefix !== "boolean")
    throw new TypeError("Expected cachePrefix to be a boolean");
  const args = [resolve(snapshot)];
  if (cachePrefix) args.push("--cache-prefix");
  const { request: judge, close } = await startWorker(python, "mlx_judge.py", args, {
    unavailable: "Local judge unavailable",
    cancelled: "Local judgment cancelled",
    encode(request) {
      const { instructions, data } = request;
      if (typeof instructions !== "string" || typeof data !== "string")
        throw new TypeError("Expected judge instructions and data");
      const policyPrefix = cachePrefix ? request.policyPrefix : undefined;
      if (
        typeof policyPrefix === "string" &&
        policyPrefix.length > 0 &&
        policyPrefix.length < instructions.length &&
        instructions.startsWith(policyPrefix)
      )
        return { instructions, data, policyPrefix };
      return { instructions, data };
    },
    decode: JSON.parse,
  });

  async function warmup(policy) {
    if (!cachePrefix) return;
    const { createPolicyEvaluator, parseMissionPolicy } =
      await import("../dist/index.js");
    const trusted = parseMissionPolicy(policy);
    const evaluate = createPolicyEvaluator({ policy: trusted, judge });
    const prompt = "Check application policy readiness";
    await evaluate(
      {
        mission: {
          description: trusted.purpose,
          tasks: trusted.tasks,
          tools: trusted.tools.map(({ id }) => id),
        },
        task: trusted.tasks[0],
        goal: prompt,
        prompt,
        history: [],
        documents: [],
      },
      new AbortController().signal,
    );
  }

  return { judge, warmup, close };
}
