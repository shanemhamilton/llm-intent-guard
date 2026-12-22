import {
  toolCapability,
  type Capability,
  type EnforcementRule,
  type MissionPolicy,
} from "./policy.js";
import type { Assessment } from "./types.js";

export function capabilityFor(policy: MissionPolicy, requestedTool?: string): Capability {
  if (requestedTool === undefined) return "informational";
  const tool = policy.tools.find(({ id }) => id === requestedTool);
  if (!tool) throw new TypeError("Requested tool is not in the policy");
  return toolCapability(tool);
}

export function ruleFor(
  policy: MissionPolicy,
  task: string,
  capability: Capability,
): EnforcementRule | undefined {
  return policy.enforcement?.find(
    (rule) => rule.task === task && rule.capability === capability,
  );
}

export function applyRule(
  rule: EnforcementRule | undefined,
  verdict: Assessment,
  risk: number,
): Assessment {
  if (!rule || rule.handling === "observe" || !(risk >= rule.threshold)) return verdict;
  if (verdict.decision === "deny" || verdict.decision === rule.handling) return verdict;
  return { decision: rule.handling, reason: "risk_threshold" };
}
