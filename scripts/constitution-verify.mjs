#!/usr/bin/env node
// Nexus constitution injection verification (zero network, zero spend, zero secrets).
//   1. verifyConstitutionIntegrity: valid SHA-256 passes; tampered YAML / tampered hash / CRLF normalization
//   2. compileGlobalInstructionsHeader exact format + /api/constitution/active uses the shared helper (shape preserved)
//   3. composeSystemPrompt: global only, global + plan, empty/whitespace plan, idempotent when already prefixed
//   4. worker-tick contract: constitution fetch, fail-closed before routeAiCall, composeSystemPrompt, metadata-only recording
//   5. Memory outbox sanitizer: rejects system_prompt / raw prompt text, accepts non-secret constitution metadata keys

import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const readText = (rel) => fs.readFileSync(path.join(rootDir, rel), "utf8");

const C = await import(path.join(rootDir, "apps/command-web/src/lib/constitution.mjs"));
const M = await import(path.join(rootDir, "apps/command-web/src/lib/memory-outbox.mjs"));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
}

const yaml = "version: 1.0.0\ninvariants:\n  - forbid_self_approval\n";
const sha = createHash("sha256").update(yaml.trim(), "utf8").digest("hex");
const row = {
  id: "55f45482-4380-43d9-87d1-6654fa8be159",
  org_id: "mbanatao",
  version: "1.0.0",
  status: "active",
  content_yaml: yaml,
  compiled_json: {
    version: "1.0.0",
    invariants: [
      "fail_closed_on_pdp_unavailable",
      "forbid_self_approval",
      "forbid_raw_secrets_in_prompts",
      "forbid_aws_connectors",
      "require_plan_hash_binding",
    ],
  },
  content_sha256: sha,
  activated_by: "owner",
  activated_at: "2026-12-24T12:00:36.958814+00:00",
};

await test("Integrity: valid SHA-256 passes and matches WebCrypto digest used by the editor", async () => {
  const r = C.verifyConstitutionIntegrity(row);
  assert.equal(r.integrityVerified, true);
  const subtle = Buffer.from(
    await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(yaml.trim()))
  ).toString("hex");
  assert.equal(r.computedSha256, subtle);
  assert.equal(C.shouldFailClosedOnConstitutionIntegrity(row, true).ok, true);
});

await test("Integrity: CRLF + surrounding whitespace normalize exactly like /api/constitution/active", () => {
  const crlf = { ...row, content_yaml: "\n" + yaml.replace(/\n/g, "\r\n") + "  \n" };
  assert.equal(C.verifyConstitutionIntegrity(crlf).integrityVerified, true);
  assert.equal(C.verifyConstitutionIntegrity({ ...row, content_sha256: sha.toUpperCase() }).integrityVerified, true);
});

await test("Integrity: tampered content_yaml fails and fails closed", () => {
  const bad = { ...row, content_yaml: yaml + "injected: true\n" };
  const r = C.verifyConstitutionIntegrity(bad);
  assert.equal(r.integrityVerified, false);
  assert.deepEqual(C.shouldFailClosedOnConstitutionIntegrity(bad, r.integrityVerified), {
    ok: false,
    code: "constitution_integrity_failed",
  });
});

await test("Integrity: tampered content_sha256 / missing fields fail; missing row => constitution_missing", () => {
  const flipped = sha.slice(0, -1) + (sha.endsWith("0") ? "1" : "0");
  assert.equal(C.verifyConstitutionIntegrity({ ...row, content_sha256: flipped }).integrityVerified, false);
  assert.equal(C.verifyConstitutionIntegrity({ ...row, content_sha256: null }).integrityVerified, false);
  assert.equal(C.verifyConstitutionIntegrity(null).integrityVerified, false);
  assert.deepEqual(C.shouldFailClosedOnConstitutionIntegrity(null, false), {
    ok: false,
    code: "constitution_missing",
  });
});

await test("Header: compileGlobalInstructionsHeader matches the exact documented format", () => {
  const expected = [
    "[NEXUS GLOBAL CONSTITUTION v1.0.0]",
    "org_id: mbanatao",
    `content_sha256: ${sha}`,
    "integrity_verified: true",
    "activated_by: owner",
    "activated_at: 2026-12-24T12:00:36.958814+00:00",
    "locked_invariants: fail_closed_on_pdp_unavailable, forbid_self_approval, forbid_raw_secrets_in_prompts, forbid_aws_connectors, require_plan_hash_binding",
    "---",
    yaml.trim(),
  ].join("\n");
  assert.equal(C.compileGlobalInstructionsHeader(row, true), expected);
  assert.match(C.compileGlobalInstructionsHeader(row, false), /\nintegrity_verified: false\n/);
  const noInv = C.compileGlobalInstructionsHeader({ ...row, compiled_json: {}, activated_by: null, activated_at: null }, true);
  assert.match(noInv, /activated_by: unknown\nactivated_at: unknown\nlocked_invariants: none\n/);
});

