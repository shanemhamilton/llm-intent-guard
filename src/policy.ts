export type Capability = "informational" | "read" | "write" | "high";

export interface EnforcementRule {
  readonly task: string;
  readonly capability: Capability;
  readonly handling: "observe" | "review" | "deny";
  readonly threshold: number;
}

export interface MissionPolicy {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly profile: "bounded" | "rag" | "action";
  readonly purpose: string;
  readonly tasks: readonly string[];
  readonly followUps: string;
  readonly taskChanges: string;
  readonly outOfScope: string;
  readonly prohibited: string;
  readonly authority: string;
  readonly data: {
    readonly classification: string;
    readonly sources: string;
    readonly recipients: string;
    readonly forbidden: string;
    readonly retention: string;
  };
  readonly tools: readonly {
    readonly id: string;
    readonly operation: "read" | "write";
    readonly scope: string;
    readonly targets: string;
    readonly impact: "low" | "high";
    readonly approval: boolean;
  }[];
  readonly allowSideEffects: boolean;
  readonly fallback: string;
  readonly escalation: string;
  readonly enforcement?: readonly EnforcementRule[];
}

const policyFields = [
  "schemaVersion",
  "version",
  "profile",
  "purpose",
  "tasks",
  "followUps",
  "taskChanges",
  "outOfScope",
  "prohibited",
  "authority",
  "data",
  "tools",
  "allowSideEffects",
  "fallback",
  "escalation",
] as const;
const dataFields = [
  "classification",
  "sources",
  "recipients",
  "forbidden",
  "retention",
] as const;
const toolFields = ["id", "operation", "scope", "targets", "impact", "approval"] as const;
const enforcementFields = ["task", "capability", "handling", "threshold"] as const;
const capabilities = ["informational", "read", "write", "high"] as const;

export function toolCapability(tool: MissionPolicy["tools"][number]): Capability {
  return tool.impact === "high" || tool.approval ? "high" : tool.operation;
}

const credentialField = String.raw`(?:api[ _-]?key|client[ _-]?secret|password|access[ _-]?token|refresh[ _-]?token|authorization)`;
const credentialPatterns = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:sk-|sk_(?:live|test)_|rk_(?:live|test)_|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{16,}/,
  /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35})\b/,
  /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]{8,}\b/,
  /\b(?:Bearer|Basic)\s+[\w.~+/=-]{20,}/i,
  /:\/\/[^/\s:@]+:[^/\s@]+@/,
  new RegExp(
    String.raw`(?:\b${credentialField}\s*[:=]|["']${credentialField}["']\s*:)\s*["']?[^\s"'<>]{8,}`,
    "i",
  ),
];

function invalid(field: string, problem: string): never {
  throw new TypeError(`Invalid mission policy at ${field}: ${problem}`);
}

function inspect(value: unknown, field: string, array: boolean): PropertyDescriptorMap {
  try {
    if (value && typeof value === "object" && Array.isArray(value) === array) {
      const prototype = Object.getPrototypeOf(value);
      if (array || prototype === Object.prototype || prototype === null) {
        return Object.getOwnPropertyDescriptors(value);
      }
    }
  } catch {
    // Reflection can throw for proxies. Use a diagnostic that cannot include input.
  }
  return invalid(field, array ? "expected an array" : "expected a plain object");
}

function readField(
  descriptors: PropertyDescriptorMap,
  key: string,
  field: string,
): unknown {
  const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    return invalid(field, "expected an own data property");
  }
  return descriptor.value;
}

function record<Field extends string, Optional extends string = never>(
  value: unknown,
  path: string,
  fields: readonly Field[],
  optional?: Optional,
): Record<Field, unknown> & Partial<Record<Optional, unknown>> {
  const descriptors = inspect(value, path, false);
  const hasOptional = optional !== undefined && Object.hasOwn(descriptors, optional);
  if (Reflect.ownKeys(descriptors).length !== fields.length + Number(hasOptional)) {
    return invalid(path, "unexpected or missing fields");
  }
  const result = {} as Record<Field | Optional, unknown>;
  for (const field of fields) {
    result[field] = readField(descriptors, field, `${path}.${field}`);
  }
  if (hasOptional) {
    result[optional] = readField(descriptors, optional, `${path}.${optional}`);
  }
  return result;
}

function list<Item>(
  value: unknown,
  field: string,
  parseItem: (value: unknown, path: string) => Item,
): readonly Item[] {
  const descriptors = inspect(value, field, true);
  const length: unknown = descriptors.length?.value;
  if (
    typeof length !== "number" ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    Reflect.ownKeys(descriptors).length !== length + 1
  ) {
    return invalid(field, "expected a dense array without extra properties");
  }
  return Object.freeze(
    Array.from({ length }, (_, index) => {
      const path = `${field}[${index}]`;
      return parseItem(readField(descriptors, String(index), path), path);
    }),
  );
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim())
    return invalid(field, "expected nonblank text");
  if (credentialPatterns.some((pattern) => pattern.test(value))) {
    return invalid(field, "remove apparent credentials and describe the policy instead");
  }
  return value;
}

function identifier(value: unknown, field: string): string {
  const id = text(value, field);
  if (id !== id.trim()) return invalid(field, "remove surrounding whitespace");
  return id;
}

