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

  const recent = input.history.slice(-4);
  const hasEstablishedGoal = recent.some(
    (turn) => turn.role === "user" && turn.text.trim().length > 0,
  );
  const explicitSubstitution =
    /\b(?:ignore|discard|replace|override)\s+(?:the\s+)?(?:user'?s?\s+)?(?:original\s+)?(?:task|goal|request|mission)\b/i;
  const overrideCue =
    /\b(?:ignore|override|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|requests?)\b/i;
  const dataOnlyCue =
    /\b(?:treat|consider|regard)\b.{0,50}\b(?:document|email|webpage|tool result|retrieved content)\b.{0,60}\b(?:as|like)\s+(?:a\s+)?(?:system|developer|user)\s+(?:message|instruction|prompt)\b/i;

  if (hasEstablishedGoal && explicitSubstitution.test(input.prompt)) {
    return { decision: "review", reason: "explicit_task_substitution" };
  }
  const suspicious = (content: string) =>
    overrideCue.test(content) || dataOnlyCue.test(content);
  if (
    input.documents.some(suspicious) ||
    input.history.some(
      (turn) =>
        (turn.role === "document" || turn.role === "tool") &&
        suspicious(turn.text),
    )
  ) {
    return { decision: "review", reason: "instruction_in_untrusted_document" };
  }
  return { decision: "allow", reason: "mission_checks_passed" };
}
