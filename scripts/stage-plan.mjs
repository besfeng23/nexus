#!/usr/bin/env node
// Nexus Phase 8 — canonical plan staging helper (Bug B).
// Computes plan_hash with the EXACT canonicalizeJson used by the Approval Inbox UI
// (apps/command-web/src/lib/canonical-json.mjs, re-exported by src/lib/canonical-hash.ts).
//
// Offline only: never connects to a database, never reads or prints secrets/environment variables.
//
// Usage:
//   node scripts/stage-plan.mjs --dry-run --file plan.json [--expect <sha256>]
//   node scripts/stage-plan.mjs --dry-run --json '{"b":1,"a":2}' [--expect <sha256>]
//   cat plan.json | node scripts/stage-plan.mjs --dry-run
//   node scripts/stage-plan.mjs --dry-run --file plan.json --sql   # also prints a staging SQL snippet
//        (plan_hash is passed explicitly; Postgres never hashes plan_body::text)
//
// Output: JSON { ok, mode, canonical_json, plan_hash, plan_hash_valid_hex, matches_expected? , sql? }

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sharedPath = path.resolve(__dirname, "../apps/command-web/src/lib/canonical-json.mjs");
const { canonicalizeJson, PLAN_HASH_RE } = await import(pathToFileURL(sharedPath).href);

export function computeCanonicalPlanHash(planBody) {
  const canonical = canonicalizeJson(planBody);
  const planHash = createHash("sha256").update(canonical, "utf8").digest("hex");
  return { canonical_json: canonical, plan_hash: planHash };
}

export function isValidPlanHash(hash) {
  return typeof hash === "string" && PLAN_HASH_RE.test(hash);
}

function sqlLiteral(text) {
  return "'" + String(text).replace(/'/g, "''") + "'";
}

export function buildStagePlanSqlSnippet(planBody, planHash) {
  if (!isValidPlanHash(planHash)) throw new Error("invalid_plan_hash");
  return [
    "-- Staging snippet: pass the canonical SHA-256 explicitly (never encode(sha256(plan_body::text::bytea),'hex')).",
    "-- Fill in org/project/title/idempotency/requested_by before running as service_role.",
    "SELECT nexus.create_workflow_with_plan(",
    "  p_org_id => '<org_id>',",
    "  p_project_id => '<project_id>'::uuid,",
    "  p_title => '<title>',",
    "  p_idempotency_key => '<idempotency_key>',",
    "  p_requested_by => '<requested_by>',",
    `  p_plan_body => ${sqlLiteral(JSON.stringify(planBody))}::jsonb,`,
    `  p_plan_hash => ${sqlLiteral(planHash)},`,
    "  p_risk_tier => 'low'",
    ");",
  ].join("\n");
}

function parseArgs(argv) {
  const out = { dryRun: false, file: null, json: null, expect: null, sql: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--file") out.file = argv[++i] ?? null;
    else if (a === "--json") out.json = argv[++i] ?? null;
    else if (a === "--expect") out.expect = argv[++i] ?? null;
    else if (a === "--sql") out.sql = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else throw new Error(`unknown_argument:${a}`);
  }
  return out;
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const USAGE = "Usage: node scripts/stage-plan.mjs --dry-run (--file <plan.json> | --json '<json>' | < stdin) [--expect <sha256>] [--sql]";

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "bad_arguments" }));
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!args.dryRun) {
    // Staging writes are intentionally not performed by this helper; it only computes the canonical hash.
    console.error(JSON.stringify({ ok: false, error: "dry_run_required", usage: USAGE }));
    process.exit(2);
  }

  let raw = "";
  if (args.json !== null) raw = args.json;
  else if (args.file !== null) raw = fs.readFileSync(path.resolve(process.cwd(), args.file), "utf8");
  else raw = readStdin();

  let planBody;
  try {
    planBody = JSON.parse(raw);
  } catch {
    console.error(JSON.stringify({ ok: false, error: "invalid_json_input" }));
    process.exit(2);
  }
  if (planBody === null || typeof planBody !== "object" || Array.isArray(planBody)) {
    console.error(JSON.stringify({ ok: false, error: "plan_body_must_be_object" }));
    process.exit(2);
  }

  const { canonical_json, plan_hash } = computeCanonicalPlanHash(planBody);
  const result = {
    ok: true,
    mode: "dry_run",
    canonical_json,
    plan_hash,
    plan_hash_valid_hex: isValidPlanHash(plan_hash),
  };
  if (args.expect !== null) {
    result.expected = args.expect.trim().toLowerCase();
    result.matches_expected = result.expected === plan_hash;
    if (!result.matches_expected) result.ok = false;
  }
  if (args.sql) result.sql = buildStagePlanSqlSnippet(planBody, plan_hash);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  await main();
}
