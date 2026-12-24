// Nexus Phase 3 — server-side Multi-AI router with automatic failover, hard retry cap,
// token/cost accounting and budget reservation hooks.
//
// SERVER-SIDE ONLY. This module reads provider API keys from the injected env map
// (default process.env: GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY) and must never be
// imported by a client component. It is framework-agnostic ESM so scripts/phase3-verify.mjs
// exercises the exact production logic with mock fetch/reserve/settle (zero real spend).
//
// Attempt accounting rule:
//  - A provider whose API key is missing is skipped BEFORE any HTTP call and logged as
//    status "skipped_missing_key". Skips do NOT consume the max_step_retries budget.
//  - Every real HTTP attempt (ok, 429, 4xx, 5xx, network error, timeout) consumes one attempt.
//  - Total real attempts per step are capped by max_step_retries (default 3), enforced both
//    here and atomically in nexus.reserve_ai_call_budget.
//  - reserveBudget() runs before EVERY real HTTP attempt; settleCall() runs after EVERY
//    attempt and for every missing-key skip. If either reports budget_paused, routing stops.

import { calculateCallCostUsd, estimateTokensFromText } from "./ai-pricing.mjs";

export const PROVIDER_ENV_VARS = {
  google_gemini: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

export const TIERS = ["fast", "balanced", "heavy"];

// Real provider API model IDs (verified available to the configured keys on 2026-12-25).
export const DEFAULT_ROUTING_CHAINS = {
  fast: [
    { provider: "google_gemini", model: "gemini-3.5-flash-lite" },
    { provider: "openai", model: "gpt-4o-mini" },
    { provider: "anthropic", model: "claude-sonnet-5-6" },
  ],
  balanced: [
    { provider: "google_gemini", model: "gemini-3.8-flash" },
    { provider: "openai", model: "gpt-4.1" },
    { provider: "anthropic", model: "claude-sonnet-5-6" },
  ],
  heavy: [
    { provider: "google_gemini", model: "gemini-3.8-flash" },
    { provider: "openai", model: "gpt-5.5" },
    { provider: "anthropic", model: "claude-opus-5-6" },
  ],
};

export const DEFAULT_MAX_STEP_RETRIES = 3;
export const DEFAULT_TIMEOUT_MS = 30_000;

const MODEL_RE = /^[A-Za-z0-9._:-]{1,80}$/;

/** Returns a validated chain for the tier, falling back to safe code defaults. */
export function resolveChain(tier, routingChains) {
  const fallback = DEFAULT_ROUTING_CHAINS[tier] ?? DEFAULT_ROUTING_CHAINS.balanced;
  const raw = routingChains && typeof routingChains === "object" ? routingChains[tier] : null;
  if (!Array.isArray(raw) || raw.length === 0) return fallback.map((e) => ({ ...e }));
  const clean = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const provider = String(entry.provider ?? "").trim();
    const model = String(entry.model ?? "").trim();
    if (!(provider in PROVIDER_ENV_VARS) || !MODEL_RE.test(model)) continue;
    clean.push({ provider, model });
  }
  return clean.length > 0 ? clean : fallback.map((e) => ({ ...e }));
}

function classifyHttp(status) {
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  return "http_4xx";
}

function isQuotaExhaustedError(httpStatus, json) {
  if (httpStatus !== 429 || !json || typeof json !== "object") return false;
  const err = json.error;
  if (!err || typeof err !== "object") return false;
  return err.type === "insufficient_quota" || err.code === "credit_balance_exhausted";
}

function buildRequest(provider, model, apiKey, { systemPrompt, userPrompt, maxOutputTokens }) {
  if (provider === "google_gemini") {
    const body = {
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: { maxOutputTokens },
    };
    if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body,
    };
  }
  if (provider === "openai") {
    const messages = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: userPrompt });
    return {
      url: "https://api.openai.com/v1/chat/completions",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: { model, messages, ...(model.startsWith("gpt-5") ? { max_completion_tokens: maxOutputTokens } : { max_tokens: maxOutputTokens }) },
    };
  }
  return {
    url: "https://api.anthropic.com/v1/messages",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: {
      model,
      max_tokens: maxOutputTokens,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: "user", content: userPrompt }],
    },
  };
}