await test("Header: /api/constitution/active imports shared helper and keeps its JSON shape + status codes", () => {
  const src = readText("apps/command-web/src/app/api/constitution/active/route.ts");
  assert.match(src, /from "@\/lib\/constitution\.mjs"/);
  assert.doesNotMatch(src, /function compileGlobalInstructionsHeader/);
  for (const k of [
    "ok: true", "auth_mode:", "id: active.id", "org_id: active.org_id", "version: active.version",
    "content_yaml: active.content_yaml", "compiled_json: active.compiled_json", "content_sha256: active.content_sha256",
    "computed_sha256: computedSha256", "integrity_verified: integrityVerified", "activated_by: active.activated_by",
    "activated_at: active.activated_at", "global_instructions_header: compileGlobalInstructionsHeader(",
  ]) assert.ok(src.includes(k), "response field kept: " + k);
  for (const s of ["status: 401", "status: 503", "status: 502", "status: 404", "status: 200"]) assert.ok(src.includes(s), s);
  assert.match(src, /status=eq\.active&order=activated_at\.desc&limit=1/);
});

const header = C.compileGlobalInstructionsHeader(row, true);

await test("Compose: (a) global only when plan system_prompt is null/undefined", () => {
  assert.equal(C.composeSystemPrompt(header, null), header);
  assert.equal(C.composeSystemPrompt(header, undefined), header);
});

await test("Compose: (b) global header first, then trimmed plan system_prompt", () => {
  assert.equal(C.composeSystemPrompt(header, "  Be concise.  "), header + "\n\nBe concise.");
});

await test("Compose: (c) empty/whitespace plan system_prompt => global header alone", () => {
  assert.equal(C.composeSystemPrompt(header, ""), header);
  assert.equal(C.composeSystemPrompt(header, "   \n\t "), header);
});

await test("Compose: (d) idempotent when plan system_prompt already starts with the exact same header", () => {
  assert.equal(C.composeSystemPrompt(header, header), header);
  const once = C.composeSystemPrompt(header, "Plan rules.");
  assert.equal(C.composeSystemPrompt(header, once), once);
  assert.equal(once.split("[NEXUS GLOBAL CONSTITUTION v").length - 1, 1);
  // A different (older) constitution header is not treated as the same header.
  const older = header.replace("v1.0.0]", "v0.9.0]");
  assert.equal(C.composeSystemPrompt(header, older), header + "\n\n" + older);
});

const tick = readText("apps/command-web/src/app/api/cron/worker-tick/route.ts");
const aiStart = tick.indexOf("if (isAiPlan) {");
const aiEnd = tick.indexOf("} else {\n      const check = runSafeBuiltInCheck", aiStart);
const ai = tick.slice(aiStart, aiEnd);

await test("worker-tick: fetches active constitution for the org with the same columns/order", () => {
  assert.ok(aiStart > 0 && aiEnd > aiStart, "AI block located");
  assert.match(tick, /constitution_versions\?select=id,org_id,version,status,content_yaml,compiled_json,content_sha256,activated_by,activated_at&org_id=eq\.\$\{encodeURIComponent\(orgId\)\}&status=eq\.active&order=activated_at\.desc&limit=1/);
  assert.match(ai, /loadActiveConstitutionGate\(db, claimOrgId\)/);
  assert.match(tick, /"Accept-Profile": "nexus"/);
});

