// Nexus Phase 3 — centralized AI model pricing (USD per 1,000,000 tokens).
// Framework-agnostic ESM so Next.js (command-web) and scripts/phase3-verify.mjs share the exact same logic.
//
// IMPORTANT: model prices change. When adding or updating a model, check the provider's official
// pricing page and update this map. Prices below mirror packages/providers/src/catalog.ts
// (date-stamped 2026-12-24). The live nexus.models rows for Gemini currently store 0.0000 and use catalog labels,
// while routing_chains defaults use real provider API model IDs,
// so this map — not the DB — is the pricing source of truth for Phase 3 cost tracking.

export const MODEL_PRICING_USD_PER_1M = {
  // Google Gemini (real API model IDs verified available to the configured key, 2026-12-25)
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  // Standard paid rate through 2026-12-31; scheduled to step up to $1.50/$7.50 on 2027-01-01.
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

// Conservative fallback for unknown models: priced at the most expensive known model so
// unknown usage can never be under-counted against spend caps.
export const FALLBACK_PRICE_USD_PER_1M = { input: 8.0, output: 40.0 };

export const CHARS_PER_TOKEN = 4;

export function getModelPrice(modelId) {
  const key = String(modelId ?? "").trim();
  const price = MODEL_PRICING_USD_PER_1M[key];
  if (price) return { ...price, known: true };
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
 */
export function calculateCallCostUsd(modelId, inputTokens, outputTokens) {
  const price = getModelPrice(modelId);
  const inTok = toCount(inputTokens) ?? 0;
  const outTok = toCount(outputTokens) ?? 0;
  const cost = (inTok / 1_000_000) * price.input + (outTok / 1_000_000) * price.output;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