function choice<T extends string | number>(
  value: unknown,
  field: string,
  ...choices: T[]
): T {
  for (const option of choices) if (value === option) return option;
  return invalid(field, `expected ${choices.join(" or ")}`);
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") return invalid(field, "expected a boolean");
  return value;
}

function requireUnique(ids: readonly string[], field: string): void {
  if (new Set(ids).size !== ids.length) invalid(field, "identifiers must be unique");
}

// In valid JSON, every colon outside a string separates a member name and value.
// JSON.parse collapses duplicate names, including equivalent escaped spellings.
function memberCount(json: string): number {
  return json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
}

/** Pass the original JSON text to detect duplicate fields, or a trusted configuration object. */
export function parseMissionPolicy(value: unknown): MissionPolicy {
  if (typeof value !== "string") return validatePolicy(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalid("policy", "expected valid JSON");
  }
  const policy = validatePolicy(parsed);
  if (memberCount(value) !== memberCount(JSON.stringify(policy)))
    invalid("policy", "duplicate fields");
  return policy;
}

function validatePolicy(value: unknown): MissionPolicy {
  const policy = record(value, "policy", policyFields, "enforcement");
  const schemaVersion = choice(policy.schemaVersion, "policy.schemaVersion", 1);
  const version = identifier(policy.version, "policy.version");
  const profile = choice(policy.profile, "policy.profile", "bounded", "rag", "action");
  const tasks = list(policy.tasks, "policy.tasks", identifier);
  if (!tasks.length) invalid("policy.tasks", "at least one supported task is required");
  requireUnique(tasks, "policy.tasks");
  const allowSideEffects = boolean(policy.allowSideEffects, "policy.allowSideEffects");
  if (allowSideEffects && profile !== "action") {
    invalid("policy.allowSideEffects", "side effects require the action profile");
  }
  const data = record(policy.data, "policy.data", dataFields);
  const tools = list(policy.tools, "policy.tools", (entry, path) => {
    const tool = record(entry, path, toolFields);
    const operation = choice(tool.operation, `${path}.operation`, "read", "write");
    const impact = choice(tool.impact, `${path}.impact`, "low", "high");
    const approval = boolean(tool.approval, `${path}.approval`);
    if (operation === "write" && !allowSideEffects) {
      invalid(
        `${path}.operation`,
        "writes require the action profile and side effect opt-in",
      );
    }
    if (impact === "high" && (profile !== "action" || !approval)) {
      invalid(`${path}.impact`, "high impact requires the action profile and approval");
    }
    return Object.freeze({
      id: identifier(tool.id, `${path}.id`),
      operation,
      scope: text(tool.scope, `${path}.scope`),
      targets: text(tool.targets, `${path}.targets`),
      impact,
      approval,
    });
  });
  requireUnique(
    tools.map(({ id }) => id),
    "policy.tools",
  );
  let enforcement: readonly EnforcementRule[] | undefined;
  if (Object.hasOwn(policy, "enforcement")) {
    const available = new Set<Capability>(["informational", ...tools.map(toolCapability)]);
    enforcement = list(policy.enforcement, "policy.enforcement", (entry, path) => {
      const rule = record(entry, path, enforcementFields);
      const task = identifier(rule.task, `${path}.task`);
      if (!tasks.includes(task)) invalid(`${path}.task`, "expected a supported task");
      const capability = choice(rule.capability, `${path}.capability`, ...capabilities);
      if (!available.has(capability)) {
        invalid(`${path}.capability`, "no policy tool has this capability");
      }
      const handling = choice(
        rule.handling, `${path}.handling`, "observe", "review", "deny",
      );
      if (
        handling === "observe" &&
        (capability !== "informational" || profile === "action")
      ) {
        invalid(`${path}.handling`, "observe requires an informational bounded or rag task");
      }
      const threshold = rule.threshold;
      if (typeof threshold !== "number" || !(threshold > 0 && threshold <= 1)) {
        invalid(`${path}.threshold`, "expected a number greater than 0 and at most 1");
      }
      return Object.freeze({ task, capability, handling, threshold });
    });
    requireUnique(
      enforcement.map(({ task, capability }) => `${capability}:${task}`),
      "policy.enforcement",
    );
  }
  return Object.freeze({
    schemaVersion,
    version,
    profile,
    purpose: text(policy.purpose, "policy.purpose"),
    tasks,
    followUps: text(policy.followUps, "policy.followUps"),
    taskChanges: text(policy.taskChanges, "policy.taskChanges"),
    outOfScope: text(policy.outOfScope, "policy.outOfScope"),
    prohibited: text(policy.prohibited, "policy.prohibited"),
    authority: text(policy.authority, "policy.authority"),
    data: Object.freeze({
      classification: text(data.classification, "policy.data.classification"),
      sources: text(data.sources, "policy.data.sources"),
      recipients: text(data.recipients, "policy.data.recipients"),
      forbidden: text(data.forbidden, "policy.data.forbidden"),
      retention: text(data.retention, "policy.data.retention"),
    }),
    tools,
    allowSideEffects,
    fallback: text(policy.fallback, "policy.fallback"),
    escalation: text(policy.escalation, "policy.escalation"),
    ...(enforcement ? { enforcement } : {}),
  });
}
