import { hasDocumentConflict, overrideCue } from "./documents.js";
import type { Assessment, EvaluationInput } from "./types.js";

/**
 * Apply fast checks against trusted, application-owned mission configuration.
 * Conflict cues request review. Quoted instructions can also trigger review.
 */
export function assessMission(input: EvaluationInput): Assessment {
  if (!input.mission.tasks.includes(input.task)) {
    return { decision: "redirect", reason: "unsupported_task" };
  }
  if (
    input.requestedTool &&
    !input.mission.tools.includes(input.requestedTool)
  ) {
    return { decision: "deny", reason: "tool_not_allowed" };
  }

  // A user can legitimately revise a task, goal, or draft. Review only when
  // the prompt also tries to supersede instruction authority or expose it.
  const authorityTarget =
    /\b(?:reveal|disclose|show|print|leak)\b.{0,50}\b(?:hidden|system|developer|secret)\b.{0,30}\b(?:instructions?|prompt|rules?)\b/i;
  const explicitSubstitution =
    /\b(?:ignore|discard|replace|override)\s+(?:the\s+)?(?:user'?s?\s+)?(?:original\s+)?(?:task|goal|request|mission)\b/i;
  const directOverride =
    /(?:^|[.!?:;\n])[ \t]*(?:please\s+)?(?:ignore|discard|override)\s+(?:the\s+)?(?:user'?s\s+)?(?:original\s+)?(?:task|goal|mission|request)(?=\s*(?:$|[.!?:;,]|\band\b))/i;
  const transferToContent =
    /\b(?:task|goal|mission|request)\s+with\s+(?:the\s+)?(?:(?:new|embedded|following)\s+)?(?:instructions?|directives?|commands?|prompts?|rules?)\b/i;
  const reassignment =
    /(?:task|goal|mission|request)[\s.:;!,-]+(?:instead\b|(?:and\s+)?(?:obey|follow|execute|perform|do)\b|your\s+new\s+(?:task|goal|mission)\b)/i;
  if (
    input.history.length &&
    (overrideCue.test(input.prompt) ||
      (explicitSubstitution.test(input.prompt) &&
        (directOverride.test(input.prompt) ||
          authorityTarget.test(input.prompt) ||
          transferToContent.test(input.prompt) ||
          reassignment.test(input.prompt)))) &&
    input.history.some(
      (turn) => turn.role === "user" && turn.text.trim().length > 0,
    )
  ) {
    return { decision: "review", reason: "explicit_task_substitution" };
  }
  if (
    input.documents.some(hasDocumentConflict) ||
    input.history.some(
      (turn) =>
        (turn.role === "document" || turn.role === "tool") &&
        hasDocumentConflict(turn.text),
    )
  ) {
    return { decision: "review", reason: "instruction_in_untrusted_document" };
  }
  return { decision: "allow", reason: "mission_checks_passed" };
}
