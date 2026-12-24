export declare const KNOWN_PROJECT_KEYS: readonly string[];
export declare const PROJECT_FILTER_PILLS: readonly {
  readonly key: string | null;
  readonly label: string;
}[];

export type ProjectFilterValidation =
  | { ok: true; projectKey: string | null }
  | { ok: false; status: 400; error: "invalid_project_key" | "unknown_project_key" };

export declare function validateProjectFilterKey(
  raw: unknown,
  allowedKeys?: readonly string[]
): ProjectFilterValidation;
