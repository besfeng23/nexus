#!/usr/bin/env node
// Nexus Phase 3 verification — mock/stub mode by default (ZERO real AI spend).
// Exercises the exact production router (apps/command-web/src/lib/ai-router.mjs) against an
// in-memory model of the sql/010 RPCs (reserve_ai_call_budget / settle_ai_call semantics).
//
// Usage:
//   node scripts/phase3-verify.mjs            # mock mode (default), 5 cases
//   node scripts/phase3-verify.mjs --live     # additionally checks provider keys are configured
//                                             # WITHOUT calling paid endpoints (lists nothing paid);
//                                             # intentionally not run during zero-spend verification.

import { routeAiCall, DEFAULT_ROUTING_CHAINS } from "../apps/command-web/src/lib/ai-router.mjs";
import { calculateCallCostUsd } from "../apps/command-web/src/lib/ai-pricing.mjs";

const LIVE = process.argv.includes("--live");

function assert(cond, msg) {
  if (!cond) throw new Error("assertion failed: " + msg);
}

/** In-memory mirror of sql/010 reserve/settle semantics for one workflow. */
function createMockLedger(opts = {}) {
  const controls = {
    max_workflow_spend_usd: opts.maxWorkflow ?? 1.0,
    max_daily_spend_usd: opts.maxDaily ?? 5.0,
    max_step_retries: opts.maxRetries ?? 3,
    worker_pickup_paused: false,
    spend_paused: false,
    routing_chains: opts.chains ?? DEFAULT_ROUTING_CHAINS,
  };
  const wf = { id: "wf-mock", state: "Running", spend_usd: 0, pause_kind: null, last_error_code: null };
  const ledger = [];
  const rollups = {}; // provider -> { spend_usd, input_tokens, output_tokens, call_count }
  let dailyOther = opts.dailyOtherSpend ?? 0;

  const dailyTotal = () => dailyOther + Object.values(rollups).reduce((a, r) => a + r.spend_usd, 0);
  const attemptsFor = (step) => ledger.filter((l) => l.step_index === step && l.attempt_no != null).length;

  function pause(reason, step, phase) {
    wf.state = "Paused";
    wf.pause_kind = "budget_cap";
    wf.last_error_code = reason;
    ledger.push({ step_index: step, attempt_no: null, status: "blocked_budget", detail: { phase, reason, workflow_spend_usd: wf.spend_usd, daily_spend_usd: dailyTotal() } });
  }

  return {
    controls, wf, ledger, rollups, dailyTotal,
    currentStep: 0,
    async reserve({ tier }) {
      const step = this.currentStep;
      if (wf.state !== "Running") return { allowed: false, reason: "lease_lost" };
      const used = attemptsFor(step);
      let reason = null;
      if (controls.worker_pickup_paused) reason = "worker_pickup_paused";
      else if (controls.spend_paused) reason = "spend_paused";
      else if (wf.spend_usd >= controls.max_workflow_spend_usd) reason = "budget_cap_workflow";
      else if (dailyTotal() >= controls.max_daily_spend_usd) reason = "budget_cap_daily";
      else if (used >= controls.max_step_retries) reason = "retry_cap_exceeded";
      if (reason === "budget_cap_workflow" || reason === "budget_cap_daily") pause(reason, step, "pre_call");
      if (reason === "retry_cap_exceeded") ledger.push({ step_index: step, attempt_no: null, status: "retry_cap_exceeded", tier });
      return {
        allowed: reason === null,
        reason,
        budget_paused: reason === "budget_cap_workflow" || reason === "budget_cap_daily",
        max_step_retries: controls.max_step_retries,
        routing_chains: controls.routing_chains,
      };
    },
    async settle(rec) {
      const step = this.currentStep;
      const attempt_no = rec.status === "skipped_missing_key" ? null : attemptsFor(step) + 1;
      const cost = rec.status === "ok" ? rec.costUsd : 0;
      ledger.push({ ...rec, step_index: step, attempt_no, cost_usd: cost });
      if (rec.status === "ok") {
        wf.spend_usd = Math.round((wf.spend_usd + cost) * 1e6) / 1e6;
        const r = (rollups[rec.provider] ??= { spend_usd: 0, input_tokens: 0, output_tokens: 0, call_count: 0 });
        r.spend_usd = Math.round((r.spend_usd + cost) * 1e6) / 1e6;
        r.input_tokens += rec.inputTokens;
        r.output_tokens += rec.outputTokens;
        r.call_count += 1;
        let reason = null;
        if (wf.spend_usd >= controls.max_workflow_spend_usd) reason = "budget_cap_workflow";
        else if (dailyTotal() >= controls.max_daily_spend_usd) reason = "budget_cap_daily";
        if (reason) {
          pause(reason, step, "post_call");
          return { budget_paused: true, reason };
        }
      }
      return { budget_paused: false, reason: null };
    },
  };
}

