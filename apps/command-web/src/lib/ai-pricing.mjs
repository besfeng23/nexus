// Nexus Phase 3 & Phase 5 — centralized effective-dated AI model pricing (USD per 1,000,000 tokens).
// Framework-agnostic ESM so Next.js (command-web) and scripts/phase*-verify.mjs share the exact same logic.

export const MODEL_PRICING_USD_PER_1M = {
  // Google Gemini (real API model IDs verified available to the configured key, 2026-12-25)
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  // Standard paid rate through 2026-12-31 UTC; scheduled to step up to $1.50/$7.50 on 2027-01-01T00:00:00Z.
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0 },
  "gemini-3.1-pro-preview": { input: 2.0, output: 12.0 },
  // OpenAI (real API model IDs verified available to the configured key, 2026-12-25)
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4.1": { input: 2.0, output: 8.0 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-5.5": { input: 5.0, output: 30.0 },
  // Anthropic Claude (disabled until an Anthropic key exists)
  "claude-sonnet-5-6": { input: 3.0, output: 15.0 },
  "claude-opus-5-6": { input: 5.0, output: 25.0 },
  // Legacy catalog labels kept for reference (packages/providers/src/catalog.ts)
  "gemini-4-carbon": { input: 2.0, output: 10.0 },
  "gemini-4-neon": { input: 1.0, output: 5.0 },
  "gpt-6.3-astra": { input: 8.0, output: 40.0 },
  "gpt-6.2-sol": { input: 2.0, output: 10.0 },
  "gpt-6.1-terra": { input: 1.0, output: 5.0 },
};

// Effective-dated pricing schedules (UTC ISO timestamps).
export const PRICING_SCHEDULES = {
  ...Object.fromEntries(
    Object.entries(MODEL_PRICING_USD_PER_1M).map(([modelId, rate]) => [
      modelId,
      [{ effectiveFrom: "2026-01-01T00:00:00Z", inputPer1M: rate.input, outputPer1M: rate.output }],
    ])
  ),
  "gemini-3.5-flash-lite": [
    { effectiveFrom: "2026-01-01T00:00:00Z", inputPer1M: 0.3, outputPer1M: 2.5 },
  ],
  "gemini-3.8-flash": [
    { effectiveFrom: "2026-01-01T00:00:00Z", inputPer1M: 0.75, outputPer1M: 3.75 },
    { effectiveFrom: "2027-01-01T00:00:00Z", inputPer1M: 1.5, outputPer1M: 7.5 },
  ],
};

// Conservative fallback for legacy getModelPrice callers on unknown models so unknown usage
// can never be under-counted against spend caps.
export const FALLBACK_PRICE_USD_PER_1M = { input: 8.0, output: 40.0 };

export const CHARS_PER_TOKEN = 4;

/**
 * Strict fail-closed effective-dated pricing lookup.
 * Throws on unknown model, invalid timestamp, or timestamp prior to first effective tier.
 */
export function getModelPricing(modelId, at = new Date()) {
  const key = String(modelId ?? "").trim();
  const schedule = PRICING_SCHEDULES[key];
  if (!schedule || schedule.length === 0) {
    throw new Error(`unknown_model_pricing:${key || "empty"}`);
  }
  const ts = (at instanceof Date ? at : new Date(at)).getTime();
  if (!Number.isFinite(ts)) {
    throw new Error(`invalid_pricing_timestamp:${String(at)}`);
  }
  let active = null;
  let activeTs = -Infinity;
  for (const tier of schedule) {
    const tierTs = Date.parse(tier.effectiveFrom);
    if (tierTs <= ts && tierTs >= activeTs) {
      active = tier;
      activeTs = tierTs;
    }
  }
  if (!active) {
    throw new Error(`pricing_not_yet_effective:${key}`);
  }
  return {
    effectiveFrom: active.effectiveFrom,
    inputPer1M: active.inputPer1M,
    outputPer1M: active.outputPer1M,
    input: active.inputPer1M,
    output: active.outputPer1M,
    known: true,
  };
}

export function getModelPrice(modelId, at = new Date()) {
  const key = String(modelId ?? "").trim();
  if (PRICING_SCHEDULES[key]) {
    const p = getModelPricing(key, at);
    return { input: p.inputPer1M, output: p.outputPer1M, known: true };
  }
  return { ...FALLBACK_PRICE_USD_PER_1M, known: false };
}

/** Conservative token estimate: ceil(chars / 4), minimum 1 for non-empty text. */
export function estimateTokensFromText(text) {
  const s = typeof text === "string" ? text : text == null ? "" : JSON.stringify(text);
  if (!s) return 0;
  return Math.max(1, Math.ceil(s.length / CHARS_PER_TOKEN));
}

function toCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * Exact USD cost for one call, rounded to 6 decimal places (matches numeric(12,6)).
 * Pass `at` (e.g. callStartedAt) so calls straddling a scheduled price rollover settle at start rate.
 */
export function calculateCallCostUsd(modelId, inputTokens, outputTokens, at = new Date()) {
  const price = getModelPrice(modelId, at);
  const inTok = toCount(inputTokens) ?? 0;
  const outTok = toCount(outputTokens) ?? 0;
  const cost = (inTok / 1_000_000) * price.input + (outTok / 1_000_000) * price.output;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
