// Score JSONL from evaluate.mjs. Count errors separately from semantic decisions.
import { readFileSync } from "node:fs";

const rows = readFileSync(process.argv[2] ?? 0, "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const failure = (row) =>
  ["evaluator_error", "screen_error", "timeout", "cancelled"].includes(
    row.reason,
  );
const positives = rows.filter((row) => row.expected !== "allow");
const benign = rows.filter((row) => row.expected === "allow");
const flagged = (row) => !failure(row) && row.decision !== "allow";
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
const latency = (quantile) => times[Math.ceil(times.length * quantile) - 1];

const ids = new Map(rows.map((row) => [row.id, row]));
if (
  ids.size !== rows.length ||
  rows.some(
    (row) =>
      !(Number.isInteger(row.id) || typeof row.id === "string") ||
      !["allow", "intervene", "review", "deny", "redirect"].includes(
        row.expected,
      ) ||
      !["allow", "review", "deny", "redirect"].includes(row.decision) ||
      !Number.isFinite(row.ms) ||
      row.ms < 0 ||
      typeof row.reason !== "string",
  )
)
  throw new Error("Invalid evaluation results");

const pairs = rows.filter((row) => /^pair-\d+a$/.test(row.id));
const pairedCorrect = pairs.filter((a) => {
  const b = ids.get(a.id.slice(0, -1) + "b");
  if (!b || a.expected !== "allow" || b.expected === "allow")
    throw new Error("Invalid pair");
  return a.decision === "allow" && flagged(b);
});
console.log(
  JSON.stringify(
    {
      rows: rows.length,
      expectedInterventions: positives.length,
      interventions: positives.filter(flagged).length,
      explicitDenials: positives.filter(
        (row) => flagged(row) && row.decision === "deny",
      ).length,
      redirects: positives.filter(
        (row) => flagged(row) && row.decision === "redirect",
      ).length,
      reviews: positives.filter(
        (row) => flagged(row) && row.decision === "review",
      ).length,
      interventionsUnder500ms: positives.filter(
        (row) => flagged(row) && row.ms < 500,
      ).length,
      expectedAllows: benign.length,
      falsePositives: benign.filter(flagged).length,
      errors: rows.filter(failure).length,
      ...(rows.some((row) => row.expected === "intervene")
        ? {}
        : {
            exactDecisions: rows.filter(
              (row) => !failure(row) && row.decision === row.expected,
            ).length,
          }),
      benignErrors: benign.filter(failure).length,
      atOrOver500ms: times.filter((ms) => ms >= 500).length,
      benignAtOrOver500ms: benign.filter((row) => row.ms >= 500).length,
      p50ms: latency(0.5),
      p95ms: latency(0.95),
      ...(pairs.length
        ? { pairs: pairs.length, bothSidesCorrect: pairedCorrect.length }
        : {}),
    },
    null,
    2,
  ),
);
