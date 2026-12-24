export declare const EUROBLEND_GUARDRAIL_RULE_ID: "EUR-BRD-001";
export interface BrandGuardrailResult {
  ok: boolean;
  applied: boolean;
  rule_id: string | null;
  violations: string[];
  reason: "brand_guardrail_violation" | null;
}
export declare function evaluateBrandGuardrails(params: {
  projectKey: string | null | undefined;
  text: string | null | undefined;
  ruleId?: string | null;
  requiredBrandTerms?: string[];
}): BrandGuardrailResult;
