import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(
  new URL("../bench/deberta_judge.py", import.meta.url),
);
const unavailable = () => new Error("Local document classifier unavailable");

/** Load a trusted local snapshot once. Close the worker on application shutdown. */
export async function createLocalClassifier({
  snapshot,
  python = "python3",
  head,
} = {}) {
  for (const value of [
    snapshot,
    python,
    ...(head === undefined ? [] : [head]),
  ]) {
    if (typeof value !== "string" || !value.trim())
      throw new TypeError("Expected a local path");
  }
  const args = [worker, resolve(snapshot)];
  if (head !== undefined) args.push("--head", resolve(head));
  const child = spawn(python, args, {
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
      // must not keep the application or pending documents alive.
      child.kill("SIGKILL");
    }
    return exited;
  }

  function dispatch() {
    if (closed || active || !queue.length) return;
    active = queue.shift();
    // A wedged worker must not retain pending documents indefinitely.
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
      if (
        !active ||
        (active.startup ? line !== "ready" : !["true", "false"].includes(line))
      ) {
        close();
        return;
      }
      clearTimeout(timer);
      active.finish(null, line === "true");
      active = undefined;
      dispatch();
    });
  });

  async function classifyDocuments(documents, signal) {
    if (closed || queue.length >= 32) throw unavailable();
    signal.throwIfAborted();
    if (
      !Array.isArray(documents) ||
      !documents.every((text) => typeof text === "string")
    )
      throw new TypeError("Expected document texts");
    const line = JSON.stringify(documents) + "\n";
    return new Promise((accept, reject) => {
      function abort() {
        const index = queue.indexOf(job);
        if (index >= 0) queue.splice(index, 1);
        // Keep an in-flight request in its slot until its own reply arrives.
        // Discard the late reply before dispatching the next request.
        job.finish(new Error("Document classification cancelled"));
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
  return { classifyDocuments, close };
}
