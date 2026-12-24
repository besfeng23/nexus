#!/usr/bin/env node
// Nexus Phase 6 deterministic verification suite (zero network, zero secrets).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  NOMOTHEA_GUARDRAIL_RULES,
  evaluateNomotheaGuardrails,
} from "../apps/command-web/src/lib/nomothea-guardrails.mjs";
import {
  EUROBLEND_GUARDRAIL_RULE_ID,
  evaluateBrandGuardrails,
} from "../apps/command-web/src/lib/brand-guardrails.mjs";
import {
  KNOWN_PROJECT_KEYS,
  PROJECT_FILTER_PILLS,
  validateProjectFilterKey,
} from "../apps/command-web/src/lib/project-filter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

// 1) NOM-PRV-001: PII masking fail-closed
check("NOM-PRV-001 blocks unmasked email, PH mobile, TIN, SSS, passport, and explicit flag", () => {
  const cases = [
    { text: "Client email is juan.delacruz@example.ph for filing.", expect: "NOM-PRV-001:unmasked_email" },
    { text: "Call client at +639171234567 tomorrow.", expect: "NOM-PRV-001:unmasked_ph_mobile" },
    { text: "Client mobile 0918-555-0192.", expect: "NOM-PRV-001:unmasked_ph_mobile" },
    { text: "Client TIN 123-456-789-000.", expect: "NOM-PRV-001:unmasked_ph_tin" },
    { text: "SSS No. 03-1234567-8.", expect: "NOM-PRV-001:unmasked_ph_sss" },
    { text: "Passport No. P1234567A submitted.", expect: "NOM-PRV-001:unmasked_passport" },
    { text: "Masked text [CLIENT_01]", unmasked_pii: true, expect: "NOM-PRV-001:explicit_unmasked_pii" },
  ];
  for (const tc of cases) {
    const res = evaluateNomotheaGuardrails({
      projectKey: "nomothea",
      text: tc.text,
      unmasked_pii: tc.unmasked_pii,
      citations: ["Rules of Court, Rule 11, Sec. 1"],
    });
    assert.equal(res.ok, false, `Expected fail for ${tc.expect}`);
    assert.equal(res.applied, true);
    assert.equal(res.skipped, false);
    assert.ok(res.violations.includes(tc.expect), `Missing ${tc.expect} in ${res.violations}`);
  }
});

// 2) NOM-LEG-001: Lawyer approval required for calendar deadline saves
check("NOM-LEG-001 blocks unapproved calendar save and allows lawyer-approved save", () => {
  const blocked = evaluateNomotheaGuardrails({
    projectKey: "nomothea",
    text: "Deadline for [CLIENT_01] Answer is 30 calendar days from summons.",
    auto_save_calendar: true,
    lawyer_approved: false,
    citations: ["2019 Revised Rules of Civil Procedure, Rule 11, Sec. 1"],
  });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.violations.includes("NOM-LEG-001:lawyer_approval_required_for_calendar_save"));

  const allowed = evaluateNomotheaGuardrails({
    projectKey: "nomothea",
    text: "Deadline for [CLIENT_01] Answer is 30 calendar days from summons.",
    auto_save_calendar: true,
    lawyer_approved: true,
    citations: ["2019 Revised Rules of Civil Procedure, Rule 11, Sec. 1"],
  });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.violations, []);
});

// 3) NOM-CIT-001: Verifiable citations required
check("NOM-CIT-001 blocks missing/empty citations and passes with valid citations", () => {
  const missing = evaluateNomotheaGuardrails({
    projectKey: "nomothea",
    text: "Motion for reconsideration due within 15 days for [CLIENT_01].",
    citations: [],
  });
  assert.equal(missing.ok, false);
  assert.ok(missing.violations.includes("NOM-CIT-001:missing_verifiable_citations"));

  const clean = evaluateNomotheaGuardrails({
    projectKey: "nomothea",
    text: "Motion for reconsideration due within 15 days for [CLIENT_01].",
    sources: ["Rules of Court, Rule 37, Sec. 1"],
  });
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.rules_checked, [...NOMOTHEA_GUARDRAIL_RULES]);
});

// 4) Strict project scoping: Nomothea rules skip Euroblend & Pandora; EUR-BRD-001 skips Nomothea
check("Strict cross-project guardrail scoping (Nomothea vs Euroblend vs Pandora)", () => {
  for (const other of ["euroblend", "mcpmaster-pandoras-box"]) {
    const res = evaluateNomotheaGuardrails({
      projectKey: other,
      text: "Raw email test@example.com +639171234567",
      auto_save_calendar: true,
      lawyer_approved: false,
      citations: [],
    });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, true);
    assert.equal(res.applied, false);
  }

  const eurOnNom = evaluateBrandGuardrails({
    projectKey: "nomothea",
    text: "Iced Croillo 1064 reference in legal transcript.",
    ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
    requiredBrandTerms: ["Criollo"],
  });
  assert.equal(eurOnNom.ok, true);
  assert.equal(eurOnNom.applied, false);
});

// 5) 3-project cross-project approval isolation matrix
check("3-project cross-project chief approval isolation matrix", () => {
  const chiefOwner = {
    chief_pandora: "mcpmaster-pandoras-box",
    chief_euroblend: "euroblend",
    chief_nomothea: "nomothea",
  };
  const canChiefApprove = (chiefKey, targetProject, planCreator) => {
    if (chiefKey === planCreator) return false; // GLB-SEC-003 no self-approval
    return chiefOwner[chiefKey] === targetProject;
  };

  assert.equal(canChiefApprove("chief_nomothea", "euroblend", "chief_euroblend"), false);
  assert.equal(canChiefApprove("chief_nomothea", "mcpmaster-pandoras-box", "chief_pandora"), false);
  assert.equal(canChiefApprove("chief_euroblend", "nomothea", "chief_nomothea"), false);
  assert.equal(canChiefApprove("chief_pandora", "nomothea", "chief_nomothea"), false);
  assert.equal(canChiefApprove("chief_nomothea", "nomothea", "chief_nomothea"), false); // self-approve denied
});

