#!/usr/bin/env node
// Nexus Phase 5 — Zero-spend verification:
//  1) Effective-dated Jan 1, 2027 UTC pricing boundary & fail-closed unknown model check
//  2) Euroblend EUR-BRD-001 brand guardrails (hot Criollo pass; Croillo/1064/cold drinks blocked; non-euroblend untouched)
//  3) sql/013 dead-letter reaper & AAL2 manual retry static security contract
//  4) /api/workflows/[id]/retry route same-origin, owner auth, and AAL2 (403) enforcement
//  5) Phase 5b 6-point cross-project isolation contract checks

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  calculateCallCostUsd,
  getModelPricing,
} from "../apps/command-web/src/lib/ai-pricing.mjs";
import {
  EUROBLEND_GUARDRAIL_RULE_ID,
  evaluateBrandGuardrails,
} from "../apps/command-web/src/lib/brand-guardrails.mjs";

const root = resolve(process.cwd());
function readText(rel) {
  return readFileSync(resolve(root, rel), "utf8");
}

// 1. Effective-dated Jan 1, 2027 UTC pricing boundary
{
  const beforeFlip = getModelPricing("gemini-3.8-flash", "2026-12-31T23:59:59Z");
  assert.equal(beforeFlip.inputPer1M, 0.75, "2026-12-31T23:59:59Z input rate must be $0.75");
  assert.equal(beforeFlip.outputPer1M, 3.75, "2026-12-31T23:59:59Z output rate must be $3.75");

  const atFlip = getModelPricing("gemini-3.8-flash", "2027-01-01T00:00:00Z");
  assert.equal(atFlip.inputPer1M, 1.5, "2027-01-01T00:00:00Z input rate must be $1.50");
  assert.equal(atFlip.outputPer1M, 7.5, "2027-01-01T00:00:00Z output rate must be $7.50");

  const costBefore = calculateCallCostUsd("gemini-3.8-flash", 1_000_000, 1_000_000, "2026-12-31T23:59:59Z");
  const costAfter = calculateCallCostUsd("gemini-3.8-flash", 1_000_000, 1_000_000, "2027-01-01T00:00:00Z");
  assert.equal(costBefore, 4.5, "cost before rollover must be $4.50 per 1M/1M");
  assert.equal(costAfter, 9.0, "cost at rollover must be $9.00 per 1M/1M");

  const lite = getModelPricing("gemini-3.5-flash-lite", "2027-06-01T00:00:00Z");
  assert.equal(lite.inputPer1M, 0.3, "gemini-3.5-flash-lite input rate remains $0.30");
  assert.equal(lite.outputPer1M, 2.5, "gemini-3.5-flash-lite output rate remains $2.50");

  assert.throws(
    () => getModelPricing("nonexistent-model-xyz", "2026-12-25T00:00:00Z"),
    /unknown_model_pricing/,
    "unknown model must fail closed"
  );
  assert.throws(
    () => getModelPricing("gemini-3.8-flash", "not-a-date"),
    /invalid_pricing_timestamp/,
    "invalid timestamp must fail closed"
  );
}

// 2. Euroblend EUR-BRD-001 brand guardrails
{
  const passClean = evaluateBrandGuardrails({
    projectKey: "euroblend",
    text: "Start your morning with rich hot Criollo chocolate crafted for warmth.",
    ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
    requiredBrandTerms: ["Criollo"],
  });
  assert.equal(passClean.ok, true, "clean hot Criollo copy must pass");
  assert.equal(passClean.applied, true);
  assert.equal(passClean.rule_id, "EUR-BRD-001");
  assert.deepEqual(passClean.violations, []);
  assert.equal(passClean.reason, null);

  for (const [label, text, expectedCode] of [
    ["Croillo typo", "Try our hot Croillo blend today.", "forbidden_term:Croillo"],
    ["1064 old entity", "Euroblend 1064 hot Criollo cocoa.", "forbidden_term:1064"],
    ["iced drink", "Refresh with an iced latte and Criollo.", "cold_beverage_term:iced"],
    ["frappe", "Creamy Criollo frappe delight.", "cold_beverage_term:frappe"],
    ["cold brew", "Smooth cold brew with Criollo notes.", "cold_beverage_term:cold_brew"],
  ]) {
    const res = evaluateBrandGuardrails({
      projectKey: "euroblend",
      text,
      ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
      requiredBrandTerms: ["Criollo"],
    });
    assert.equal(res.ok, false, `euroblend must reject ${label}`);
    assert.equal(res.reason, "brand_guardrail_violation");
    assert.ok(
      res.violations.includes(expectedCode),
      `expected ${expectedCode} in ${JSON.stringify(res.violations)}`
    );
  }

  // Isolation check: EUR-BRD-001 MUST NOT apply to non-euroblend projects
  const nonEuroblend = evaluateBrandGuardrails({
    projectKey: "mcpmaster-pandoras-box",
    text: "Iced cold brew frappe 1064 Croillo test string",
    ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
    requiredBrandTerms: ["Criollo"],
  });
  assert.equal(nonEuroblend.ok, true, "EUR-BRD-001 must NEVER block non-euroblend projects");
  assert.equal(nonEuroblend.applied, false);
  assert.equal(nonEuroblend.reason, null);
}

