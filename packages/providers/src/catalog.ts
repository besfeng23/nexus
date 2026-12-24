import type { ModelCandidate } from "./router.js";

/**
 * Verified official model catalog (date-stamped 2026-12-24).
 * Zero AWS Bedrock models permitted.
 */
export const VERIFIED_MODEL_CATALOG_2026_12_24: ModelCandidate[] = [
  // Google Gemini (gemini-4-argon deprecated Dec 15, 2026 -> routes to gemini-4-carbon)
  {
    provider: "google_gemini",
    modelId: "gemini-4-carbon",
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    zdrEligible: true, // via store=False + disabling implicit caching
    circuitState: "closed",
    avgLatencyMs: 900,
  },
  {
    provider: "google_gemini",
    modelId: "gemini-4-neon",
    inputUsdPer1m: 1.0,
    outputUsdPer1m: 5.0,
    zdrEligible: true,
    circuitState: "closed",
    avgLatencyMs: 650,
  },
  // OpenAI (Responses API; ZDR requires enterprise eligibility + Private Safety Processing)
  {
    provider: "openai",
    modelId: "gpt-6.3-astra",
    inputUsdPer1m: 8.0,
    outputUsdPer1m: 40.0,
    zdrEligible: false,
    circuitState: "closed",
    avgLatencyMs: 1100,
  },
  {
    provider: "openai",
    modelId: "gpt-6.2-sol",
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    zdrEligible: false,
    circuitState: "closed",
    avgLatencyMs: 750,
  },
  {
    provider: "openai",
    modelId: "gpt-6.1-terra",
    inputUsdPer1m: 1.0,
    outputUsdPer1m: 5.0,
    zdrEligible: false,
    circuitState: "closed",
    avgLatencyMs: 550,
  },
  // Anthropic Claude (claude-opus-5-6 requires 30-day retention unless approved for Legacy/EFS ZDR)
  {
    provider: "anthropic",
    modelId: "claude-opus-5-6",
    inputUsdPer1m: 4.0,
    outputUsdPer1m: 20.0,
    zdrEligible: false,
    circuitState: "closed",
    avgLatencyMs: 1200,
  },
  {
    provider: "anthropic",
    modelId: "claude-sonnet-5-6",
    inputUsdPer1m: 2.0,
    outputUsdPer1m: 10.0,
    zdrEligible: false,
    circuitState: "closed",
    avgLatencyMs: 780,
  },
];
