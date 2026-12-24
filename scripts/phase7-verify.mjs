#!/usr/bin/env node
// Nexus Phase 7 verification suite (mock mode, zero spend, zero external calls).
// Verifies:
//   1. CSV formula-injection neutralization (=, +, -, @, \t, \r) & RFC-4180 quoting
//   2. ai-router.mjs pre-call projectPolicyGuard (provider block + failover, budget cap stop, zero upstream fetch)
//   3. /api/audit/export route contract (owner auth, strict query bounds, no-store, csv-safe)
//   4. /api/projects/[projectKey]/policy route contract (owner auth, same-origin, AAL2 403, allowlist)
//   5. sql/015 contract (FORCE RLS, service_role-only grants, 42501, 22023, seeded caps, bounds)
//   6. UI policy strip, Export Audit controls, and 390px responsive CSS

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sanitizeCsvCell, formatCsvCell, buildCsv } from "../apps/command-web/src/lib/csv-safe.mjs";
import { routeAiCall } from "../apps/command-web/src/lib/ai-router.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
}

// 1. CSV formula-injection neutralization
await test("CSV formula-injection neutralization prefixes =, +, -, @, \\t, \\r and preserves RFC-4180 quoting", () => {
  assert.equal(sanitizeCsvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(sanitizeCsvCell("+1+1"), "'+1+1");
  assert.equal(sanitizeCsvCell("-2"), "'-2");
  assert.equal(sanitizeCsvCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
  assert.equal(sanitizeCsvCell("\t=HYPERLINK()"), "'\t=HYPERLINK()");
  assert.equal(sanitizeCsvCell("\r=1+1"), "'\r=1+1");
  assert.equal(sanitizeCsvCell("   =2+2"), "'   =2+2");
  assert.equal(sanitizeCsvCell("Normal text"), "Normal text");
  assert.equal(sanitizeCsvCell(null), "");
  assert.equal(formatCsvCell('Hello, "World"'), '"Hello, ""World"""');

  const csv = buildCsv(["col_a", "col_b"], [["=1+1", "safe,value"]]);
  assert.equal(csv, 'col_a,col_b\r\n\'=1+1,"safe,value"\r\n');
});

// 2. ai-router.mjs pre-call projectPolicyGuard blocks disallowed provider WITHOUT hitting fetchImpl
await test("ai-router projectPolicyGuard blocks disallowed provider (openai on nomothea) without upstream fetch and fails over", async () => {
  let fetchCalls = 0;
  const settled = [];
  const res = await routeAiCall({
    tier: "fast",
    projectKey: "nomothea",
    userPrompt: "Summarize deadline",
    maxOutputTokens: 128,
    routingChains: {
      fast: [
        { provider: "openai", model: "gpt-4o-mini" },
        { provider: "google_gemini", model: "gemini-3.5-flash-lite" },
      ],
    },
    env: {
      OPENAI_API_KEY: "test-openai-key",
      GEMINI_API_KEY: "test-gemini-key",
    },
    projectPolicyGuard: async ({ provider }) => {
      if (provider === "openai") {
        return { allowed: false, reason: "provider_not_allowed" };
      }
      return { allowed: true, reason: null };
    },
    reserveBudget: async () => ({ allowed: true, max_step_retries: 3 }),
    settleCall: async (rec) => {
      settled.push(rec);
      return { budget_paused: false };
    },
    fetchImpl: async (url) => {
      fetchCalls += 1;
      assert.ok(String(url).includes("generativelanguage.googleapis.com"), "Must only call allowed Gemini provider");
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "Rule 13 filing summary." }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  });

  assert.equal(res.outcome, "ok");
  assert.equal(res.provider, "google_gemini");
  assert.equal(fetchCalls, 1);
  assert.equal(settled[0].status, "blocked_project_policy");
  assert.equal(settled[0].provider, "openai");
  assert.equal(settled[0].failoverReason, "provider_not_allowed");
});

// 3. ai-router.mjs pre-call projectPolicyGuard stops immediately on per-call / daily cap WITHOUT hitting fetchImpl
await test("ai-router projectPolicyGuard stops immediately on per_call_cap_exceeded without upstream fetch", async () => {
  let fetchCalls = 0;
  let reserveCalls = 0;
  const res = await routeAiCall({
    tier: "fast",
    projectKey: "nomothea",
    userPrompt: "Summarize deadline",
    maxOutputTokens: 128,
    routingChains: {
      fast: [{ provider: "google_gemini", model: "gemini-3.5-flash-lite" }],
    },
    env: { GEMINI_API_KEY: "test-gemini-key" },
    projectPolicyGuard: async () => ({ allowed: false, reason: "per_call_cap_exceeded" }),
    reserveBudget: async () => {
      reserveCalls += 1;
      return { allowed: true };
    },
    settleCall: async () => ({ budget_paused: false }),
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("fetchImpl must not be called when projectPolicyGuard denies");
    },
  });

  assert.equal(res.outcome, "budget_paused");
  assert.equal(res.reason, "per_call_cap_exceeded");
  assert.equal(fetchCalls, 0);
  assert.equal(reserveCalls, 0);
});

// 4. /api/audit/export route static contract
await test("/api/audit/export enforces owner auth, strict bounds, no-store, and CSV safety", () => {
  const src = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/api/audit/export/route.ts"),
    "utf8"
  );
  assert.ok(src.includes("getOwnerSessionFromRequest"), "Must require owner session");
  assert.ok(src.includes("validateProjectFilterKey"), "Must validate project filter");
  assert.ok(src.includes("invalid_format"), "Must reject invalid format with 400");
  assert.ok(src.includes("days < 1 || days > 90"), "Must bound days to 1..90");
  assert.ok(src.includes("limit < 1 || limit > 500"), "Must bound limit to 1..500");
  assert.ok(src.includes("no-store"), "Must set Cache-Control: no-store");
  assert.ok(src.includes("Content-Disposition"), "Must set Content-Disposition attachment");
  assert.ok(src.includes("buildCsv"), "Must use csv-safe buildCsv");
});

