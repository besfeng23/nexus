export type ProviderKey = "google_gemini" | "openai" | "anthropic";
export type Tier = "fast" | "balanced" | "heavy";
export interface ChainEntry { provider: ProviderKey; model: string }
export interface SettleRecord {
  tier: Tier; provider: ProviderKey; model: string; status: string; httpStatus: number | null; latencyMs: number;
  failoverReason: string | null; inputTokens: number; outputTokens: number; estimated: boolean; costUsd: number;
}
export interface ReservationResult {
  allowed?: boolean; reason?: string | null; budget_paused?: boolean; max_step_retries?: number;
  routing_chains?: unknown; [key: string]: unknown;
}
export interface RouteResult {
  outcome: "ok" | "failed" | "budget_paused" | "retry_cap_exceeded" | "blocked" | "no_provider_available";
  reason: string | null; text: string | null; provider: string | null; model: string | null; attempts: number;
  inputTokens: number; outputTokens: number; estimated: boolean; costUsd: number; trail: Array<Record<string, unknown>>;
}
export declare const PROVIDER_ENV_VARS: Record<ProviderKey, string>;
export declare const TIERS: Tier[];
export declare const DEFAULT_ROUTING_CHAINS: Record<Tier, ChainEntry[]>;
export declare const DEFAULT_MAX_STEP_RETRIES: number;
export declare const DEFAULT_TIMEOUT_MS: number;
export declare function resolveChain(tier: string, routingChains: unknown): ChainEntry[];
export declare function routeAiCall(params: {
  tier: string; systemPrompt?: string | null; userPrompt: string; maxOutputTokens?: number;
  routingChains?: unknown; maxStepRetries?: number; env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch; timeoutMs?: number;
  startedAt?: Date | string | number;
  projectKey?: string | null;
  projectPolicyGuard?: (info: {
    projectKey: string | null;
    provider: ProviderKey;
    model: string;
    tier: Tier;
    estimatedCostUsd: number;
    startedAt: Date;
  }) => Promise<{ allowed: boolean; reason?: string | null; [key: string]: unknown }>;
  reserveBudget: (info: { tier: string; provider?: string; model?: string; estimatedCostUsd?: number; startedAt?: Date }) => Promise<ReservationResult>;
  settleCall: (record: SettleRecord) => Promise<{ budget_paused?: boolean; reason?: string | null; [key: string]: unknown } | null | void>;
}): Promise<RouteResult>;
