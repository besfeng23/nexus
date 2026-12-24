import type { ProviderKey, SensitivityTier } from "../../contracts/src/index.js";

export interface ModelCandidate {
  provider: ProviderKey;
  modelId: string;
  inputUsdPer1m: number;
  outputUsdPer1m: number;
  zdrEligible: boolean;
  circuitState: "closed" | "open" | "half_open";
  avgLatencyMs: number;
}

export interface RouteRequest {
  sensitivityTier: SensitivityTier;
  zdrRequired: boolean;
  maxCostPer1mInputUsd: number;
}

/**
 * Deterministic sensitivity/ZDR filter runs BEFORE cost/latency scoring and fallback.
 * Never falls back to an unauthorized provider.
 */
export function selectAuthorizedModel(
  candidates: ModelCandidate[],
  request: RouteRequest
): ModelCandidate | null {
  const needsZdr =
    request.zdrRequired ||
    request.sensitivityTier === "confidential" ||
    request.sensitivityTier === "restricted";

  const authorized = candidates.filter((c) => {
    if (c.circuitState === "open") return false;
    if (needsZdr && !c.zdrEligible) return false;
    if (c.inputUsdPer1m > request.maxCostPer1mInputUsd) return false;
    return true;
  });

  if (authorized.length === 0) {
    return null; // Fail closed: never route to an unauthorized model
  }

  return authorized.sort((a, b) => {
    const costDiff = a.inputUsdPer1m - b.inputUsdPer1m;
    if (costDiff !== 0) return costDiff;
    return a.avgLatencyMs - b.avgLatencyMs;
  })[0];
}
