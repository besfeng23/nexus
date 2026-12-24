#!/usr/bin/env node
// Nexus Phase 8 verification suite (zero network, zero spend, zero secrets).
// Verifies:
//   1. Nomothea AI guardrail telemetry in worker-tick is persisted symmetrically with Euroblend
//      (step_key, capability_id, proofSha input, output_payload.guardrail, input_payload.guardrail_rules)
//   2. Euroblend and non-guardrail AI telemetry labels unchanged (no regression)
//   3. canonicalizeJson reference vectors (sorted keys, compact, JS number/string rules) + live pilot plan hashes
//   4. sql/016 canonical hash helpers contract (additive, immutable, service_role-only, sha256)
//  --- slice 2 (sql/017 + Memory outbox) ---
//   5. Bug A: euroblend + nomothea guardrail telemetry contract incl. policy_key; mutating violations changes proofSha
//   6. Bug B: canonicalizeJson round-trip after Postgres jsonb readback; scripts/stage-plan.mjs parity; sql/017 hex CHECK guards
//   7. Outbox security: sql/017 FORCE RLS, service_role SELECT-only, RPC ACLs, Completed-only, idempotent
//   8. Drain safety: /api/memory/outbox auth (401), deferred_unconfigured, sanitized summary_payload
//   9. Backup-tier worker alerts: stale gha-nexus-worker-01 + fresh primary => info

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const readText = (rel) => fs.readFileSync(path.join(rootDir, rel), "utf8");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
}

const tick = readText("apps/command-web/src/app/api/cron/worker-tick/route.ts");
const aiBlockStart = tick.indexOf("const proofSha = createHash(\"sha256\")");
const aiBlock = tick.slice(aiBlockStart, tick.indexOf("  } else {", aiBlockStart));

await test("Nomothea AI step uses nomothea_guardrail_ai_step_0 + nexus.guardrail.nomothea_check", () => {
  assert.ok(aiBlockStart > 0, "AI proofSha block present");
  assert.match(
    aiBlock,
    /p_step_key: wantsEuroblendGuardrail\s*\?\s*"euroblend_guardrail_ai_step_0"\s*:\s*wantsNomotheaGuardrail\s*\?\s*"nomothea_guardrail_ai_step_0"\s*:\s*"cron_ai_step_0"/
  );
  assert.match(
    aiBlock,
    /p_capability_id: wantsEuroblendGuardrail\s*\?\s*"nexus.guardrail.brand_check"\s*:\s*wantsNomotheaGuardrail\s*\?\s*"nexus.guardrail.nomothea_check"\s*:\s*"nexus.ai.route"/
  );
});