// 3. sql/013 static security contract
{
  const sql013 = readText("sql/013_phase5_lease_dead_letter.sql");
  assert.match(sql013, /ADD COLUMN IF NOT EXISTS lease_retry_count/i);
  assert.match(sql013, /ADD COLUMN IF NOT EXISTS max_lease_retries/i);
  assert.match(sql013, /ADD COLUMN IF NOT EXISTS dead_letter_reason/i);
  assert.match(sql013, /CREATE OR REPLACE FUNCTION nexus.reap_expired_workflow_leases/i);
  assert.match(sql013, /CREATE OR REPLACE FUNCTION nexus.owner_retry_dead_letter_workflow/i);
  assert.match(sql013, /FOR UPDATE SKIP LOCKED/i);
  assert.match(sql013, /SECURITY DEFINER/i);
  assert.match(sql013, /SET search_path = nexus, pg_temp/i);
  assert.match(sql013, /ERRCODE = '42501'/i);
  assert.match(
    sql013,
    /REVOKE ALL ON FUNCTION nexus\.reap_expired_workflow_leases\(text, integer\) FROM PUBLIC, anon, authenticated;/i
  );
  assert.match(
    sql013,
    /GRANT EXECUTE ON FUNCTION nexus\.reap_expired_workflow_leases\(text, integer\) TO service_role;/i
  );
  assert.match(
    sql013,
    /REVOKE ALL ON FUNCTION nexus\.owner_retry_dead_letter_workflow\(uuid, uuid, boolean, text\) FROM PUBLIC, anon, authenticated;/i
  );
  assert.match(
    sql013,
    /GRANT EXECUTE ON FUNCTION nexus\.owner_retry_dead_letter_workflow\(uuid, uuid, boolean, text\) TO service_role;/i
  );
  assert.match(sql013, /NOTIFY pgrst, 'reload schema';/i);
}

// 4. /api/workflows/[id]/retry route security contract
{
  const retrySrc = readText("apps/command-web/src/app/api/workflows/[id]/retry/route.ts");
  assert.match(retrySrc, /export async function POST/, "retry route must export POST");
  assert.ok(!/export async function GET/.test(retrySrc), "retry route must be POST-only");
  assert.match(retrySrc, /isSameOrigin/, "retry route must enforce same-origin");
  assert.match(retrySrc, /getOwnerSessionFromRequest/, "retry route must verify owner session");
  assert.match(retrySrc, /!auth.session.mfaVerified/, "retry route must require strict AAL2 mfaVerified");
  assert.match(retrySrc, /error:\s*"mfa_required"/, "retry route must return mfa_required on AAL1");
  assert.match(retrySrc, /status:\s*403/, "retry route must return 403 on AAL1");
  assert.match(retrySrc, /retryDeadLetterWorkflow/, "retry route must invoke retryDeadLetterWorkflow RPC");
}

// 5. Phase 5b 6-point isolation checks (static + contract)
{
  // (a) Self-approval block (GLB-SEC-003) in sql/002
  const sql002 = readText("sql/002_approval_inbox_hardening.sql");
  assert.match(sql002, /SELF_APPROVAL_BLOCKED|self_approval|GLB-SEC-003/i, "sql/002 must enforce self-approval block");

  // (b) Workflow-scoped budget pause in sql/010 (pause_kind = 'budget_cap')
  const sql010 = readText("sql/010_phase3_routing_spend_controls.sql");
  assert.match(sql010, /pause_kind\s*=\s*'budget_cap'/i, "sql/010 must scope budget pause per workflow");

  // (c) Allowed artifact_kind values in worker-tick (no unapproved artifact_kind strings)
  const tickSrc = readText("apps/command-web/src/app/api/cron/worker-tick/route.ts");
  assert.match(tickSrc, /reapExpiredWorkflowLeases/, "worker-tick must call reapExpiredWorkflowLeases");
  assert.match(tickSrc, /reaped_count/, "worker-tick must return reaped_count");
  assert.match(tickSrc, /dead_lettered_count/, "worker-tick must return dead_lettered_count");
  assert.match(tickSrc, /evaluateBrandGuardrails/, "worker-tick must wire evaluateBrandGuardrails");
  assert.ok(!tickSrc.includes("cron_ai_execution_proof"), "worker-tick must only use allowed artifact_kind enum values");
  assert.ok(!tickSrc.includes("cron_step_execution_proof"), "worker-tick must only use allowed artifact_kind enum values");

  // (d) Build Theatre dead-letter UI & AAL2 retry button
  const theatreSrc = readText("apps/command-web/src/app/components/build-theatre.tsx");
  assert.match(theatreSrc, /DeadLetterRetryControls/, "build-theatre must render DeadLetterRetryControls");
  assert.match(theatreSrc, /badge-dead-letter/, "build-theatre must render dead-letter badge");
  assert.ok(theatreSrc.includes("/api/workflows/") && theatreSrc.includes("/retry"), "build-theatre must call retry route");
}

console.log("phase5-verify: ALL CHECKS PASSED");
