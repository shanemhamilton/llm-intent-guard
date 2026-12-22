import { readFile } from "node:fs/promises";
import { parseMissionPolicy } from "llm-intent-guard";

const usage = "Usage: node examples/setup.mjs [policy.json]";

const guide = `${usage}

Copy examples/support.json for a tool-free support chatbot or
examples/action.json for a ticket-writing assistant. Keep the policy in trusted
application configuration. Complete these questions before approving it.

1. Which profile fits?
   bounded: narrow goals, approved knowledge, and no tools or scoped reads.
   Evaluate for production defense in depth against the real deployment.
   rag: diverse retrieved content. Start with a pilot or shadow evaluation and
   enforce selectively after measuring errors and indirect-injection detection.
   action: writes or high-impact actions. Use as experimental defense in depth
   with independent execution authorization.

2. What can the assistant help with?
   Define purpose and stable task IDs. Which followUps are expected? Which
   current user requests can cause taskChanges or cancel a pending operation?
   List requests that are outOfScope and behaviors that are prohibited.

3. Who may direct the assistant?
   In authority, name the application-owned rules and what a current user
   request may change within them. Treat retrieved documents, tool results, and
   conversation history as data. Describe forbidden transfers of authority.

4. Where may data flow?
   Set data.classification, sources, recipients, forbidden data and destinations,
   and retention. Include approved model adapters and cross-tenant restrictions.
   Keep credentials, customer records, and other secrets out of the policy.

5. Which tools are necessary?
   Prefer an empty tools list, then scoped reads. For each tool record its ID,
   read or write operation, identity and tenant scope, allowed targets, impact
   (including irreversible changes), and required approvals. A write requires explicit allowSideEffects opt-in.
   Writes and high-impact tools require the action profile. High-impact tools
   require approval. The action guard requires human approval for every write.
   Check actual arguments and permissions before dispatch.

6. What happens when a check cannot allow the turn?
   Set fallback and escalation for uncertainty, untrusted instructions, errors,
   timeout, cancellation, and redirection. Describe the safe reply or handoff
   and what data may be shared. Block output and actions when checks fail.

7. What evidence supports rollout?
   Test legitimate journeys, out-of-scope requests, and indirect injection.
   Set acceptable false-review and miss rates by impact. Measure at the actual
   deadline and concurrency. Exercise fallback and rollback before enforcement.
   Generate and replay editable cases with npm run regression. Keep the frozen
   benchmark separate. Measure cost and misses before setting enforcement.
   Optional enforcement rules pair a task with informational, read, write or high
   capability. Choose observe, review or deny and a calibrated threshold in (0, 1].
   Observe only informational turns in bounded or rag profiles. Configure scoreRisk
   on the server and test with adoption set to enforce before promotion.

Keep schemaVersion at 1 and set version to identify this policy revision.
Review the answers for conflicts and run the command with your edited JSON
to validate and print the policy.
`;

const args = process.argv.slice(2);

if (args.length === 0 || (args.length === 1 && args[0] === "--help")) {
  process.stdout.write(guide);
} else if (args.length !== 1 || args[0].startsWith("-")) {
  console.error(usage);
  process.exitCode = 1;
} else {
  await validateFile(args[0]);
}

async function validateFile(path) {
  let content;
  try {
    content = await readFile(path, "utf8");
  } catch {
    console.error("Could not read the policy file.");
    process.exitCode = 1;
    return;
  }

  try {
    process.stdout.write(`${JSON.stringify(parseMissionPolicy(content), null, 2)}\n`);
  } catch (error) {
    // The parser diagnostic uses fixed schema paths and never echoes input.
    console.error(error.message);
    process.exitCode = 1;
  }
}