// 5. /api/projects/[projectKey]/policy route static contract
await test("/api/projects/[projectKey]/policy enforces owner auth, same-origin, AAL2 403, and provider allowlist", () => {
  const src = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/api/projects/[projectKey]/policy/route.ts"),
    "utf8"
  );
  assert.ok(src.includes("getOwnerSessionFromRequest"), "Must require owner session");
  assert.ok(src.includes("isSameOrigin"), "Must enforce same-origin on mutations");
  assert.ok(src.includes("!auth.session.mfaVerified"), "Must enforce AAL2 MFA");
  assert.ok(src.includes("mfa_required"), "Must return mfa_required on AAL1");
  assert.ok(src.includes('"google_gemini"') && src.includes('"openai"') && src.includes('"anthropic"'), "Must enforce provider allowlist");
  assert.ok(src.includes("upsertProjectRuntimePolicy"), "Must call upsertProjectRuntimePolicy");
  assert.ok(src.includes("export async function GET") && src.includes("export async function PUT") && src.includes("export async function POST"), "Must expose GET/PUT/POST");
});

// 6. sql/015 static contract checks
await test("sql/015 enforces FORCE RLS, service_role-only grants, 42501/22023, seeded caps, and bounds", () => {
  const sql = fs.readFileSync(
    path.join(rootDir, "sql/015_phase7_project_budgets_and_audit_export.sql"),
    "utf8"
  );
  assert.ok(sql.includes("ENABLE ROW LEVEL SECURITY"), "Must enable RLS");
  assert.ok(sql.includes("FORCE ROW LEVEL SECURITY"), "Must force RLS");
  assert.ok(sql.includes("REVOKE ALL ON TABLE nexus.project_runtime_policies FROM PUBLIC, anon, authenticated"), "Must revoke table from public/anon/authenticated");
  assert.ok(sql.includes("ON CONFLICT (project_id) DO NOTHING"), "Seed must be idempotent");
  assert.ok(sql.includes("2.000000") && sql.includes("1.000000") && sql.includes("0.250000"), "Must seed exact V1 caps");
  assert.ok(sql.includes("'google_gemini', 'openai', 'anthropic'"), "Must restrict providers to allowlist");
  assert.ok(sql.includes("ERRCODE = '42501'"), "Must raise 42501 on missing MFA/owner");
  assert.ok(sql.includes("ERRCODE = '22023'"), "Must raise 22023 on invalid inputs");
  assert.ok(sql.includes("v_days < 1 OR v_days > 90"), "Must enforce max 90 days");
  assert.ok(sql.includes("v_limit < 1 OR v_limit > 500"), "Must enforce max 500 rows");
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION nexus.check_project_runtime_guard"), "Must revoke guard RPC");
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION nexus.upsert_project_runtime_policy"), "Must revoke upsert RPC");
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION nexus.export_project_audit_bundle"), "Must revoke export RPC");
  assert.ok(sql.includes("NOTIFY pgrst, 'reload schema'"), "Must reload PostgREST schema");
});

// 7. worker-tick wiring check
await test("worker-tick wires projectPolicyGuard into routeAiCall", () => {
  const src = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/api/cron/worker-tick/route.ts"),
    "utf8"
  );
  assert.ok(src.includes("projectPolicyGuard"), "worker-tick must pass projectPolicyGuard");
  assert.ok(src.includes("check_project_runtime_guard"), "worker-tick must invoke check_project_runtime_guard RPC");
});

// 8. Policy strip, Export Audit UI & 390px responsive CSS checks
await test("Policy strip, Export Audit controls, overview route, and 390px CSS are wired", () => {
  const strip = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/components/project-policy-strip.tsx"),
    "utf8"
  );
  const filterBar = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/components/project-filter-bar.tsx"),
    "utf8"
  );
  const css = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/globals.css"),
    "utf8"
  );
  const overview = fs.readFileSync(
    path.join(rootDir, "apps/command-web/src/app/api/overview/route.ts"),
    "utf8"
  );
  assert.ok(strip.includes("nexus-policy-strip") && strip.includes("nexus-meta-chip"), "Policy strip must use single-line meta chips");
  assert.ok(filterBar.includes("/api/audit/export") && filterBar.includes("Export Audit"), "Filter bar must include Export Audit JSON/CSV links");
  assert.ok(css.includes(".nexus-policy-strip") && css.includes(".nexus-export-group"), "globals.css must define Phase 7 responsive classes");
  assert.ok(overview.includes("fetchProjectRuntimePolicies") && overview.includes("policies"), "overview route must include policies");
});

console.log(`\nALL ${passed} PHASE 7 CHECKS PASSED`);