await test("worker-tick: verifies integrity and fails closed before routeAiCall (no AI call, zero spend)", () => {
  assert.match(tick, /verifyConstitutionIntegrity\(row\)/);
  assert.match(tick, /shouldFailClosedOnConstitutionIntegrity\(row, integrityVerified\)/);
  assert.match(tick, /code: "constitution_unavailable"/);
  const gateIdx = ai.indexOf("const aiRes = !constitutionGate.ok");
  const callIdx = ai.indexOf("await routeAiCall({");
  assert.ok(gateIdx > 0 && callIdx > gateIdx, "constitution gate decides before routeAiCall");
  assert.match(ai, /if \(!constitutionGate\.ok\) \{\s*targetState = "Failed";\s*stepStatus = "Failed";/);
  // Failure still records the step and completes the workflow (lease released, not stuck Running).
  assert.ok(ai.indexOf("record_workflow_step_event") > callIdx);
  assert.ok(tick.indexOf("complete_or_fail_workflow", aiEnd) > aiEnd);
});

await test("worker-tick: composed system prompt (global header + plan) is passed to routeAiCall", () => {
  assert.match(ai, /compileGlobalInstructionsHeader\(constitutionGate\.row, true\)/);
  assert.match(ai, /composeSystemPrompt\(/);
  assert.match(ai, /systemPrompt,\s*userPrompt: prompt/);
});

await test("worker-tick: records only non-secret constitution metadata; guardrail telemetry preserved", () => {
  for (const k of ["constitution_version:", "constitution_sha256:", "constitution_integrity_verified:", "constitution_injected:"]) {
    assert.ok(ai.includes(k), k);
  }
  assert.match(ai, /\.\.\.constitutionMeta,/);
  assert.doesNotMatch(ai, /constitution_yaml|content_yaml:|system_prompt:/);
  assert.match(ai, /nomothea_guardrail_ai_step_0/);
  assert.match(ai, /nexus\.guardrail\.nomothea_check/);
  assert.match(ai, /policy_key: NOMOTHEA_POLICY_KEY/);
  assert.match(ai, /const proofSha = createHash\("sha256"\)/);
});

await test("Outbox sanitizer: rejects system_prompt / raw prompt text, accepts constitution metadata keys", () => {
  const base = {
    projectKey: "nomothea",
    verificationSha256: "a".repeat(64),
    stepKey: "nomothea_guardrail_ai_step_0",
    capabilityId: "nexus.guardrail.nomothea_check",
    workerId: "vercel-cron-01",
  };
  const clean = M.buildMemoryEvidenceSummary(base);
  assert.equal(M.summaryContainsSensitiveText(clean), false);
  assert.equal("system_prompt" in clean, false);
  assert.equal(M.summaryContainsSensitiveText({ ...clean, system_prompt: "x" }), true);
  assert.equal(M.summaryContainsSensitiveText({ ...clean, prompt: "x" }), true);
  const withMeta = {
    ...clean,
    constitution_version: row.version,
    constitution_sha256: row.content_sha256,
    constitution_integrity_verified: true,
    constitution_injected: true,
  };
  assert.equal(M.summaryContainsSensitiveText(withMeta), false);
  const smuggled = M.buildMemoryEvidenceSummary({ ...base, system_prompt: header, content_yaml: yaml });
  assert.equal(JSON.stringify(smuggled).includes("NEXUS GLOBAL CONSTITUTION"), false);
  assert.equal(JSON.stringify(smuggled).includes("forbid_self_approval"), false);
});

const wai = readText("apps/command-web/src/app/api/worker/ai/route.ts");

await test("/api/worker/ai: reuses shared constitution helper and fetches active constitution for the org", () => {
  assert.match(wai, /from "@\/lib\/constitution\.mjs"/);
  assert.match(wai, /const DEFAULT_ORG_ID = "mbanatao";/);
  assert.match(wai, /constitution_versions\?select=id,org_id,version,status,content_yaml,compiled_json,content_sha256,activated_by,activated_at&org_id=eq\.\$\{encodeURIComponent\(orgId\)\}&status=eq\.active&order=activated_at\.desc&limit=1/);
  assert.match(wai, /loadActiveConstitutionGate\(db, DEFAULT_ORG_ID\)/);
  assert.match(wai, /verifyConstitutionIntegrity\(row\)/);
  assert.match(wai, /shouldFailClosedOnConstitutionIntegrity\(row, integrityVerified\)/);
  assert.match(wai, /code: "constitution_unavailable"/);
});

await test("/api/worker/ai: fails closed with 503 before routeAiCall and budget reservation", () => {
  const authIdx = wai.indexOf("verifyWorkerBearer(request)");
  const gateIdx = wai.indexOf("if (!constitutionGate.ok || !constitutionGate.row)");
  const reserveIdx = wai.indexOf('callRpc(db, "reserve_ai_call_budget"');
  const callIdx = wai.indexOf("await routeAiCall({");
  assert.ok(authIdx > 0 && gateIdx > authIdx, "auth checked before constitution gate");
  assert.ok(callIdx > gateIdx && reserveIdx > gateIdx, "gate precedes routeAiCall and budget reservation");
  const block = wai.slice(gateIdx, wai.indexOf("const systemPrompt = composeSystemPrompt", gateIdx));
  assert.match(block, /status: 503/);
  assert.match(block, /cost_usd: 0/);
  assert.match(block, /attempts: 0/);
  assert.match(wai, /constitutionGate\.code \?\? "constitution_unavailable"/);
  // Existing auth and spend controls preserved.
  assert.match(wai, /status: auth\.status/);
  assert.match(wai, /get_spend_routing_overview/);
  assert.match(wai, /settle_ai_call/);
});

await test("/api/worker/ai: composed global header + caller systemPrompt is passed to routeAiCall", () => {
  assert.match(wai, /compileGlobalInstructionsHeader\(constitutionGate\.row, true\)/);
  assert.match(wai, /composeSystemPrompt\(\s*compileGlobalInstructionsHeader\(constitutionGate\.row, true\),\s*callerSystemPrompt\s*\)/);
  assert.match(wai, /await routeAiCall\(\{[\s\S]*?systemPrompt,/);
});

await test("/api/worker/ai: responses carry only non-secret constitution metadata", () => {
  for (const k of ["constitution_version:", "constitution_sha256:", "constitution_integrity_verified:", "constitution_injected:"]) {
    assert.ok(wai.includes(k), k);
  }
  assert.equal((wai.match(/\.\.\.constitutionMeta,/g) || []).length, 2, "metadata on blocked + success responses");
  assert.doesNotMatch(wai, /content_yaml:|constitution_yaml|composed_system_prompt|system_prompt:/);
});

console.log(`\nConstitution verification: ${passed}/${passed} checks passed.`);