function extractText(provider, json) {
  if (!json || typeof json !== "object") return "";
  if (provider === "google_gemini") {
    const parts = json.candidates?.[0]?.content?.parts;
    return Array.isArray(parts) ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "";
  }
  if (provider === "openai") {
    const c = json.choices?.[0]?.message?.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
    return "";
  }
  const blocks = json.content;
  return Array.isArray(blocks) ? blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("") : "";
}

function extractUsage(provider, json) {
  if (!json || typeof json !== "object") return null;
  let inTok;
  let outTok;
  if (provider === "google_gemini") {
    inTok = json.usageMetadata?.promptTokenCount;
    outTok = json.usageMetadata?.candidatesTokenCount;
    const thoughts = json.usageMetadata?.thoughtsTokenCount;
    if (outTok != null && Number.isFinite(Number(thoughts))) outTok = Number(outTok) + Number(thoughts);
  } else if (provider === "openai") {
    inTok = json.usage?.prompt_tokens ?? json.usage?.input_tokens;
    outTok = json.usage?.completion_tokens ?? json.usage?.output_tokens;
  } else {
    inTok = json.usage?.input_tokens;
    outTok = json.usage?.output_tokens;
  }
  const i = Number(inTok);
  const o = Number(outTok);
  if (inTok == null || outTok == null || !Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return null;
  return { inputTokens: Math.floor(i), outputTokens: Math.floor(o) };
}

async function callProvider({ provider, model, apiKey, input, fetchImpl, timeoutMs }) {
  const req = buildRequest(provider, model, apiKey, input);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetchImpl(req.url, {
      method: "POST",
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    let json = null;
    let text = "";
    try {
      text = await res.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const status = classifyHttp(res.status);
      const quotaExhausted = isQuotaExhaustedError(res.status, json);
      return {
        ok: false,
        status,
        failoverReason: quotaExhausted ? "quota_exhausted" : status,
        quotaExhausted,
        httpStatus: res.status,
        latencyMs,
      };
    }
    return {
      ok: true,
      status: "ok",
      httpStatus: res.status,
      latencyMs,
      text: extractText(provider, json),
      usage: extractUsage(provider, json),
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const aborted = controller.signal.aborted || (err && (err.name === "AbortError" || err.name === "TimeoutError"));
    return { ok: false, status: aborted ? "timeout" : "network", httpStatus: null, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Route one AI step through the tier chain with failover.
 *
 * @returns {Promise<{
 *   outcome: "ok" | "failed" | "budget_paused" | "retry_cap_exceeded" | "blocked" | "no_provider_available",
 *   reason: string | null,
 *   text: string | null,
 *   provider: string | null,
 *   model: string | null,
 *   attempts: number,
 *   inputTokens: number,
 *   outputTokens: number,
 *   estimated: boolean,
 *   costUsd: number,
 *   trail: Array<Record<string, unknown>>
 * }>}
 */
export async function routeAiCall(params) {
  const tier = TIERS.includes(params.tier) ? params.tier : "balanced";
  const env = params.env ?? process.env;
  const fetchImpl = params.fetchImpl ?? fetch;
  const timeoutMs = Number.isFinite(params.timeoutMs) ? params.timeoutMs : DEFAULT_TIMEOUT_MS;
  const reserveBudget = params.reserveBudget;
  const settleCall = params.settleCall;
  if (typeof reserveBudget !== "function" || typeof settleCall !== "function") {
    throw new Error("routeAiCall requires reserveBudget and settleCall functions");
  }
  const userPrompt = String(params.userPrompt ?? "");
  const systemPrompt = params.systemPrompt ? String(params.systemPrompt) : "";
  const maxOutputTokens = Math.min(Math.max(Math.trunc(Number(params.maxOutputTokens) || 1024), 1), 32_000);

  const projectKey = params.projectKey ? String(params.projectKey).trim() : null;
  const projectPolicyGuard = typeof params.projectPolicyGuard === "function" ? params.projectPolicyGuard : null;

  const trail = [];
  let attempts = 0;
  let lastFailure = null;
  let skippedCount = 0;
  const exhaustedProviders = new Set();
  const blockedPolicyProviders = new Set();

  const chain = resolveChain(tier, params.routingChains);
  // Allow cycling through the chain if it is shorter than the retry cap.
  let cursor = 0;
  const maxLoops = chain.length * 10 + 10;

  while (cursor < maxLoops) {
    const entry = chain[cursor % chain.length];
    cursor += 1;
    const { provider, model } = entry;
    if (exhaustedProviders.has(provider) || blockedPolicyProviders.has(provider)) {
      const hasViable = chain.some(
        (e) =>
          !exhaustedProviders.has(e.provider) &&
          !blockedPolicyProviders.has(e.provider) &&
          String(env[PROVIDER_ENV_VARS[e.provider]] ?? "").trim()
      );
      if (!hasViable) {
        const outcome = blockedPolicyProviders.size > 0 && exhaustedProviders.size === 0 ? "blocked" : "failed";
        return done(outcome, lastFailure ?? (outcome === "blocked" ? "provider_not_allowed" : "quota_exhausted"), null, null, null);
      }
      continue;
    }
    const apiKey = String(env[PROVIDER_ENV_VARS[provider]] ?? "").trim();

    if (!apiKey) {
      const settled = await settleCall({
        tier, provider, model, status: "skipped_missing_key", httpStatus: null, latencyMs: 0,
        failoverReason: `missing_env:${PROVIDER_ENV_VARS[provider]}`,
        inputTokens: 0, outputTokens: 0, estimated: false, costUsd: 0,
      });
      trail.push({ provider, model, status: "skipped_missing_key" });
      if (settled && settled.budget_paused) {
        return done("budget_paused", settled.reason ?? "budget_cap", null, null, null);
      }
      skippedCount += 1;
      if (skippedCount >= chain.length && attempts === 0 && trail.every((t) => t.status === "skipped_missing_key")) {
        return done("no_provider_available", "all_provider_keys_missing", null, null, null);
      }
      continue;
    }

    const callStartedAt = params.startedAt ? new Date(params.startedAt) : new Date();
    const estInTokens = estimateTokensFromText(systemPrompt) + estimateTokensFromText(userPrompt);
    const estCostUsd = calculateCallCostUsd(model, estInTokens, maxOutputTokens, callStartedAt);

    if (projectPolicyGuard) {
      const guard = await projectPolicyGuard({
        projectKey,
        provider,
        model,
        tier,
        estimatedCostUsd: estCostUsd,
        startedAt: callStartedAt,
      });
      if (!guard || guard.allowed !== true) {
        const guardReason = String(guard?.reason ?? "project_policy_denied");
        lastFailure = guardReason;
        const settled = await settleCall({
          tier,
          provider,
          model,
          status: "blocked_project_policy",
          httpStatus: null,
          latencyMs: 0,
          failoverReason: guardReason,
          inputTokens: 0,
          outputTokens: 0,
          estimated: false,
          costUsd: 0,
        });
        trail.push({ provider, model, status: "blocked_project_policy", failoverReason: guardReason });
        if (settled && settled.budget_paused) {
          return done("budget_paused", settled.reason ?? guardReason, null, null, null);
        }
        const isProviderSpecific =
          guardReason === "provider_not_allowed" ||
          guardReason === "provider_not_allowed_for_project" ||
          guardReason === "zdr_provider_blocked";
        if (isProviderSpecific) {
          blockedPolicyProviders.add(provider);
          const hasViable = chain.some(
            (e) =>
              !exhaustedProviders.has(e.provider) &&
              !blockedPolicyProviders.has(e.provider) &&
              String(env[PROVIDER_ENV_VARS[e.provider]] ?? "").trim()
          );
          if (!hasViable) {
            return done("blocked", guardReason, null, null, null);
          }
          continue;
        }
        const isBudgetCap =
          guardReason.includes("cap") || guardReason.includes("budget");
        return done(isBudgetCap ? "budget_paused" : "blocked", guardReason, null, null, null);
      }
    }

    const reservation = await reserveBudget({ tier, provider, model, estimatedCostUsd: estCostUsd, startedAt: callStartedAt });
    if (!reservation || reservation.allowed !== true) {
      const reason = reservation?.reason ?? "reserve_failed";
      trail.push({ provider, model, status: "reserve_denied", reason });
      if (reservation?.budget_paused || String(reason).startsWith("budget_cap")) {
        return done("budget_paused", reason, null, null, null);
      }
      if (reason === "retry_cap_exceeded") return done("retry_cap_exceeded", reason, null, null, null);
      return done("blocked", reason, null, null, null);
    }
    const cap = Number.isInteger(reservation.max_step_retries) && reservation.max_step_retries > 0
      ? reservation.max_step_retries
      : (Number.isInteger(params.maxStepRetries) && params.maxStepRetries > 0 ? params.maxStepRetries : DEFAULT_MAX_STEP_RETRIES);
    if (attempts >= cap) {
      return done("retry_cap_exceeded", "retry_cap_exceeded", null, null, null);
    }

    attempts += 1;
    const result = await callProvider({
      provider, model, apiKey, fetchImpl, timeoutMs,
      input: { systemPrompt, userPrompt, maxOutputTokens },
    });

    if (result.ok) {
      let estimated = false;
      let inputTokens;
      let outputTokens;
      if (result.usage) {
        inputTokens = result.usage.inputTokens;
        outputTokens = result.usage.outputTokens;
      } else {
        estimated = true;
        inputTokens = estimateTokensFromText(systemPrompt) + estimateTokensFromText(userPrompt);
        // Conservative: assume the full requested output budget when usage is missing.
        outputTokens = Math.max(estimateTokensFromText(result.text), 0);
      }
      const costUsd = calculateCallCostUsd(model, inputTokens, outputTokens, callStartedAt);
      const settled = await settleCall({
        tier, provider, model, status: "ok", httpStatus: result.httpStatus, latencyMs: result.latencyMs,
        failoverReason: lastFailure, inputTokens, outputTokens, estimated, costUsd,
      });
      trail.push({ provider, model, status: "ok", inputTokens, outputTokens, estimated, costUsd });
      if (settled && settled.budget_paused) {
        return done("budget_paused", settled.reason ?? "budget_cap", result.text, provider, model, {
          inputTokens, outputTokens, estimated, costUsd,
        });
      }
      return done("ok", null, result.text, provider, model, { inputTokens, outputTokens, estimated, costUsd });
    }

    const failureReason = result.failoverReason ?? result.status;
    lastFailure = failureReason;
    if (result.quotaExhausted) {
      exhaustedProviders.add(provider);
    }
    const settled = await settleCall({
      tier, provider, model, status: result.status, httpStatus: result.httpStatus, latencyMs: result.latencyMs,
      failoverReason: failureReason, inputTokens: 0, outputTokens: 0, estimated: false, costUsd: 0,
    });
    trail.push({ provider, model, status: result.status, failoverReason: failureReason, httpStatus: result.httpStatus });
    if (settled && settled.budget_paused) {
      return done("budget_paused", settled.reason ?? "budget_cap", null, null, null);
    }
    if (result.quotaExhausted) {
      const hasViable = chain.some((e) => !exhaustedProviders.has(e.provider) && String(env[PROVIDER_ENV_VARS[e.provider]] ?? "").trim());
      if (!hasViable) {
        return done("failed", failureReason, null, null, null);
      }
    }
    if (attempts >= cap) {
      return done("retry_cap_exceeded", "retry_cap_exceeded", null, null, null);
    }
  }

  return done("failed", lastFailure ?? "chain_exhausted", null, null, null);

  function done(outcome, reason, text, provider, model, usage) {
    return {
      outcome,
      reason,
      text: text ?? null,
      provider: provider ?? null,
      model: model ?? null,
      attempts,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      estimated: usage?.estimated ?? false,
      costUsd: usage?.costUsd ?? 0,
      trail,
    };
  }
}
