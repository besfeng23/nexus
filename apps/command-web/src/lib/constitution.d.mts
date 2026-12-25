export interface ConstitutionRowLike {
  id?: string;
  org_id: string;
  version: string;
  status?: string;
  content_yaml: string;
  compiled_json?: Record<string, unknown> | null;
  content_sha256: string;
  activated_by?: string | null;
  activated_at?: string | null;
}
export type ConstitutionGateCode =
  | "constitution_missing"
  | "constitution_integrity_failed"
  | "constitution_unavailable";
export declare const CONSTITUTION_HEADER_PREFIX: "[NEXUS GLOBAL CONSTITUTION v";
export declare function computeConstitutionSha256(contentYaml: unknown): string;
export declare function verifyConstitutionIntegrity(row: unknown): {
  integrityVerified: boolean;
  computedSha256: string | null;
};
export declare function compileGlobalInstructionsHeader(
  row: ConstitutionRowLike,
  integrityVerified: boolean
): string;
export declare function composeSystemPrompt(
  globalHeader: string | null | undefined,
  planSystemPrompt: unknown
): string | null;
export declare function shouldFailClosedOnConstitutionIntegrity(
  row: unknown,
  integrityVerified: boolean
): { ok: boolean; code: "constitution_missing" | "constitution_integrity_failed" | null };
