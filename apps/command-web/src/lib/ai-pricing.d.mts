export declare const MODEL_PRICING_USD_PER_1M: Record<string, { input: number; output: number }>;
export declare const FALLBACK_PRICE_USD_PER_1M: { input: number; output: number };
export declare const CHARS_PER_TOKEN: number;
export declare function getModelPrice(modelId: string | null | undefined): { input: number; output: number; known: boolean };
export declare function estimateTokensFromText(text: unknown): number;
export declare function calculateCallCostUsd(modelId: string | null | undefined, inputTokens: number, outputTokens: number): number;
