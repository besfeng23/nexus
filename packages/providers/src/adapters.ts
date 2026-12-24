import type { z } from "zod";
import type { ProviderKey } from "../../contracts/src/index.js";
import { selectAuthorizedModel, type ModelCandidate, type RouteRequest } from "./router.js";

export interface VaultKeyResolver {
  /** Resolves API key strictly from Supabase Vault at runtime. Never log returned value. */
  getSecret(vaultSecretName: string): Promise<string>;
}

export interface StructuredInvokeInput<T> {
  model: ModelCandidate;
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  jsonSchema: Record<string, unknown>;
  zdrRequired: boolean;
  maxOutputTokens?: number;
}

export interface StructuredInvokeResult<T> {
  data: T;
  provider: ProviderKey;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderAdapter {
  provider: ProviderKey;
  vaultSecretName: string;
  invokeStructured<T>(
    input: StructuredInvokeInput<T>,
    apiKey: string
  ): Promise<StructuredInvokeResult<T>>;
}

export const DEFAULT_VAULT_SECRET_NAMES: Record<ProviderKey, string> = {
  google_gemini: "gemini_api_key",
  openai: "openai_key",
  anthropic: "anthropic_api_key", // add in Sydney Vault before enabling Anthropic calls
};

export interface CircuitBreakerState {
  failures: number;
  openedAtMs: number | null;
}

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;

/**
 * Executes a structured model call with:
 * 1) Deterministic ZDR/sensitivity filter BEFORE cost/latency scoring
 * 2) Vault-only API key resolution
 * 3) Zod output validation
 * 4) Circuit-breaker fallback ONLY among authorized candidates
 */
export async function invokeWithAuthorizedFallback<T>(params: {
  catalog: ModelCandidate[];
  adapters: Partial<Record<ProviderKey, ProviderAdapter>>;
  vault: VaultKeyResolver;
  breakers: Map<string, CircuitBreakerState>;
  request: RouteRequest;
  systemPrompt: string;
  userPrompt: string;
  schema: z.ZodType<T>;
  jsonSchema: Record<string, unknown>;
}): Promise<StructuredInvokeResult<T>> {
  const attempted = new Set<string>();
  const now = Date.now();

  while (true) {
    const remaining = params.catalog
      .filter((c) => !attempted.has(`${c.provider}:${c.modelId}`))
      .map((c) => {
        const b = params.breakers.get(`${c.provider}:${c.modelId}`);
        const isOpen = b?.openedAtMs != null && now - b.openedAtMs < COOLDOWN_MS;
        return { ...c, circuitState: isOpen ? ("open" as const) : c.circuitState };
      });

    const chosen = selectAuthorizedModel(remaining, params.request);
    if (!chosen) {
      throw new Error("No authorized model available for this sensitivity/ZDR/cost policy.");
    }

    const key = `${chosen.provider}:${chosen.modelId}`;
    attempted.add(key);

    const adapter = params.adapters[chosen.provider];
    if (!adapter) {
      continue;
    }

    try {
      const apiKey = await params.vault.getSecret(adapter.vaultSecretName);
      const raw = await adapter.invokeStructured(
        {
          model: chosen,
          systemPrompt: params.systemPrompt,
          userPrompt: params.userPrompt,
          schema: params.schema,
          jsonSchema: params.jsonSchema,
          zdrRequired: params.request.zdrRequired,
        },
        apiKey
      );

      // Zod strict validation before returning
      const validated = params.schema.parse(raw.data);
      params.breakers.set(key, { failures: 0, openedAtMs: null });
      return { ...raw, data: validated };
    } catch {
      const prev = params.breakers.get(key) ?? { failures: 0, openedAtMs: null };
      const failures = prev.failures + 1;
      params.breakers.set(key, {
        failures,
        openedAtMs: failures >= FAILURE_THRESHOLD ? Date.now() : null,
      });
    }
  }
}
