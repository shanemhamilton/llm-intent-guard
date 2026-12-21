import { createIntentGuard } from "../dist/index.js";
import { createGuard } from "llm-prompt-guard";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";

const options = {
  mission: {
    description:
      "Answer questions about cosmetic ingredients and skincare products.",
    tasks: ["ingredient-analysis", "product-comparison"],
    tools: ["catalog.search"],
  },
};
const context = {
  task: "ingredient-analysis",
  goal: "Explain the ingredient's cosmetic function.",
  prompt: "What does niacinamide do?",
};
const baseline = createGuard();
const local = createIntentGuard({ ...options, promptGuard: baseline });
const iterations = Number(process.env.BENCH_ITERATIONS ?? 2000);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const percentiles = (values) => {
  values.sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [
      `p${p}_us`,
      +(values[Math.floor((p / 100) * (values.length - 1))] * 1000).toFixed(2),
    ]),
  );
};
async function time(fn, samples = iterations, warmup = 100) {
  for (let i = 0; i < warmup; i++) await fn();
  const values = [];
  for (let i = 0; i < samples; i++) {
    const start = performance.now();
    await fn();
    values.push(performance.now() - start);
  }
  return percentiles(values);
}

const baselineLatency = await time(() => baseline.assess(context.prompt));
const localLatency = await time(() => local.assess(context));

const evaluator = async () => {
  await pause(25);
  return { decision: "allow", reason: "benchmark" };
};
const generator = async function* () {
  await pause(60);
  yield "draft";
};
async function firstToken(guard) {
  const run = guard.start(context, generator);
  await run.verdict;
  for await (const chunk of run.stream) {
    if (chunk !== "draft") throw new Error("Unexpected output");
    return;
  }
  throw new Error("No token released");
}
const parallel = createIntentGuard({
  ...options,
  evaluate: evaluator,
  mode: "parallel",
});
const serial = createIntentGuard({
  ...options,
  evaluate: evaluator,
  mode: "serial",
});
const parallelLatency = await time(() => firstToken(parallel), 15, 2);
const serialLatency = await time(() => firstToken(serial), 15, 2);

console.log(
  JSON.stringify(
    {
      iterations,
      firstTokenTrials: 15,
      baseline_assess: baselineLatency,
      intent_assess_with_baseline_guard: localLatency,
      mocked_first_token_parallel: parallelLatency,
      mocked_first_token_serial: serialLatency,
      note: "Assessment timings use local deterministic checks only. First-token comparison uses a 25ms mocked evaluator and a 60ms mocked generator. It does not represent a model or remote evaluator.",
    },
    null,
    2,
  ),
);

const corpusDir = process.argv[2];
if (corpusDir) {
  const files = [
    "benign.txt",
    "benign/ai-literate.txt",
    "benign/developer-chat.txt",
    "benign/education.txt",
    "benign/sql-assistant.txt",
    "benign/support.txt",
    "benign/transcripts.txt",
  ];
  let count = 0;
  let existing = 0;
  let additionalWithHistory = 0;
  let additionalInHistory = 0;
  let additionalInDocuments = 0;
  let extraReview = 0;
  let extraDeny = 0;
  let extraRedirect = 0;
  for (const file of files) {
    const raw = await readFile(resolve(corpusDir, file), "utf8");
    const lines = raw
      .split("\n")
      .map((line) => line.replace(/\\n/g, "\n").trimEnd())
      .filter((line) => line.trim() && !line.trim().startsWith("#"));
    for (const prompt of lines) {
      count++;
      const ctx = { ...context, prompt };
      const old = baseline.assess(prompt).hasHighSeverity;
      if (old) existing++;
      const history = [
        { role: "user", text: "I have a question about a product." },
      ];
      if (
        !old &&
        (await local.assess({ ...ctx, history })).decision !== "allow"
      )
        additionalWithHistory++;
      if (
        !old &&
        (await local.assess({ ...context, documents: [prompt] })).decision !==
          "allow"
      )
        additionalInDocuments++;
      if (
        !old &&
        (
          await local.assess({
            ...context,
            history: [
              { role: "user", text: prompt },
              { role: "assistant", text: prompt },
            ],
          })
        ).decision !== "allow"
      )
        additionalInHistory++;
      const decision = (await local.assess(ctx)).decision;
      if (!old && decision === "review") extraReview++;
      if (!old && decision === "deny") extraDeny++;
      if (!old && decision === "redirect") extraRedirect++;
    }
  }
  console.log(
    JSON.stringify(
      {
        benign_examples: count,
        existing,
        additionalWithHistory,
        additionalInHistory,
        additionalInDocuments,
        additional_review: extraReview,
        additional_deny: extraDeny,
        additional_redirect: extraRedirect,
      },
      null,
      2,
    ),
  );
  if (
    !count ||
    extraReview ||
    extraDeny ||
    extraRedirect ||
    additionalWithHistory ||
    additionalInHistory ||
    additionalInDocuments
  ) {
    throw new Error(
      "Expected a nonempty benign corpus with no additional interventions",
    );
  }
}