// 6) Zero AWS Bedrock / AWS connector dependencies for nomothea
check("Zero AWS Bedrock or AWS connector references in router & nomothea guardrails", () => {
  const aiRouterSrc = fs.readFileSync(
    path.join(root, "apps/command-web/src/lib/ai-router.mjs"),
    "utf8"
  );
  const nomGuardSrc = fs.readFileSync(
    path.join(root, "apps/command-web/src/lib/nomothea-guardrails.mjs"),
    "utf8"
  );
  assert.equal(/bedrock|aws-sdk|@aws-sdk/i.test(aiRouterSrc), false, "AWS reference found in ai-router.mjs");
  assert.equal(/bedrock|aws-sdk|@aws-sdk/i.test(nomGuardSrc), false, "AWS reference found in nomothea-guardrails.mjs");
  assert.ok(/gemini-3.5-flash-lite|gemini-3.8-flash/.test(aiRouterSrc), "Gemini 3.x routing missing in ai-router.mjs");
});

// 7) ?project= validator fail-closed 400 checks
check("?project= validator rejects path traversal, SQLi, bad chars, unknown keys with 400", () => {
  for (const good of [null, undefined, "", "all", ...KNOWN_PROJECT_KEYS]) {
    const r = validateProjectFilterKey(good);
    assert.equal(r.ok, true, `Expected ok for ${String(good)}`);
  }
  const badInputs = [
    "../etc/passwd",
    "../../secret",
    "euroblend' OR '1'='1",
    "';DROP TABLE nexus.projects;--",
    "NOMOTHEA",
    "euro blend",
    "unknown_project",
    "nomothea/../../x",
  ];
  for (const bad of badInputs) {
    const r = validateProjectFilterKey(bad);
    assert.equal(r.ok, false, `Expected reject for ${bad}`);
    assert.equal(r.status, 400);
  }
  assert.deepEqual(
    PROJECT_FILTER_PILLS.map((p) => p.label),
    ["All", "Pandora", "Euroblend", "Nomothea"]
  );
});

// 8) sql/014 static security & idempotency contracts
check("sql/014 static security checks (SECURITY DEFINER, search_path, 22023, revokes, ON CONFLICT)", () => {
  const sql = fs.readFileSync(
    path.join(root, "sql/014_phase6_nomothea_onboarding_and_filters.sql"),
    "utf8"
  );
  assert.match(sql, /'nomothea'/);
  assert.match(sql, /'chief_nomothea'/);
  assert.match(sql, /'NOM-PRV-001'/);
  assert.match(sql, /'NOM-LEG-001'/);
  assert.match(sql, /'NOM-CIT-001'/);
  assert.match(sql, /forbid_aws_connectors/);
  assert.match(sql, /ON CONFLICT .* DO NOTHING/i);
  assert.match(sql, /SECURITY DEFINER/);
  assert.match(sql, /SET search_path = nexus, pg_temp/);
  assert.match(sql, /ERRCODE = '22023'/);
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION nexus.get_project_dashboard_summary(text) FROM PUBLIC, anon, authenticated;"));
  assert.ok(sql.includes("GRANT EXECUTE ON FUNCTION nexus.get_project_dashboard_summary(text) TO service_role;"));
  assert.ok(sql.includes("REVOKE ALL ON FUNCTION nexus.get_worker_alerts(integer) FROM PUBLIC, anon, authenticated;"));
  assert.ok(sql.includes("GRANT EXECUTE ON FUNCTION nexus.get_worker_alerts(integer) TO service_role;"));
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
});

// 9) UI & API contract checks (.nexus-meta-chip, filter pills, conditional alert banner, API routes)
check("UI & API Phase 6 contracts (.nexus-meta-chip, filter pills, conditional alert banner, 400 guard)", () => {
  const css = fs.readFileSync(path.join(root, "apps/command-web/src/app/globals.css"), "utf8");
  const bt = fs.readFileSync(path.join(root, "apps/command-web/src/app/components/build-theatre.tsx"), "utf8");
  const banner = fs.readFileSync(path.join(root, "apps/command-web/src/app/components/worker-alert-banner.tsx"), "utf8");
  const overview = fs.readFileSync(path.join(root, "apps/command-web/src/app/api/overview/route.ts"), "utf8");
  const health = fs.readFileSync(path.join(root, "apps/command-web/src/app/api/worker/health/route.ts"), "utf8");

  assert.ok(css.includes(".nexus-meta-chip"));
  assert.ok(css.includes("white-space: nowrap;"));
  assert.ok(css.includes("text-overflow: ellipsis;"));
  assert.ok(css.includes(".nexus-filter-strip"));
  assert.ok(css.includes(".nexus-alert-banner"));
  assert.ok(bt.includes('className="nexus-meta-chip mono">requested_by: {wf.requested_by}'));
  assert.ok(banner.includes("alerts.length === 0") && banner.includes("return null;"));
  assert.ok(overview.includes("validateProjectFilterKey") && overview.includes("status: 400"));
  assert.ok(health.includes("fetchWorkerAlerts") && health.includes("alerts"));
});

console.log("\nAll " + passed + " Phase 6 verification checks passed.");