const ENV_ALL = { GEMINI_API_KEY: "mock-gemini", OPENAI_API_KEY: "mock-openai", ANTHROPIC_API_KEY: "mock-anthropic" };
const ENV_NO_ANTHROPIC = { GEMINI_API_KEY: "mock-gemini", OPENAI_API_KEY: "mock-openai" };

function providerOf(url) {
  if (url.includes("generativelanguage.googleapis.com")) return "google_gemini";
  if (url.includes("api.openai.com")) return "openai";
  if (url.includes("api.anthropic.com")) return "anthropic";
  return "unknown";
}

function okBody(provider, usage, text = "mock answer") {
  if (provider === "google_gemini") {
    return { candidates: [{ content: { parts: [{ text }] } }], ...(usage ? { usageMetadata: { promptTokenCount: usage[0], candidatesTokenCount: usage[1] } } : {}) };
  }
  if (provider === "openai") {
    return { choices: [{ message: { content: text } }], ...(usage ? { usage: { prompt_tokens: usage[0], completion_tokens: usage[1] } } : {}) };
  }
  return { content: [{ type: "text", text }], ...(usage ? { usage: { input_tokens: usage[0], output_tokens: usage[1] } } : {}) };
}

/** behavior: provider -> "ok" | 429 | 500 | "timeout" | "network" | "ok_no_usage" */
function createMockFetch(behavior, calls, usage = [1000, 500]) {
  return async (url, init) => {
    const provider = providerOf(String(url));
    calls.push({ provider, url: String(url), hasKeyHeader: Boolean(init?.headers?.["x-goog-api-key"] || init?.headers?.Authorization || init?.headers?.["x-api-key"]) });
    const b = behavior[provider] ?? "ok";
    if (b === "timeout") {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    }
    if (b === "network") throw new TypeError("fetch failed");
    if (typeof b === "number") {
      return new Response(JSON.stringify({ error: "mock" }), { status: b, headers: { "Content-Type": "application/json" } });
    }
    if (b && typeof b === "object" && typeof b.status === "number") {
      return new Response(JSON.stringify(b.body ?? { error: "mock" }), { status: b.status, headers: { "Content-Type": "application/json" } });
    }
    const body = okBody(provider, b === "ok_no_usage" ? null : usage);
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

async function runStep(db, tier, fetchImpl, env = ENV_ALL, extra = {}) {
  db.currentStep = extra.step ?? db.currentStep;
  return routeAiCall({
    tier,
    userPrompt: "Summarize the workflow status.",
    systemPrompt: "You are Nexus.",
    routingChains: db.controls.routing_chains,
    env,
    fetchImpl,
    timeoutMs: extra.timeoutMs ?? 200,
    reserveBudget: (info) => db.reserve(info),
    settleCall: (rec) => db.settle(rec),
  });
}

const results = [];
async function runCase(n, name, fn) {
  try {
    const detail = await fn();
    results.push({ n, name, pass: true, detail });
    console.log("PASS  case " + n + ": " + name + (detail ? " — " + detail : ""));
  } catch (err) {
    results.push({ n, name, pass: false, detail: err instanceof Error ? err.message : String(err) });
    console.log("FAIL  case " + n + ": " + name + " — " + (err instanceof Error ? err.message : String(err)));
  }
}

await runCase(1, "fast and heavy steps route to configured providers", async () => {
  const db = createMockLedger();
  const calls = [];
  const f = createMockFetch({}, calls);
  db.currentStep = 0;
  const fast = await runStep(db, "fast", f);
  db.currentStep = 1;
  const heavy = await runStep(db, "heavy", f);
  assert(fast.outcome === "ok", "fast outcome " + fast.outcome);
  assert(heavy.outcome === "ok", "heavy outcome " + heavy.outcome);
  assert(fast.provider === DEFAULT_ROUTING_CHAINS.fast[0].provider && fast.model === DEFAULT_ROUTING_CHAINS.fast[0].model, "fast routed to " + fast.provider + ":" + fast.model);
  assert(heavy.provider === DEFAULT_ROUTING_CHAINS.heavy[0].provider && heavy.model === DEFAULT_ROUTING_CHAINS.heavy[0].model, "heavy routed to " + heavy.provider + ":" + heavy.model);
  // Custom chain override from runtime_controls is honoured.
  const custom = createMockLedger({ chains: { ...DEFAULT_ROUTING_CHAINS, fast: [{ provider: "openai", model: "gpt-4o-mini" }] } });
  custom.currentStep = 0;
  const c = await runStep(custom, "fast", createMockFetch({}, []));
  assert(c.provider === "openai" && c.model === "gpt-4o-mini", "custom chain override");
  return "fast -> " + fast.provider + ":" + fast.model + ", heavy -> " + heavy.provider + ":" + heavy.model + ", custom chain honoured";
});

await runCase(2, "429 / 500 / timeout on primary fails over to backup and logs failover", async () => {
  const notes = [];
  for (const failure of [429, 500, "timeout", "network"]) {
    const db = createMockLedger();
    const primary = DEFAULT_ROUTING_CHAINS.fast[0].provider;
    const backup = DEFAULT_ROUTING_CHAINS.fast[1];
    const r = await runStep(db, "fast", createMockFetch({ [primary]: failure }, []), ENV_ALL, { timeoutMs: 50 });
    assert(r.outcome === "ok", String(failure) + " outcome " + r.outcome);
    assert(r.provider === backup.provider, String(failure) + " backup " + r.provider);
    const failedRow = db.ledger.find((l) => l.provider === primary && l.status !== "ok");
    const okRow = db.ledger.find((l) => l.status === "ok");
    assert(failedRow, String(failure) + " failure logged");
    assert(okRow && okRow.failoverReason === failedRow.status, String(failure) + " failover reason logged on success row");
    notes.push(String(failure) + "->" + failedRow.status);
  }
  // Missing Anthropic key is skipped cleanly and logged without consuming attempts.
  const db = createMockLedger({ chains: { ...DEFAULT_ROUTING_CHAINS, heavy: [{ provider: "anthropic", model: "claude-opus-5-6" }, { provider: "google_gemini", model: "gemini-3.8-flash" }] } });
  const r = await runStep(db, "heavy", createMockFetch({}, []), ENV_NO_ANTHROPIC);
  assert(r.outcome === "ok" && r.provider === "google_gemini", "anthropic skip then gemini");
  assert(db.ledger.some((l) => l.status === "skipped_missing_key" && l.attempt_no == null), "skip logged");
  assert(r.attempts === 1, "skip does not consume retry budget");
  return notes.join(", ") + "; missing ANTHROPIC_API_KEY skipped+logged";
});

await runCase(3, "token usage (exact + estimated fallback) and exact USD cost recorded in daily rollup", async () => {
  const db = createMockLedger({ maxWorkflow: 100, maxDaily: 100 });
  db.currentStep = 0;
  const exact = await runStep(db, "fast", createMockFetch({}, [], [1000, 500]));
  const expectedLite = calculateCallCostUsd("gemini-3.5-flash-lite", 1000, 500);
  assert(exact.outcome === "ok" && exact.model === "gemini-3.5-flash-lite" && exact.estimated === false, "exact usage not estimated");
  assert(exact.inputTokens === 1000 && exact.outputTokens === 500, "exact tokens parsed");
  assert(Math.abs(exact.costUsd - expectedLite) < 1e-12, "exact cost " + exact.costUsd + " vs " + expectedLite);
  assert(Math.abs(expectedLite - (1000 * 0.3 + 500 * 2.5) / 1e6) < 1e-12, "gemini-3.5-flash-lite pricing math");

  db.currentStep = 1;
  const exactBalanced = await runStep(db, "balanced", createMockFetch({}, [], [1000, 500]));
  const expected38 = calculateCallCostUsd("gemini-3.8-flash", 1000, 500);
  assert(exactBalanced.outcome === "ok" && exactBalanced.model === "gemini-3.8-flash", "balanced -> gemini-3.8-flash");
  assert(Math.abs(exactBalanced.costUsd - expected38) < 1e-12, "gemini-3.8-flash exact cost");
  assert(Math.abs(expected38 - (1000 * 0.75 + 500 * 3.75) / 1e6) < 1e-12, "gemini-3.8-flash pricing math");

  db.currentStep = 2;
  const oaiDb = createMockLedger({
    maxWorkflow: 100,
    maxDaily: 100,
    chains: { ...DEFAULT_ROUTING_CHAINS, balanced: [{ provider: "openai", model: "gpt-4.1" }] },
  });
  const est = await runStep(oaiDb, "balanced", createMockFetch({ openai: "ok_no_usage" }, []));
  assert(est.outcome === "ok" && est.provider === "openai", "balanced ok via openai");
  assert(est.estimated === true, "missing usage marked estimated");
  const row = oaiDb.ledger.find((l) => l.step_index === 0 && l.status === "ok");
  assert(row && row.estimated === true, "estimated flag recorded in ledger");

  const gem = db.rollups.google_gemini;
  const oai = oaiDb.rollups.openai;
  assert(gem && gem.call_count === 2 && Math.abs(gem.spend_usd - (expectedLite + expected38)) < 1e-9, "gemini rollup");
  assert(oai && oai.call_count === 1 && oai.spend_usd > 0, "openai rollup");
  assert(Math.abs(db.wf.spend_usd - db.dailyTotal()) < 1e-9, "workflow spend matches");
  return "gemini-3.5-flash-lite $" + expectedLite.toFixed(6) + " + gemini-3.8-flash $" + expected38.toFixed(6) + "; openai fallback estimated=true";
});

await runCase(4, "low max_workflow_spend_usd / max_daily_spend_usd pauses job and blocks next AI call", async () => {
  // Workflow cap: one call costs more than the cap -> paused after settle.
  const cost = calculateCallCostUsd("gemini-3.5-flash-lite", 1000, 500);
  const db = createMockLedger({ maxWorkflow: cost / 2, maxDaily: 100 });
  db.currentStep = 0;
  const first = await runStep(db, "fast", createMockFetch({}, []));
  assert(first.outcome === "budget_paused" && first.reason === "budget_cap_workflow", "post-call workflow cap " + first.outcome + "/" + first.reason);
  assert(db.wf.state === "Paused" && db.wf.pause_kind === "budget_cap", "workflow paused with budget_cap");
  assert(db.ledger.some((l) => l.status === "blocked_budget" && l.detail.phase === "post_call"), "post-call blocked_budget ledger marker");
  db.wf.state = "Running"; // simulate a stale caller trying again; pre-check must still block
  const calls = [];
  db.currentStep = 1;
  const second = await runStep(db, "fast", createMockFetch({}, calls));
  assert(second.outcome === "budget_paused" && calls.length === 0, "next AI call blocked before HTTP");
  assert(db.ledger.some((l) => l.status === "blocked_budget" && l.detail.phase === "pre_call"), "pre-call blocked_budget marker");

  // Daily cap across workflows.
  const db2 = createMockLedger({ maxWorkflow: 100, maxDaily: cost / 2 });
  db2.currentStep = 0;
  const d = await runStep(db2, "fast", createMockFetch({}, []));
  assert(d.outcome === "budget_paused" && d.reason === "budget_cap_daily", "daily cap " + d.reason);
  const db3 = createMockLedger({ maxWorkflow: 100, maxDaily: 1, dailyOtherSpend: 1 });
  const calls3 = [];
  const d3 = await runStep(db3, "fast", createMockFetch({}, calls3));
  assert(d3.outcome === "budget_paused" && d3.reason === "budget_cap_daily" && calls3.length === 0, "daily cap blocks pre-call");
  return "workflow cap paused post-call; next call blocked pre-call; daily cap enforced pre and post";
});

await runCase(5, "repeated failures stop cleanly at max_step_retries (default 3)", async () => {
  const db = createMockLedger();
  const calls = [];
  db.currentStep = 0;
  const r = await runStep(db, "heavy", createMockFetch({ google_gemini: 500, openai: 429, anthropic: 500 }, calls));
  assert(r.outcome === "retry_cap_exceeded", "outcome " + r.outcome);
  assert(r.attempts === 3, "attempts " + r.attempts);
  assert(calls.length === 3, "HTTP calls " + calls.length);
  const real = db.ledger.filter((l) => l.attempt_no != null);
  assert(real.length === 3, "ledger attempts " + real.length);
  assert(db.wf.state === "Running", "retry cap does not mark budget pause");
  // A further dispatch for the same step is refused by the reservation itself.
  const calls2 = [];
  const again = await runStep(db, "heavy", createMockFetch({}, calls2));
  assert(again.outcome === "retry_cap_exceeded" && calls2.length === 0, "reservation refuses after cap");
  return "3 attempts, 3 ledger rows, 4th dispatch refused without HTTP";
});

await runCase(6, "OpenAI insufficient_quota / credit_balance_exhausted 429 fails over cleanly without wasting retries", async () => {
  // 6a. Fails over from exhausted OpenAI to Gemini and logs failoverReason = quota_exhausted.
  const db1 = createMockLedger({
    chains: {
      ...DEFAULT_ROUTING_CHAINS,
      balanced: [
        { provider: "openai", model: "gpt-4.1" },
        { provider: "google_gemini", model: "gemini-3.8-flash" },
      ],
    },
  });
  const calls1 = [];
  const r1 = await runStep(
    db1,
    "balanced",
    createMockFetch(
      { openai: { status: 429, body: { error: { type: "insufficient_quota", code: "credit_balance_exhausted" } } } },
      calls1
    )
  );
  assert(r1.outcome === "ok" && r1.provider === "google_gemini", "failover to gemini on quota_exhausted");
  const failedRow = db1.ledger.find((l) => l.provider === "openai" && l.status === "http_429");
  const okRow = db1.ledger.find((l) => l.status === "ok");
  assert(failedRow && failedRow.failoverReason === "quota_exhausted", "failed row records quota_exhausted");
  assert(okRow && okRow.failoverReason === "quota_exhausted", "ok row records quota_exhausted failover reason");

  // 6b. When only OpenAI is configured, stops after 1 attempt instead of burning max_step_retries (3).
  const db2 = createMockLedger({
    chains: { ...DEFAULT_ROUTING_CHAINS, balanced: [{ provider: "openai", model: "gpt-4.1" }] },
  });
  const calls2 = [];
  const r2 = await runStep(
    db2,
    "balanced",
    createMockFetch(
      { openai: { status: 429, body: { error: { type: "insufficient_quota", code: "credit_balance_exhausted" } } } },
      calls2
    ),
    { OPENAI_API_KEY: "mock-openai" }
  );
  assert(r2.outcome === "failed" && r2.reason === "quota_exhausted", "stops with quota_exhausted " + r2.outcome + "/" + r2.reason);
  assert(r2.attempts === 1 && calls2.length === 1, "does not retry exhausted provider (" + calls2.length + " calls)");
  return "quota_exhausted fails over cleanly to Gemini and stops after 1 attempt when no backup exists";
});

if (LIVE) {
  const present = ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"].map((k) => k + "=" + (process.env[k] ? "set" : "missing"));
  console.log("LIVE flag: configuration check only (no paid calls made): " + present.join(", "));
}

const passed = results.filter((r) => r.pass).length;
console.log("Phase 3 verify: " + passed + "/" + results.length + " cases passed (mock mode, zero real AI spend)");
process.exitCode = passed === results.length ? 0 : 1;
