#!/usr/bin/env node
// Nexus Phase 8 verification suite (zero network, zero spend, zero secrets).
// Verifies:
//   1. Nomothea AI guardrail telemetry in worker-tick is persisted symmetrically with Euroblend
//      (step_key, capability_id, proofSha input, output_payload.guardrail, input_payload.guardrail_rules)
//   2. Euroblend and non-guardrail AI telemetry labels unchanged (no regression)
//   3. canonicalizeJson reference vectors (sorted keys, compact, JS number/string rules) + live pilot plan hashes
//   4. sql/016 canonical hash helpers contract (additive, immutable, service_role-only, sha256)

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
  assert.match(aiBlock, /guardrail: guardrailResult \?\? nomotheaGuardrailResult,/);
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
  const src = readText("apps/command-web/src/lib/canonical-hash.ts");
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

console.log(`\nPhase 8 verification: ${passed}/${passed} checks passed.`);
