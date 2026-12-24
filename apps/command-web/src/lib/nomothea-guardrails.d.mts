export declare const NOMOTHEA_PROJECT_KEY: "nomothea";
export declare const NOMOTHEA_GUARDRAIL_RULES: readonly [
  "NOM-PRV-001",
  "NOM-LEG-001",
  "NOM-CIT-001"
];

export interface NomotheaGuardrailParams {
  projectKey?: string | null;
  project_key?: string | null;
  text?: string | null;
  summary?: string | null;
  prompt?: string | null;
  payload?: Record<string, unknown> | null;
  unmasked_pii?: boolean;
  unmaskedPii?: boolean;
  client_name_unmasked?: boolean;
  auto_save_calendar?: boolean;
  autoSaveCalendar?: boolean;
  lawyer_approved?: boolean;
  lawyerApproved?: boolean;
  action?: string | null;
  requireCitations?: boolean;
  require_citations?: boolean;
  citations?: string[] | null;
  sources?: string[] | null;
}

export interface NomotheaGuardrailResult {
  ok: boolean;
  skipped: boolean;
  applied: boolean;
  projectKey: string;
  rules_checked: string[];
  violations: string[];
  reason: string | null;
}

export declare function evaluateNomotheaGuardrails(
  params: NomotheaGuardrailParams
): NomotheaGuardrailResult;
