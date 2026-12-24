import type { PolicyEffect, PolicyRule, PrecedenceLayer } from "../../contracts/src/index.js";

const PRECEDENCE_ORDER: Record<PrecedenceLayer, number> = {
  provider_platform: 100,
  global_mandatory: 90,
  global_default: 60,
  project_overlay: 50,
  agent_contract: 40,
  approved_plan_hash: 30,
};

export interface CompiledConstitution {
  version: string;
  rules: PolicyRule[];
  conflicts: string[];
}

/**
 * Compiles rules enforcing strict precedence:
 * Provider Platform Policy > Global Mandatory > Global Default >
 * Project Narrowing Overlay > Agent Contract > Approved Plan Hash.
 * Rejects any project overlay attempting to loosen a mandatory global deny rule.
 */
export function compileConstitution(version: string, rules: PolicyRule[]): CompiledConstitution {
  const mandatoryDenies = rules.filter(
    (r) =>
      (r.precedence_layer === "provider_platform" || r.precedence_layer === "global_mandatory") &&
      r.effect === "deny"
  );

  const conflicts: string[] = [];

  for (const rule of rules) {
    if (
      rule.precedence_layer === "project_overlay" ||
      rule.precedence_layer === "agent_contract"
    ) {
      if (rule.effect === "allow") {
        const hit = mandatoryDenies.find(
          (d) =>
            matchesPattern(d.capability_pattern, rule.capability_pattern) &&
            matchesPattern(d.resource_pattern, rule.resource_pattern)
        );
        if (hit) {
          conflicts.push(
            `Overlay rule "${rule.rule_key}" cannot loosen mandatory deny rule "${hit.rule_key}"`
          );
        }
      }
    }
  }

  if (conflicts.length > 0) {
    throw new Error(`Constitution compilation failed:\n- ${conflicts.join("\n- ")}`);
  }

  const sorted = [...rules].sort(
    (a, b) => PRECEDENCE_ORDER[b.precedence_layer] - PRECEDENCE_ORDER[a.precedence_layer]
  );

  return { version, rules: sorted, conflicts };
}

export function evaluatePolicyDecision(
  compiled: CompiledConstitution,
  capabilityId: string,
  resource: string
): { effect: PolicyEffect; matchedRule: PolicyRule | null } {
  for (const rule of compiled.rules) {
    if (
      matchesPattern(rule.capability_pattern, capabilityId) &&
      matchesPattern(rule.resource_pattern, resource)
    ) {
      return { effect: rule.effect, matchedRule: rule };
    }
  }
  // Fail-closed default
  return { effect: "deny", matchedRule: null };
}

function matchesPattern(pattern: string, target: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return target.startsWith(pattern.slice(0, -1));
  }
  return pattern === target;
}
