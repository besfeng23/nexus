export declare const MODEL_PRICING_USD_PER_1M: Record<string, { input: number; output: number }>;
export declare const PRICING_SCHEDULES: Record<
  string,
  Array<{ effectiveFrom: string; inputPer1M: number; outputPer1M: number }>
>;
export declare const FALLBACK_PRICE_USD_PER_1M: { input: number; output: number };
export declare const CHARS_PER_TOKEN: number;
export declare function getModelPricing(
  modelId: string | null | undefined,
  at?: Date | string | number
): {
  effectiveFrom: string;
  inputPer1M: number;
  outputPer1M: number;
  input: number;
  output: number;
  known: true;
};
export declare function getModelPrice(
  modelId: string | null | undefined,
  at?: Date | string | number
): { input: number; output: number; known: boolean };
export declare function estimateTokensFromText(text: unknown): number;
export declare function calculateCallCostUsd(
  modelId: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
  at?: Date | string | number
): number;