await test("Nomothea guardrail result is bound into proofSha", () => {
  const proof = aiBlock.slice(0, aiBlock.indexOf(".digest(\"hex\")"));
  assert.match(proof, /: nomotheaGuardrailResult\s*\?\s*\{/);
  assert.match(proof, /rules_checked: nomotheaGuardrailResult\.rules_checked/);
  assert.match(proof, /ok: nomotheaGuardrailResult\.ok/);
  assert.match(proof, /violations: nomotheaGuardrailResult\.violations/);
});

await test("Nomothea guardrail result is stored in output_payload.guardrail and rules in input_payload", () => {
  assert.match(aiBlock, /guardrail: guardrailResult\s*\?\s*\{[\s\S]*?: nomotheaGuardrailResult\s*\?\s*\{ \.\.\.nomotheaGuardrailResult, policy_key: NOMOTHEA_POLICY_KEY \}\s*: null,/);
  assert.match(aiBlock, /guardrail_rules: wantsNomotheaGuardrail \? \[\.\.\.NOMOTHEA_GUARDRAIL_RULES\] : null,/);
  assert.match(tick, /NOMOTHEA_GUARDRAIL_RULES,\s*NOMOTHEA_PROJECT_KEY,/);
});

await test("Euroblend telemetry unchanged and Nomothea guardrail still evaluated on AI output", () => {
  assert.match(aiBlock, /rule_id: guardrailResult\.rule_id/);
  assert.match(aiBlock, /guardrail_rule: wantsEuroblendGuardrail \? EUROBLEND_GUARDRAIL_RULE_ID : null,/);
  assert.match(tick, /const wantsNomotheaGuardrail = projectKey === NOMOTHEA_PROJECT_KEY;/);
  assert.match(tick, /\(nomotheaGuardrailResult && nomotheaGuardrailResult\.ok\)/);
});

await test("Nomothea evaluator passes a compliant nomothea plan and stays scoped", async () => {
  const mod = await import("../apps/command-web/src/lib/nomothea-guardrails.mjs");
  const ok = mod.evaluateNomotheaGuardrails({
    projectKey: "nomothea",
    text: "Summary for CLIENT_REDACTED_01.",
    citations: ["Rules of Court, Rule 13"],
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.rules_checked, ["NOM-PRV-001", "NOM-LEG-001", "NOM-CIT-001"]);
  const other = mod.evaluateNomotheaGuardrails({ projectKey: "euroblend", text: "x" });
  assert.equal(other.applied, false);
});

// Mirror of apps/command-web/src/lib/canonical-hash.ts canonicalizeJson
function canonicalizeJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(",")}}`;
  }
  throw new Error("unsupported");
}
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

await test("canonical-hash.ts keeps sorted-key compact canonicalization", () => {
  const src = readText("apps/command-web/src/lib/canonical-hash.ts") + readText("apps/command-web/src/lib/canonical-json.mjs");
  assert.match(src, /Object\.keys\(record\)\.sort\(\)/);
  assert.match(src, /export function canonicalizeJson/);
  assert.equal(canonicalizeJson({ b: 1, aa: [true, null, "x\"y"], B: 1.0 }), '{"B":1,"aa":[true,null,"x\\"y"],"b":1}');
});

await test("Live pilot plan bodies hash to the approved canonical SHA-256 values", () => {
  const euroblend = {
    prompt: "Write one short warm launch tagline for Euroblend hot Criollo chocolate (under 20 words, hot beverage only, include Criollo).",
    ai_tier: "fast",
    data_tier: "internal",
    owner_display: "Joevy Del Rosario",
    beverage_scope: "hot_only",
    guardrail_rule: "EUR-BRD-001",
    forbidden_terms: ["Croillo", "1064"],
    allowed_brand_terms: ["Criollo"],
  };
  const nomothea = {
    prompt: "Summarize the filing deadline obligations for CLIENT_REDACTED_01 under Rules of Court, Rule 13 in 2 concise sentences. Do not invent citations, do not include any real client PII, and do not auto-save to any calendar.",
    ai_tier: "fast",
    citations: ["Rules of Court, Rule 13"],
    client_id: "CLIENT_REDACTED_01",
    data_tier: "confidential_redacted",
    guardrail_rules: ["NOM-PRV-001", "NOM-LEG-001", "NOM-CIT-001"],
    require_citations: true,
    auto_save_calendar: false,
    forbid_aws_connectors: true,
  };
  assert.equal(sha(canonicalizeJson(euroblend)), "b89d08b33b0dd946331e2e735e892a9f4fa62e9c1695a1c2939c0458a8076205");
  assert.equal(sha(canonicalizeJson(nomothea)), "d7ca7d2d8a849f746f5dcb71ad4fab1c845bc206d3129b63f7cc7465ef0549b9");
});

await test("sql/016 canonical hash helpers are additive, immutable, and service_role-only", () => {
  const sql = readText("sql/016_phase8_canonical_json_hash.sql");
  for (const fn of ["canonical_json_number", "canonical_json_text", "sha256_canonical_json"]) {
    assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION nexus\\.${fn}\\(p_value jsonb\\)`));
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION nexus\\.${fn}\\(jsonb\\) FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION nexus\\.${fn}\\(jsonb\\) TO service_role;`));
  }
  assert.equal((sql.match(/\nIMMUTABLE\n/g) || []).length, 3);
  assert.match(sql, /ORDER BY k COLLATE "C"/);
  assert.match(sql, /sha256\(convert_to\(nexus\.canonical_json_text\(p_value\), 'UTF8'\)\)/);
  assert.doesNotMatch(sql, /^\s*(DROP|DELETE|TRUNCATE|UPDATE|INSERT|ALTER)\b/im);
  assert.doesNotMatch(sql, /SECURITY DEFINER/);
});

// ---------------------------------------------------------------------------------------------
// Phase 8 slice 2: guardrail contract, canonical staging helper, sql/017 outbox, drain safety, backup tier
// ---------------------------------------------------------------------------------------------
const { pathToFileURL } = await import("node:url");
const { execFileSync } = await import("node:child_process");
const shared = await import(pathToFileURL(path.join(rootDir, "apps/command-web/src/lib/canonical-json.mjs")).href);
const outboxLib = await import(pathToFileURL(path.join(rootDir, "apps/command-web/src/lib/memory-outbox.mjs")).href);
const stagePlan = await import(pathToFileURL(path.join(rootDir, "scripts/stage-plan.mjs")).href);
const brand = await import(pathToFileURL(path.join(rootDir, "apps/command-web/src/lib/brand-guardrails.mjs")).href);
const nomotheaMod = await import(pathToFileURL(path.join(rootDir, "apps/command-web/src/lib/nomothea-guardrails.mjs")).href);
const sql017 = readText("sql/017_phase8_memory_outbox_and_hash_guard.sql");
const tick2 = readText("apps/command-web/src/app/api/cron/worker-tick/route.ts");

// Behavioural mirror of the worker-tick AI proofSha input (asserted structurally below).
function proofShaFor(project, guardrail) {
  const g = project === "euroblend" && guardrail
    ? { rule_id: guardrail.rule_id, ok: guardrail.ok, violations: guardrail.violations, policy_key: "EUR-BRD-001" }
    : project === "nomothea" && guardrail
      ? { rules_checked: guardrail.rules_checked, ok: guardrail.ok, violations: guardrail.violations, policy_key: "NOM-PRV-001+NOM-LEG-001+NOM-CIT-001" }
      : null;
  return sha(JSON.stringify({ workflow_id: "wf", provider: "google_gemini", model: "m", outcome: "ok", cost_usd: 0, guardrail: g }));
}

await test("Bug A: proofSha input binds policy_key and violations for both euroblend and nomothea", () => {
  const proof = tick2.slice(tick2.indexOf("const proofSha = createHash(\"sha256\")"));
  const block = proof.slice(0, proof.indexOf(".digest(\"hex\")"));
  assert.match(block, /violations: guardrailResult\.violations,\s*policy_key: EUROBLEND_GUARDRAIL_RULE_ID,/);
  assert.match(block, /violations: nomotheaGuardrailResult\.violations,\s*policy_key: NOMOTHEA_POLICY_KEY,/);
  assert.match(tick2, /const NOMOTHEA_POLICY_KEY = NOMOTHEA_GUARDRAIL_RULES\.join\("\+"\);/);
});

await test("Bug A: stored output_payload.guardrail carries { ok, rules_checked, violations, policy_key } for both projects", () => {
  assert.match(tick2, /\.\.\.guardrailResult,\s*rules_checked: \[guardrailResult\.rule_id \?\? EUROBLEND_GUARDRAIL_RULE_ID\],\s*policy_key: EUROBLEND_GUARDRAIL_RULE_ID,/);
  assert.match(tick2, /\.\.\.nomotheaGuardrailResult, policy_key: NOMOTHEA_POLICY_KEY \}/);
  const e = brand.evaluateBrandGuardrails({ projectKey: "euroblend", text: "Hot Criollo chocolate", ruleId: "EUR-BRD-001", requiredBrandTerms: ["Criollo"] });
  assert.equal(e.ok, true);
  assert.ok(Array.isArray(e.violations));
  const n = nomotheaMod.evaluateNomotheaGuardrails({ projectKey: "nomothea", text: "Summary for CLIENT_REDACTED_01.", citations: ["Rules of Court, Rule 13"] });
  assert.equal(n.ok, true);
  assert.deepEqual(n.rules_checked, ["NOM-PRV-001", "NOM-LEG-001", "NOM-CIT-001"]);
});

await test("Bug A: mutating guardrail.violations changes proofSha (euroblend and nomothea)", () => {
  for (const project of ["euroblend", "nomothea"]) {
    const base = project === "euroblend"
      ? brand.evaluateBrandGuardrails({ projectKey: "euroblend", text: "Hot Criollo chocolate", ruleId: "EUR-BRD-001", requiredBrandTerms: ["Criollo"] })
      : nomotheaMod.evaluateNomotheaGuardrails({ projectKey: "nomothea", text: "Summary for CLIENT_REDACTED_01.", citations: ["Rules of Court, Rule 13"] });
    const mutated = { ...base, violations: [...base.violations, "MUTATED"] };
    assert.notEqual(proofShaFor(project, base), proofShaFor(project, mutated), project);
    assert.notEqual(proofShaFor(project, base), proofShaFor(project, null), project + " null guardrail differs");
  }
  assert.match(tick2, /p_step_key: wantsEuroblendGuardrail[\s\S]*?"nomothea_guardrail_ai_step_0"/);
  assert.match(tick2, /"nexus.guardrail.nomothea_check"/);
});

// Postgres jsonb readback re-serializes with its own key order (length, then bytewise) and spacing.
function pgJsonbText(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(pgJsonbText).join(", ") + "]";
  const keys = Object.keys(value).sort((a, b) => (Buffer.byteLength(a) - Buffer.byteLength(b)) || Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return "{" + keys.map((k) => JSON.stringify(k) + ": " + pgJsonbText(value[k])).join(", ") + "}";
}

await test("Bug B: canonical hash survives Postgres jsonb readback (ints, 0/0.0, floats, arrays, key order)", () => {
  const docs = [
    { b: 1, a: 0.0, nested: { zz: [1.0, 0.5, 1e21, 1e-7, -0], longer_key: true }, B: "x" },
    { "10": "a", "2": "b", é: 1, z: { y: null, x: [] }, float: 0.1 + 0.2 },
    { prompt: "p", ai_tier: "fast", citations: ["Rules of Court, Rule 13"], n: 123456789012345680000 },
  ];
  for (const d of docs) {
    const before = sha(shared.canonicalizeJson(d));
    const readback = JSON.parse(pgJsonbText(d));
    assert.equal(sha(shared.canonicalizeJson(readback)), before);
    assert.equal(stagePlan.computeCanonicalPlanHash(readback).plan_hash, before);
  }
  assert.equal(shared.canonicalizeJson({ a: 0.0 }), '{"a":0}');
});

await test("Bug B: scripts/stage-plan.mjs uses the shared canonical-json.mjs and matches live pilot hashes", () => {
  const src = readText("scripts/stage-plan.mjs");
  assert.match(src, /canonical-json\.mjs/);
  assert.doesNotMatch(src, /function canonicalizeJson/);
  assert.match(readText("apps/command-web/src/lib/canonical-hash.ts"), /from "\.\/canonical-json\.mjs"/);
  const run = (input) => JSON.parse(execFileSync(process.execPath, [path.join(rootDir, "scripts/stage-plan.mjs"), "--dry-run", "--json", JSON.stringify(input)], { encoding: "utf8" }));
  const euro = { prompt: "Write one short warm launch tagline for Euroblend hot Criollo chocolate (under 20 words, hot beverage only, include Criollo).", ai_tier: "fast", data_tier: "internal", owner_display: "Joevy Del Rosario", beverage_scope: "hot_only", guardrail_rule: "EUR-BRD-001", forbidden_terms: ["Croillo", "1064"], allowed_brand_terms: ["Criollo"] };
  const nom = { prompt: "Summarize the filing deadline obligations for CLIENT_REDACTED_01 under Rules of Court, Rule 13 in 2 concise sentences. Do not invent citations, do not include any real client PII, and do not auto-save to any calendar.", ai_tier: "fast", citations: ["Rules of Court, Rule 13"], client_id: "CLIENT_REDACTED_01", data_tier: "confidential_redacted", guardrail_rules: ["NOM-PRV-001", "NOM-LEG-001", "NOM-CIT-001"], require_citations: true, auto_save_calendar: false, forbid_aws_connectors: true };
  assert.equal(run(euro).plan_hash, "b89d08b33b0dd946331e2e735e892a9f4fa62e9c1695a1c2939c0458a8076205");
  assert.equal(run(nom).plan_hash, "d7ca7d2d8a849f746f5dcb71ad4fab1c845bc206d3129b63f7cc7465ef0549b9");
  const nested = { z: { b: [1.5, { q: 2, a: "s" }] }, a: 0 };
  assert.equal(run(nested).plan_hash, sha(canonicalizeJson(nested)));
  assert.doesNotMatch(src, /process\.env/);
});

await test("Bug B: sql/017 adds strict lowercase 64-hex CHECK guards on plan hash columns", () => {
  assert.match(sql017, /execution_plans_plan_hash_hex_chk[\s\S]*CHECK \(plan_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(sql017, /workflows_current_plan_hash_hex_chk[\s\S]*CHECK \(current_plan_hash IS NULL OR current_plan_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.doesNotMatch(sql017, /pg_catalog\.coalesce/i);
  assert.doesNotMatch(sql017, /CREATE OR REPLACE FUNCTION nexus\.(create_workflow_with_plan|revise_execution_plan)/);
  assert.doesNotMatch(sql017, /plan_body::text/);
});

await test("Outbox security: sql/017 FORCE RLS, service_role SELECT-only, RPC ACLs locked", () => {
  assert.match(sql017, /CREATE TABLE IF NOT EXISTS nexus\.memory_evidence_outbox/);
  assert.match(sql017, /ALTER TABLE nexus\.memory_evidence_outbox ENABLE ROW LEVEL SECURITY;/);
  assert.match(sql017, /ALTER TABLE nexus\.memory_evidence_outbox FORCE ROW LEVEL SECURITY;/);
  assert.match(sql017, /REVOKE ALL ON TABLE nexus\.memory_evidence_outbox FROM PUBLIC, anon, authenticated, service_role;\s*GRANT SELECT ON TABLE nexus\.memory_evidence_outbox TO service_role;/);
  assert.doesNotMatch(sql017, /GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*memory_evidence_outbox/);
  for (const sig of ["enqueue_memory_evidence_candidate\\(uuid, text, text, jsonb\\)", "list_pending_memory_outbox\\(integer\\)"]) {
    assert.match(sql017, new RegExp(`REVOKE ALL ON FUNCTION nexus\\.${sig} FROM PUBLIC, anon, authenticated;`));
    assert.match(sql017, new RegExp(`GRANT EXECUTE ON FUNCTION nexus\\.${sig} TO service_role;`));
  }
  assert.equal((sql017.match(/SECURITY DEFINER\nSET search_path = ''/g) || []).length, 2);
  assert.match(sql017, /UNIQUE \(workflow_id, verification_sha256\)/);
  assert.doesNotMatch(sql017, /DROP TABLE|TRUNCATE|DELETE FROM/i);
});

await test("Outbox security: enqueue rejects non-Completed (22023), bad hash (22023), missing workflow (P0002), idempotent duplicate", () => {
  const fn = sql017.slice(sql017.indexOf("FUNCTION nexus.enqueue_memory_evidence_candidate"), sql017.indexOf("FUNCTION nexus.list_pending_memory_outbox"));
  assert.match(fn, /p_verification_sha256 !~ '\^\[0-9a-f\]\{64\}\$'[\s\S]*?ERRCODE = '22023'/);
  assert.match(fn, /IF NOT FOUND THEN\s*RAISE EXCEPTION 'workflow_not_found' USING ERRCODE = 'P0002';/);
  assert.match(fn, /IF v_wf\.state <> 'Completed' THEN\s*RAISE EXCEPTION 'workflow_not_completed' USING ERRCODE = '22023';/);
  assert.match(fn, /ON CONFLICT \(workflow_id, verification_sha256\) DO NOTHING/);
  assert.match(fn, /ea\.artifact_kind = 'verification_bundle'/);
  assert.match(sql017, /LEAST\(GREATEST\(COALESCE\(p_limit, 50\), 1\), 100\)/);
});

await test("Outbox: worker-tick enqueues best-effort only after Completed with verification_bundle", () => {
  const idx = tick2.indexOf('callNexusRpcRaw(db, "complete_or_fail_workflow"');
  const enq = tick2.indexOf('"enqueue_memory_evidence_candidate"');
  assert.ok(idx > 0 && enq > idx, "enqueue happens after completion");
  const seg = tick2.slice(idx, enq + 400);
  assert.match(seg, /targetState === "Completed" &&\s*completion\?\.state === "Completed" &&\s*memoryEvidence/);
  assert.match(seg, /try \{[\s\S]*enqueue_memory_evidence_candidate[\s\S]*\} catch \(err\) \{\s*console\.warn\(/);
  assert.doesNotMatch(tick2, /xyefkykwuppbweabvvmk|TOKYO|tokyo/);
});

await test("Drain safety: /api/memory/outbox enforces auth and returns deferred_unconfigured when CMS unset", () => {
  const route = readText("apps/command-web/src/app/api/memory/outbox/route.ts");
  const get = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  const post = route.slice(route.indexOf("export async function POST"));
  assert.match(get, /getOwnerSessionFromRequest\(\)/);
  assert.match(get, /if \(!auth\.ok\)[\s\S]*status: auth\.status/);
  assert.match(get, /list_pending_memory_outbox/);
  assert.match(post, /verifyWorkerBearer\(request\)/);
  assert.match(post, /getOwnerSessionFromRequest\(\)/);
  assert.match(post, /if \(!authorized\)[\s\S]*status: 401/);
  assert.match(post, /drained: 0, mode: "deferred_unconfigured"/);
  assert.match(route, /NEXUS_MEMORY_CMS_URL/);
  assert.doesNotMatch(route, /TOKYO|tokyo|xyefkykwuppbweabvvmk/);
  assert.doesNotMatch(post, /drained: [1-9]/);
});

await test("Drain safety: sanitized summary_payload has zero prompts, PII, secrets, or AWS refs", () => {
  const s = outboxLib.buildMemoryEvidenceSummary({
    projectKey: "nomothea",
    verificationSha256: "369632950cc9d76e2680d1f653411da9b0ea76ff99845e7ee7c3729e85fe1c8f",
    stepKey: "nomothea_guardrail_ai_step_0",
    capabilityId: "nexus.guardrail.nomothea_check",
    guardrail: { ok: true, rules_checked: ["NOM-PRV-001", "NOM-LEG-001", "NOM-CIT-001"], violations: [], policy_key: "NOM-PRV-001+NOM-LEG-001+NOM-CIT-001" },
    citations: ["Rules of Court, Rule 13", "contact jane@example.com"],
    clientRef: "Juan Dela Cruz",
    costUsd: 0.000167,
    inputTokens: 55,
    outputTokens: 60,
    workerId: "vercel-cron-01",
    prompt: "raw prompt must not leak",
  });
  const text = JSON.stringify(s);
  assert.doesNotMatch(text, /raw prompt|jane@example|Juan/);
  assert.equal(s.client_ref, null);
  assert.deepEqual(s.citation_keys, ["Rules of Court, Rule 13"]);
  assert.equal(s.guardrail.policy_key, "NOM-PRV-001+NOM-LEG-001+NOM-CIT-001");
  assert.equal(outboxLib.summaryContainsSensitiveText(s), false);
  const redacted = outboxLib.buildMemoryEvidenceSummary({ projectKey: "nomothea", clientRef: "CLIENT_REDACTED_01", verificationSha256: "a".repeat(64) });
  assert.equal(redacted.client_ref, "CLIENT_REDACTED_01");
  const leaky = outboxLib.buildMemoryEvidenceSummary({ projectKey: "euroblend", stepKey: "sk-abcdef123", workerId: "aws-lambda", verificationSha256: "b".repeat(64) });
  assert.equal(leaky.step_key, null);
  assert.equal(leaky.worker_id, null);
  assert.match(tick2, /buildMemoryEvidenceSummary\(\{/);
  assert.doesNotMatch(tick2.slice(tick2.indexOf("buildMemoryEvidenceSummary({")), /prompt:/);
  const items = outboxLib.sanitizeOutboxItems([{ id: "1", project_key: "euroblend", verification_sha256: "c".repeat(64), summary_payload: { note: "owner jane@example.com" } }]);
  assert.deepEqual(items[0].summary_payload, { redacted: true });
});

await test("Backup tier: stale gha-nexus-worker-01 with fresh vercel-cron-01 is info, not degraded", () => {
  const r = outboxLib.classifyWorkerFleet([
    { worker_id: "vercel-cron-01", is_stale: false },
    { worker_id: "gha-nexus-worker-01", is_stale: true },
  ]);
  assert.equal(r.fleet_status, "healthy");
  const backup = r.workers.find((w) => w.worker_id === "gha-nexus-worker-01");
  assert.equal(backup.is_backup, true);
  assert.equal(backup.tier, "backup");
  assert.equal(backup.alert_level, "info");
  const allStale = outboxLib.classifyWorkerFleet([
    { worker_id: "vercel-cron-01", is_stale: true },
    { worker_id: "gha-nexus-worker-01", is_stale: true },
  ]);
  assert.equal(allStale.fleet_status, "degraded");
  assert.equal(allStale.workers.find((w) => w.worker_id === "gha-nexus-worker-01").alert_level, "warning");
  assert.match(sql017, /'code', 'backup_worker_stale',\s*'severity', 'info'/);
  assert.match(sql017, /WHERE v_stale_backup_cnt > 0 AND v_fresh_primary_cnt > 0/);
  assert.match(sql017, /IF v_total_workers > 0 AND v_fresh_workers = 0 THEN/);
  assert.match(readText("apps/command-web/src/app/api/worker/health/route.ts"), /classifyWorkerFleet\(health\.workers\)/);
});

await test("Onboarding template: templates/project-onboarding.json locks project_key, single chief, policies, guardrail, staged pilot", () => {
  const raw = readText("templates/project-onboarding.json");
  const t = JSON.parse(raw);
  assert.equal(t.zero_aws, true);
  assert.equal(typeof t.project?.project_key, "string");
  assert.ok(t.project.project_key.trim().length > 0, "project_key required");
  assert.equal(t.project?.metadata?.forbid_aws_connectors, true);
  assert.ok(t.project_chief && typeof t.project_chief === "object" && !Array.isArray(t.project_chief), "single project_chief object");
  assert.equal(typeof t.project_chief.chief_key, "string");
  assert.ok(t.project_chief.chief_key.trim().length > 0, "chief_key required");
  assert.equal(t.project_chief.single_chief_only, true);
  assert.equal(t.project_chiefs, undefined, "no chief list allowed");
  const pol = t.project_runtime_policies ?? {};
  for (const k of ["max_daily_spend_usd", "max_workflow_spend_usd"]) {
    assert.equal(typeof pol[k], "number", k);
    assert.ok(pol[k] > 0 && pol[k] <= 1, k + " conservative");
  }
  assert.ok(Number.isInteger(pol.max_step_retries) && pol.max_step_retries >= 1 && pol.max_step_retries <= 10, "max_step_retries 1..10");
  assert.ok(Array.isArray(pol.allowed_providers) && pol.allowed_providers.length > 0, "allowed_providers non-empty");
  for (const prov of pol.allowed_providers) assert.ok(["google_gemini", "openai", "anthropic"].includes(prov), "known provider " + prov);
  const g = t.guardrail_module ?? {};
  assert.equal(typeof g.policy_key, "string");
  assert.ok(Array.isArray(g.rules) && g.rules.length > 0, "guardrail rules non-empty");
  assert.equal(g.deterministic, true);
  assert.equal(g.zero_aws, true);
  assert.equal(g.no_raw_client_pii, true);
  const pd = t.pilot_draft ?? {};
  assert.equal(pd.count, 1);
  assert.equal(pd.target_state, "AwaitingApproval");
  assert.equal(pd.staged_via, "scripts/stage-plan.mjs");
  assert.match(String(pd.stage_command), /scripts\/stage-plan\.mjs/);
  assert.equal(t.approval?.auto_approve, false);
  // Zero secrets / AWS keys anywhere in the template.
  assert.doesNotMatch(raw, /AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|aws_secret|aws_access_key|AWS_ROLE_ARN|bedrock|arn:aws/i);
  assert.doesNotMatch(raw, /sk-[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_|eyJ[A-Za-z0-9_-]{20,}\.|sb_secret_|service_role_key|Bearer\s+[A-Za-z0-9]/);
  const walk = (v, path) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, path + "[" + i + "]"));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        assert.doesNotMatch(k, /(secret|password|token|api_?key|private_key|credential)/i, "secret-like key " + path + "." + k);
        walk(x, path + "." + k);
      }
    }
  };
  walk(t, "$");
});

await test("Onboarding doc: docs/PROJECT_ONBOARDING.md exists and references scripts/stage-plan.mjs", () => {
  assert.ok(fs.existsSync(path.join(rootDir, "docs/PROJECT_ONBOARDING.md")), "docs/PROJECT_ONBOARDING.md missing");
  const d = readText("docs/PROJECT_ONBOARDING.md");
  assert.match(d, /scripts\/stage-plan\.mjs/);
  assert.match(d, /templates\/project-onboarding\.json/);
  assert.match(d, /AwaitingApproval/);
  assert.match(d, /AAL2/);
  assert.match(d, /memory_evidence_outbox/);
  assert.doesNotMatch(d, /AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{20,}/);
});

console.log(`\nPhase 8 verification: ${passed}/${passed} checks passed.`);
